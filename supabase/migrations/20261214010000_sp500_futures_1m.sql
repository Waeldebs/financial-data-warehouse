-- S&P 500 futures at a constant 1-month (30-day) maturity.
--
-- E-mini S&P 500 futures (ES) are listed quarterly (Mar/Jun/Sep/Dec, final settlement on the
-- third Friday, or the business day before when that Friday is an exchange holiday), so no
-- listed contract has exactly 1 month left on most days. The series is built from:
--
--   ES=F   Yahoo's front-month continuous future. Checked 2019-2026: it holds the expiring
--          contract through its final-settlement day and rolls to the next one the day after.
--          The bar dated on the final-settlement day mixes contracts and is not used.
--   ^GSPC  S&P 500 index close (spot).
--   ^IRX   13-week T-bill discount yield (financing rate), in daily_rates (migration 20261214011000).
--   IVV    trailing 12-month distributions / price = dividend yield of the index.
--
-- ES=F, ^GSPC and IVV are ordinary Yahoo listings in price_series / daily_prices / corporate_actions,
-- loaded by scripts/sp500_futures.py. Listed ES contracts that Yahoo still serves
-- (ESZ26.CME, ESH27.CME, ...) are stored too, for interpolation once enough of them accumulate
-- (Yahoo drops expired contracts, so history cannot be rebuilt later).
--
-- Method (market price, carry-adjusted):
--   tau      = calendar days from the trade date to the front contract's final settlement
--   carry    = r - q  (continuous; r from ^IRX, q from IVV)
--   price_1m = F_front * exp(carry * (30 - tau) / 365)
-- i.e. the traded front-month price, moved along the cost-of-carry curve to 30 days.
-- On final-settlement days (tau = 0) the theoretical value S * exp(carry * 30/365) is used.
-- fair_value_1m is the theoretical value on every day, for validation.

create table public.futures_contracts (
    contract_code    text primary key,                 -- e.g. 'ESZ26'
    root             text not null,                    -- 'ES'
    contract_month   date not null,                    -- first day of the delivery month
    final_settlement date not null,
    yahoo_symbol     text not null,                    -- e.g. 'ESZ26.CME'
    unique (root, contract_month)
);
alter table public.futures_contracts enable row level security;

create or replace view public.sp500_futures_1m with (security_invoker = true) as
with ids as (
    select max(series_id) filter (where symbol = 'ES=F')  as es,
           max(series_id) filter (where symbol = '^GSPC') as spx,
           max(series_id) filter (where symbol = '^IRX')  as irx,
           max(series_id) filter (where symbol = 'IVV')   as ivv
    from public.price_series
    where symbol in ('ES=F', '^GSPC', '^IRX', 'IVV')
),
base as (
    select f.trade_date, f.close as front_price,
           c.contract_code as front_contract, c.final_settlement,
           (c.final_settlement - f.trade_date) as tau_days,
           spx.close as spx_close,
           irx.close as irx_discount_pct,
           -ln(1 - irx.close / 100 * 91 / 360) * 365 / 91 as r,
           (select sum(a.value) from public.corporate_actions a
             where a.series_id = ids.ivv and a.action_type = 'dividend'
               and a.ex_date > f.trade_date - 365 and a.ex_date <= f.trade_date)
           / ivv.close as q
    from ids
    join public.daily_prices f on f.series_id = ids.es
    join lateral (select * from public.futures_contracts c
                  where c.root = 'ES' and c.final_settlement >= f.trade_date
                  order by c.final_settlement limit 1) c on true
    -- only S&P 500 sessions (ES also trades on some NYSE holidays)
    join public.daily_prices spx on spx.series_id = ids.spx and spx.trade_date = f.trade_date
    left join lateral (select p.close from public.daily_prices p
                       where p.series_id = ids.irx and p.trade_date <= f.trade_date
                       order by p.trade_date desc limit 1) irx on true
    left join lateral (select p.close from public.daily_prices p
                       where p.series_id = ids.ivv and p.trade_date <= f.trade_date
                       order by p.trade_date desc limit 1) ivv on true
)
select trade_date,
       case when tau_days > 0 then front_price * exp((r - q) * (30 - tau_days) / 365.0)
            else spx_close * exp((r - q) * 30 / 365.0) end              as price_1m,
       case when tau_days > 0 then 'front_carry_adjusted' else 'fair_value_expiry_day' end as method,
       front_contract, final_settlement, tau_days,
       case when tau_days > 0 then front_price end                    as front_price,
       spx_close,
       spx_close * exp((r - q) * 30 / 365.0)                          as fair_value_1m,
       r as rate, q as dividend_yield, (r - q) as carry,
       case when tau_days >= 5 then ln(front_price / spx_close) * 365.0 / tau_days end as implied_carry,
       irx_discount_pct
from base;

comment on view public.sp500_futures_1m is
  'S&P 500 E-mini futures price at constant 30-day maturity: Yahoo ES=F front month moved along '
  'cost of carry (r from ^IRX, q from IVV trailing dividends) to 30 days. See migration header.';
