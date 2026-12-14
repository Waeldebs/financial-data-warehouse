# Dashboard: sixth independent review (main at PR 42), 2026-12-14 02:40 UTC

## Round-5 fixes: confirmed
- Date-only FNSPID items now read "Mar 8, 2022 (date only)" instead of "20:00 ET".
- Headline counts say "company headlines (one row per article and company…)".
- The Claude app now ships news (news.json, 14 MB). It opens cleanly in the artifact viewer with no errors, and its code and data equal a fresh snapshot build of main.

## Checks
- `npm test` 21/21, `check:live` 16 PASS + 1 WARN (the 20 known real big moves). Filings status is clean (709 companies, 0 failed batches).
- API timings: daily 0.28–0.69 s, events 0.49 s, coverage 0.70 s, stock 2.3 s (with 584 MSFT headlines). No page overflow at 390px, no console errors.
- **Numbers vs SQL:** 215,619 articles and 2019-01-01 → 2023-12-31 coverage match `news_articles`. MSFT 584 headlines = 584 links in `news_article_securities`. 0 empty headlines, 0 future-dated items.
- **Idempotence:** a fresh `npm run snapshot` gives byte-identical events, holdings, news, ohlcv and prices files to the published app (meta differs only by export time). `price_load_log` now records inserted/updated/deleted rows and changed historical bars per load (round-4 P2-3 done).
- 5 same-company, same-day identical headlines come from different publishers (syndication), not duplicate loads.

## Remaining (P3, optional)
1. **Date-only headlines are assigned to that day's session.** An item really published after the 16:00 ET close would move prices the next session. For event studies, treat date-only items as "same day or next", or flag them in exports.
2. The Claude app is now ~47 MB of data files. It loads fine here, but expect a slower first open on mobile networks. Lazy-load news.json only when News & Events or a stock's headlines are opened.

No P1 or P2 issues open. The review loop can pause until new features land.
