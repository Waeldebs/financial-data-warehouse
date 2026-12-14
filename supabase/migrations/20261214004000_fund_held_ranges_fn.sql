-- Contiguous holding periods per security, in fund sessions (gaps-and-islands): a security
-- that left the index and came back (e.g. PCG) gets two ranges, so "held on that day" checks
-- don't treat the gap as held. Used by the news loaders.
create or replace function public.fund_held_ranges(p_fund text)
returns table (security_id integer, from_date date, to_date date)
language sql stable security definer set search_path = '' as $$
    with s as (
        select d.as_of_date, row_number() over (order by d.as_of_date) as n
        from public.fund_holding_dates d
        where d.fund_id = (select fund_id from public.funds where ticker = p_fund) and d.is_session),
    h as (
        select distinct fh.security_id, s.as_of_date, s.n
        from public.fund_holdings fh
        join s on s.as_of_date = fh.as_of_date
        where fh.fund_id = (select fund_id from public.funds where ticker = p_fund))
    select security_id, min(as_of_date), max(as_of_date)
    from (select security_id, as_of_date, n - row_number() over (partition by security_id order by n) as grp from h) x
    group by security_id, grp
$$;
revoke all on function public.fund_held_ranges(text) from public, anon, authenticated;
grant execute on function public.fund_held_ranges(text) to service_role;

-- Index-friendly session lookup: one ordered probe of fund_holding_dates' primary key
-- (was a min() over a join, too slow to call per row in views).
create or replace function public.session_for_ts(ts timestamptz)
returns date language sql stable set search_path = '' as $$
    select d.as_of_date
    from public.fund_holding_dates d
    where d.fund_id = (select fund_id from public.funds where ticker = 'IVV')
      and d.is_session
      and d.as_of_date >= case
            when (ts at time zone 'America/New_York')::time >= time '16:00'
                then (ts at time zone 'America/New_York')::date + 1
            else (ts at time zone 'America/New_York')::date end
    order by d.as_of_date
    limit 1
$$;
