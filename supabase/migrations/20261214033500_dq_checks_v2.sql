-- Data-quality checks v2: equity-only calendar (futures/index series excluded),
-- partitioned heavy checks ('name@k/n'), IVV-vs-Yahoo return gaps, impossible OHLC
-- as a failure, negative unit lines separated from invalid prices.
-- Equity trading calendar: days on which at least 100 verified stock listings traded
-- (futures and index series trade on other days and are excluded).
create or replace view public.equity_trading_calendar with (security_invoker = true) as
select p.trade_date
from public.daily_prices p
where p.trade_date >= date '2019-01-02'
  and p.series_id in (select series_id from public.security_price_map where status = 'verified')
group by p.trade_date
having count(*) >= 100;

create or replace function public.dq_run(p_group text default 'all', p_check text default null)
returns table (grp text, check_name text, status text, observed numeric, expected text, detail text)
language plpgsql stable set search_path = '' as $$
#variable_conflict use_column
declare
    v_yahoo smallint := (select source_id from public.data_sources where code = 'yahoo');
    v_last  date := (select max(as_of_date) from public.fund_holding_dates where is_session);
    v_name  text := split_part(coalesce(p_check, ''), '@', 1);
    v_k     integer := coalesce(nullif(split_part(split_part(coalesce(p_check, ''), '@', 2), '/', 1), '')::integer, 0);
    v_n     integer := coalesce(nullif(split_part(split_part(coalesce(p_check, ''), '@', 2), '/', 2), '')::integer, 1);
    n numeric;
