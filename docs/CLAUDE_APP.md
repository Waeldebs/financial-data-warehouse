# Dashboard as a Claude app (artifact)

The S&P 500 Intelligence Dashboard is published as a private Claude artifact:
https://claude.ai/artifact/P3fsyQkcgTcchSSAX75ud7 (only its owner can open it unless shared).

It is **not** separate code: it is the static "snapshot" build of [`dashboard/`](../dashboard/). The same
`server/src/api.ts` and `core.ts` run in the browser; Vite swaps `express` and `rest.ts` for shims in
`dashboard/web/src/snapshot/`. No key or network access is embedded.

Published files (snapshot of 2026-12-13, does not auto-update):

| Path | What |
|---|---|
| `index.html`, `assets/*.js`, `assets/*.css` | `vite build --mode snapshot` output (hashed names) |
| `data/meta.json.gz.b64.txt` | securities, dates, sectors |
| `data/holdings.bin.gz.b64.txt` | holdings per session |
| `data/prices.bin.gz.b64.txt` | adjusted closes per listing |
| `data/ohlcv.bin.gz.b64.txt` | OHLC/volume, loaded when the Stock Explorer needs it |

Data files are base64 text of gzip because artifact hosting serves only text types. They are about 22 MB and
are rebuilt from the warehouse, so they are not committed.

## Rebuild and republish

```bash
cd dashboard && npm ci
export SUPABASE_URL=https://<ref>.supabase.co SUPABASE_KEY=<key>   # read access is enough
NODE_USE_ENV_PROXY=1 npm run snapshot        # writes dist-snapshot/ (git-ignored)
```

Then, from a Claude session with the artifact tools, publish every file in `dist-snapshot/` to the same
artifact with `publish_files` (remove the old hashed `assets/*` files). To start a new artifact instead, omit
the slug.
