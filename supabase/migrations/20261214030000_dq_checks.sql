-- Data-quality checks and idempotency fingerprints callable through the API.
-- 2. Idempotency helpers -----------------------------------------------------------
-- Order-independent content fingerprint of a warehouse table (row count + sum of row
-- hashes). Identical before and after a re-run means the re-run changed nothing.
create or replace function public.table_fingerprint(p_table text)
returns table (table_name text, row_count bigint, fingerprint numeric)
language plpgsql stable set search_path = '' as $$
begin
    if p_table not in ('fund_holdings', 'fund_holding_dates', 'fund_daily_totals', 'securities',
                       'security_attributes', 'price_series', 'security_price_map',
                       'daily_prices', 'corporate_actions') then
        raise exception 'table % not allowed', p_table;
    end if;
    return query execute format(
        'select %L::text, count(*), coalesce(sum(hashtextextended(t::text, 0)::numeric), 0) from public.%I t',
        p_table, p_table);
end;
$$;

-- Insert/update/delete counters since the statistics were last reset.
create or replace function public.table_write_counters()
returns table (table_name text, n_ins bigint, n_upd bigint, n_del bigint)
language sql stable set search_path = '' as $$
    select relname::text, n_tup_ins, n_tup_upd, n_tup_del
    from pg_catalog.pg_stat_user_tables where schemaname = 'public'
$$;

-- 3. Data-quality checks ----------------------------------------------------------
-- status: pass / warn / fail. Groups: holdings, prices, security.
create or replace function public.dq_run(p_group text default 'all', p_check text default null)
returns table (grp text, check_name text, status text, observed numeric, expected text, detail text)
language plpgsql stable set search_path = '' as $$
declare
    v_yahoo smallint := (select source_id from public.data_sources where code = 'yahoo');
    v_last  date := (select max(as_of_date) from public.fund_holding_dates where is_session);
    n numeric;
