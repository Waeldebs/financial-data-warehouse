-- Company news and SEC filings, linked to the existing securities table.
-- Plan: https://claude.ai/artifact/EWTeZ7KSdcoVx1Ptbzo9vg
--
-- Two sources:
--   sec_edgar        SEC EDGAR submissions API (8-K, 10-K, 10-Q, 20-F, 6-K, 40-F and amendments).
--   alpaca_benzinga  Alpaca News API (Benzinga headlines). Tables created now, loaded later.
--
-- Filings are stored once per CIK (GOOG and GOOGL share one CIK); security_cik links
-- securities to CIKs. News rows hold headline + link + metadata only (no text), and only
-- articles tagged with a ticker that was in IVV on that day; raw API pages go gzipped to
-- the private Storage bucket `raw`.
--
-- Session mapping (view sec_filings_by_security): an item accepted after 16:00 US/Eastern, or on a
-- non-session day, belongs to the next IVV session date (fund_holding_dates.is_session).

insert into public.data_sources (code, name, base_url) values
    ('sec_edgar', 'SEC EDGAR submissions API', 'https://data.sec.gov'),
    ('alpaca_benzinga', 'Alpaca News API (Benzinga)', 'https://data.alpaca.markets')
on conflict (code) do nothing;

-- Security -> SEC registrant. A CIK can serve several securities (share classes, ISIN changes).
create table public.security_cik (
    security_id    integer primary key references public.securities on delete cascade,
    cik            integer not null,
    edgar_name     text,
    match_method   text not null check (match_method in ('ticker', 'name', 'manual')),
    matched_value  text,               -- the ticker or name that matched
    checked_at     timestamptz not null default now()
);
create index security_cik_cik_idx on public.security_cik (cik);

-- Per-CIK fetch ledger (incremental runs only re-read the 'recent' block).
create table public.sec_cik_state (
    cik               integer primary key,
    edgar_name        text,
    filings_loaded    integer not null default 0,
    last_filed_date   date,
    last_fetched_at   timestamptz,
    full_history_done boolean not null default false
);

-- One row per filing (only the forms listed above, filed 2019-01-01 or later).
create table public.sec_filings (
    accession_no  text primary key,                 -- 0000320193-20-000096
    cik           integer not null,
    form          text not null,
    filed_date    date not null,
    accepted_at   timestamptz,                      -- acceptanceDateTime
    report_date   date,
    items         text[],                           -- 8-K item codes, e.g. {2.02,9.01}
    primary_doc   text,
    size_bytes    integer
);
create index sec_filings_cik_date_idx on public.sec_filings (cik, filed_date);
create index sec_filings_date_idx on public.sec_filings (filed_date);

-- News headlines (Alpaca/Benzinga). ~250 bytes per row with indexes.
create table public.news_articles (
    article_id    bigint generated always as identity primary key,
    source_id     smallint not null references public.data_sources,
    provider_id   text not null,
    published_at  timestamptz not null,
    updated_at    timestamptz,
    headline      text not null,
    url           text,
    publisher     text,
    n_symbols     smallint not null default 0,
    unique (source_id, provider_id)
);
create index news_articles_published_idx on public.news_articles (published_at);

create table public.news_article_securities (
    article_id   bigint not null references public.news_articles on delete cascade,
    security_id  integer not null references public.securities on delete cascade,
    symbol_raw   text not null,
    primary key (article_id, security_id)
);
create index news_article_securities_sec_idx on public.news_article_securities (security_id, article_id);

-- Fetch windows for backfill / incremental runs (both sources).
create table public.news_fetch_log (
    source_id     smallint not null references public.data_sources,
    scope         text not null,          -- 'all' (date-window mode) or a CIK / symbol
    window_start  timestamptz not null,
    window_end    timestamptz not null,
    rows_fetched  integer not null default 0,
    rows_kept     integer not null default 0,
    status        text not null check (status in ('ok', 'error')),
    note          text,
    fetched_at    timestamptz not null default now(),
    primary key (source_id, scope, window_start, window_end)
);

alter table public.security_cik             enable row level security;
alter table public.sec_cik_state            enable row level security;
alter table public.sec_filings              enable row level security;
alter table public.news_articles            enable row level security;
alter table public.news_article_securities  enable row level security;
alter table public.news_fetch_log           enable row level security;

-- Next IVV session on or after a timestamp, using the 16:00 US/Eastern close.
create or replace function public.session_for_ts(ts timestamptz)
returns date language sql stable set search_path = '' as $$
    select min(d.as_of_date)
    from public.fund_holding_dates d
    join public.funds f using (fund_id)
    where f.ticker = 'IVV' and d.is_session
      and d.as_of_date >= case
            when (ts at time zone 'America/New_York')::time >= time '16:00'
                then (ts at time zone 'America/New_York')::date + 1
            else (ts at time zone 'America/New_York')::date end
$$;

-- Filings per security, mapped to the session they can first affect.
create view public.sec_filings_by_security with (security_invoker = true) as
select c.security_id, f.*,
       public.session_for_ts(coalesce(f.accepted_at, f.filed_date::timestamptz)) as session_date
from public.sec_filings f
join public.security_cik c using (cik);
