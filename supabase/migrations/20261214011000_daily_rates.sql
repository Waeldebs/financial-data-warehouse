-- Interest-rate quotes can be negative (^IRX in March 2020), which daily_prices forbids.
create table public.daily_rates (
    symbol     text not null,             -- Yahoo symbol, e.g. '^IRX'
    trade_date date not null,
    value      double precision not null, -- quote in percent, as published
    primary key (symbol, trade_date)
);
alter table public.daily_rates enable row level security;

create or replace view public.sp500_futures_1m with (security_invoker = true) as
with ids as (
    select max(series_id) filter (where symbol = 'ES=F')  as es,
           max(series_id) filter (where symbol = '^GSPC') as spx,
           max(series_id) filter (where symbol = 'IVV')   as ivv
    from public.price_series
    where symbol in ('ES=F', '^GSPC', 'IVV')
),
base as (
    select f.trade_date, f.close as front_price,
           c.contract_code as front_contract, c.final_settlement,
           (c.final_settlement - f.trade_date) as tau_days,
           spx.close as spx_close,
           irx.value as irx_discount_pct,
           -ln(1 - irx.value / 100 * 91 / 360) * 365 / 91 as r,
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
    left join lateral (select x.value from public.daily_rates x
                       where x.symbol = '^IRX' and x.trade_date <= f.trade_date
                       order by x.trade_date desc limit 1) irx on true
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
