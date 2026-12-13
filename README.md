# Financial data warehouse

Supabase (Postgres) storage, Python ingestion scripts, SQL migrations.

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
- **Limits**: Yahoo's futures daily close is not synchronous with the 16:00 ET index close,
  so `implied_carry` on a single day is noisy (large in March 2020); `market_carry`
  averages it out. Yahoo drops expired contracts, so listed contracts (`ESZ26.CME`, ...)
  are stored from now on for real interpolation later.
