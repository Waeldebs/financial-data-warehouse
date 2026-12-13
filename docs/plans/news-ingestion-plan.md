# Historical news ingestion plan

Dec 13, 2026. Source: Claude Doc https://claude.ai/artifact/EWTeZ7KSdcoVx1Ptbzo9vg (exported to Markdown).

## Recommendation

- **Revised after audit (2026-12-13).** Volume was underestimated about 5x; the changes are below.
- **Use two free sources.** SEC EDGAR (free, official, no key) for material events such as 8-Ks, built first. Alpaca News API (Benzinga, free key, back to 2015, filter by symbol and date) for daily headlines, gated on one test call.
- **Keep the DB small:** only headlines tagged with a ticker that was in IVV on that day, drop roundups with more than 5 symbols, no summaries or text. Full raw data goes gzipped to the Storage bucket (separate 1 GB quota). Leave \~40 MB of DB for a year of holdings and price growth.
- **Pilot first:** one Alpaca test call (gate), then 10 tickers for two sample years to measure rows/day and bytes before the full backfill.
- **Skip for now:** Finnhub, Polygon/Massive, Alpha Vantage, Marketaux, NewsAPI and Yahoo (see table). GDELT and FNSPID (free bulk S&P 500 news 1999-2023 on Hugging Face, unclear license) are optional later.

## Source comparison

| Source | History back to 2019? | Ticker + date filter | Free limits | Fields | Notes |
| --- | --- | --- | --- | --- | --- |
| **Alpaca News (Benzinga)** | Yes, 2015+ | Yes (symbols, start, end) | 200 calls/min, 50 articles/call, free key | id, headline, summary, author, source, url, symbols, created/updated | \~600-900 headlines + 130-160 articles/day. Best fit. Risk: a forum post on 2026-11-27 reports Benzinga content disappearing, and the endpoint is still v1beta1, so one test call is the first gate. |
| **SEC EDGAR** | Yes, 1990s+ | By CIK + date | 10 req/s, no key, User-Agent with contact required | form, filing date, 8-K item codes, link | Official "what happened" events (earnings, M&A, CEO changes). Needs a ticker-to-CIK map. |
| GDELT | Yes, 2015+ | No tickers, org names only | Free. Doc API covers only \~3 months; full history via BigQuery (1 TB/month free) or raw 15-min files | url, tone, entities, themes | Noisy name matching; large scans. Optional later. |
| Finnhub | No, about 1 year on free tier | Yes | 60/min | headline, summary, source, url | Fine for live updates only. |
| Polygon / Massive | No, Basic = 2 years; sparse before Apr 2021 | Yes | 5/min | headline, url, tickers, sentiment | Full history is paid. |
| Alpha Vantage | Partial, from \~2022 | Yes | 25 calls/day | headline, url, sentiment | Too slow for a backfill. |
| Marketaux | Yes | Yes | 100 calls/day, 3 articles/call | headline, url, entity sentiment | \~300 articles/day max, too slow. |
| NewsAPI.org | No, 1 month | Keyword only | 100/day, dev use only | headline, url | Not usable. |
| Tiingo | Yes | Yes | News needs a paid plan (to verify) | headline, url, tickers | Paid. |
| Yahoo (yfinance) | No, latest items only | Ticker | n/a | headline, url | No history. |

## Test queries (Apple, 2020-10-10)

- Not run. This environment blocks the news hosts (GDELT, data.sec.gov, efts.sec.gov), and Alpaca needs a key. Only the Supabase and Yahoo hosts are allowed today.
- Side note: 2020-10-10 was a Saturday, so expect few or no filings. A Monday such as 2020-10-12 makes a better test day.

## Proposed schema

Links to the existing `securities.security_id`; `data_sources` gets rows for `alpaca_benzinga` and `sec_edgar`.

