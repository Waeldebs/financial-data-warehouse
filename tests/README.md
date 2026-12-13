# Tests

```bash
pip install -r requirements.txt
./tests/run.sh            # offline Python unit tests (default, no secrets needed)
./tests/run.sh sql        # data validation against the live warehouse (DATABASE_URL, psql, SUPABASE_SECRET_KEY)
./tests/run.sh dashboard  # dashboard type check + smoke test (SUPABASE_KEY, Node 22+)
./tests/run.sh all
```

| Test | Where | What |
|---|---|---|
| Unit | `tests/test_units.py` | iShares parsing and security keys, Yahoo symbol/jitter/split matching, ES contract calendar (Good Friday / Juneteenth rules, observed roll dates), changed-rows-only upserts, SEC name helpers |
| Data checks | `supabase/tests/daily_prices_checks.sql` | missing sessions, OHLC sanity, nulls, adjusted-close jumps; every `bad_*` column should be 0 |
| Futures data | `supabase/tests/sp500_futures_checks.sql` | `sp500_futures_1m`: missing/duplicate sessions, nulls, tau range, rolls only after final settlement, settlements are sessions, plausible r/q/carry, price vs fair value and index moves, stale ES bars, freshness; every `bad_*` should be 0 |
| Futures stats | `python scripts/sp500_futures.py --check` | `sp500_futures_1m` vs fair value, implied vs model carry by year |
| Futures idempotency | `python scripts/sp500_futures.py --check-idempotent` | dry run against Yahoo + warehouse; exits 1 if a re-run would rewrite any row older than 7 days (Yahoo may revise the latest bars) |
| Dashboard | `dashboard/server/test/smoke.ts` (`npm run smoke`) | loads the warehouse and prints coverage, concentration and index totals |