begin
    if p_group in ('all', 'holdings') then
        if p_check is null or p_check = 'ledger_row_count_matches_facts' then
            select count(*) into n from (
                select d.as_of_date from public.fund_holding_dates d
                left join public.fund_holdings h using (fund_id, as_of_date)
                group by d.fund_id, d.as_of_date, d.row_count having count(h.security_id) <> d.row_count) x;
            return query select 'holdings', 'ledger_row_count_matches_facts', case when n = 0 then 'pass' else 'fail' end, n, '0', 'dates whose ledger row_count differs from fund_holdings';
        end if;

        if p_check is null or p_check = 'daily_totals_exist_for_loaded_dates' then
            select count(*) into n from public.fund_holding_dates d
            where (d.status = 'loaded') <> exists (select 1 from public.fund_daily_totals t
                                                   where t.fund_id = d.fund_id and t.as_of_date = d.as_of_date);
            return query select 'holdings', 'daily_totals_exist_for_loaded_dates', case when n = 0 then 'pass' else 'fail' end, n, '0', 'loaded dates without totals, or totals for non-loaded dates';
        end if;

        if p_check is null or p_check = 'daily_totals_match_facts' then
            select count(*) into n from (
                select h.fund_id, h.as_of_date,
                       coalesce(sum(public.holding_market_value_derived(s.asset_class, h.units_held, h.price)), 0) v
                from public.fund_holdings h join public.securities s using (security_id)
                group by 1, 2) x
            join public.fund_daily_totals t using (fund_id, as_of_date)
            where t.market_value_derived <> x.v;
            return query select 'holdings', 'daily_totals_match_facts', case when n = 0 then 'pass' else 'fail' end, n, '0', 'dates whose stored derived total differs from the facts';
        end if;

        if p_check is null or p_check = 'session_flags_current' then
            select count(*) into n from public.fund_holding_dates d
            where d.is_session <> (d.status = 'loaded' and not public.is_stale_snapshot(d.fund_id, d.as_of_date));
            return query select 'holdings', 'session_flags_current', case when n = 0 then 'pass' else 'fail' end, n, '0', 'dates whose is_session flag disagrees with the stale-snapshot rule';
        end if;

        if p_check is null or p_check = 'stale_snapshots' then
            select count(*) into n from public.fund_holding_dates where status = 'loaded' and not is_session;
            return query select 'holdings', 'stale_snapshots', case when n = 9 then 'pass' else 'warn' end, n, '9', 'loaded dates excluded as stale holiday copies';
        end if;

        if p_check is null or p_check = 'market_sessions_missing_at_source' then
            select count(*) into n from (
                select distinct trade_date from public.daily_prices where trade_date <= v_last) c
            where not exists (select 1 from public.fund_holding_dates d where d.as_of_date = c.trade_date and d.is_session);
            return query select 'holdings', 'market_sessions_missing_at_source', case when n = 10 then 'pass' else 'warn' end, n, '10', 'NYSE sessions (Yahoo calendar) with no IVV file; 10 known source gaps';
        end if;

        if p_check is null or p_check = 'sessions_not_market_days' then
            select count(*) into n from public.fund_holding_dates d
            where d.is_session and not exists (select 1 from public.daily_prices p where p.trade_date = d.as_of_date);
            return query select 'holdings', 'sessions_not_market_days', case when n = 0 then 'pass' else 'fail' end, n, '0', 'IVV sessions on which no listing traded';
        end if;

        if p_check is null or p_check = 'attribute_ranges_exact' then
            select count(*) into n from public.security_attributes a
            left join lateral (select min(h.as_of_date) f, max(h.as_of_date) l from public.fund_holdings h
                               where h.security_id = a.security_id and h.attribute_id = a.attribute_id) x on true
            where x.f is null or (a.first_seen, a.last_seen) <> (x.f, x.l);
            return query select 'holdings', 'attribute_ranges_exact', case when n = 0 then 'pass' else 'fail' end, n, '0', 'attribute versions whose first/last seen differ from the facts, or unused';
        end if;

        if p_check is null or p_check = 'row_count_jumps' then
            select count(*) into n from (
                select d.as_of_date, d.row_count, lag(d.row_count) over (order by d.as_of_date) prev
                from public.fund_holding_dates d where d.is_session) x
            where prev is not null and abs(row_count - prev) > 0.03 * prev;
            return query select 'holdings', 'row_count_jumps', case when n = 0 then 'pass' else 'warn' end, n, '0', 'sessions whose line count moved > 3% vs the previous session';
        end if;

        if p_check is null or p_check = 'equity_units_price_valid' then
            select count(*) into n from public.fund_holdings h join public.securities s using (security_id)
            where s.asset_class = 'Equity' and (h.units_held is null or h.units_held < 0 or h.price is null or h.price < 0);
            return query select 'holdings', 'equity_units_price_valid', case when n = 0 then 'pass' else 'fail' end, n, '0', 'equity lines with null/negative units or price';
        end if;

        if p_check is null or p_check = 'ivv_price_spikes' then
            select count(*) into n from (
                select h.price, lag(h.price) over w as p0, lead(h.price) over w as p1
                from public.fund_holdings h
                join public.fund_holding_dates d using (fund_id, as_of_date)
                join public.securities s using (security_id)
                where d.is_session and s.asset_class = 'Equity' and h.price > 0
                window w as (partition by h.security_id order by h.as_of_date)) x
            where abs(ln(price / p0)) > 0.15 and abs(ln(price / p1)) > 0.15 and abs(ln(p1 / p0)) < 0.05;
            return query select 'holdings', 'ivv_price_spikes', case when n = 0 then 'pass' else 'warn' end, n, '0', 'IVV prices > 15% away from both neighbouring sessions that agree with each other (bad source price, e.g. IP 2026-12-04)';
        end if;
        if p_check is null or p_check = 'published_weights_sum_100' then
            select count(*) into n from public.fund_holding_dates
            where status = 'loaded' and weight_sum is not null and abs(weight_sum - 100) > 0.5;
            return query select 'holdings', 'published_weights_sum_100', case when n = 0 then 'pass' else 'warn' end, n, '0', 'dates whose published weights sum is more than 0.5 pp from 100';
        end if;
    end if;

    if p_group in ('all', 'prices') then
        if p_check is null or p_check = 'series_ledger_matches_rows' then
            select count(*) into n from public.price_series ps
            join lateral (select count(*) c, min(trade_date) f, max(trade_date) l from public.daily_prices p
                          where p.series_id = ps.series_id) x on true
            where (ps.row_count, ps.first_date, ps.last_date) is distinct from (x.c::integer, x.f, x.l);
            return query select 'prices', 'series_ledger_matches_rows', case when n = 0 then 'pass' else 'fail' end, n, '0', 'price_series whose row_count/first/last differ from daily_prices';
        end if;

        if p_check is null or p_check = 'series_session_gaps' then
            select count(*) into n from public.price_series ps
            join (select distinct trade_date d from public.daily_prices) c on c.d between ps.first_date and ps.last_date
            where not exists (select 1 from public.daily_prices p where p.series_id = ps.series_id and p.trade_date = c.d);
            return query select 'prices', 'series_session_gaps', case when n = 0 then 'pass' else 'fail' end, n, '0', 'missing bars inside a listing''s date range';
        end if;

        if p_check is null or p_check = 'weekend_bars' then
            select count(*) into n from public.daily_prices where extract(isodow from trade_date) > 5;
            return query select 'prices', 'weekend_bars', case when n = 0 then 'pass' else 'fail' end, n, '0', 'bars dated Saturday/Sunday';
        end if;

        if p_check is null or p_check = 'null_values' then
            select count(*) into n from public.daily_prices
            where open is null or high is null or low is null or close is null or adj_close is null or volume is null;
            return query select 'prices', 'null_values', case when n = 0 then 'pass' else 'fail' end, n, '0', 'bars with a null field';
        end if;

        if p_check is null or p_check = 'ohlc_inconsistent' then
            select count(*) into n from public.daily_prices
            where low > least(open, close) + 1e-6 or high < greatest(open, close) - 1e-6 or low <= 0;
            return query select 'prices', 'ohlc_inconsistent', case when n = 0 then 'pass' else 'warn' end, n, '0', 'bars where high/low do not bracket open/close (issue #6)';
        end if;

        if p_check is null or p_check = 'flat_zero_volume_bars' then
            select count(*) into n from public.daily_prices where volume = 0 and open = high and high = low and low = close;
            return query select 'prices', 'flat_zero_volume_bars', case when n = 0 then 'pass' else 'warn' end, n, '0', 'flat zero-volume filler bars (issue #5)';
        end if;

        if p_check is null or p_check = 'adj_factor_moves_off_dividend' then
            select count(*) into n from (
                select p.series_id, p.trade_date,
                       (p.adj_close / p.close) / lag(p.adj_close / p.close) over w - 1 as step
                from public.daily_prices p window w as (partition by series_id order by trade_date)) x
            where abs(step) > 1e-4
              and not exists (select 1 from public.corporate_actions c
                              where c.series_id = x.series_id and c.action_type = 'dividend'
                                and c.ex_date between x.trade_date - 5 and x.trade_date + 5);
            return query select 'prices', 'adj_factor_moves_off_dividend', case when n = 0 then 'pass' else 'fail' end, n, '0', 'adj_close/close changes not near a dividend ex-date';
        end if;

        if p_check is null or p_check = 'extreme_daily_moves' then
            select count(*) into n from (
                select p.series_id, p.trade_date, p.close / lag(p.close) over w - 1 as r
                from public.daily_prices p window w as (partition by series_id order by trade_date)) x
            where abs(r) > 0.4
              and not exists (select 1 from public.corporate_actions c
                              where c.series_id = x.series_id and c.action_type = 'split' and c.ex_date = x.trade_date);
            return query select 'prices', 'extreme_daily_moves', case when n = 0 then 'pass' else 'warn' end, n, '0', 'split-adjusted close moves > 40% in a day without a split/spin-off';
        end if;

        if p_check is null or p_check = 'listings_behind_latest_session' then
            select count(*) into n from public.price_series ps
            where exists (select 1 from public.security_price_map m where m.series_id = ps.series_id and m.status = 'verified')
              and ps.last_date < v_last;
            return query select 'prices', 'listings_behind_latest_session', case when n = 0 then 'pass' else 'warn' end, n, '0', 'verified listings whose last bar is before the latest IVV session';
        end if;

        if p_check is null or p_check = 'orphan_listings' then
            select count(*) into n from public.price_series ps
            where not exists (select 1 from public.security_price_map m where m.series_id = ps.series_id and m.status = 'verified');
            return query select 'prices', 'orphan_listings', case when n = 0 then 'pass' else 'warn' end, n, '0', 'listings no verified security points to';
        end if;

        if p_check is null or p_check = 'verified_match_quality' then
            select count(*) into n from public.security_price_map
            where status = 'verified' and (match_pct < 90 or series_id is null);
            return query select 'prices', 'verified_match_quality', case when n = 0 then 'pass' else 'fail' end, n, '0', 'verified securities below 90% IVV price match or without a listing';
        end if;

        if p_check is null or p_check = 'equities_without_map_row' then
            select count(*) into n from public.securities s
            where s.asset_class = 'Equity'
              and exists (select 1 from public.security_attributes a where a.security_id = s.security_id and a.ticker is not null)
              and not exists (select 1 from public.security_price_map m where m.security_id = s.security_id and m.source_id = v_yahoo);
            return query select 'prices', 'equities_without_map_row', case when n = 0 then 'pass' else 'fail' end, n, '0', 'equities with a ticker that were never checked against Yahoo';
        end if;

        if p_check is null or p_check = 'splits_unclassified' then
            select count(*) into n from public.corporate_actions where action_type = 'split' and split_class is null;
            return query select 'prices', 'splits_unclassified', case when n = 0 then 'pass' else 'fail' end, n, '0', 'Yahoo split events without split_class (run classify_splits)';
        end if;

        if p_check is null or p_check = 'yahoo_vs_ivv_discrepancy_days' then
            select coalesce(sum(discrepancy_days), 0) into n from public.security_price_map where status = 'verified';
            return query select 'prices', 'yahoo_vs_ivv_discrepancy_days', case when n <= 100 then 'pass' else 'warn' end, n, '<= 100', 'verified security-days where Yahoo and IVV prices differ by > 1%';
        end if;

        if p_check is null or p_check = 'min_daily_weight_coverage_pct' then
            select round(min(covered_weight_pct), 2) into n from public.yahoo_coverage_by_date;
            return query select 'prices', 'min_daily_weight_coverage_pct', case when n >= 90 then 'pass' else 'warn' end, n, '>= 90', 'lowest share of IVV equity value with verified Yahoo prices on any session';
        end if;
    end if;

    if p_group in ('all', 'security') then
        if p_check is null or p_check = 'tables_without_rls' then
            select count(*) into n from pg_catalog.pg_class c join pg_catalog.pg_namespace ns on ns.oid = c.relnamespace
            where ns.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
            return query select 'security', 'tables_without_rls', case when n = 0 then 'pass' else 'fail' end, n, '0', 'public tables with row level security off';
        end if;

        if p_check is null or p_check = 'functions_callable_by_anon' then
            select count(*) into n from pg_catalog.pg_proc p join pg_catalog.pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and pg_catalog.has_function_privilege('anon', p.oid, 'execute');
            return query select 'security', 'functions_callable_by_anon', case when n = 0 then 'pass' else 'fail' end, n, '0', 'public functions anon can execute';
        end if;
    end if;
