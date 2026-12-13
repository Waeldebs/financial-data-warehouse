-- Validation queries for the Yahoo daily prices (read-only). Each returns one row per
-- listing; every "bad_*" column should be 0.
-- Trading calendar = every date on which any listing traded. (IVV's own dates are
-- not a calendar: iShares also publishes stale files on some NYSE holidays, e.g.
-- 2019-02-18, 2021-11-25, 2025-01-09, and is missing 10 real sessions.)
with cal as (select distinct trade_date as d from public.daily_prices),
ps as (select * from public.price_series),
gaps as (
    select ps.series_id, count(*) as missing_sessions
    from ps join cal on cal.d between ps.first_date and ps.last_date
    where not exists (select 1 from public.daily_prices p where p.series_id = ps.series_id and p.trade_date = cal.d)
    group by 1
),
-- rows on non-weekdays (should never happen)
extra as (
    select series_id, count(*) as non_session_rows
    from public.daily_prices where extract(isodow from trade_date) > 5
    group by 1
),
ohlc as (
    select series_id,
           count(*) filter (where open is null or high is null or low is null or close is null or adj_close is null or volume is null) as bad_nulls,
           count(*) filter (where low > least(open, close) + 1e-6 or high < greatest(open, close) - 1e-6 or low <= 0) as bad_ohlc,
           count(*) filter (where volume = 0) as zero_volume_days
    from public.daily_prices group by 1
),
-- adj_close / close may only change on a dividend ex-date (or the day after)
adj as (
    select series_id, count(*) as bad_adj_jumps
    from (select p.*, (adj_close / close) / lag(adj_close / close) over w - 1 as step
          from public.daily_prices p window w as (partition by series_id order by trade_date)) x
    where abs(step) > 1e-4
      and not exists (select 1 from public.corporate_actions c
                      where c.series_id = x.series_id and c.action_type = 'dividend'
                        and c.ex_date between x.trade_date - 5 and x.trade_date + 5)
    group by 1
)
select ps.symbol, ps.first_date, ps.last_date, ps.row_count,
       coalesce(g.missing_sessions, 0) as bad_missing_sessions,
       coalesce(e.non_session_rows, 0) as bad_non_session_rows,
       coalesce(o.bad_nulls, 0) as bad_nulls,
       coalesce(o.bad_ohlc, 0) as bad_ohlc,
       coalesce(a.bad_adj_jumps, 0) as bad_adj_jumps,
       coalesce(o.zero_volume_days, 0) as zero_volume_days,
       (select count(*) from public.corporate_actions c where c.series_id = ps.series_id and action_type = 'dividend') as dividends,
       (select string_agg(ex_date || ' x' || value, ', ') from public.corporate_actions c
         where c.series_id = ps.series_id and action_type = 'split') as splits
from ps
left join gaps g using (series_id) left join extra e using (series_id)
left join ohlc o using (series_id) left join adj a using (series_id)
order by ps.symbol;
