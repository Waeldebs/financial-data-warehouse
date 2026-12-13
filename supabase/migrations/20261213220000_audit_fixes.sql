-- Fixes from the 2026-12-13 audit (docs/AUDIT_FOLLOWUP.md).

-- 1. Stale holiday snapshots ------------------------------------------------------
-- iShares publishes some NYSE holidays as a copy of the previous day. The raw rows
-- stay; is_session marks which dates are real, fresh trading-day snapshots.
-- Rule (deterministic, IVV data only): a loaded date is stale when every holding's
-- price equals its price on the previous loaded date. no_data dates are not sessions.
alter table public.fund_holding_dates add column is_session boolean not null default true;

create or replace function public.is_stale_snapshot(p_fund_id smallint, p_date date)
returns boolean language sql stable set search_path = '' as $$
    with prev as (
        select max(as_of_date) d from public.fund_holding_dates
        where fund_id = p_fund_id and status = 'loaded' and as_of_date < p_date)
    select (select d from prev) is not null
       and exists (select 1 from public.fund_holdings
                   where fund_id = p_fund_id and as_of_date = p_date)
       and not exists (
           select 1 from public.fund_holdings h
           left join public.fund_holdings p
                  on p.fund_id = h.fund_id and p.security_id = h.security_id
                 and p.as_of_date = (select d from prev)
           where h.fund_id = p_fund_id and h.as_of_date = p_date
             and h.price is distinct from p.price)
$$;

create or replace function public.refresh_session_flag(p_fund_id smallint, p_date date)
returns void language sql set search_path = '' as $$
    update public.fund_holding_dates d
    set is_session = (d.status = 'loaded' and not public.is_stale_snapshot(d.fund_id, d.as_of_date))
    where d.fund_id = p_fund_id and d.as_of_date = p_date
      and d.is_session is distinct from (d.status = 'loaded' and not public.is_stale_snapshot(d.fund_id, d.as_of_date))
$$;

-- 2. Daily totals (makes derived weights cheap and the detail view filterable) -----
create table public.fund_daily_totals (
    fund_id                  smallint not null,
    as_of_date               date not null,
    market_value_derived     numeric not null,   -- sum of units x price (cash /100, futures 0)
    market_value_published   numeric,            -- sum of published market values (from 2024-03-27)
    primary key (fund_id, as_of_date),
    foreign key (fund_id, as_of_date) references public.fund_holding_dates on delete cascade
);
alter table public.fund_daily_totals enable row level security;

create or replace function public.holding_market_value_derived(p_asset_class text, p_units numeric, p_price numeric)
returns numeric language sql immutable set search_path = '' as $$
    select case
        when p_asset_class = 'Futures' then 0
        when p_asset_class in ('Cash', 'Cash Collateral and Margins') then p_units * p_price / 100
        else p_units * p_price
    end
$$;

create or replace function public.refresh_daily_totals(p_fund_id smallint, p_date date)
returns void language sql set search_path = '' as $$
    delete from public.fund_daily_totals where fund_id = p_fund_id and as_of_date = p_date;
    insert into public.fund_daily_totals (fund_id, as_of_date, market_value_derived, market_value_published)
    select h.fund_id, h.as_of_date,
           coalesce(sum(public.holding_market_value_derived(s.asset_class, h.units_held, h.price)), 0),
           sum(h.market_value)
    from public.fund_holdings h join public.securities s using (security_id)
    where h.fund_id = p_fund_id and h.as_of_date = p_date
    group by 1, 2;
$$;

-- 3. Attribute / security consistency ----------------------------------------------
alter table public.security_attributes
    add constraint security_attributes_attr_security_key unique (attribute_id, security_id);
alter table public.fund_holdings
    add constraint fund_holdings_attribute_security_fkey
    foreign key (attribute_id, security_id)
    references public.security_attributes (attribute_id, security_id);

