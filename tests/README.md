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
| Unit | `tests/test_units.py` | iShares parsing and security keys, Yahoo symbol/jitter/split matching, ES contract calendar, SEC name helpers |
| Data checks | `supabase/tests/daily_prices_checks.sql` | missing sessions, OHLC sanity, nulls, adjusted-close jumps; every `bad_*` column should be 0 |
| Futures | `python scripts/sp500_futures.py --check` | `sp500_futures_1m` vs fair value stats |
| Dashboard | `dashboard/server/test/smoke.ts` (`npm run smoke`) | loads the warehouse and prints coverage, concentration and index totals |
