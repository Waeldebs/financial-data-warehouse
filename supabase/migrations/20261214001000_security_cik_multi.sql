-- A security can link to more than one registrant when a company re-domiciles under a new
-- holding company (Exxon Mobil Corp -> ExxonMobil Holdings Corp, 2026): both CIKs' filings
-- then show for every security of that company.
alter table public.security_cik drop constraint security_cik_pkey;
alter table public.security_cik add primary key (security_id, cik);
