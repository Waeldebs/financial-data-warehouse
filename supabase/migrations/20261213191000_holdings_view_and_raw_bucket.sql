-- Analysis-friendly view: holdings joined to the as-reported attributes, plus a
-- weight that is available for every date.
--
-- iShares publishes market value and weight only from 2024-03-27. For every date we
-- also compute market value from shares x price (futures = 0; cash lines are priced
-- per 100) and a derived weight = that value / fund total. Where both exist, the
-- derived weight matches the published one to rounding (p99 error 0.005 pp).
-- weight_pct_best uses the published weight when present, else the derived one.
-- Remember: IVV weights are a proxy for S&P 500 index weights, not official ones.
create view public.fund_holdings_detail with (security_invoker = true) as
with base as (
    select h.*,
           f.ticker as fund_ticker,
           s.security_key, s.isin, s.cusip, s.sedol, s.asset_class, s.security_type,
           a.ticker, a.name, a.sector, a.exchange, a.country, a.currency,
           case
               when s.asset_class = 'Futures' then 0
               when s.asset_class in ('Cash', 'Cash Collateral and Margins') then h.units_held * h.price / 100
               else h.units_held * h.price
           end as market_value_derived
    from public.fund_holdings h
    join public.funds f using (fund_id)
    join public.securities s using (security_id)
    join public.security_attributes a using (attribute_id)
)
select base.*,
       100 * market_value_derived
           / nullif(sum(market_value_derived) over (partition by fund_id, as_of_date), 0) as weight_pct_derived,
       coalesce(weight_pct,
                100 * market_value_derived
                    / nullif(sum(market_value_derived) over (partition by fund_id, as_of_date), 0)) as weight_pct_best,
       case when weight_pct is not null then 'published' else 'derived' end as weight_source
from base;

-- Ticker history per security (ticker changes show as several rows).
create view public.security_ticker_history with (security_invoker = true) as
select security_id, ticker, min(first_seen) as first_seen, max(last_seen) as last_seen
from public.security_attributes
group by security_id, ticker;

-- Private bucket that archives the verbatim source files (ishares/<FUND>/<YYYYMMDD>.json.gz).
insert into storage.buckets (id, name, public) values ('raw', 'raw', false)
on conflict (id) do nothing;
