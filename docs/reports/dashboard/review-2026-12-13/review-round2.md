# Dashboard: second independent review (after PR 13 and PR 14), 2026-12-13

I tested current main (up to PR 17) against the live Supabase data, plus the Claude app build. The app's JS is byte-identical to the published artifact, and it opens cleanly in the artifact viewer with no errors. No code or DB changes.

## Numbers checked against SQL (all match)
- Daily Brief index return: 2026-12-11 +0.28% (SQL 0.284%), 2026-12-10 −2.91% (SQL −2.910%), 2019-01-03 −2.55% (SQL −2.547%; the real S&P that day was about −2.5%)
- Coverage 100.0% / 93.9% match. AVGO contribution 22.0 bp = prev weight 2.52% × 8.72%.
- Round-1 checks still hold (AAPL weight and 1Y TR, FICO, MRNA, 505 stocks).

## Round-1 issues: 14 of 18 fixed
Fixed: sector filter now drives the KPIs, XOM ISIN change merged (one history since 2019, "ID change" tag), From>To gets swapped, index rebased to the period start, warrants excluded, stub vs real mismatch split, phone menu + 2-column KPIs, weight-changes columns visible, sector performance "Focus" view, distinct colours (top 8), light heatmap contrast, "IVV position $" label, sector from/to bars labelled. Added: volatility / max drawdown / Sharpe, Daily Brief.

Still open: heatmap labels truncate ("HD −0.", "W +8."), period bar still shown on Data Quality / Raw, sector weights legend still paginated (1/2), stock dividends table ignores the period.

## New issues, prioritized
**P1**
1. **Breadth / row count off by a few on Daily Brief.** 12-11 shows 241 up / 257 down (500 stocks, "501 rows"). SQL gives 242 / 259 (503 priced). 12-10 shows 29 / 471 vs SQL 29 / 474. Probably the ID-change merge or a missing previous price drops 3 to 5 names. Return is unaffected.
2. ~~Futures not in the app~~. Landed in PR 19 while I tested, and is checked below.
3. **The Claude app is a frozen snapshot** (header says "exported 2026-12-13 23:38 UTC"). It won't show new days until someone re-exports and republishes. Needs a refresh routine or a clear "data as of" warning.

**P2**
4. **Phone: wide tables still hide the numbers.** Weight changes shows only Ticker / Name / Status, and Holdings cuts Sector. Shot r2-1.
5. **Phone: the date bar is cut off.** "From" is clipped and "To" is off-screen. Shot r2-3.
6. **Daily Brief on the first session (2019-01-02)** silently shows the 01-02 → 01-03 move. It should say "no previous session" instead.
7. **Daily Brief "Best sector" card**: the long name wraps to two big lines and pushes "worst" into small print.

7b. **Phone: Risk page benchmark buttons overflow.** "IVV proxy index (TR)" and "S&P 500 1M futures" are clipped.

**P3**
8. Daily heatmap has the same truncated tiny-tile labels.
9. Data Quality takes ~3.5 s with only an "Auditing warehouse" message. Fine, but a skeleton would feel faster.

Shots: r2-1-mobile-table-columns-hidden.png, r2-2-daily-brief.png, r2-3-mobile-date-bar-cut.png

## Futures and Risk pages (PR 19 + 21): checked, numbers match
- Futures 2026-12-11: 1M 7,083.66, spot 7,066.17, front ESZ26 7,068.75, 7 days to expiry, carry 3.14%. All equal `sp500_futures_1m`. 1Y return +2.34% = 7083.66 / 6921.74, and S&P price +2.39% also checks out. A 24.8 bp premium fits 30 days of 3.14% carry.
- Risk vs futures, 1Y: AAPL beta 0.59 / corr 0.36, NVDA 2.46 / 0.70, XOM −0.47 / −0.26, JNJ −0.02. SQL on the raw prices gives the identical values, and AAPL in 2021 gives 0.69. The low or negative 2026 correlations are in the data, not a calculation bug. Worth a tooltip, because an analyst will doubt them.
- Small: a stray "Reconstructed from IVV holdings…" note floats below the last card on the Futures page (wrong page, outside a card). The Beta vs volatility and Rolling sector beta legends are paginated (1/2).