begin
    -- p_check may carry a partition, 'name@k/n': heavy checks then scan only rows whose
    -- series_id (or security_id) mod n = k, so each API call stays under the timeout.
    if p_check is null then v_name := null; end if;

    if p_group in ('all', 'holdings') then
        if v_name is null or v_name = 'ledger_row_count_matches_facts' then
            select count(*) into n from (
                select d.as_of_date from public.fund_holding_dates d
                left join public.fund_holdings h using (fund_id, as_of_date)
                group by d.fund_id, d.as_of_date, d.row_count having count(h.security_id) <> d.row_count) x;
            return query select 'holdings', 'ledger_row_count_matches_facts', case when n = 0 then 'pass' else 'fail' end, n, '0', 'dates whose ledger row_count differs from fund_holdings';
        end if;

        if v_name is null or v_name = 'daily_totals_exist_for_loaded_dates' then
            select count(*) into n from public.fund_holding_dates d
            where (d.status = 'loaded') <> exists (select 1 from public.fund_daily_totals t
                                                   where t.fund_id = d.fund_id and t.as_of_date = d.as_of_date);
            return query select 'holdings', 'daily_totals_exist_for_loaded_dates', case when n = 0 then 'pass' else 'fail' end, n, '0', 'loaded dates without totals, or totals for non-loaded dates';
        end if;

        if v_name is null or v_name = 'daily_totals_match_facts' then
            select count(*) into n from (
                select h.fund_id, h.as_of_date,
                       coalesce(sum(public.holding_market_value_derived(s.asset_class, h.units_held, h.price)), 0) v
                from public.fund_holdings h join public.securities s using (security_id)
                where h.as_of_date >= date '2019-01-01' + 3300 * v_k / v_n   -- contiguous date slices (index range scan)
                  and (v_k = v_n - 1 or h.as_of_date < date '2019-01-01' + 3300 * (v_k + 1) / v_n)
                group by 1, 2) x
            join public.fund_daily_totals t using (fund_id, as_of_date)
            where t.market_value_derived <> x.v;
            return query select 'holdings', 'daily_totals_match_facts', case when n = 0 then 'pass' else 'fail' end, n, '0', 'dates whose stored derived total differs from the facts';
        end if;

        if v_name is null or v_name = 'session_flags_current' then
            select count(*) into n from public.fund_holding_dates d
            where (d.as_of_date - date '2019-01-01') % v_n = v_k
              and d.is_session <> (d.status = 'loaded' and not public.is_stale_snapshot(d.fund_id, d.as_of_date));
            return query select 'holdings', 'session_flags_current', case when n = 0 then 'pass' else 'fail' end, n, '0', 'dates whose is_session flag disagrees with the stale-snapshot rule';
        end if;

        if v_name is null or v_name = 'stale_snapshots' then
            select count(*) into n from public.fund_holding_dates d where d.status = 'loaded' and not d.is_session;
            return query select 'holdings', 'stale_snapshots', case when n = 9 then 'pass' else 'warn' end, n, '9', 'loaded dates excluded as stale holiday copies';
        end if;

        if v_name is null or v_name = 'market_sessions_missing_at_source' then
            select count(*) into n from public.equity_trading_calendar c
            where c.trade_date <= v_last
              and not exists (select 1 from public.fund_holding_dates d where d.as_of_date = c.trade_date and d.is_session);
            return query select 'holdings', 'market_sessions_missing_at_source', case when n = 10 then 'pass' else 'warn' end, n, '10', 'equity trading days with no IVV file (10 known source gaps)';
        end if;

        if v_name is null or v_name = 'sessions_not_market_days' then
            select count(*) into n from public.fund_holding_dates d
            where d.is_session and not exists (select 1 from public.equity_trading_calendar c where c.trade_date = d.as_of_date);
            return query select 'holdings', 'sessions_not_market_days', case when n = 0 then 'pass' else 'fail' end, n, '0', 'IVV sessions that are not equity trading days';
        end if;

        if v_name is null or v_name = 'attribute_ranges_exact' then
            select count(*) into n from public.security_attributes a
            left join lateral (select min(h.as_of_date) f, max(h.as_of_date) l from public.fund_holdings h
                               where h.security_id = a.security_id and h.attribute_id = a.attribute_id) x on true
            where x.f is null or (a.first_seen, a.last_seen) <> (x.f, x.l);
            return query select 'holdings', 'attribute_ranges_exact', case when n = 0 then 'pass' else 'fail' end, n, '0', 'attribute versions whose first/last seen differ from the facts, or unused';
        end if;

        if v_name is null or v_name = 'row_count_jumps' then
            select count(*) into n from (
                select d.as_of_date, d.row_count, lag(d.row_count) over (order by d.as_of_date) prev
                from public.fund_holding_dates d where d.is_session) x
            where prev is not null and abs(row_count - prev) > 0.03 * prev;
            return query select 'holdings', 'row_count_jumps', case when n = 0 then 'pass' else 'warn' end, n, '0', 'sessions whose line count moved > 3% vs the previous session';
        end if;

        if v_name is null or v_name = 'equity_price_valid' then
            select count(*) into n from public.fund_holdings h join public.securities s using (security_id)
            where s.asset_class = 'Equity' and (h.units_held is null or h.price is null or h.price < 0);
            return query select 'holdings', 'equity_price_valid', case when n = 0 then 'pass' else 'fail' end, n, '0', 'equity lines with null units, or null/negative price';
        end if;

        if v_name is null or v_name = 'negative_unit_lines' then
            select count(*) into n from public.fund_holdings h join public.securities s using (security_id)
            where s.asset_class = 'Equity' and h.units_held < 0;
            return query select 'holdings', 'negative_unit_lines', case when n <= 10 then 'pass' else 'warn' end, n, '<= 10', 'equity lines with negative units (small residual trades on exit days, as reported by iShares)';
        end if;

        if v_name is null or v_name = 'ivv_vs_yahoo_return_gaps' then
            -- IVV's day-over-day price change vs Yahoo's, both on consistent bases (no split
            -- within 3 days): a gap > 15% flags a bad price in one of the two sources.
            select count(*) into n from (
                select h.security_id, h.as_of_date,
                       ln(h.price / lag(h.price) over w) as r_ivv,
                       ln(p.close / lag(p.close) over w) as r_yahoo, m.series_id,
                       lag(h.as_of_date) over w as prev_date
                from public.fund_holdings h
                join public.fund_holding_dates d using (fund_id, as_of_date)
                join public.security_price_map m on m.security_id = h.security_id and m.status = 'verified'
                join public.daily_prices p on p.series_id = m.series_id and p.trade_date = h.as_of_date
                where d.is_session and h.price > 0 and h.security_id % v_n = v_k
                window w as (partition by h.security_id order by h.as_of_date)) x
            where abs(r_ivv - r_yahoo) > 0.15
              and not exists (select 1 from public.holding_price_flags f   -- known bad source prices (and the day after)
                              where f.security_id = x.security_id
                                and f.as_of_date in (x.as_of_date, x.prev_date))
              and not exists (select 1 from public.corporate_actions c
                              where c.series_id = x.series_id and c.action_type = 'split'
                                and c.ex_date between x.as_of_date - 3 and x.as_of_date + 3);
            return query select 'holdings', 'ivv_vs_yahoo_return_gaps', case when n = 0 then 'pass' else 'warn' end, n, '0', 'days where IVV''s and Yahoo''s daily price change differ by > 15%, excluding known bad prices in holding_price_flags';
        end if;

        if v_name is null or v_name = 'published_weights_sum_100' then
            select count(*) into n from public.fund_holding_dates d
            where d.status = 'loaded' and d.weight_sum is not null and abs(d.weight_sum - 100) > 0.5;
            return query select 'holdings', 'published_weights_sum_100', case when n = 0 then 'pass' else 'warn' end, n, '0', 'dates whose published weights sum is more than 0.5 pp from 100';
        end if;
    end if;

    if p_group in ('all', 'prices') then
        if v_name is null or v_name = 'series_ledger_matches_rows' then
            select count(*) into n from public.price_series ps
            join lateral (select count(*) c, min(trade_date) f, max(trade_date) l from public.daily_prices p
                          where p.series_id = ps.series_id) x on true
            where (ps.row_count, ps.first_date, ps.last_date) is distinct from (x.c::integer, x.f, x.l);
            return query select 'prices', 'series_ledger_matches_rows', case when n = 0 then 'pass' else 'fail' end, n, '0', 'price_series whose row_count/first/last differ from daily_prices';
        end if;

        if v_name is null or v_name = 'series_session_gaps' then
            select count(*) into n from public.price_series ps
            join public.equity_trading_calendar c on c.trade_date between ps.first_date and ps.last_date
            where ps.series_id in (select series_id from public.security_price_map where status = 'verified')
              and ps.series_id % v_n = v_k
              and not exists (select 1 from public.daily_prices p where p.series_id = ps.series_id and p.trade_date = c.trade_date);
            return query select 'prices', 'series_session_gaps', case when n = 0 then 'pass' else 'fail' end, n, '0', 'equity trading days missing inside a stock listing''s date range';
        end if;

        if v_name is null or v_name = 'weekend_bars' then
            select count(*) into n from public.daily_prices where extract(isodow from trade_date) > 5;
            return query select 'prices', 'weekend_bars', case when n = 0 then 'pass' else 'fail' end, n, '0', 'bars dated Saturday/Sunday';
        end if;

        if v_name is null or v_name = 'null_values' then
            select count(*) into n from public.daily_prices p
            where p.series_id in (select series_id from public.security_price_map where status = 'verified')
              and (p.open is null or p.high is null or p.low is null or p.close is null or p.adj_close is null or p.volume is null);
            return query select 'prices', 'null_values', case when n = 0 then 'pass' else 'fail' end, n, '0', 'stock bars with a null field';
        end if;

        if v_name is null or v_name = 'ohlc_impossible' then
            select count(*) into n from public.daily_prices
            where low > least(open, close) + 1e-6 or high < greatest(open, close) - 1e-6 or low <= 0 or high < low;
            return query select 'prices', 'ohlc_impossible', case when n = 0 then 'pass' else 'fail' end, n, '0', 'bars where high/low do not bracket open/close (repaired by the loader; originals in price_corrections)';
        end if;

        if v_name is null or v_name = 'flat_zero_volume_bars' then
            select count(*) into n from public.daily_prices p
            where p.series_id in (select series_id from public.security_price_map where status = 'verified')
              and p.volume = 0 and p.open = p.high and p.high = p.low and p.low = p.close;
            return query select 'prices', 'flat_zero_volume_bars', case when n = 0 then 'pass' else 'warn' end, n, '0', 'flat zero-volume stock bars (pre-listing filler, issue #5)';
        end if;

        if v_name is null or v_name = 'adj_factor_moves_off_dividend' then
            select count(*) into n from (
                select p.series_id, p.trade_date,
                       (p.adj_close / p.close) / lag(p.adj_close / p.close) over w - 1 as step
                from public.daily_prices p
                where p.series_id % v_n = v_k
                  and p.series_id in (select series_id from public.security_price_map where status = 'verified')
                window w as (partition by series_id order by trade_date)) x
            where abs(step) > 1e-4
              and not exists (select 1 from public.corporate_actions c
                              where c.series_id = x.series_id and c.action_type = 'dividend'
                                and c.ex_date between x.trade_date - 5 and x.trade_date + 5);
            return query select 'prices', 'adj_factor_moves_off_dividend', case when n = 0 then 'pass' else 'fail' end, n, '0', 'adj_close/close changes not near a dividend ex-date';
        end if;

        if v_name is null or v_name = 'extreme_daily_moves' then
            select count(*) into n from (
                select p.series_id, p.trade_date, p.close / lag(p.close) over w - 1 as r
                from public.daily_prices p
                where p.series_id % v_n = v_k
                  and p.series_id in (select series_id from public.security_price_map where status = 'verified')
                window w as (partition by series_id order by trade_date)) x
            where abs(r) > 0.4
              and not exists (select 1 from public.corporate_actions c
                              where c.series_id = x.series_id and c.action_type = 'split' and c.ex_date = x.trade_date);
            return query select 'prices', 'extreme_daily_moves', case when n <= 60 then 'pass' else 'warn' end, n, '<= 60', 'stock closes moving > 40% in a day without a split (49 reviewed 2026-12-14: all real, high-volume events; bad vendor prices are caught by ivv_vs_yahoo_return_gaps)';
        end if;

        if v_name is null or v_name = 'listings_behind_latest_session' then
            select count(*) into n from public.price_series ps
            where exists (select 1 from public.security_price_map m where m.series_id = ps.series_id and m.status = 'verified')
              and ps.last_date < v_last;
            return query select 'prices', 'listings_behind_latest_session', case when n = 0 then 'pass' else 'warn' end, n, '0', 'verified listings whose last bar is before the latest IVV session';
        end if;

        if v_name is null or v_name = 'verified_match_quality' then
            select count(*) into n from public.security_price_map m
            where m.status = 'verified' and (m.match_pct < 90 or m.series_id is null);
            return query select 'prices', 'verified_match_quality', case when n = 0 then 'pass' else 'fail' end, n, '0', 'verified securities below 90% IVV price match or without a listing';
        end if;

        if v_name is null or v_name = 'equities_without_map_row' then
            select count(*) into n from public.securities s
            where s.asset_class = 'Equity'
              and exists (select 1 from public.security_attributes a where a.security_id = s.security_id and a.ticker is not null)
              and not exists (select 1 from public.security_price_map m where m.security_id = s.security_id and m.source_id = v_yahoo);
            return query select 'prices', 'equities_without_map_row', case when n = 0 then 'pass' else 'fail' end, n, '0', 'equities with a ticker that were never checked against Yahoo';
        end if;

        if v_name is null or v_name = 'splits_unclassified' then
            select count(*) into n from public.corporate_actions c where c.action_type = 'split' and c.split_class is null;
            return query select 'prices', 'splits_unclassified', case when n = 0 then 'pass' else 'fail' end, n, '0', 'Yahoo split events without split_class (run classify_splits)';
        end if;

        if v_name is null or v_name = 'yahoo_vs_ivv_discrepancy_days' then
            select coalesce(sum(m.discrepancy_days), 0) into n from public.security_price_map m where m.status = 'verified';
            return query select 'prices', 'yahoo_vs_ivv_discrepancy_days', case when n <= 100 then 'pass' else 'warn' end, n, '<= 100', 'verified security-days where Yahoo and IVV prices differ by > 1%';
        end if;

        if v_name is null or v_name = 'min_daily_weight_coverage_pct' then
            select round(min(x.pct), 2) into n from (
                select 100 * sum(h.units_held * h.price) filter (where m.status = 'verified')
                           / nullif(sum(h.units_held * h.price), 0) as pct
                from public.fund_holdings h
                join public.fund_holding_dates d using (fund_id, as_of_date)
                join public.securities s using (security_id)
                left join public.security_price_map m on m.security_id = h.security_id and m.source_id = v_yahoo
                where d.is_session and s.asset_class = 'Equity'
                  and (h.as_of_date - date '2019-01-01') % v_n = v_k
                group by h.as_of_date) x;
            return query select 'prices', 'min_daily_weight_coverage_pct', case when n >= 90 then 'pass' else 'warn' end, n, '>= 90', 'lowest share of IVV equity value with verified Yahoo prices on any session';
        end if;
    end if;

    if p_group in ('all', 'security') then
        if v_name is null or v_name = 'tables_without_rls' then
            select count(*) into n from pg_catalog.pg_class c join pg_catalog.pg_namespace ns on ns.oid = c.relnamespace
            where ns.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
            return query select 'security', 'tables_without_rls', case when n = 0 then 'pass' else 'fail' end, n, '0', 'public tables with row level security off';
        end if;

        if v_name is null or v_name = 'functions_callable_by_anon' then
            select count(*) into n from pg_catalog.pg_proc p join pg_catalog.pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and pg_catalog.has_function_privilege('anon', p.oid, 'execute');
            return query select 'security', 'functions_callable_by_anon', case when n = 0 then 'pass' else 'fail' end, n, '0', 'public functions anon can execute';
        end if;
    end if;
