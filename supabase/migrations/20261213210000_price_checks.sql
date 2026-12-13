-- Full-universe support for the Yahoo prices:
--  * per-security coverage / discrepancy counters on security_price_map
--  * storage guard the loader can call
--  * IVV's own prices exposed as a separate, independent source (never mixed in)
--  * a split-aware day-by-day comparison of Yahoo vs IVV

alter table public.security_price_map
    add column match_basis      text,     -- how Yahoo was compared: 'split_unadjusted_close' or 'raw_close'
    add column ivv_days         integer,  -- days IVV held the security with a price
    add column missing_days     integer,  -- of those, days with no Yahoo row
    add column discrepancy_days integer;  -- of those, days where prices differ by > 1%

-- Database size in bytes, for the loader's storage guard (free tier: 500 MB).
create or replace function public.warehouse_db_bytes() returns bigint
language sql stable security definer set search_path = ''
as $$ select pg_database_size(current_database()) $$;
revoke all on function public.warehouse_db_bytes() from public, anon, authenticated;
grant execute on function public.warehouse_db_bytes() to service_role;

-- IVV's reported prices, as an independent source and fallback (e.g. for delisted
-- securities Yahoo no longer serves). Unadjusted closing prices on days IVV held the
-- security. Not merged into daily_prices.
create view public.ivv_security_prices with (security_invoker = true) as
select h.security_id, h.as_of_date as trade_date, h.price as close_unadjusted
from public.fund_holdings h
join public.funds f using (fund_id)
join public.securities s using (security_id)
where f.ticker = 'IVV' and s.asset_class = 'Equity' and h.price > 0;

-- Day-by-day Yahoo vs IVV for verified securities. Yahoo's close is split-adjusted,
-- so it is multiplied back by every later split before comparing. Missing Yahoo
-- days show with a null yahoo_close_unadjusted.
create view public.price_vs_ivv with (security_invoker = true) as
select m.security_id, ps.symbol, i.trade_date, i.close_unadjusted as ivv_close,
       p.close * coalesce((select exp(sum(ln(c.value))) from public.corporate_actions c
                           where c.series_id = m.series_id and c.action_type = 'split'
                             and c.ex_date > i.trade_date), 1) as yahoo_close_unadjusted,
       100 * (p.close * coalesce((select exp(sum(ln(c.value))) from public.corporate_actions c
                                  where c.series_id = m.series_id and c.action_type = 'split'
                                    and c.ex_date > i.trade_date), 1)
              / i.close_unadjusted - 1) as diff_pct
from public.security_price_map m
join public.price_series ps using (series_id)
join public.ivv_security_prices i using (security_id)
left join public.daily_prices p on p.series_id = m.series_id and p.trade_date = i.trade_date
where m.status = 'verified';
