# Audit follow-up (audit of 2026-12-13)

Migrations: `20261213220000_audit_fixes.sql`, `20261213221000_stale_snapshot_rule.sql`,
`20261213222000_coverage_view_fast.sql`. Loader: `scripts/yahoo_prices.py`.

## Fixed

| # | Issue | Fix |
|---|---|---|
| 1 | 9 stale holiday snapshots counted as trading days | `fund_holding_dates.is_session`. Rule (IVV data only): every line present the day before (>= 95% of lines) has an identical price. Flags exactly the 9 dates; the 1,988 remaining sessions equal the Yahoo trading calendar. Raw rows kept. `fund_holdings_detail` and `fund_session_dates` show sessions only. Maintained by `ingest_fund_holdings` for each loaded date and the next one. |
| 2 | Transient Yahoo errors saved as permanent failures | Exponential backoff (2-64 s), rate-limit waits (60 s+), a second request before "no data" or a truncated history is accepted. `--retry-missing` re-checks only failures. Failure `reason`: `no_data`, `stub_only` (Yahoo keeps only the last day of a delisted listing: AES, AVB, EA, ...), `too_short`, `price_mismatch`. Re-checked: all failures reproduce. |
| 3 | Successor tickers not tried | Candidates from securities with the same reported name or CUSIP issuer code, tried after the security's own tickers. Identity guard: the candidate must not have been held by IVV at the same time (> 5 days overlap = other share class/company), and must match IVV prices on >= 98% of >= 20 shared days. `match_method` records how. Recovered: BBT->TFC, FLT->CPAY. |
| 4 | Spin-offs booked as splits | `corporate_actions.split_class` from IVV's own share count across the ex-date (`classify_splits()`): `split` when units change by the ratio, `spinoff` when unchanged. 52 split, 37 spin-off, 32 unverified. `security_daily_prices` exposes `stock_splits`, `spinoff_adjustment`, `split_unverified` separately. |
| 5 | Weight methodology | Standard weight = derived (units x price / fund total) on every date; `weight_pct_published` and `weight_diff_pp` kept separately (max diff 0.0233 pp, p99 0.005 pp over 344k rows). Lines without a published weight (338 equity rows after 2024-03-27) are pending corporate-action lines (WI, warrants, acquired names). |
| 6 | Detail view not filterable | Fund totals stored in `fund_daily_totals` (one row per date); the view has no window function, so a `security_id` filter uses the index. |
| 7 | Table bloat from no-op upserts | Securities/attribute upserts only write when something changes (reload test: 0 updates). `VACUUM FULL`: 12.5 MB -> 0.7 MB. |
| 8 | Reload did not revert attribute ranges | Reload recomputes first/last seen of attribute versions the date no longer uses and deletes unused ones. |
| 9 | Attribute could belong to another security | Composite FK `fund_holdings (attribute_id, security_id) -> security_attributes`. |
| 10 | Full price refresh kept rows Yahoo dropped | Full refresh deletes rows inside the refreshed date range that Yahoo no longer returns. |
| - | Security counts | 760 securities = 718 equity + 42 other (33 futures, 5 collateral, 3 cash, 1 money market). 718 equity = 711 with a ticker + 7 without (cash-accrual, dummy and corporate-action lines). 711 = rows in `security_price_map`. "710" = 711 minus one whose only ticker is an internal id (OXY warrant). |
| - | Coverage by weight | `yahoo_coverage_by_date`: verified Yahoo prices cover 98.04% of IVV equity value on average (2019-20: 96.0%, 2025-26: 99.6%, worst 93.7% on 2019-01-29). Missing names: 99 securities, ~1.95% of average weight (largest: ATVI, PXD, WBA, UTX, DFS, HES). |

## Open (documented, not fixed)

1. **99 securities without Yahoo prices** (70 no data, 24 one-day stubs, 5 symbols reused by another company). IVV prices remain available, unmixed, in `ivv_security_prices`. Closing the gap needs another provider (not in scope yet).
2. **32 unverified split events**: IVV did not hold the security on both sides of the ex-date, or the share count moved for other reasons (ILMN 2024-06-25, GRAIL spin-off, coincided with a rebalance).
3. **Pre-listing filler rows**: Yahoo returns flat, zero-volume rows before some US listings (SW 667, FERG 309, AMCR 53; 1,046 rows). Kept as delivered.
4. **2 OHLC rows** where high/low do not bracket open/close (vendor data).
5. **Weak identity on very short holdings**: FTRE and MBGL were held by IVV for 1-4 days, so they were verified on 1-4 matching prices.
6. **Forced holdings reload** (`--force`) deletes and re-inserts that date's holdings rows by design (dead tuples until autovacuum).
7. **44 zero-price equity lines** (SIVB, SBNY, FRC, OXY warrants): derived weight 0, as reported by iShares.
8. **`price_vs_ivv` view is slow over the full table** (per-row split lookup); filter by `security_id`.
9. **Yahoo/yfinance is an unofficial API**: availability and history can change without notice.
