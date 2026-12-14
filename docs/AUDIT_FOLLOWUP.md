# Audit follow-up (audit of 2026-12-13)

Migrations: `20261213220000_audit_fixes.sql`, `20261213221000_stale_snapshot_rule.sql`,
`20261213222000_coverage_view_fast.sql`, `20261213223000_split_classifier_by_listing.sql`. Loader: `scripts/yahoo_prices.py`.

## Fixed

| # | Issue | Fix |
|---|---|---|
| 1 | 9 stale holiday snapshots counted as trading days | `fund_holding_dates.is_session`. Rule (IVV data only): every line present the day before (>= 95% of lines) has an identical price. Flags exactly the 9 dates; the 1,988 remaining sessions equal the Yahoo trading calendar. Raw rows kept. `fund_holdings_detail` and `fund_session_dates` show sessions only. Maintained by `ingest_fund_holdings` for each loaded date and the next one. |
| 2 | Transient Yahoo errors saved as permanent failures | Exponential backoff (2-64 s), rate-limit waits (60 s+), a second request before "no data" or a truncated history is accepted. `--retry-missing` re-checks only failures. Failure `reason`: `no_data`, `stub_only` (Yahoo keeps only the last day of a delisted listing: AES, AVB, EA, ...), `too_short`, `price_mismatch`. Re-checked: all failures reproduce. |
| 3 | Successor tickers not tried | Candidates from securities with the same reported name or CUSIP issuer code, tried after the security's own tickers. Identity guard: the candidate must not have been held by IVV at the same time (> 5 days overlap = other share class/company), and must match IVV prices on >= 98% of >= 20 shared days. `match_method` records how. Recovered: BBT->TFC, FLT->CPAY. |
| 4 | Spin-offs booked as splits | `corporate_actions.split_class` from IVV's own share count across the ex-date (`classify_splits()`), summed over every security on the same listing so splits that came with a new ISIN count (GE 2021, LRCX, SMCI, ANET, AMCR, DD 2026, AIV, SLG): `split` when units change by the ratio, `spinoff` when unchanged. 62 split, 36 spin-off, 23 unverified. Since 2026-12-14 the ratio is the best of the last two sessions before vs the first two on/after the ex-date, because IVV sometimes books a split one session early (COO 2024-02-20 x4, SNDK 2026-11-20 x8). `security_daily_prices` exposes `stock_splits`, `spinoff_adjustment`, `split_unverified` separately. |
| 5 | Weight methodology | Standard weight = derived (units x price / fund total) on every date; `weight_pct_published` and `weight_diff_pp` kept separately (max diff 0.0233 pp, p99 0.005 pp over 344k rows). Lines without a published weight (338 equity rows after 2024-03-27) are pending corporate-action lines (WI, warrants, acquired names). |
| 6 | Detail view not filterable | Fund totals stored in `fund_daily_totals` (one row per date); the view has no window function, so a `security_id` filter uses the index. |
| 7 | Table bloat from no-op upserts | Securities/attribute upserts only write when something changes (reload test: 0 updates). `VACUUM FULL`: 12.5 MB -> 0.7 MB. |
| 8 | Reload did not revert attribute ranges | Reload recomputes first/last seen of attribute versions the date no longer uses and deletes unused ones. |
| 9 | Attribute could belong to another security | Composite FK `fund_holdings (attribute_id, security_id) -> security_attributes`. |
| 10 | Full price refresh kept rows Yahoo dropped | Full refresh deletes rows inside the refreshed date range that Yahoo no longer returns. |
| - | Security counts | 760 securities = 718 equity + 42 other (33 futures, 5 collateral, 3 cash, 1 money market). 718 equity = 711 with a ticker + 7 without (cash-accrual, dummy and corporate-action lines). 711 = rows in `security_price_map`. "710" = 711 minus one whose only ticker is an internal id (OXY warrant). |
| - | Coverage by weight | `yahoo_coverage_by_date`: verified Yahoo prices cover 98.04% of IVV equity value on average (2019-20: 96.0%, 2025-26: 99.6%, worst 93.7% on 2019-01-29). Missing names: 99 securities, ~1.95% of average weight (largest: ATVI, PXD, WBA, UTX, DFS, HES). |

## Overnight hardening (2026-12-14)

- One command runs everything: `python scripts/run_checks.py [--idempotency]` (or `tests/run.sh checks|idempotency`). 29 database checks (`public.dq_run`), see tests/README.md.
- #6 fixed: the price loader repairs impossible OHLC bars (high/low widened to cover open/close; UA and HUBB 2021-05-05) and logs Yahoo's original value in `price_corrections`. Check `ohlc_impossible` fails if any come back.
- Bad IVV prices: `holding_price_flags` (IP 2026-12-04 at 23.66 vs ~32). Facts unchanged; check `ivv_vs_yahoo_return_gaps` ignores flagged lines and finds no other gaps over 15%.
- Split classifier: early/late split bookings (COO, SNDK) now classified as splits.
- #8 (diff-based reload): migration `20261214031000_holdings_diff_reload.sql` written, needs a Supabase confirmation to apply (it deletes vanished lines), so it is not applied yet.
- Every price load writes one `price_load_log` row per listing: inserted/updated/deleted bars, historical (older than 7 days) OHLCV changes vs adj-close-only changes, and up to 5 old/new samples. Check `historical_bars_changed_30d` warns on any historical OHLCV change. The 00:11 UTC re-fetch on 2026-12-14 that changed history without a trace was the UA/HUBB OHLC repair (2 `low` values on 2021-05-05, see `price_corrections`). The first two log rows (log_id 1-2) have wrong insert counts from an unordered paging bug, fixed before merge (`get_all` now requires an order).
- Still open (low): two securities on one listing held the same day (STX 2021-05-19, COO 2024-02-16) are summed in per-listing unit totals.

## Open issues

Tracked as GitHub issues: #3 (99 securities without Yahoo prices), #4 (23 unverified
split events, incl. HON 2026-06-29 for manual review), #5 (pre-listing filler rows),
#6 (2 OHLC rows, fixed 2026-12-14), #7 (short-holding identity), #8 (forced reload rewrites),
#9 (zero-price lines), #10 (slow `price_vs_ivv`), #11 (unofficial Yahoo API).
