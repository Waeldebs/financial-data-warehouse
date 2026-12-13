-- Faster Yahoo coverage view (plain units x price for equities; no per-row function).
create or replace view public.yahoo_coverage_by_date with (security_invoker = true) as
select h.as_of_date,
       100 * sum(h.units_held * h.price) filter (where m.status = 'verified')
           / nullif(sum(h.units_held * h.price), 0) as covered_weight_pct,
       count(*) filter (where m.status = 'verified') as covered_securities,
       count(*) as equity_securities
from public.fund_holdings h
join public.fund_holding_dates d using (fund_id, as_of_date)
join public.securities s using (security_id)
left join public.security_price_map m
       on m.security_id = h.security_id
      and m.source_id = (select source_id from public.data_sources where code = 'yahoo')
where d.is_session and s.asset_class = 'Equity'
group by 1;
