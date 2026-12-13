-- Daily market prices (Yahoo Finance via yfinance), linked to the existing
-- securities table.
--
-- Prices are stored once per vendor listing (price_series), not per security:
-- one company can appear as several securities when its ISIN changes (GE reverse
-- split 2021, XOM holding-company reorganisation 2026), and they all map to the
-- same Yahoo symbol. security_price_map links each security to its listing, records
-- how the match was verified against IVV's own prices, and records the securities
-- with no data (delisted names Yahoo no longer serves).
--
-- Yahoo conventions (kept as is):
--   open/high/low/close and dividend amounts are split-adjusted, not dividend-adjusted;
--   adj_close is split- and dividend-adjusted (changes retroactively on every new dividend);
--   split value = new shares per old share (4.0 for 4-for-1, 0.125 for 1-for-8).

insert into public.data_sources (code, name, base_url)
values ('yahoo', 'Yahoo Finance (via yfinance)', 'https://finance.yahoo.com')
on conflict (code) do nothing;

-- One row per vendor listing. Doubles as the ingestion ledger for that listing.
create table public.price_series (
    series_id       integer generated always as identity primary key,
    source_id       smallint not null references public.data_sources,
    symbol          text not null,                  -- vendor symbol, e.g. 'BRK-B'
    currency        text,
    exchange        text,
    first_date      date,
    last_date       date,
    row_count       integer not null default 0,
    last_fetch_mode text check (last_fetch_mode in ('full', 'incremental')),
    last_fetched_at timestamptz,
    created_at      timestamptz not null default now(),
    unique (source_id, symbol)
);

-- Security -> listing, one row per security and source, including failures.
create table public.security_price_map (
    security_id       integer not null references public.securities on delete cascade,
    source_id         smallint not null references public.data_sources,
    series_id         integer references public.price_series on delete set null,
    status            text not null check (status in ('verified', 'not_found', 'mismatch')),
    matched_ticker    text,                         -- the as-reported IVV ticker that matched
    tried_symbols     text[] not null default '{}',
    overlap_days      integer,                      -- dates with both an IVV and a vendor price
    match_pct         numeric,                      -- % of overlap within 1% of IVV's price
    median_diff_pct   numeric,                      -- median |vendor - IVV| / IVV, in %
    checked_at        timestamptz not null default now(),
    primary key (security_id, source_id),
    check ((status = 'verified') = (series_id is not null))
);
create index security_price_map_series_idx on public.security_price_map (series_id);

-- Daily bars. ~100 bytes per row including the primary-key index.
create table public.daily_prices (
    series_id  integer not null references public.price_series on delete cascade,
    trade_date date not null,
    open       double precision,
    high       double precision,
    low        double precision,
    close      double precision,
    adj_close  double precision,
    volume     bigint,
    primary key (series_id, trade_date),
    check (volume is null or volume >= 0),
    check (close is null or close > 0)
);

-- Sparse events: dividends and splits (most days have neither).
create table public.corporate_actions (
    series_id   integer not null references public.price_series on delete cascade,
    ex_date     date not null,
    action_type text not null check (action_type in ('dividend', 'split')),
    value       double precision not null check (value > 0),
    primary key (series_id, ex_date, action_type)
);

alter table public.price_series       enable row level security;
alter table public.security_price_map enable row level security;
alter table public.daily_prices       enable row level security;
alter table public.corporate_actions  enable row level security;

-- Atomic, idempotent load of one listing.
--   p_full = true : payload is the complete history; actions are replaced.
--   p_full = false: payload is a recent window; rows and actions are upserted.
-- Unchanged rows are not rewritten (no table bloat on re-runs).
create or replace function public.ingest_price_series(
    p_source   text,
    p_symbol   text,
    p_currency text,
    p_exchange text,
    p_full     boolean,
    p_prices   jsonb,      -- [{d, o, h, l, c, a, v}]
    p_actions  jsonb       -- [{d, t, v}]
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_source smallint;
    v_series integer;
    v_count  integer;
begin
    select source_id into strict v_source from public.data_sources where code = p_source;

    insert into public.price_series (source_id, symbol, currency, exchange)
    values (v_source, p_symbol, p_currency, p_exchange)
    on conflict (source_id, symbol) do update
        set currency = coalesce(excluded.currency, public.price_series.currency),
            exchange = coalesce(excluded.exchange, public.price_series.exchange)
    returning series_id into v_series;

    insert into public.daily_prices as p (series_id, trade_date, open, high, low, close, adj_close, volume)
    select v_series, r.d, r.o, r.h, r.l, r.c, r.a, r.v
    from jsonb_to_recordset(p_prices) as r(d date, o float8, h float8, l float8, c float8, a float8, v bigint)
    on conflict (series_id, trade_date) do update
        set open = excluded.open, high = excluded.high, low = excluded.low,
            close = excluded.close, adj_close = excluded.adj_close, volume = excluded.volume
        where (p.open, p.high, p.low, p.close, p.adj_close, p.volume)
              is distinct from
              (excluded.open, excluded.high, excluded.low, excluded.close, excluded.adj_close, excluded.volume);
    get diagnostics v_count = row_count;

    if p_full then
        delete from public.corporate_actions where series_id = v_series;
    end if;
    insert into public.corporate_actions as c (series_id, ex_date, action_type, value)
    select v_series, r.d, r.t, r.v
    from jsonb_to_recordset(p_actions) as r(d date, t text, v float8)
    on conflict (series_id, ex_date, action_type) do update set value = excluded.value
        where c.value is distinct from excluded.value;

    update public.price_series s set
        first_date = x.f, last_date = x.l, row_count = x.n,
        last_fetch_mode = case when p_full then 'full' else 'incremental' end,
        last_fetched_at = now()
    from (select min(trade_date) f, max(trade_date) l, count(*) n
          from public.daily_prices where series_id = v_series) x
    where s.series_id = v_series;

    return v_series;
end;
$$;

revoke all on function public.ingest_price_series(text, text, text, text, boolean, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_price_series(text, text, text, text, boolean, jsonb, jsonb) to service_role;

-- Analysis view: one row per security and trading day, yfinance-style columns.
create view public.security_daily_prices with (security_invoker = true) as
select m.security_id, s.security_key, ps.symbol, p.trade_date,
       p.open, p.high, p.low, p.close, p.adj_close, p.volume,
       coalesce(dv.value, 0) as dividends,
       coalesce(sp.value, 0) as stock_splits
from public.security_price_map m
join public.securities s using (security_id)
join public.price_series ps using (series_id)
join public.daily_prices p using (series_id)
left join public.corporate_actions dv
       on dv.series_id = p.series_id and dv.ex_date = p.trade_date and dv.action_type = 'dividend'
left join public.corporate_actions sp
       on sp.series_id = p.series_id and sp.ex_date = p.trade_date and sp.action_type = 'split'
where m.status = 'verified';
