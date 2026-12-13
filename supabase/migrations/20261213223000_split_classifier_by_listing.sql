-- Re-audit follow-up.
-- 1. classify_splits(): compare IVV's share count summed over every security mapped to
--    the same Yahoo listing, so a split that came with a new ISIN (GE 2021 1:8, LRCX,
--    SMCI, ANET, AMCR, DD 2026, ...) is still recognised.
create or replace function public.classify_splits() returns integer
language sql set search_path = '' as $$
    with secs as (
        select series_id, security_id from public.security_price_map where status = 'verified'
    ), ev as (
        select c.series_id, c.ex_date, c.value,
               (select max(h.as_of_date) from public.fund_holdings h
                join secs x on x.security_id = h.security_id
                where x.series_id = c.series_id and h.as_of_date < c.ex_date) as d_before,
               (select min(h.as_of_date) from public.fund_holdings h
                join secs x on x.security_id = h.security_id
                where x.series_id = c.series_id and h.as_of_date >= c.ex_date) as d_after
        from public.corporate_actions c
        where c.action_type = 'split'
    ), units as (
        select ev.series_id, ev.ex_date, ev.value,
               (select sum(h.units_held) from public.fund_holdings h
                join secs x on x.security_id = h.security_id
                where x.series_id = ev.series_id and h.as_of_date = ev.d_before) as ub,
               (select sum(h.units_held) from public.fund_holdings h
                join secs x on x.security_id = h.security_id
                where x.series_id = ev.series_id and h.as_of_date = ev.d_after) as ua
        from ev
    ), cls as (
        select series_id, ex_date,
               case when ub > 0 and ua > 0 then (ua / ub)::float8 end as r, value
        from units
    ), k as (
        select series_id, ex_date, r,
               case when r is null then 'unverified'
                    when abs(ln(r) - ln(value)) < 0.05 and abs(ln(r) - ln(value)) < abs(ln(r)) then 'split'
                    when abs(ln(r)) < 0.05 and abs(ln(r)) < abs(ln(r) - ln(value)) then 'spinoff'
                    else 'unverified' end as cls
        from cls
    ), upd as (
        update public.corporate_actions c set split_class = k.cls, ivv_units_ratio = k.r
        from k
        where c.series_id = k.series_id and c.ex_date = k.ex_date and c.action_type = 'split'
          and (c.split_class, c.ivv_units_ratio) is distinct from (k.cls, k.r)
        returning 1
    )
    select count(*)::integer from upd
$$;
revoke all on function public.classify_splits() from public, anon, authenticated;
grant execute on function public.classify_splits() to service_role;

-- 2. Pure helper: not callable by API roles, for consistency.
revoke all on function public.holding_market_value_derived(text, numeric, numeric) from public, anon, authenticated;
grant execute on function public.holding_market_value_derived(text, numeric, numeric) to service_role;

-- 3. Label fix: securities matched on their own ticker were labelled successor_name.
update public.security_price_map m set match_method = 'own_ticker'
where m.match_method = 'successor_name'
  and exists (select 1 from public.security_attributes a
              where a.security_id = m.security_id and a.ticker = m.matched_ticker);

comment on view public.yahoo_coverage_by_date is
  'Share of IVV equity value (units x price, equities only; cash and futures excluded) with verified Yahoo prices, per trading session.';