end;
$$;

-- All checks of a group in one call (may exceed the API's 8 s statement timeout;
-- scripts/run_checks.py calls dq_run once per check instead).
create or replace function public.dq_checks(p_group text default 'all')
returns table (grp text, check_name text, status text, observed numeric, expected text, detail text)
language sql stable set search_path = '' as $$ select * from public.dq_run(p_group, null) $$;

-- Names of the checks, for callers that run them one by one.
create or replace function public.dq_check_names()
returns table (grp text, check_name text)
language sql immutable set search_path = '' as $$
    select * from (values ('holdings', 'ledger_row_count_matches_facts'), ('holdings', 'daily_totals_exist_for_loaded_dates'), ('holdings', 'daily_totals_match_facts'), ('holdings', 'session_flags_current'), ('holdings', 'stale_snapshots'), ('holdings', 'market_sessions_missing_at_source'), ('holdings', 'sessions_not_market_days'), ('holdings', 'attribute_ranges_exact'), ('holdings', 'row_count_jumps'), ('holdings', 'equity_units_price_valid'), ('holdings', 'ivv_price_spikes'), ('holdings', 'published_weights_sum_100'), ('prices', 'series_ledger_matches_rows'), ('prices', 'series_session_gaps'), ('prices', 'weekend_bars'), ('prices', 'null_values'), ('prices', 'ohlc_inconsistent'), ('prices', 'flat_zero_volume_bars'), ('prices', 'adj_factor_moves_off_dividend'), ('prices', 'extreme_daily_moves'), ('prices', 'listings_behind_latest_session'), ('prices', 'orphan_listings'), ('prices', 'verified_match_quality'), ('prices', 'equities_without_map_row'), ('prices', 'splits_unclassified'), ('prices', 'yahoo_vs_ivv_discrepancy_days'), ('prices', 'min_daily_weight_coverage_pct'), ('security', 'tables_without_rls'), ('security', 'functions_callable_by_anon')) v(grp, check_name)
$$;

revoke all on function public.table_fingerprint(text) from public, anon, authenticated;
revoke all on function public.table_write_counters() from public, anon, authenticated;
revoke all on function public.dq_run(text, text) from public, anon, authenticated;
grant execute on function public.table_fingerprint(text) to service_role;
grant execute on function public.table_write_counters() to service_role;
grant execute on function public.dq_run(text, text) to service_role;
revoke all on function public.dq_checks(text) from public, anon, authenticated;
revoke all on function public.dq_check_names() from public, anon, authenticated;
grant execute on function public.dq_checks(text) to service_role;
grant execute on function public.dq_check_names() to service_role;
