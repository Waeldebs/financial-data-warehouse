# Dashboard: third independent review (main at PR 28), 2026-12-14 00:10 UTC

**Scope:** 9 pages, each in dark (1440px), light (1440px) and phone (390px). Also edge-case URLs, the date presets (1M, Max), a 5-stock comparison, back navigation, the repo's tests and live checks, database integrity SQL, and export idempotence. The Claude app's files are byte-identical to a snapshot build of main (JS, CSS and all 4 data files).

## Round-2 issues: all fixed
- Daily Brief breadth now 242 / 259 (SQL: 242 / 259).
- Phone: tables scroll sideways with a sticky ticker, the date bar wraps, the benchmark buttons are shortened, and there's no page-level horizontal overflow on any of the 9 pages.
- Heatmap labels are readable (ticker on mid tiles, vertical text on narrow ones). The first-session notice is there, the futures note sits inside its card, and the low-correlation note was added.

## Tests run
- `npm test` 16/16 pass, `typecheck` clean, `check:live` 12/12 PASS (weights, counts, duplicates, coverage, futures rows, derive idempotent).
- Export idempotence: I ran `export-snapshot` twice. holdings, prices and ohlcv came out byte-identical, and meta.json differs only in `exportedAt`.
- No console errors and no failed API calls on any page in any mode.

## Database integrity (SQL)
- PK/unique keys on every natural key (holdings: fund+date+security, prices: series+date, futures: one row per date). Re-loads can upsert safely.
- Ledger row_count = actual rows for all 1,997 loaded dates. price_series row_count, first and last date = actual for all series.
- Session weight sums 99.81–100.20%. No non-positive or null closes, no weekend rows.
- 20 daily moves above +50% or below −50%, and 5 futures days beyond ±8%. All are known real events (PCG bankruptcy 2019, COVID crash March 2020, tariff-pause rally 2025-04-09, HOOD, NKTR, etc.).

## New findings (all minor)
1. **P2: unknown sector in the URL** (`#/overview?sector=Nonsense`). `/api/weights/top` returns HTTP 500, and the KPI shows "NONSENSE RETURN +0.00%". Ignore or clear an unknown sector, and return 400, not 500.
2. **P3: two Yahoo rows break OHLC rules** (open below low): UA and HUBB on 2021-05-05. This is a source glitch. Add an OHLC-consistency check (low ≤ open/close ≤ high) to `check:live` / the warehouse audit, and flag rather than fix.
3. **P3: unknown stock id** (`#/stock?sid=999999`) shows a bare "Error: unknown security". A friendly message plus the search box would be better.
4. **P3: `check:live` has no OHLC check and no big-move check.** The SQL above could be added so new loads get the same guard.
