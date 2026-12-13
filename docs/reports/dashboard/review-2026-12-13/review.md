# Dashboard v1 – independent review (2026-12-13)

Ran `dashboard/` from main (PR 12) against the live Supabase warehouse, clicked through all 6 sections in dark + light, desktop (1440px) + phone (390px). No code or DB changes.

**Is it linked to your data?** Yes. Server pulled 1,988 IVV sessions + 581 price series from Supabase (first load ~2 min, then cached). Spot checks vs SQL all matched exactly:
- AAPL weight 8.098% (published 8.10%), price 338.65, 1Y TR +22.23% (338.65 / 277.06 adj)
- FICO 1Y −66.5%, MRNA 1Y +693.5% (29.63 → 235.11), XOM 12-11 day −5.26%
- 505 equity lines on 2026-12-11; no console errors, no failed API calls

## P1 – fix first (wrong or misleading)
1. **Sector filter only half works.** Overview with "Sector: Energy" filters heatmap, bars, table, but the 6 KPI cards (return, 505 constituents, top-10, HHI) stay whole-index. Shot 1.
2. **ISIN change still splits companies.** Composition says "6 identifier-change lines excluded" yet XOM is listed as *entered*; XOM stock page/compare only shows weight from 2026-07-02; Energy weight chart has a jump at July 2026; XOM sector shows "Other" for its first day. Shot 3.
3. **From > To is accepted silently.** start 2026-06-01, end 2026-01-01 collapses to a one-day period showing +0.00%. Swap or block it.
4. **Index chart rebased to 2019** even for 1M/1Y views (axis 280–360). Rebase to 100 at period start so the line matches the period return KPI.
5. **Warrants counted as index changes** (SKYD/WS US entering/leaving in the changes log and entering/leaving chart).
6. **Data Quality labels 29 "mismatch"**, but most are delisted 1-day Yahoo stubs (AES, AVB, EA). Show stub vs real mismatch separately.

## P2 – UX
7. **Phone layout is not usable**: sidebar stays as a clipped 40px strip, top bar takes ~25% of the screen, KPI cards stack one per screen (6 screens before any chart), wide tables drop columns. Shot 5. Needs a hamburger menu + 2-col KPIs.
8. **Key table columns cut off**: Weight changes hides "Weight after" and "Change" (the point of the table); Holdings cuts Sector; Sector summary hides the Materials row inside a short scroll box.
9. **Sector performance = 12-line spaghetti** with a paginated legend (1/4). Default to index + selected/top-3 sectors, or small multiples. Shot 4.
10. **Colours repeat** in top-10/top-15 stacked charts (AAPL and LLY both blue, MSFT and BRK B both orange); Utilities/Real Estate/Materials are near-identical greys.
11. Period bar is shown on Data Quality and Raw Data, where it does nothing.
12. Sector "from vs to" bars have no values/labels; grey vs blue hard to tell apart.

## P3 – polish
13. Light mode heatmap: white labels on pale green/pink tiles are hard to read. Shot 2.
14. Heatmap labels truncate to "HD −0.", "W +8." – hide labels on small tiles instead.
15. "Mkt value" column = IVV's position value, not company market cap. Rename "IVV position".
16. CSV mixes units: weight in %, return as a fraction (0.2223).
17. Stock page dividends table ignores the selected period.
18. "Other constituents" legend item almost invisible in light mode.

## Missing vs a typical analyst brief
- No hosted URL: it only runs where someone starts the server (and first load takes ~2 min).
- No sector-relative or vs-index comparison on the stock page (e.g. stock vs S&P proxy line).
- No volatility / drawdown / Sharpe stats anywhere.
- No "what changed today" view (daily movers, weight changes since last session).

Shots: 1-sector-filter-kpis-not-filtered.png, 2-light-heatmap-contrast.png, 3-xom-entered-and-cut-table.png, 4-sector-spaghetti.png, 5-mobile.png
