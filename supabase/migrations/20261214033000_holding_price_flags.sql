-- Known bad IVV prices (audit LOW finding: IP 2026-12-04 published at 23.66 vs ~32).
-- Facts stay exactly as iShares published them; this table marks the lines analysis
-- should skip or replace. dq check ivv_vs_yahoo_return_gaps ignores flagged lines.
create table if not exists public.holding_price_flags (
    fund_id smallint not null, as_of_date date not null, security_id integer not null,
    reason text not null, flagged_on date not null default current_date,
    primary key (fund_id, as_of_date, security_id));
alter table public.holding_price_flags enable row level security;
revoke all on public.holding_price_flags from anon, authenticated;
comment on table public.holding_price_flags is 'IVV holding lines whose published price is known bad (source error). Facts stay as published; analysis should skip or replace these prices.';

insert into public.holding_price_flags (fund_id, as_of_date, security_id, reason)
select h.fund_id, h.as_of_date, h.security_id, 'IVV price 23.66 vs ~32 on Yahoo and on IVV the sessions before/after; units unchanged'
from public.fund_holdings h where h.security_id = 273 and h.as_of_date = '2026-12-04'
on conflict do nothing;
