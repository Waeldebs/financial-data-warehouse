# S&P 500 Intelligence Dashboard

Interactive research app on top of the Supabase warehouse (IVV holdings since 2019 + Yahoo Finance prices).

```bash
cd dashboard
npm install
export SUPABASE_URL=https://<ref>.supabase.co   # defaults to the warehouse project
export SUPABASE_KEY=<key>                       # server-side only, never sent to the browser
npm run build && npm start                      # http://localhost:8787
npm run dev                                     # API on :8787 + Vite dev server on :5173
```

In Claude cloud sessions the proxy injects the key; run with `NODE_USE_ENV_PROXY=1` so Node's fetch uses it.

## Claude artifact (static snapshot)
`npm run snapshot` exports a compact copy of the warehouse (`dist-snapshot/data`: ~7 MB loaded at start,
~10 MB of OHLC/volume fetched when the Stock Explorer first needs it) and builds a server-less version
(`vite build --mode snapshot`). The same `server/src/api.ts` + `core.ts` run in the browser: Vite swaps
`express` and `rest.ts` for in-browser shims (`web/src/snapshot/`). No key or network access is embedded.

## Architecture
- `server/src/rest.ts`: **read-only** PostgREST client (only GET/HEAD; no SQL, no writes, no schema changes).
- `server/src/warehouse.ts`: builds an in-memory analytical store (holdings per session, adjusted closes per listing)
  and derived panels (sector weights, concentration, reconstructed index/sector returns, entries/exits).
  First build ~2 min; cached in `.cache/` and refreshed hourly, refetching only dates/series whose ledger
  fingerprint changed (`fund_holding_dates.raw_sha256/loaded_at`, `price_series.last_fetched_at`).
- `server/src/api.ts`: small JSON endpoints (`/api/overview`, `/index`, `/sectors/*`, `/composition*`, `/stock/:id`,
  `/compare`, `/quality`, `/raw/:table[/csv]`). The browser never loads million-row tables.
- `web/`: React + ECharts. Global period, as-of date, sector filter and selected stock live in the URL hash, so every
  view is linkable and all charts react to the same selection.

## Data conventions
- Weights are **IVV proxy weights** (units x price / fund total, from `fund_holdings_detail.weight_pct_derived`),
  not official S&P 500 weights. Published iShares weights (from 2024-03-27) are shown alongside.
- Index/sector performance is **reconstructed**: previous-session IVV weights x Yahoo adjusted-close returns,
  renormalised over covered equities (coverage shown in Data Quality). Not the official index level.
- Only `fund_session_dates` (stale holiday snapshots excluded) are used.
- Securities without a verified Yahoo listing have no returns; ISIN changes (e.g. XOM 2026) appear as a
  new security and are flagged "ID change" in composition comparisons.

## Tests and data-quality checks
- `npm test`: offline unit and API tests on a synthetic warehouse (`server/test/fixture.ts`). Covers risk maths, the codec round-trip, the index reconstruction, instrument-line rules, breadth, contributions, futures alignment and idempotent responses.
- `npm run check:live`: read-only invariants on the live warehouse:
  - weights sum to 100%
  - 495–515 equities per session
  - no duplicates
  - price coverage of at least 90%
  - sane index returns
  - sector shares sum to 1
  - no large unpriced constituent
  - instrument lines are real warrants or rights only
  - futures complete, unique and near spot
  - `derive()` is idempotent
  It exits 1 on any failure.
- `npm run check:export`: runs the snapshot export twice and checks the files are byte-identical.
