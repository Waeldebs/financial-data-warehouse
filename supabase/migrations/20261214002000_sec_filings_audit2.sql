-- Co-registrant filings (one accession filed for several CIKs, e.g. DISH + EchoStar) are kept
-- once per CIK, so no CIK loses filings and the owner no longer depends on load order.
alter table public.sec_filings drop constraint sec_filings_pkey;
alter table public.sec_filings add primary key (accession_no, cik);

-- A few filings are accepted weeks or years after their filing date (paper filings,
-- re-submissions). Use the filing date (09:00 ET) for those, so session_date stays near the event.
create or replace function public.sec_event_ts(accepted_at timestamptz, filed_date date)
returns timestamptz language sql immutable set search_path = '' as $$
    select case
        when accepted_at is null or accepted_at > filed_date + interval '5 days'
            then (filed_date::timestamp + time '09:00') at time zone 'America/New_York'
        else accepted_at end
$$;

create or replace view public.sec_filings_by_security with (security_invoker = true) as
select c.security_id, f.*,
       public.session_for_ts(public.sec_event_ts(f.accepted_at, f.filed_date)) as session_date
from public.sec_filings f
join public.security_cik c using (cik);

revoke all on function public.session_for_ts(timestamptz) from public, anon, authenticated;
revoke all on function public.sec_event_ts(timestamptz, date) from public, anon, authenticated;
grant execute on function public.session_for_ts(timestamptz) to service_role;
grant execute on function public.sec_event_ts(timestamptz, date) to service_role;
