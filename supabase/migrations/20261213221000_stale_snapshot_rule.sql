-- Stale-snapshot rule, refined: compare only lines present on both dates, and require
-- that at least 95% of the date's lines are present the day before. (2025-01-09, the
-- Carter national day of mourning, carries one new line but every other price is a
-- copy of 2025-01-08.)
create or replace function public.is_stale_snapshot(p_fund_id smallint, p_date date)
returns boolean language sql stable set search_path = '' as $$
    with prev as (
        select max(as_of_date) d from public.fund_holding_dates
        where fund_id = p_fund_id and status = 'loaded' and as_of_date < p_date),
    cmp as (
        select count(*) as n_all, count(p.security_id) as n_common,
               count(*) filter (where p.security_id is not null and h.price is distinct from p.price) as n_diff
        from public.fund_holdings h
        left join public.fund_holdings p
               on p.fund_id = h.fund_id and p.security_id = h.security_id
              and p.as_of_date = (select d from prev)
        where h.fund_id = p_fund_id and h.as_of_date = p_date)
    select (select d from prev) is not null and n_all > 0
       and n_common >= 0.95 * n_all and n_diff = 0
    from cmp
$$;
revoke all on function public.is_stale_snapshot(smallint, date) from public, anon, authenticated;
