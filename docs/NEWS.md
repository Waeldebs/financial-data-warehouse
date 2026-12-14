# Company news (headlines)

Plan and source comparison: https://claude.ai/artifact/EWTeZ7KSdcoVx1Ptbzo9vg
SEC filings: see `docs/SEC_EDGAR.md`.

## Source: FNSPID (2019-01 .. 2023-12)

[FNSPID](https://huggingface.co/datasets/Zihan1004/FNSPID), CC BY-NC 4.0 (non-commercial use,
with attribution). Two files, streamed once with `scripts/fnspid_extract.py` (byte-range resume,
no local copy of the raw CSV), keeping 2019+ rows as gzipped TSV:

| file | content | 2019+ rows |
|---|---|---|
| All_external.csv (5.7 GB) | Benzinga headlines, ends 2020-06-11 | 780k |
| nasdaq_exteral_data.csv (23 GB) | nasdaq.com + Benzinga, ends 2023-12 | 2.47M |

Not covered: 2024 onward (no free, key-free source with history was found; see the plan).

## Load rules (`scripts/news_fnspid.py`)

1. Roundups dropped: an article (URL) tagged with more than 5 tickers in FNSPID.
2. Ticker -> security via `security_attributes` ticker windows (+-3 days), and the security must
   be held by IVV on the session the article can first affect (`fund_held_ranges()`, which
   splits leave-and-return periods, e.g. PCG 2019-01 and 2022-09 onward).
3. Session: same US/Eastern day before 16:00, otherwise the next IVV session.
4. Cap `--per-day 1`: at most one headline per security and ET day; the most specific article
   (fewest tickers), then the earliest, is kept. This is a storage budget choice (free tier).
5. `provider_id` = 16-hex blake2b of the URL. Headline, URL, publisher only; no text.
6. `--max-db-mb 440` stops inserting at that database size; items are inserted oldest first,
   so the loaded range is contiguous. Re-run the same command to resume.
7. `--prune` deletes this source's articles/links the current rules no longer select.

Idempotent: `ingest_news()` inserts only new (source, provider_id) articles and new links; a
re-run of the same command inserts and deletes nothing.

## Size

About 520 bytes per article including its links and indexes (measured on 112k articles).
