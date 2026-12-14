-- Every price load (scripts/yahoo_prices.py, one row per listing per run) leaves a trace in
-- price_load_log: how many rows it inserted, updated and deleted, how many of the changed rows are historical (older than
-- 7 days, which Yahoo should not revise except for dividends/splits moving adj_close),
-- and a sample of up to 5 changed historical rows with old and new values.
create table if not exists public.price_load_log (
    log_id            bigint generated always as identity primary key,
    logged_at         timestamptz not null default now(),
    series_id         integer not null references public.price_series (series_id),
    mode              text not null check (mode in ('full', 'incremental')),
    rows_sent         integer not null,
    inserted          integer not null,
    updated           integer not null,
    deleted           integer not null,
    hist_ohlcv_changed integer not null,   -- historical rows whose open/high/low/close/volume changed (or were deleted)
    hist_adj_only_changed integer not null, -- historical rows where only adj_close moved (new dividend/split upstream)
    sample            jsonb                 -- up to 5 historical OHLCV changes: {d, old:{...}, new:{...}}
);
create index if not exists price_load_log_series_idx on public.price_load_log (series_id, logged_at);
alter table public.price_load_log enable row level security;
revoke all on public.price_load_log from anon, authenticated;
comment on table public.price_load_log is 'One row per listing per price load: counts of inserted/updated/deleted bars and a sample of changed historical rows (older than 7 days).';


-- dq check: historical OHLCV changes in the last 30 days (warn; each one is in the sample).
do $do$
declare d text := pg_get_functiondef('public.dq_run(text,text)'::regprocedure);
begin
  d := replace(d, $a$        if v_name is null or v_name = 'listings_behind_latest_session' then$a$,
                  $a$        if v_name is null or v_name = 'historical_bars_changed_30d' then
            select coalesce(sum(l.hist_ohlcv_changed), 0) into n from public.price_load_log l
            where l.logged_at > now() - interval '30 days';
            return query select 'prices', 'historical_bars_changed_30d', case when n = 0 then 'pass' else 'warn' end, n, '0', 'bars older than 7 days whose OHLCV a price load changed or deleted in the last 30 days (old/new sample in price_load_log)';
        end if;

        if v_name is null or v_name = 'listings_behind_latest_session' then$a$);
  if position('historical_bars_changed_30d' in d) = 0 then raise exception 'patch did not apply'; end if;
  execute d;
end $do$;

create or replace function public.dq_check_names() returns table (grp text, check_name text)
language sql stable set search_path = '' as $$
    select * from (values ('holdings', 'ledger_row_count_matches_facts'), ('holdings', 'daily_totals_exist_for_loaded_dates'), ('holdings', 'daily_totals_match_facts'), ('holdings', 'session_flags_current'), ('holdings', 'stale_snapshots'), ('holdings', 'market_sessions_missing_at_source'), ('holdings', 'sessions_not_market_days'), ('holdings', 'attribute_ranges_exact'), ('holdings', 'row_count_jumps'), ('holdings', 'equity_price_valid'), ('holdings', 'negative_unit_lines'), ('holdings', 'ivv_vs_yahoo_return_gaps'), ('holdings', 'published_weights_sum_100'), ('prices', 'series_ledger_matches_rows'), ('prices', 'series_session_gaps'), ('prices', 'weekend_bars'), ('prices', 'null_values'), ('prices', 'ohlc_impossible'), ('prices', 'flat_zero_volume_bars'), ('prices', 'adj_factor_moves_off_dividend'), ('prices', 'extreme_daily_moves'), ('prices', 'historical_bars_changed_30d'), ('prices', 'listings_behind_latest_session'), ('prices', 'verified_match_quality'), ('prices', 'equities_without_map_row'), ('prices', 'splits_unclassified'), ('prices', 'yahoo_vs_ivv_discrepancy_days'), ('prices', 'min_daily_weight_coverage_pct'), ('security', 'tables_without_rls'), ('security', 'functions_callable_by_anon')) v(grp, check_name)
$$;
