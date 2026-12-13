# Financial data warehouse

Supabase (Postgres) storage, Python ingestion scripts, SQL migrations.

## Datasets

### iShares fund holdings (IVV)
Daily holdings of the iShares Core S&P 500 ETF from 2019-01-01, from BlackRock's
product-data API (the same JSON the iShares product page uses).

IVV weights are a **proxy** for S&P 500 weights, not official index weights.
iShares publishes market value and weight only from 2024-03-27; earlier dates carry
shares and price, and `fund_holdings_detail.weight_pct_derived` computes the weight
from them (matches published weights to rounding where both exist).

```bash
pip install -r requirements.txt
python scripts/ishares_fetch.py --fund IVV --start 2019-01-01   # raw cache, skips cached dates
export SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SECRET_KEY=sb_secret_...
python scripts/ishares_load.py --fund IVV --upload-raw           # skips dates already loaded
```

Both scripts are idempotent and resumable: rerun them any time; only new or changed
dates are processed. Each date is written atomically by `ingest_fund_holdings()`.

## Schema (`supabase/migrations`)

| Table | Grain |
|---|---|
| `data_sources` | one row per provider (iShares) |
| `funds` | one row per fund (IVV), with the provider's own id |
| `securities` | one row per instrument; `security_key` = ISIN, else CUSIP, else SEDOL, else asset class\|ticker\|name |
| `security_attributes` | each distinct as-reported version of ticker/name/sector/exchange/country/currency, with first/last seen dates (keeps ticker changes) |
| `fund_holding_dates` | ingestion ledger: one row per fund and date, `loaded` or `no_data`, row count, weight sum, source URL, raw SHA-256 |
| `fund_holdings` | one row per fund, date and security: shares, price, market value, weights, etc. |

Views: `fund_holdings_detail` (everything joined, plus derived weights) and
`security_ticker_history`. Raw source files are archived in the private Storage bucket `raw`.
