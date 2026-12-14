-- Diff-based holdings reload (issue #8): rewrite only changed rows.
-- 1. Holdings reload writes only what changed ------------------------------------
create or replace function public.refresh_daily_totals(p_fund_id smallint, p_date date)
returns void language sql set search_path = '' as $$
    insert into public.fund_daily_totals as t (fund_id, as_of_date, market_value_derived, market_value_published)
    select h.fund_id, h.as_of_date,
           coalesce(sum(public.holding_market_value_derived(s.asset_class, h.units_held, h.price)), 0),
           sum(h.market_value)
    from public.fund_holdings h join public.securities s using (security_id)
    where h.fund_id = p_fund_id and h.as_of_date = p_date
    group by 1, 2
    on conflict (fund_id, as_of_date) do update
        set market_value_derived = excluded.market_value_derived,
            market_value_published = excluded.market_value_published
        where (t.market_value_derived, t.market_value_published)
              is distinct from (excluded.market_value_derived, excluded.market_value_published);
    delete from public.fund_daily_totals t
    where t.fund_id = p_fund_id and t.as_of_date = p_date
      and not exists (select 1 from public.fund_holdings h where h.fund_id = p_fund_id and h.as_of_date = p_date);
$$;
revoke all on function public.refresh_daily_totals(smallint, date) from public, anon, authenticated;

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

    if exists (select 1 from _in group by security_key having count(*) > 1) then
        raise exception 'duplicate security_key in payload for %', p_as_of_date;
    end if;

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

    select coalesce(array_agg(distinct attribute_id), '{}') into v_old_attr
    from public.fund_holdings where fund_id = v_fund_id and as_of_date = p_as_of_date;

    -- ledger: upsert, rewritten only when the source file or its summary changed
    insert into public.fund_holding_dates as d
        (fund_id, as_of_date, status, row_count, weight_sum, source_url, raw_sha256, fetched_at)
    select v_fund_id, p_as_of_date,
           case when count(*) > 0 then 'loaded' else 'no_data' end,
           count(*), sum(weight_pct), p_source_url, p_raw_sha256, p_fetched_at
    from _in
    on conflict (fund_id, as_of_date) do update
        set status = excluded.status, row_count = excluded.row_count, weight_sum = excluded.weight_sum,
            source_url = excluded.source_url, raw_sha256 = excluded.raw_sha256,
            fetched_at = excluded.fetched_at, loaded_at = now()
        where (d.status, d.row_count, d.weight_sum, d.source_url, d.raw_sha256)
              is distinct from
              (excluded.status, excluded.row_count, excluded.weight_sum, excluded.source_url, excluded.raw_sha256);

    -- facts: delete lines that disappeared, upsert the rest only when a value changed
    drop table if exists pg_temp._new;
    create temp table _new on commit drop as
    select v_fund_id as fund_id, p_as_of_date as as_of_date, s.security_id, a.attribute_id, i.position,
           i.units_held, i.price, i.market_value, i.notional_value, i.weight_pct,
           i.notional_weight_pct, i.fx_rate, i.accrual_date
    from _in i
    join public.securities s using (security_key)
    join public.security_attributes a on a.security_id = s.security_id and a.attr_hash = i.attr_hash;

    delete from public.fund_holdings h
    where h.fund_id = v_fund_id and h.as_of_date = p_as_of_date
      and not exists (select 1 from _new n where n.security_id = h.security_id);

    insert into public.fund_holdings as h
        (fund_id, as_of_date, security_id, attribute_id, position, units_held, price,
         market_value, notional_value, weight_pct, notional_weight_pct, fx_rate, accrual_date)
    select * from _new
    on conflict (fund_id, as_of_date, security_id) do update
        set attribute_id = excluded.attribute_id, position = excluded.position,
            units_held = excluded.units_held, price = excluded.price,
            market_value = excluded.market_value, notional_value = excluded.notional_value,
            weight_pct = excluded.weight_pct, notional_weight_pct = excluded.notional_weight_pct,
            fx_rate = excluded.fx_rate, accrual_date = excluded.accrual_date
        where (h.attribute_id, h.position, h.units_held, h.price, h.market_value, h.notional_value,
               h.weight_pct, h.notional_weight_pct, h.fx_rate, h.accrual_date)
              is distinct from
              (excluded.attribute_id, excluded.position, excluded.units_held, excluded.price,
               excluded.market_value, excluded.notional_value, excluded.weight_pct,
               excluded.notional_weight_pct, excluded.fx_rate, excluded.accrual_date);

    select count(*) into v_count from public.fund_holdings
    where fund_id = v_fund_id and as_of_date = p_as_of_date;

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

