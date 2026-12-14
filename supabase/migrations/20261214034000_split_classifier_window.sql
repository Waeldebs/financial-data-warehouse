-- classify_splits v3: IVV sometimes applies a split one session early (COO 2024-02-20 x4,
-- SNDK 2026-11-20 x8: units jump on the session before the ex-date) or late. Compare
-- units on the last two sessions before the ex-date with the first two on/after it and
-- keep the ratio closest to the Yahoo split factor. A real spin-off keeps every ratio
-- near 1, so it is still labelled spinoff.
create or replace function public.classify_splits() returns integer
language sql set search_path = '' as $$
    with secs as (
        select series_id, security_id from public.security_price_map where status = 'verified'
    ), ev as (
        select c.series_id, c.ex_date, c.value from public.corporate_actions c where c.action_type = 'split'
    ), sess as (   -- sessions within 15 days of an ex-date on which the listing was held, with total units
        select x.series_id, h.as_of_date, sum(h.units_held) as u
        from (select distinct series_id, ex_date from ev) e
        join secs x on x.series_id = e.series_id
        cross join lateral (select h.as_of_date, h.units_held from public.fund_holdings h
                            where h.security_id = x.security_id
                              and h.as_of_date between e.ex_date - 15 and e.ex_date + 15) h
        group by 1, 2
    ), b as (
        select ev.series_id, ev.ex_date, s.u
        from ev cross join lateral (select u from sess s where s.series_id = ev.series_id
                                    and s.as_of_date < ev.ex_date order by s.as_of_date desc limit 2) s
    ), a as (
        select ev.series_id, ev.ex_date, s.u
        from ev cross join lateral (select u from sess s where s.series_id = ev.series_id
                                    and s.as_of_date >= ev.ex_date order by s.as_of_date limit 2) s
    ), r as (
        select ev.series_id, ev.ex_date, ev.value,
               (select (a.u / b.u)::float8 from a join b using (series_id, ex_date)
                where a.series_id = ev.series_id and a.ex_date = ev.ex_date and a.u > 0 and b.u > 0
                order by abs(ln((a.u / b.u)::float8) - ln(ev.value::float8)) limit 1) as r
        from ev
    ), k as (
        select series_id, ex_date, r,
               case when r is null then 'unverified'
                    when abs(ln(r) - ln(value)) < 0.05 and abs(ln(r) - ln(value)) < abs(ln(r)) then 'split'
                    when abs(ln(r)) < 0.05 and abs(ln(r)) < abs(ln(r) - ln(value)) then 'spinoff'
                    else 'unverified' end as cls
        from r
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
