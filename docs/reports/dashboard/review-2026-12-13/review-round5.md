# Dashboard: fifth independent review (main at PR 34), 2026-12-14 01:00 UTC

## Round-4 fixes: all confirmed
- **Speed:** `/api/daily` 0.30 s (was ~50 s), `/api/events` 0.31–0.38 s, `/api/stock` 0.66 s. The pages render in ~3 s, including chart drawing.
- **Filings load:** `/api/status` now reports `filings: {companies: 709, failed: [], error: null}`, and a clean boot loaded every batch.
- **Event chips:** they count the whole period (Earnings 2,574 = KPI) and filter on the server.
- **Daily filings:** sorted by |day return|. The coverage card separates unique filings from company links.
- `npm test` 20/20, `check:live` 16 PASS + 1 WARN (the 20 known real big moves). The Claude app's code is byte-identical to main.

## Idempotence check (re-loads ran at 00:39–00:40 UTC)
Holdings for 2026-12-10/11 were reloaded, and AAPL, BRK-B, XOM, GE and NVDA prices were fully re-fetched. The values are unchanged from round 1: AAPL adj. close 2025-12-11 277.064758, close 2026-12-11 338.649994, weight 8.0983518%, 510 lines, weight sum 99.98%. **Re-runs are idempotent.**

## Headlines vs SQL
- 2020-03-16 session (Fri 16:00 ET → Mon 16:00 ET): the app shows 264. SQL has 218 unique articles / 272 article-company links. The app is close to the link count. The 8 missing links are probably non-constituent or merged-ID tickers. Label it "company headlines" so it isn't read as an article count.
- MSFT has 0 headlines, which is correct: `news_article_securities` has no MSFT links yet. News covers 2019-01-01 → 2020-06-11 only (ingestion still running).

## Remaining findings (all minor)
1. **P3: date-only news timestamps show as "Mar 15, 20:00 ET".** FNSPID stores many items at 00:00 UTC, which displays as 20:00 ET the previous evening. Show only the date when the time is exactly 00:00 UTC. Session mapping is unaffected (it's before the open either way).
2. **P3: the Claude app's data files trail the database.** events.json, holdings and ohlcv were exported before the 00:39 reloads and the news fix. The values are the same, but the headlines in the app are whatever was exported. Re-export after the news load finishes.
3. **Open, passed to the coordinator:** log the historical rows a full price re-fetch changes (round-4 P2-3).

No P1 or P2 issues remain on the dashboard.
