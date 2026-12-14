# Tests

```bash
pip install -r requirements.txt
./tests/run.sh            # offline Python unit tests (default, no secrets needed)
./tests/run.sh checks         # unit + 30 data-quality checks in the database (SUPABASE_SECRET_KEY only)
./tests/run.sh idempotency    # checks + loader re-run must change nothing
./tests/run.sh sql        # data validation against the live warehouse (DATABASE_URL, psql, SUPABASE_SECRET_KEY)
./tests/run.sh dashboard  # dashboard type check + smoke test (SUPABASE_KEY, Node 22+)
./tests/run.sh all
```

| Test | Where | What |
|---|---|---|
| Unit | `tests/test_units.py` | iShares parsing and security keys, Yahoo symbol/jitter/split matching, ES contract calendar (Good Friday / Juneteenth rules, observed roll dates), changed-rows-only upserts, SEC name helpers |
| Data quality | `public.dq_run` via `scripts/run_checks.py` | 30 pass/warn/fail checks in 3 groups (holdings, prices, security): ledgers vs facts, stale snapshots, calendar gaps, impossible OHLC, adj-factor moves off dividends, IVV-vs-Yahoo return gaps, coverage, RLS/anon grants. Heavy checks run in slices (`name@k/n`) to stay under the API's 8 s statement timeout |
| Idempotency | `scripts/run_checks.py --idempotency` | fingerprints 9 tables (order-independent hash of every row), re-runs the holdings loader on cached dates and `yahoo_prices.py` (incremental and `--full`) on 5 tickers, asserts identical fingerprints and zero writes to stable tables |
| Data checks (psql) | `supabase/tests/daily_prices_checks.sql` | missing sessions, OHLC sanity, nulls, adjusted-close jumps; every `bad_*` column should be 0 |
| Futures data | `supabase/tests/sp500_futures_checks.sql` | `sp500_futures_1m`: missing/duplicate sessions, nulls, tau range, rolls only after final settlement, settlements are sessions, plausible r/q/carry, price vs fair value and index moves, stale ES bars, freshness; every `bad_*` should be 0 |
| Futures stats | `python scripts/sp500_futures.py --check` | `sp500_futures_1m` vs fair value, implied vs model carry by year |
| Futures idempotency | `python scripts/sp500_futures.py --check-idempotent` | dry run against Yahoo + warehouse; exits 1 if a re-run would rewrite any row older than 7 days (Yahoo may revise the latest bars) |
| Dashboard | `dashboard/server/test/smoke.ts` (`npm run smoke`) | loads the warehouse and prints coverage, concentration and index totals |

## Known exceptions (reviewed, documented in the checks)

- `negative_unit_lines` 6: small residual sells on exit days, as published by iShares.
- `extreme_daily_moves` 49: reviewed 2026-12-14, all real high-volume events (PCG 2019, oil crash 2020-03-09, CVNA, NKTR, MRNA...).
- `flat_zero_volume_bars`: Yahoo pre-listing filler (issue #5), warn only.
- Bad IVV prices are listed in `holding_price_flags` (IP 2026-12-04) and skipped by `ivv_vs_yahoo_return_gaps`.
- Impossible Yahoo OHLC bars are repaired by the loader (`repair_ohlc`); the vendor's original values are kept in `price_corrections`.
