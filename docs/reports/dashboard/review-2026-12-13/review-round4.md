# Dashboard: fourth independent review (main at PR 30), 2026-12-14 00:45 UTC

**Scope:** all 10 pages, including the new News & Events page, at 1440px dark/light and 390px. Also SEC markers on the Stock Explorer, filings on the Daily Brief, edge-case URLs, tests, live checks, and SQL cross-checks. The Claude app (version 1797207533-749b) is byte-identical to a snapshot build of main.

## Round-3 fixes: confirmed
- An unknown sector is dropped from the URL, and the KPIs show the whole index again (no 500).
- An unknown stock id shows a friendly message with a pointer to the search box.
- `check:live` now has an OHLC rule (1,128,429 rows OK), the >50% move WARN (20 rows, same list as my SQL) and 3 SEC checks. `npm test` 20/20, `check:live` all PASS + 1 WARN.
- **Correction to the dashboard thread's note:** UA/HUBB 2021-05-05 really did break OHLC when I queried at 23:59 UTC (HUBB low 196.210007 > open 195.979996). It wasn't a float4 artefact. Both series were then fully re-fetched at 00:11 UTC (`price_series.last_fetched_at`, mode `full`), and Yahoo now returns low = open. So the row was fixed by a re-fetch, and that shows **a full re-fetch silently rewrites history**.

## New findings
**P1**
1. **Daily Brief and News & Events take ~50 s to open on the live server, on every request.** `/api/daily` and `/api/events` both call `news_by_security` filtered by `session_date`. That view hits the 8 s statement timeout (`57014 canceling statement due to statement timeout`), the client retries, and the call finally returns no headlines. Even 2019-03, where news exists, shows 0 headlines; the stock page shows 0 too. (The Claude app is unaffected: it reads `events.json`.) Fix: query `news_articles` by `published_at` with an index, or materialise `session_date`, and cache headlines in the warehouse like filings.
2. **SEC filings can load as empty with no visible error.** On my first boot, the batched `sec_filings_by_security` read returned PostgREST 500 under load. The server logged a warning and ran with 0 filings, so News & Events showed an empty page until restart. The second boot loaded 92,660. Retry the batch, and if it still fails, set a visible "filings unavailable" status on the page and Data Quality, not a silent `[]`.

**P2**
3. **Track history rewrites on re-fetch.** When a full re-fetch changes past OHLC or adj. close rows, record which rows changed (count + sample) in a fetch log, so data changes are traceable and re-runs are provably idempotent. Today UA/HUBB changed with no trace.
4. **Event counts mix two scopes.** KPI "Earnings releases 2,574" counts the whole period, while the chip next to the table says "Earnings 690" (only the 3,000 newest rows shown). Label the chips "in shown rows", or compute them on the full set.

**P3**
5. Daily Brief "News & filings this session" says "biggest movers first", but the order is −1.64%, +5.56%, −2.27%, +2.54%, … (FLEX +6.42% is 8th). Sort by |day return|.
6. The coverage card says "SEC filings 92,660 rows". That is security-level rows (GOOG/GOOGL share a CIK); `sec_filings` has 83,654 filings. Say "security-filing links", or show both.

## Verified correct
- MSFT filings: 113 in the app = 113 distinct accessions in SQL.
- Session mapping: filings after 16:00 ET go to the next session (e.g. COST 8-K Dec 10 16:20 ET → 2026-12-11).
- Stock markers render by type, with a legend. No console errors and no page overflow at 390px on any of the 10 pages.
