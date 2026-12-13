-- Audit fixes for sp500_futures_1m (2026-12-13).
-- 1. Dividend yield = last 4 quarterly IVV distributions / price. A fixed 365-day window
--    caught 3 or 5 payments around ex-dates (q jumped 0.2-0.6 pts). Payments in the same
--    calendar quarter are summed first (Dec 2018 had a regular + a special payment).
-- 2. Holidays: final-settlement dates are now computed by rule in scripts/sp500_futures.py
--    (Good Friday, Juneteenth observed), e.g. ESM27 -> Thu 2027-06-17. Data only.
-- 3. Carry: T-bill minus dividend yield runs ~0.5%/yr below the carry priced in ES
--    (futures financing is above T-bills), so price_1m now moves the front price with
--    market_carry: the mean ES-implied carry over the last 60 sessions (rows with
--    tau >= 30 days, each clipped to model carry +/- 3% against non-synchronous closes).
--    Uses only data up to the row's date. Falls back to the model carry when unavailable.
--    fair_value_1m stays the pure T-bill model, for comparison.
create or replace view public.sp500_futures_1m with (security_invoker = true) as
with ids as (
    select max(series_id) filter (where symbol = 'ES=F')  as es,
           max(series_id) filter (where symbol = '^GSPC') as spx,
           max(series_id) filter (where symbol = 'IVV')   as ivv
    from public.price_series
    where symbol in ('ES=F', '^GSPC', 'IVV')
),
ivv_q as (  -- one row per calendar quarter with IVV distributions
    select date_trunc('quarter', a.ex_date)::date as quarter, max(a.ex_date) as last_ex, sum(a.value) as amount
    from ids join public.corporate_actions a on a.series_id = ids.ivv and a.action_type = 'dividend'
    group by 1
),
base as (
    select f.trade_date, f.close as front_price,
           c.contract_code as front_contract, c.final_settlement,
           (c.final_settlement - f.trade_date) as tau_days,
           spx.close as spx_close,
           irx.value as irx_discount_pct,
           -ln(1 - irx.value / 100 * 91 / 360) * 365 / 91 as r,
           (select sum(x.amount) from (select q.amount from ivv_q q where q.last_ex <= f.trade_date
                                      order by q.quarter desc limit 4) x) / ivv.close as q
    from ids
    join public.daily_prices f on f.series_id = ids.es
    join lateral (select * from public.futures_contracts c
                  where c.root = 'ES' and c.final_settlement >= f.trade_date
                  order by c.final_settlement limit 1) c on true
    -- only S&P 500 sessions (ES also trades on some NYSE holidays)
    join public.daily_prices spx on spx.series_id = ids.spx and spx.trade_date = f.trade_date
    left join lateral (select x.value from public.daily_rates x
                       where x.symbol = '^IRX' and x.trade_date <= f.trade_date
                       order by x.trade_date desc limit 1) irx on true
    left join lateral (select p.close from public.daily_prices p
                       where p.series_id = ids.ivv and p.trade_date <= f.trade_date
                       order by p.trade_date desc limit 1) ivv on true
),
mkt as (
    select b.*,
           case when tau_days >= 5 then ln(front_price / spx_close) * 365.0 / tau_days end as implied_carry,
           coalesce(avg(greatest(least(ln(front_price / spx_close) * 365.0 / tau_days, (r - q) + 0.03), (r - q) - 0.03))
                        filter (where tau_days >= 30)
                        over (order by trade_date rows between 59 preceding and current row),
                    r - q) as market_carry
    from base b
)
select trade_date,
       case when tau_days > 0 then front_price * exp(market_carry * (30 - tau_days) / 365.0)
            else spx_close * exp(market_carry * 30 / 365.0) end        as price_1m,
       case when tau_days > 0 then 'front_carry_adjusted' else 'fair_value_expiry_day' end as method,
       front_contract, final_settlement, tau_days,
       case when tau_days > 0 then front_price end                    as front_price,
       spx_close,
       spx_close * exp((r - q) * 30 / 365.0)                          as fair_value_1m,
       r as rate, q as dividend_yield, (r - q) as carry,
       implied_carry,
       irx_discount_pct,
       market_carry
from mkt;

comment on view public.sp500_futures_1m is
  'S&P 500 E-mini futures price at constant 30-day maturity: Yahoo ES=F front month moved along '
  'the ES-implied carry (60-session mean) to 30 days. carry/fair_value_1m = T-bill model. '
  'See migrations 20261214010000 and 20261214020000.';
