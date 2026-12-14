# Financial data warehouse

A free-tier research warehouse for the S&P 500: daily IVV holdings since 2019, daily prices,
SEC filings and a 1-month S&P 500 futures series, plus an interactive dashboard. Everything needed
to rebuild and continue the project is in this repository; only the data lives in Supabase.

## Architecture

```
iShares IVV JSON ──> scripts/ishares_fetch.py ──> data/raw (gz) ──> scripts/ishares_load.py ─┐
Yahoo (yfinance) ──> scripts/yahoo_prices.py, scripts/sp500_futures.py ──────────────────────┼─> Supabase Postgres
SEC EDGAR ───────> scripts/sec_edgar.py ─────────────────────────────────────────────────────┘   (+ Storage bucket `raw`)
                                                                                                   │ read-only REST
                                                            dashboard/ (Node API + React/ECharts) <┘ ──> Claude artifact (static snapshot)
```

| Folder | Contents |
|---|---|
| `scripts/` | Python loaders (idempotent, resumable) |
| `supabase/migrations/` | full schema, functions and views, in order; apply to a new project to recreate it |
| `supabase/tests/` | read-only SQL validation queries |
| `dashboard/` | S&P 500 Intelligence Dashboard ([README](dashboard/README.md)) |
| `tests/` | unit tests and `run.sh` for every check ([README](tests/README.md)) |
| `docs/` | **[warehouse status](docs/WAREHOUSE_STATUS.md)** (completion, coverage, audits, gaps), methods and decisions ([METHODS](docs/METHODS.md)), [Claude app](docs/CLAUDE_APP.md), [SEC EDGAR](docs/SEC_EDGAR.md), [audit follow-up](docs/AUDIT_FOLLOWUP.md), [news plan](docs/plans/news-ingestion-plan.md), audit and review [reports](docs/reports/) |

## Status

Completion, coverage, row counts, audits and known gaps per dataset: **[docs/WAREHOUSE_STATUS.md](docs/WAREHOUSE_STATUS.md)**.
Refresh its numbers with `python scripts/warehouse_status.py` (read-only).

## Data sources

| Source | Data | Access |
|---|---|---|
| iShares (BlackRock) product-data API | IVV daily holdings 2019-01-02 on (~1.01M rows) | free, no key |
| Yahoo Finance via `yfinance` | daily OHLC, adjusted close, dividends, splits; `ES=F`, `^GSPC`, `^IRX` | free, unofficial |
| SEC EDGAR | filings (8-K, 10-K, 10-Q, ...) per CIK | free, contact User-Agent required |

## Quick start

```bash
git clone https://github.com/Waeldebs/financial-data-warehouse && cd financial-data-warehouse
cp .env.example .env          # fill in; never commit it
set -a; . ./.env; set +a      # scripts read plain environment variables
pip install -r requirements.txt
./tests/run.sh                # offline unit tests
```

New Supabase project: apply `supabase/migrations/*.sql` in filename order (Supabase CLI `supabase db push`
or the SQL editor), then run the loaders below in order: holdings, prices, futures, SEC.

### Secrets (environment variables, see `.env.example`)

| Variable | Used by |
|---|---|
| `SUPABASE_URL` | all loaders and the dashboard |
| `SUPABASE_SECRET_KEY` | Python loaders (secret / service_role key, writes) |
| `SUPABASE_KEY` | dashboard server (read access is enough; never sent to the browser) |
| `SEC_USER_AGENT` | `scripts/sec_edgar.py` ("Name email", SEC rule) |
| `DATABASE_URL` | `tests/run.sh sql` only |

No key, password or personal address is committed. In Claude cloud sessions the proxy injects the
Supabase key, so these can stay dummy values there.

### Loaders

```bash
python scripts/ishares_fetch.py --fund IVV --start 2019-01-01 && python scripts/ishares_load.py --fund IVV --upload-raw
python scripts/yahoo_prices.py --all                 # or --tickers AAPL,META; --retry-missing
python scripts/sp500_futures.py                      # --check for validation stats
python scripts/sec_edgar.py map && python scripts/sec_edgar.py fetch
```

### Dashboard

```bash
cd dashboard && npm install && npm run build && npm start   # http://localhost:8787
```

The Claude app version is a static snapshot of the same code: [docs/CLAUDE_APP.md](docs/CLAUDE_APP.md).

## Known issues