-- 4. Holdings loader: no-op upserts, exact attribute ranges on reload, session flags,
--    daily totals. Same signature and behaviour otherwise.
create or replace function public.ingest_fund_holdings(
    p_fund_ticker text,
    p_as_of_date  date,
    p_source_url  text,
    p_raw_sha256  text,
    p_fetched_at  timestamptz,
    p_rows        jsonb
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_fund_id  smallint;
    v_count    integer;
    v_old_attr integer[];
    v_next     date;
begin
    select fund_id into strict v_fund_id from public.funds where ticker = p_fund_ticker;

    drop table if exists pg_temp._in;
    create temp table _in on commit drop as
    select r.*,
           md5(concat_ws('|', r.ticker, r.name, r.sector, r.exchange, r.country, r.currency)) as attr_hash
    from jsonb_to_recordset(p_rows) as r(
        position smallint, security_key text, ticker text, name text, sector text,
        asset_class text, security_type text, exchange text, country text, currency text,
        isin text, cusip text, sedol text, units_held numeric, price numeric,
        market_value numeric, notional_value numeric, weight_pct numeric,
        notional_weight_pct numeric, fx_rate numeric, accrual_date date);

    -- securities: insert new; fill identifiers only when something is actually missing
    insert into public.securities as t (security_key, isin, cusip, sedol, asset_class, security_type)
    select distinct on (security_key) security_key, isin, cusip, sedol, asset_class, security_type
    from _in order by security_key, position
    on conflict (security_key) do update set
        isin          = coalesce(t.isin, excluded.isin),
        cusip         = coalesce(t.cusip, excluded.cusip),
        sedol         = coalesce(t.sedol, excluded.sedol),
        asset_class   = coalesce(t.asset_class, excluded.asset_class),
        security_type = coalesce(t.security_type, excluded.security_type)
    where (t.isin is null and excluded.isin is not null)
       or (t.cusip is null and excluded.cusip is not null)
       or (t.sedol is null and excluded.sedol is not null)
       or (t.asset_class is null and excluded.asset_class is not null)
       or (t.security_type is null and excluded.security_type is not null);

    -- attribute versions: widen first/last seen only when the date is outside the range
    insert into public.security_attributes as t
        (security_id, ticker, name, sector, exchange, country, currency, attr_hash, first_seen, last_seen)
    select distinct on (s.security_id, i.attr_hash)
           s.security_id, i.ticker, i.name, i.sector, i.exchange, i.country, i.currency,
           i.attr_hash, p_as_of_date, p_as_of_date
    from _in i join public.securities s using (security_key)
    order by s.security_id, i.attr_hash, i.position
    on conflict (security_id, attr_hash) do update set
        first_seen = least(t.first_seen, excluded.first_seen),
        last_seen  = greatest(t.last_seen, excluded.last_seen)
    where excluded.first_seen < t.first_seen or excluded.last_seen > t.last_seen;

    -- attributes used by this date before the reload (empty for a new date)
    select coalesce(array_agg(distinct attribute_id), '{}') into v_old_attr
    from public.fund_holdings where fund_id = v_fund_id and as_of_date = p_as_of_date;

    delete from public.fund_holding_dates where fund_id = v_fund_id and as_of_date = p_as_of_date;
    insert into public.fund_holding_dates
        (fund_id, as_of_date, status, row_count, weight_sum, source_url, raw_sha256, fetched_at)
    select v_fund_id, p_as_of_date,
           case when count(*) > 0 then 'loaded' else 'no_data' end,
           count(*), sum(weight_pct), p_source_url, p_raw_sha256, p_fetched_at
    from _in;

    insert into public.fund_holdings
        (fund_id, as_of_date, security_id, attribute_id, position, units_held, price,
         market_value, notional_value, weight_pct, notional_weight_pct, fx_rate, accrual_date)
    select v_fund_id, p_as_of_date, s.security_id, a.attribute_id, i.position, i.units_held, i.price,
           i.market_value, i.notional_value, i.weight_pct, i.notional_weight_pct, i.fx_rate, i.accrual_date
    from _in i
    join public.securities s using (security_key)
    join public.security_attributes a on a.security_id = s.security_id and a.attr_hash = i.attr_hash;
    get diagnostics v_count = row_count;

    -- a reload that dropped an attribute version: recompute its range from the facts
    -- (uses the (security_id, as_of_date) index), and delete it if no longer used
    if cardinality(v_old_attr) > 0 then
        update public.security_attributes a set first_seen = x.f, last_seen = x.l
        from (select a2.attribute_id, min(h.as_of_date) f, max(h.as_of_date) l
              from public.security_attributes a2
              join public.fund_holdings h on h.security_id = a2.security_id and h.attribute_id = a2.attribute_id
              where a2.attribute_id = any (v_old_attr)
                and not exists (select 1 from public.fund_holdings n
                                where n.fund_id = v_fund_id and n.as_of_date = p_as_of_date
                                  and n.attribute_id = a2.attribute_id)
              group by 1) x
        where a.attribute_id = x.attribute_id and (a.first_seen, a.last_seen) is distinct from (x.f, x.l);
        delete from public.security_attributes a
        where a.attribute_id = any (v_old_attr)
          and not exists (select 1 from public.fund_holdings h
                          where h.security_id = a.security_id and h.attribute_id = a.attribute_id);
    end if;

    perform public.refresh_daily_totals(v_fund_id, p_as_of_date);
    perform public.refresh_session_flag(v_fund_id, p_as_of_date);
    select min(as_of_date) into v_next from public.fund_holding_dates
    where fund_id = v_fund_id and as_of_date > p_as_of_date;
    if v_next is not null then
        perform public.refresh_session_flag(v_fund_id, v_next);
    end if;
    return v_count;
end;
$$;

revoke all on function public.ingest_fund_holdings(text, date, text, text, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_fund_holdings(text, date, text, text, timestamptz, jsonb) to service_role;
revoke all on function public.is_stale_snapshot(smallint, date) from public, anon, authenticated;
revoke all on function public.refresh_session_flag(smallint, date) from public, anon, authenticated;
revoke all on function public.refresh_daily_totals(smallint, date) from public, anon, authenticated;

-- 5. Weight methodology ---------------------------------------------------------------
-- Standard weight = derived weight (units x price / fund total), available and computed
-- the same way on every date. Published weights (2024-03-27 on, rounded to 2 dp,
-- sometimes 1 dp, missing on some lines) are kept separately, with the difference.
-- Only real trading-day snapshots are included (is_session); raw rows stay in fund_holdings.
drop view public.fund_holdings_detail;
create view public.fund_holdings_detail with (security_invoker = true) as
select h.*,
       f.ticker as fund_ticker,
       s.security_key, s.isin, s.cusip, s.sedol, s.asset_class, s.security_type,
       a.ticker, a.name, a.sector, a.exchange, a.country, a.currency,
       public.holding_market_value_derived(s.asset_class, h.units_held, h.price) as market_value_derived,
       100 * public.holding_market_value_derived(s.asset_class, h.units_held, h.price)
           / nullif(t.market_value_derived, 0) as weight_pct_derived,
       h.weight_pct as weight_pct_published,
       h.weight_pct - 100 * public.holding_market_value_derived(s.asset_class, h.units_held, h.price)
           / nullif(t.market_value_derived, 0) as weight_diff_pp,
       100 * public.holding_market_value_derived(s.asset_class, h.units_held, h.price)
           / nullif(t.market_value_derived, 0) as weight_pct_best
from public.fund_holdings h
join public.fund_holding_dates d using (fund_id, as_of_date)
join public.funds f using (fund_id)
join public.securities s using (security_id)
join public.security_attributes a using (attribute_id)
join public.fund_daily_totals t using (fund_id, as_of_date)
where d.is_session;

-- Trading calendar for analysis (fresh IVV snapshots only).
create view public.fund_session_dates with (security_invoker = true) as
select fund_id, as_of_date from public.fund_holding_dates where is_session;

-- 6. Splits vs spin-offs --------------------------------------------------------------
-- Yahoo books spin-offs as fractional "splits". Evidence: on a genuine split IVV's
-- share count of the security changes by the split ratio; on a spin-off it does not
-- (the fund receives a new security instead). Classified from IVV units on the last
-- holding date before and the first on/after the ex-date (log distance < 0.05).
alter table public.corporate_actions
    add column split_class      text check (split_class in ('split', 'spinoff', 'unverified')),
    add column ivv_units_ratio  double precision;

create or replace function public.classify_splits() returns integer
language sql set search_path = '' as $$
    with ev as (
        select c.series_id, c.ex_date, c.value,
               (select h.units_held from public.fund_holdings h
                where h.security_id = m.security_id and h.as_of_date < c.ex_date
                order by h.as_of_date desc limit 1) as ub,
               (select h.units_held from public.fund_holdings h
                where h.security_id = m.security_id and h.as_of_date >= c.ex_date
                order by h.as_of_date limit 1) as ua
        from public.corporate_actions c
        join public.security_price_map m on m.series_id = c.series_id and m.status = 'verified'
        where c.action_type = 'split'
    ), best as (
        select distinct on (series_id, ex_date) series_id, ex_date, value, (ua / ub)::float8 as r
        from ev where ub > 0 and ua > 0
        order by series_id, ex_date, abs(ln((ua / ub)::float8) - ln(value))
    ), cls as (
        select c.series_id, c.ex_date, b.r,
               case when b.r is null then 'unverified'
                    when abs(ln(b.r) - ln(c.value)) < 0.05 and abs(ln(b.r) - ln(c.value)) < abs(ln(b.r)) then 'split'
                    when abs(ln(b.r)) < 0.05 and abs(ln(b.r)) < abs(ln(b.r) - ln(c.value)) then 'spinoff'
                    else 'unverified' end as k
        from public.corporate_actions c
        left join best b using (series_id, ex_date)
        where c.action_type = 'split'
    ), upd as (
        update public.corporate_actions c set split_class = cls.k, ivv_units_ratio = cls.r
        from cls
        where c.series_id = cls.series_id and c.ex_date = cls.ex_date and c.action_type = 'split'
          and (c.split_class, c.ivv_units_ratio) is distinct from (cls.k, cls.r)
        returning 1
    )
    select count(*)::integer from upd
$$;
revoke all on function public.classify_splits() from public, anon, authenticated;
grant execute on function public.classify_splits() to service_role;

drop view public.security_daily_prices;
create view public.security_daily_prices with (security_invoker = true) as
select m.security_id, s.security_key, ps.symbol, p.trade_date,
       p.open, p.high, p.low, p.close, p.adj_close, p.volume,
       coalesce(dv.value, 0) as dividends,
       coalesce(case when sp.split_class = 'split' then sp.value end, 0)      as stock_splits,
       coalesce(case when sp.split_class = 'spinoff' then sp.value end, 0)    as spinoff_adjustment,
       coalesce(case when sp.split_class = 'unverified' or sp.split_class is null then sp.value end, 0) as split_unverified
from public.security_price_map m
join public.securities s using (security_id)
join public.price_series ps using (series_id)
join public.daily_prices p using (series_id)
left join public.corporate_actions dv
       on dv.series_id = p.series_id and dv.ex_date = p.trade_date and dv.action_type = 'dividend'
left join public.corporate_actions sp
       on sp.series_id = p.series_id and sp.ex_date = p.trade_date and sp.action_type = 'split'
where m.status = 'verified';

-- 7. Yahoo symbol map: why a security failed, and how a symbol was found -------------
alter table public.security_price_map
    add column reason       text check (reason in ('no_data', 'stub_only', 'too_short', 'price_mismatch')),
    add column match_method text check (match_method in ('own_ticker', 'successor_name', 'successor_issuer'));

-- 8. Full price refresh: drop rows inside the refreshed range that the vendor no longer has
create or replace function public.ingest_price_series(
    p_source   text,
    p_symbol   text,
    p_currency text,
    p_exchange text,
    p_full     boolean,
    p_prices   jsonb,
    p_actions  jsonb
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_source smallint;
    v_series integer;
begin
    select source_id into strict v_source from public.data_sources where code = p_source;

    insert into public.price_series (source_id, symbol, currency, exchange)
    values (v_source, p_symbol, p_currency, p_exchange)
    on conflict (source_id, symbol) do update
        set currency = coalesce(excluded.currency, public.price_series.currency),
            exchange = coalesce(excluded.exchange, public.price_series.exchange)
    returning series_id into v_series;

    drop table if exists pg_temp._px;
    create temp table _px on commit drop as
    select * from jsonb_to_recordset(p_prices) as r(d date, o float8, h float8, l float8, c float8, a float8, v bigint);

    if p_full then
        delete from public.daily_prices p
        where p.series_id = v_series
          and p.trade_date between (select min(d) from _px) and (select max(d) from _px)
          and not exists (select 1 from _px where _px.d = p.trade_date);
    end if;

    insert into public.daily_prices as p (series_id, trade_date, open, high, low, close, adj_close, volume)
    select v_series, d, o, h, l, c, a, v from _px
    on conflict (series_id, trade_date) do update
        set open = excluded.open, high = excluded.high, low = excluded.low,
            close = excluded.close, adj_close = excluded.adj_close, volume = excluded.volume
        where (p.open, p.high, p.low, p.close, p.volume)
              is distinct from (excluded.open, excluded.high, excluded.low, excluded.close, excluded.volume)
           or (p.adj_close is null) <> (excluded.adj_close is null)
           or abs(p.adj_close - excluded.adj_close) > 1e-5 * abs(p.adj_close);

    if p_full then
        delete from public.corporate_actions c
        where c.series_id = v_series
          and not exists (select 1 from jsonb_to_recordset(p_actions) as r(d date, t text)
                          where r.d = c.ex_date and r.t = c.action_type);
    end if;
    insert into public.corporate_actions as c (series_id, ex_date, action_type, value)
    select v_series, r.d, r.t, r.v
    from jsonb_to_recordset(p_actions) as r(d date, t text, v float8)
    on conflict (series_id, ex_date, action_type) do update set value = excluded.value
        where abs(c.value - excluded.value) > 1e-5 * c.value;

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

-- 9. Coverage of Yahoo prices by IVV weight, per session date ------------------------
create view public.yahoo_coverage_by_date with (security_invoker = true) as
select h.as_of_date,
       100 * sum(case when m.status = 'verified' then public.holding_market_value_derived(s.asset_class, h.units_held, h.price) end)
           / nullif(sum(public.holding_market_value_derived(s.asset_class, h.units_held, h.price)), 0) as covered_weight_pct,
       count(*) filter (where m.status = 'verified') as covered_securities,
       count(*) as equity_securities
from public.fund_holdings h
join public.fund_holding_dates d using (fund_id, as_of_date)
join public.securities s using (security_id)
left join public.security_price_map m
       on m.security_id = h.security_id
      and m.source_id = (select source_id from public.data_sources where code = 'yahoo')
where d.is_session and s.asset_class = 'Equity'
group by 1;
