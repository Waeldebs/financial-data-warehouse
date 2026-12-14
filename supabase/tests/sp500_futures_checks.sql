-- Data-quality checks for sp500_futures_1m (read-only). One row; every bad_* column should be 0.
-- Run: psql "$DATABASE_URL" -f supabase/tests/sp500_futures_checks.sql   (or ./tests/run.sh sql)
with v as (select * from public.sp500_futures_1m),
spx as (select p.trade_date from public.daily_prices p join public.price_series s using (series_id)
        where s.symbol = '^GSPC'),
es as (select p.trade_date, p.open, p.high, p.low, p.close, p.volume from public.daily_prices p join public.price_series s using (series_id)
       where s.symbol = 'ES=F'),
steps as (
    select v.*, lag(price_1m) over w as prev_price, lag(spx_close) over w as prev_spx,
           lag(front_contract) over w as prev_contract, lag(trade_date) over w as prev_date
    from v window w as (order by trade_date)
)
select
    (select count(*) from v) as rows,
    (select min(trade_date) from v) as first_date,
    (select max(trade_date) from v) as last_date,
    -- every S&P 500 session with an ES=F bar has exactly one row
    (select count(*) from spx join es using (trade_date)
      where not exists (select 1 from v where v.trade_date = spx.trade_date)) as bad_missing_sessions,
    (select count(*) - count(distinct trade_date) from v) as bad_duplicate_dates,
    (select count(*) from v where extract(isodow from trade_date) > 5) as bad_weekend_rows,
    -- no gaps in the inputs
    (select count(*) from v where price_1m is null or spx_close is null or rate is null
                               or dividend_yield is null or market_carry is null) as bad_nulls,
    -- tau: 0 (final settlement) .. 98 days (one quarter + calendar slack)
    (select count(*) from v where tau_days < 0 or tau_days > 98) as bad_tau,
    -- the front contract only changes the session after a final settlement
    (select count(*) from steps where prev_contract is not null and front_contract <> prev_contract
                                  and not exists (select 1 from public.futures_contracts c
                                                  where c.contract_code = steps.prev_contract
                                                    and c.final_settlement >= steps.prev_date
                                                    and c.final_settlement < steps.trade_date)) as bad_rolls,
    -- every final settlement in range is an S&P 500 session (holiday rule is right)
    (select count(*) from public.futures_contracts c
      where c.final_settlement between (select min(trade_date) from v) and (select max(trade_date) from v)
        and not exists (select 1 from spx where spx.trade_date = c.final_settlement)) as bad_settlement_not_session,
    -- expiry-day fallback used exactly on final-settlement days
    (select count(*) from v where (tau_days = 0) <> (method = 'fair_value_expiry_day')) as bad_method,
    -- plausible inputs
    (select count(*) from v where rate not between -0.01 and 0.10) as bad_rate,
    (select count(*) from v where dividend_yield not between 0.005 and 0.04) as bad_dividend_yield,
    (select count(*) from v where abs(market_carry) > 0.10) as bad_market_carry,
    -- price_1m tracks the index: within 1.5% of fair value, daily move within 3% of the index move
    (select count(*) from v where abs(ln(price_1m / fair_value_1m)) > 0.015) as bad_vs_fair_value,
    (select count(*) from steps where prev_price is not null
                                  and abs(ln(price_1m / prev_price) - ln(spx_close / prev_spx)) > 0.03) as bad_daily_jumps,
    -- stale futures bars: identical bar (OHLC and volume) two sessions running
    -- (an equal close alone happens: 2019-03-05, 2023-08-10, 2024-10-17 are real bars)
    (select count(*) from (select (open, high, low, close, volume) as bar,
                                  lag((open, high, low, close, volume)) over (order by trade_date) as prev from es) x
      where bar = prev) as bad_repeated_es_bar,
    -- freshness: the series reaches the latest index session
    ((select max(trade_date) from spx) - (select max(trade_date) from v)) as bad_days_behind_index,
    -- calendar covers at least a year ahead
    (case when (select max(final_settlement) from public.futures_contracts) < current_date + 365 then 1 else 0 end)
        as bad_calendar_horizon;
