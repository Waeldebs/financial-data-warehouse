# Methods and decisions

How the warehouse turns raw sources into numbers, and why. Details and history:
[`AUDIT_FOLLOWUP.md`](AUDIT_FOLLOWUP.md), [`SEC_EDGAR.md`](SEC_EDGAR.md), audit reports in
[`reports/`](reports/).

## 1. Holdings weights (IVV proxy for S&P 500)

IVV (iShares Core S&P 500 ETF) holdings stand in for S&P 500 constituents and weights. They are
**not** official S&P index weights.

- **Standard weight** (every date): `weight_pct_derived = units_held x price / fund total market value x 100`,
  with the fund total stored once per date in `fund_daily_totals`. Exposed in `fund_holdings_detail`.
- iShares publishes its own `weight_pct` and market value only from **2024-03-27**. Where both exist they are kept
  side by side (`weight_pct_published`, `weight_diff_pp`): max difference 0.0233 pp, p99 0.005 pp.
- Why derived everywhere: one consistent definition across 2019-2026 instead of a break in 2024.
- Reconstructed index and sector returns (dashboard): previous-session derived weights x Yahoo adjusted-close
  returns, renormalised over covered equities.

## 2. Missing and stale dates

- Source: one iShares JSON file per business day from 2019-01-01. Holidays return 0 rows (`no_data` in the
  ledger `fund_holding_dates`).
- **Missing at source** (real NYSE sessions with no IVV file): 2019-09-27, 2019-10-01..04, 2019-10-08..10,
  2019-10-14, 2022-07-08. They stay missing; nothing is filled in.
- **Stale files**: iShares also publishes a copy of the previous day on some NYSE holidays (2019-02-18,
  2021-11-25, 2025-01-09, 2026-06-19, ...). Rule: a date is *not* a session when at least 95% of the lines
  present the day before have an identical price. This flags exactly 9 dates; `fund_holding_dates.is_session`
  stores the result, raw rows are kept. The remaining 1,988 sessions match the Yahoo trading calendar.
- Use `fund_session_dates` / `fund_holdings_detail` (sessions only) for analysis. For a true trading calendar
  use the dates in `daily_prices`, not IVV dates.

## 3. Splits vs spin-offs

Yahoo books spin-offs as fractional "splits" (e.g. GE 1.04, 1.281, 1.253), so `stock_splits` cannot be used
blindly. `classify_splits()` checks each Yahoo split against IVV's own share count across the ex-date, summed
over every security on the same listing (so splits that came with a new ISIN count: GE 2021, LRCX, SMCI, ...):

- `r` = IVV units after / units before; `v` = Yahoo split value.
- `split` when `|ln r - ln v| < 0.05` (units moved by the ratio).
- `spinoff` when `|ln r| < 0.05` (units unchanged).
- `unverified` otherwise or when IVV has no units on both sides (issue #4; HON 2026-06-29 needs a manual look).

Result: 60 split, 38 spin-off, 23 unverified. Stored in `corporate_actions.split_class` and `ivv_units_ratio`;
`security_daily_prices` exposes `stock_splits`, `spinoff_adjustment` and `split_unverified` separately.

## 4. Price matching (Yahoo vs IVV)

A Yahoo symbol is accepted for a security only if its close, multiplied back by later splits, matches IVV's
reported price within 1% on at least 90% of shared trading days (98% on >= 20 days for successor tickers).
This handles ticker changes (FB -> META) and rejects reused tickers (PARA). Unmatched securities keep IVV's own
prices in `ivv_security_prices` (issue #3).

## 5. S&P 500 futures at constant 1-month maturity

View `sp500_futures_1m`, loader `scripts/sp500_futures.py`.

- `price_1m = F_front x exp(market_carry x (30 - tau) / 365)` (since PR 21)
  - `F_front`: Yahoo `ES=F` front-month E-mini close.
  - `tau`: calendar days to the front contract's final settlement (third Friday of Mar/Jun/Sep/Dec, or the
    business day before when that Friday is an exchange holiday: Good Friday, Juneteenth observed).
  - `market_carry`: mean ES-implied carry over the last 60 sessions with `tau >= 30` (no look-ahead, clipped).
- Model columns are kept for comparison: `r` = 13-week T-bill (`^IRX`, table `daily_rates`), `q` = last 4
  quarterly IVV payments / price. The T-bill model runs ~0.5%/yr below the market carry (futures financing
  is above T-bills), which is why it is not used for `price_1m`.
- On final-settlement days `ES=F` still shows the expiring contract (bad bar), so a fair value from the
  `^GSPC` close is used (`method = 'fair_value_expiry_day'`).
- Validation vs true interpolation between two listed contracts (Jun-Sep 2026): median 0.8 bp, max 8.5 bp.
- Limits: Yahoo's futures close is not synchronous with the 16:00 ET index close. Yahoo drops expired
  contracts, so listed contracts (`ESZ26.CME`, ...) are stored from now on to allow real interpolation later.

## 6. Other decisions

- **Free sources only** (iShares, Yahoo via yfinance, SEC EDGAR); no paid data without the owner's approval.
  Yahoo is unofficial (issue #11).
- **Supabase free tier (500 MB DB)**: loaders check DB size and stop above `--max-db-mb` (default 450).
  Raw source files go to the private Storage bucket `raw`.
- **Idempotent loaders**: every script can be re-run; only new or changed data is written.
- **Security**: RLS on every table, views are `security_invoker`, writes need the service (secret) key, the
  dashboard is read-only (GET-only PostgREST client).
- **News**: plan in [`plans/news-ingestion-plan.md`](plans/news-ingestion-plan.md). SEC filings are built;
  headline news (Alpaca) is not.