- **news\_articles**: `article_id` bigint PK, `source_id`, `provider_id` text (unique per source), `published_at` timestamptz, `updated_at`, `headline` text, `url` text, `publisher`, `n_symbols` smallint. Index on `published_at`.
- **news\_article\_securities**: (`article_id`, `security_id`) PK, `symbol_raw`. Tickers are normalized (BRK.B = BRK-B = BRK/B) and matched to the security that held that ticker in IVV on that date. Note: `security_ticker_history` only covers IVV membership windows, so news from before a company joined or after it left is not linked.
- **security\_cik**: `security_id`, `cik`, `match_method` (current ticker list, or name lookup for \~100 delisted names).
- **sec\_filings**: `accession_no` PK, `cik`, `form`, `filed_date`, `accepted_at` timestamptz (acceptanceDateTime, so after-close 8-Ks map to the next session), `report_date`, `items` text\[\], `primary_doc`.
- **news\_fetch\_log**: `source_id`, `window_start`, `window_end`, `rows`, `fetched_at`, `status`. Drives resumable backfill and incremental runs.
- **View news\_daily**: `security_id`, `session_date`, counts and top headlines. Items are mapped to trading sessions in US Eastern time: after 16:00 ET, or on a weekend or holiday, they count toward the next session.

## Storage estimate (DB at 302 of 500 MB)

- Alpaca volume: 600-900 headlines/day plus 130-160 full articles/day, so about **1.7-2.6M rows since 2019**. Stored whole, that is far over the \~190 MB left.
- After filtering to IVV tickers on the day and dropping >5-symbol roundups, the pilot will measure the real size. The DB budget for news is \~120 MB, with \~40 MB kept free for growth. If the filtered set is bigger, keep the newest years in the DB and older years in Storage only.
- EDGAR: 8-K, 10-K, 10-Q (and 20-F/6-K for foreign filers) for \~700 companies ≈ 100k rows ≈ 15 MB.
- Raw API JSON goes gzipped into the Storage bucket `raw` (separate 1 GB quota).
- Supabase Pro ($25/month, 8 GB) is the paid option if needed later; not proposed now.

## Fetch approach (efficient + incremental)

- **Alpaca backfill by date, not by ticker:** query one-day windows with no symbol filter, 50 per page, match tickers locally. About **45-55k calls, 4-5 hours** at 200/min. Follow `next_page_token` exactly until it is null (a past "gap" report was a paging bug).
- **Alpaca incremental:** the docs don't say whether start/end filter on created or updated time, so each run re-fetches a trailing 2-3 day window and upserts on `provider_id`. `news_fetch_log` makes runs resumable.
- **EDGAR:** the `submissions/CIK##########.json` 'recent' block holds only about 1 year or 1,000 filings, so large companies with many Form 4s need the older `files[]` pages: **2-4k calls** at under 10/s, about 10 minutes. Incremental runs only need the 'recent' block.
- **Runs** stay manual for now (no GitHub Actions until you say so).

## Setup needed

- Free Alpaca account; add its key ID and secret as environment secrets.
- Allow hosts in the environment network settings: `data.alpaca.markets`, `data.sec.gov`, `www.sec.gov` (and optionally `api.gdeltproject.org`).
- Pick a contact string for the EDGAR User-Agent (SEC requires one).
- Terms: Benzinga content via Alpaca is for your own use; don't republish article text. EDGAR is public domain.

## Next steps

1. Allow hosts and add the Alpaca key.
2. Pilot: AAPL, MSFT, XOM, JPM, PARA and 5 others for 2020 and 2024; measure articles/day and bytes; spot-check Apple around 2020-10-12.
3. Migration for the tables above; backfill EDGAR, then Alpaca.
4. Add a news panel to the dashboard.

## Sources

- [Alpaca News API blog](https://alpaca.markets/blog/introducing-news-api-for-real-time-fiancial-news), [Alpaca news reference](https://docs.alpaca.markets/us/reference/news-3.md), [Alpaca plans](https://docs.alpaca.markets/us/docs/about-market-data-api.md), [Alpaca forum on coverage](https://forum.alpaca.markets/t/historical-news-data-missing-for-2016/13576)
- [Massive (Polygon) news history](https://massive.com/knowledge-base/article/how-far-back-does-massives-news-and-sentiment-data-go)
- Finnhub, Alpha Vantage, Marketaux, NewsAPI, Tiingo and GDELT limits are from their published plans as I know them; re-check before signing up.
