-- Yahoo's adjusted close jitters by ~1e-6 (relative) between identical requests.
-- Treat differences below 1e-5 as unchanged so re-runs do not rewrite (and bloat)
-- the table. Real re-basing after a dividend or split is >= ~1e-4. Full refreshes
-- now delete only corporate actions that disappeared instead of all of them.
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
        where (p.open, p.high, p.low, p.close, p.volume)
              is distinct from (excluded.open, excluded.high, excluded.low, excluded.close, excluded.volume)
           or (p.adj_close is null) <> (excluded.adj_close is null)
           or abs(p.adj_close - excluded.adj_close) > 1e-5 * abs(p.adj_close);
    get diagnostics v_count = row_count;

    if p_full then  -- drop actions the vendor no longer reports; keep unchanged ones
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