end;
$$;

create or replace function public.dq_check_names()
returns table (grp text, check_name text)
language sql immutable set search_path = '' as $$
    select * from (values ('holdings', 'ledger_row_count_matches_facts'), ('holdings', 'daily_totals_exist_for_loaded_dates'), ('holdings', 'daily_totals_match_facts'), ('holdings', 'session_flags_current'), ('holdings', 'stale_snapshots'), ('holdings', 'market_sessions_missing_at_source'), ('holdings', 'sessions_not_market_days'), ('holdings', 'attribute_ranges_exact'), ('holdings', 'row_count_jumps'), ('holdings', 'equity_price_valid'), ('holdings', 'negative_unit_lines'), ('holdings', 'ivv_vs_yahoo_return_gaps'), ('holdings', 'published_weights_sum_100'), ('prices', 'series_ledger_matches_rows'), ('prices', 'series_session_gaps'), ('prices', 'weekend_bars'), ('prices', 'null_values'), ('prices', 'ohlc_impossible'), ('prices', 'flat_zero_volume_bars'), ('prices', 'adj_factor_moves_off_dividend'), ('prices', 'extreme_daily_moves'), ('prices', 'listings_behind_latest_session'), ('prices', 'verified_match_quality'), ('prices', 'equities_without_map_row'), ('prices', 'splits_unclassified'), ('prices', 'yahoo_vs_ivv_discrepancy_days'), ('prices', 'min_daily_weight_coverage_pct'), ('security', 'tables_without_rls'), ('security', 'functions_callable_by_anon')) v(grp, check_name)
$$;

revoke all on function public.dq_run(text, text) from public, anon, authenticated;
revoke all on function public.dq_check_names() from public, anon, authenticated;
grant execute on function public.dq_run(text, text) to service_role;
grant execute on function public.dq_check_names() to service_role;
