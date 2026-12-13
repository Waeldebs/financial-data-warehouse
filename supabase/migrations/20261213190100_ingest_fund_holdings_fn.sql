-- Atomic, idempotent load of one fund's holdings for one date.
-- Called by scripts/ishares_load.py through PostgREST (/rest/v1/rpc/ingest_fund_holdings).
-- Re-running the same date replaces that date's holdings with identical rows, so
-- retries and re-ingestion never create duplicates.
create or replace function public.ingest_fund_holdings(
    p_fund_ticker text,
    p_as_of_date  date,
    p_source_url  text,
    p_raw_sha256  text,
    p_fetched_at  timestamptz,
    p_rows        jsonb            -- array of parsed holding rows ([] for no-data dates)
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_fund_id smallint;
    v_count   integer;
begin
    select fund_id into strict v_fund_id from public.funds where ticker = p_fund_ticker;

    drop table if exists pg_temp._in;  -- allow several calls in one transaction
    create temp table _in on commit drop as
    select r.*,
           md5(concat_ws('|', r.ticker, r.name, r.sector, r.exchange, r.country, r.currency)) as attr_hash
    from jsonb_to_recordset(p_rows) as r(
        position smallint, security_key text, ticker text, name text, sector text,
        asset_class text, security_type text, exchange text, country text, currency text,
        isin text, cusip text, sedol text, units_held numeric, price numeric,
        market_value numeric, notional_value numeric, weight_pct numeric,
        notional_weight_pct numeric, fx_rate numeric, accrual_date date);

    -- securities: insert new, fill identifiers / type that appear later
    insert into public.securities (security_key, isin, cusip, sedol, asset_class, security_type)
    select distinct on (security_key) security_key, isin, cusip, sedol, asset_class, security_type
    from _in order by security_key, position
    on conflict (security_key) do update set
        isin          = coalesce(public.securities.isin, excluded.isin),
        cusip         = coalesce(public.securities.cusip, excluded.cusip),
        sedol         = coalesce(public.securities.sedol, excluded.sedol),
        asset_class   = coalesce(public.securities.asset_class, excluded.asset_class),
        security_type = coalesce(public.securities.security_type, excluded.security_type);

    -- attribute versions: order-independent first/last seen, so backfills are safe
    insert into public.security_attributes
        (security_id, ticker, name, sector, exchange, country, currency, attr_hash, first_seen, last_seen)
    select distinct on (s.security_id, i.attr_hash)
           s.security_id, i.ticker, i.name, i.sector, i.exchange, i.country, i.currency,
           i.attr_hash, p_as_of_date, p_as_of_date
    from _in i join public.securities s using (security_key)
    order by s.security_id, i.attr_hash, i.position
    on conflict (security_id, attr_hash) do update set
        first_seen = least(public.security_attributes.first_seen, excluded.first_seen),
        last_seen  = greatest(public.security_attributes.last_seen, excluded.last_seen);

    -- ledger row (replaces any previous load of this date; cascades old holdings)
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
    return v_count;
end;
$$;

revoke all on function public.ingest_fund_holdings(text, date, text, text, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_fund_holdings(text, date, text, text, timestamptz, jsonb) to service_role;
