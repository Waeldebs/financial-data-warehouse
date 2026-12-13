-- Fund holdings warehouse: sources, funds, securities (with as-reported attribute
-- history) and daily holdings. Designed for IVV first; any other fund or issuer is
-- a new row in data_sources / funds, not a new table.

-- 1. Reference tables --------------------------------------------------------

create table public.data_sources (
    source_id   smallint generated always as identity primary key,
    code        text not null unique,                -- e.g. 'ishares'
    name        text not null,
    base_url    text,
    created_at  timestamptz not null default now()
);

create table public.funds (
    fund_id         smallint generated always as identity primary key,
    ticker          text not null unique,            -- e.g. 'IVV'
    name            text not null,
    source_id       smallint not null references public.data_sources,
    source_fund_ref text not null,                   -- the source's own id (iShares portfolioId)
    product_url     text,
    benchmark       text,
    created_at      timestamptz not null default now(),
    unique (source_id, source_fund_ref)
);

-- 2. Securities ----------------------------------------------------------------
-- One row per instrument. security_key is the stable identity across dates and
-- ticker changes: ISIN, else CUSIP, else SEDOL, else asset class|ticker|name
-- (cash, futures, money-market lines have no identifiers).
create table public.securities (
    security_id   integer generated always as identity primary key,
    security_key  text not null unique,
    isin          text,
    cusip         text,
    sedol         text,
    asset_class   text,
    security_type text,
    created_at    timestamptz not null default now()
);
create index securities_isin_idx  on public.securities (isin)  where isin  is not null;
create index securities_cusip_idx on public.securities (cusip) where cusip is not null;

-- Attributes exactly as the source reported them. A new row appears whenever any
-- attribute changes (ticker change, rename, sector reclassification), so the
-- history is preserved. first_seen / last_seen give each version's date range.
create table public.security_attributes (
    attribute_id integer generated always as identity primary key,
    security_id  integer not null references public.securities on delete cascade,
    ticker       text,
    name         text,
    sector       text,
    exchange     text,
    country      text,
    currency     text,
    attr_hash    text not null,
    first_seen   date not null,
    last_seen    date not null,
    unique (security_id, attr_hash),
    check (first_seen <= last_seen)
);
create index security_attributes_ticker_idx on public.security_attributes (ticker);

-- 3. Daily holdings (fact table) -----------------------------------------------

-- One row per fund and date that was ingested, including holidays with no data.
-- This is the ingestion ledger: coverage, row counts, raw-file checksum, source URL.
create table public.fund_holding_dates (
    fund_id       smallint not null references public.funds,
    as_of_date    date not null,
    status        text not null check (status in ('loaded', 'no_data')),
    row_count     integer not null default 0,
    weight_sum    numeric,                          -- sum of published weights (null before mid-2024)
    source_url    text not null,
    raw_sha256    text not null,
    fetched_at    timestamptz,
    loaded_at     timestamptz not null default now(),
    primary key (fund_id, as_of_date)
);

create table public.fund_holdings (
    fund_id             smallint not null,
    as_of_date          date not null,
    security_id         integer not null references public.securities,
    attribute_id        integer not null references public.security_attributes,
    position            smallint not null,           -- order in the source file
    units_held          numeric,
    price               numeric,
    market_value        numeric,                     -- published (null before mid-2024)
    notional_value      numeric,                     -- published (null before mid-2024)
    weight_pct          numeric,                     -- published market weight, % of fund
    notional_weight_pct numeric,
    fx_rate             numeric,
    accrual_date        date,
    primary key (fund_id, as_of_date, security_id),
    foreign key (fund_id, as_of_date) references public.fund_holding_dates on delete cascade
);
create index fund_holdings_security_idx on public.fund_holdings (security_id, as_of_date);

-- 4. Security: server-side only. RLS on with no policies blocks anon/authenticated;
--    the loader uses the service role, which bypasses RLS.
alter table public.data_sources        enable row level security;
alter table public.funds               enable row level security;
alter table public.securities          enable row level security;
alter table public.security_attributes enable row level security;
alter table public.fund_holding_dates  enable row level security;
alter table public.fund_holdings       enable row level security;

-- 5. Seed ------------------------------------------------------------------------
insert into public.data_sources (code, name, base_url)
values ('ishares', 'BlackRock iShares', 'https://www.ishares.com');

insert into public.funds (ticker, name, source_id, source_fund_ref, product_url, benchmark)
select 'IVV', 'iShares Core S&P 500 ETF', source_id, '239726',
       'https://www.ishares.com/us/products/239726/ishares-core-sp-500-etf', 'S&P 500'
from public.data_sources where code = 'ishares';