Open items are GitHub issues:
[#3](https://github.com/Waeldebs/financial-data-warehouse/issues/3) 99 IVV securities without Yahoo prices,
[#4](https://github.com/Waeldebs/financial-data-warehouse/issues/4) 23 unverifiable split events,
[#5](https://github.com/Waeldebs/financial-data-warehouse/issues/5) Yahoo pre-listing filler rows,
[#6](https://github.com/Waeldebs/financial-data-warehouse/issues/6) 2 bad OHLC rows,
[#7](https://github.com/Waeldebs/financial-data-warehouse/issues/7) weak identity check for short holdings,
[#8](https://github.com/Waeldebs/financial-data-warehouse/issues/8) forced reload rewrites rows,
[#9](https://github.com/Waeldebs/financial-data-warehouse/issues/9) 44 zero-price lines,
[#10](https://github.com/Waeldebs/financial-data-warehouse/issues/10) slow `price_vs_ivv`,
[#11](https://github.com/Waeldebs/financial-data-warehouse/issues/11) Yahoo is unofficial.
Also: missing IVV source dates and stale holiday files ([METHODS](docs/METHODS.md#2-missing-and-stale-dates)),
IVV weights are a proxy, and the Claude app snapshot does not auto-update.

## Datasets

### iShares fund holdings (IVV)
Daily holdings of the iShares Core S&P 500 ETF from 2019-01-01, from BlackRock's
product-data API (the same JSON the iShares product page uses).

IVV weights are a **proxy** for S&P 500 weights, not official index weights.
iShares publishes market value and weight only from 2024-03-27; earlier dates carry
shares and price, and `fund_holdings_detail.weight_pct_derived` computes the weight
from them (matches published weights to rounding where both exist).

```bash
pip install -r requirements.txt
python scripts/ishares_fetch.py --fund IVV --start 2019-01-01   # raw cache, skips cached dates
export SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SECRET_KEY=sb_secret_...
python scripts/ishares_load.py --fund IVV --upload-raw           # skips dates already loaded
```

Both scripts are idempotent and resumable: rerun them any time; only new or changed
dates are processed. Each date is written atomically by `ingest_fund_holdings()`.

### Daily prices (Yahoo Finance via yfinance)
Daily OHLC, adjusted close, volume, dividends and splits from 2019-01-02 for the
equity securities already in the warehouse (every IVV constituent since 2019,
including those that left the index).

```bash
python scripts/yahoo_prices.py --tickers AAPL,META,BRK.B   # any historical IVV ticker
python scripts/yahoo_prices.py --all                       # whole universe
```

- **Symbol resolution**: each security's as-reported IVV tickers (newest first) are
  converted to Yahoo symbols (`BRK B`/`BRK.B` -> `BRK-B`) and tried in order. A symbol is
  accepted only if Yahoo's close, un-adjusted for later splits, matches IVV's own price
  on >= 90% of shared dates (within 1%). This handles ticker changes (FB -> META) and
  rejects reused tickers (e.g. `PARA` now returns a different price history).
- **Renamed companies**: if a security's own tickers fail, tickers of securities IVV
  reported under the same company name are tried (BBT -> TFC, FLT -> CPAY).
- **Delisted names** Yahoo no longer serves (TWTR, ATVI, ...) are recorded as
  `not_found` (or `mismatch` when Yahoo keeps only a 1-day stub) in `security_price_map`,
  with IVV days, missing days and >1% discrepancy days. Retry them with `--retry-missing`.
  Their IVV prices stay available, unmixed, in the view `ivv_security_prices`;
  `price_vs_ivv` compares the two sources day by day (split-aware).
- **Storage guard**: the loader checks the database size every 25 securities and stops
  above `--max-db-mb` (default 450). Mappings are saved every 10 securities, so an
  interrupted run resumes where it stopped.
- **Spin-offs**: Yahoo books spin-offs as fractional "splits" (GE 1.04, 1.281, 1.253).
  Do not use `stock_splits` to adjust share counts without checking the ratio.
- **Listings, not securities**: prices are stored once per Yahoo listing
  (`price_series`). Several securities can share one (ISIN changes: GE 2021, XOM 2026).
- **Incremental**: mapped securities fetch only the last 10 days. If any overlapping
  value changed (a new dividend re-bases Yahoo's adjusted close) or a new action
  appears, the full history is refetched. Rows are only rewritten when they changed
  (adjusted close within 1e-5 counts as unchanged: Yahoo jitters ~1e-6 between calls),
  so re-runs write nothing. Rows dated today or later are dropped (unfinished session).
- **Conventions** (Yahoo's): open/high/low/close and dividends are split-adjusted;
  `adj_close` is split- and dividend-adjusted; split value = new shares per old share.

Validation: `supabase/tests/daily_prices_checks.sql` (missing sessions, OHLC sanity,
nulls, adjusted-close jumps outside dividend dates). Every `bad_*` column should be 0.

## Schema (`supabase/migrations`)

| Table | Grain |
|---|---|
| `data_sources` | one row per provider (iShares) |
| `funds` | one row per fund (IVV), with the provider's own id |
| `securities` | one row per instrument; `security_key` = ISIN, else CUSIP, else SEDOL, else asset class\|ticker\|name |
| `security_attributes` | each distinct as-reported version of ticker/name/sector/exchange/country/currency, with first/last seen dates (keeps ticker changes) |
| `fund_holding_dates` | ingestion ledger: one row per fund and date, `loaded` or `no_data`, row count, weight sum, source URL, raw SHA-256 |
| `fund_holdings` | one row per fund, date and security: shares, price, market value, weights, etc. |

Views: `fund_holdings_detail` (everything joined, plus derived weights) and
`security_ticker_history`. Raw source files are archived in the private Storage bucket `raw`.

| Table (prices) | Grain |
|---|---|
| `price_series` | one row per vendor listing (e.g. Yahoo `BRK-B`); also the load ledger: first/last date, rows, last fetch |
| `security_price_map` | one row per security and vendor: `verified` listing, or `not_found` / `mismatch`, with symbols tried and match stats vs IVV prices |
| `daily_prices` | one row per listing and trading day: OHLC, adj close, volume |
| `corporate_actions` | one row per listing, ex-date and type (`dividend`, `split`) |

View: `security_daily_prices` (security -> verified listing -> daily rows, with
`dividends` and `stock_splits` columns like yfinance).

Audit follow-up, stale-snapshot rule, weight methodology and open issues:
[`docs/AUDIT_FOLLOWUP.md`](docs/AUDIT_FOLLOWUP.md).


| Table (other) | Grain |
|---|---|
| `security_cik`, `sec_cik_state` | security -> SEC CIK map (`ticker`/`name`/`manual`), per-CIK fetch state |
| `sec_filings` | one row per SEC filing (form, dates, 8-K items, link); view `sec_filings_by_security` |
| `news_articles`, `news_article_securities`, `news_fetch_log` | headline news (schema only, not loaded yet) |
| `futures_contracts`, `daily_rates` | ES contract calendar; daily rates (`^IRX`); view `sp500_futures_1m` |
| `fund_daily_totals` | fund total per date (weight denominator); views `fund_session_dates`, `yahoo_coverage_by_date`, `ivv_security_prices`, `price_vs_ivv` |

Methods (weights, stale dates, split vs spin-off, futures): [`docs/METHODS.md`](docs/METHODS.md).

### S&P 500 futures, constant 1-month maturity (view `sp500_futures_1m`)
E-mini S&P 500 futures (ES) expire quarterly, so on most days no contract has exactly one
month left. The view gives one price per S&P 500 session at a constant 30-day maturity.

```bash
python scripts/sp500_futures.py            # load / refresh (idempotent; run daily)
python scripts/sp500_futures.py --check    # validation stats
```

- **Inputs (Yahoo)**: `ES=F` front-month future, `^GSPC` index, `IVV` distributions in
  `daily_prices`/`corporate_actions`; `^IRX` 13-week T-bill yield (can be negative) in
  `daily_rates`. ES calendar in `futures_contracts`: final settlement = third Friday, or the
  preceding business day when that is an exchange holiday (Good Friday, Juneteenth observed;
  computed by rule, e.g. ESM26 -> 2026-06-18, ESM27 -> 2027-06-17).
- **Method**: `price_1m = F_front * exp(market_carry * (30 - tau) / 365)`, tau = calendar days
  to the front contract's final settlement: the traded price moved along the carry curve to
  30 days. `market_carry` = mean ES-implied carry `ln(F/S)*365/tau` over the last 60 sessions
  (rows with tau >= 30, each clipped to model carry +/- 3%); past data only, no look-ahead.
  `ES=F` keeps the expiring contract through final settlement and that day's bar is
  unreliable, so on those 31 days `price_1m = S * exp(market_carry * 30/365)`.
- **Model columns**: `rate` r (from ^IRX), `dividend_yield` q (last 4 quarterly IVV
  distributions / price), `carry` = r - q, `fair_value_1m = S * exp((r - q) * 30/365)`.
  The T-bill model is ~0.5%/yr below the carry priced in ES (futures financing is above
  T-bills), so `fair_value_1m` reads a few bp low; that is why `price_1m` uses `market_carry`.
- **Validation (2019-2026)**: against true interpolation between `ES=F` and `ESZ26`
  (Jun-Sep 2026, 62 days, the only period Yahoo still serves a second contract): median
  gap 0.8 bp, max 8.5 bp. Against `fair_value_1m`: median +3 bp, p95 |gap| 18 bp.
- **Idempotency**: `ES=F`, `^GSPC`, `IVV` and listed contracts go through `ingest_price_series`
  (unchanged rows are not rewritten; corporate actions are only replaced when Yahoo removed
  one). `daily_rates` and `futures_contracts` are compared with the stored rows and only new
  or changed rows are sent. `--check-idempotent` proves it (dry run, exit 1 on any rewrite of
  a settled row); checked 2026-12-13: a second run rewrote 0 rows.
- **Tests**: `supabase/tests/sp500_futures_checks.sql` (data quality), unit tests for the
  contract calendar in `tests/test_units.py`; see `tests/README.md`.
- **Limits**: Yahoo's futures daily close is not synchronous with the 16:00 ET index close,
  so `implied_carry` on a single day is noisy (large in March 2020); `market_carry`
  averages it out. Yahoo drops expired contracts, so listed contracts (`ESZ26.CME`, ...)
  are stored from now on for real interpolation later.
