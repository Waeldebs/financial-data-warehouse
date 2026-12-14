# SEC EDGAR filings

Loader: `scripts/sec_edgar.py` (`map`, `fetch`, `show`). Needs `SEC_USER_AGENT="name email"`
in the environment (SEC fair-access rule); never commit the address.

## CIK mapping (`security_cik`)

- `ticker`: IVV ticker found in SEC's current `company_tickers.json`, accepted only when the
  SEC name shares a word with the IVV name (reused tickers are rejected).
- `name`: EDGAR company autocomplete on the IVV name, Jaccard word overlap >= 0.6.
- `manual`: hand-verified against the CIK's current and former EDGAR names; `map` never
  overwrites these. Set on 2026-12-13 for: MYL, ADS, ARNC (old, now HWM), AVB, CBS, DISCA,
  DISCK, DISH, DISHR, DWDP, DRE, FLIR, HRS, LH, M, PBCT, SYMC, TMK, UTX, VIAB, WCG, GE, PARA,
  WBD, TFCF, TFCFA, BMS, and corrections of four wrong name matches (HCP, L Brands, VF Corp,
  WestRock) plus Allergan plc (2019 IVV holding, not the pre-2015 Allergan Inc).
  Sealed Air (SEE) -> 1012100 (the name match had picked an inactive 'SEALED AIR CORP US').
- A security can link to several CIKs (primary key security_id + cik): both Exxon
  securities link to Exxon Mobil Corp (34088) and ExxonMobil Holdings Corp (2115436, 2026).
- Left unmapped on purpose: warrants, rights, when-issued lines and IVV placeholder rows
  (e.g. "DUMMY STOCK", "CASH ACCRUAL").

## Notes

- `acceptanceDateTime` is real UTC (Apple's Q4 2024 earnings 8-K: 20:30Z = 16:30 ET).
- `sec_filings_by_security.session_date` maps each filing to the first IVV session it can
  affect (accepted at/after 16:00 ET -> next session).
- Filings are stored once per CIK; several securities can share a CIK (share classes, ISIN
  changes, companies that renamed such as CBS -> Paramount).
- Incremental runs: `fetch` re-reads only the 'recent' block for CIKs with
  `sec_cik_state.full_history_done`; `--full` re-reads the older pages too.

## Audit round 2 (2026-12-14)

- Wrong automatic matches fixed by hand: APC -> Anadarko 773910 (ticker reused by ARKO),
  BBT -> Truist 92230 (ticker reused by Beacon Financial). Generic words (PETROLEUM,
  FINANCIAL, ENERGY, BANK, ...) no longer confirm a ticker match.
- Holding-company reorganisations link both registrants to every security of the company:
  BlackRock 1364742 + 2012383, Xerox 108772 + 1770450, Bunge 1144519 + 1996862, Exxon.
- `sec_filings` primary key is (accession_no, cik): co-registrant filings (DISH/EchoStar,
  Exelon/Constellation) are kept for each CIK. Loads insert new keys only (no rewrites).
- `sec_event_ts()`: filings accepted more than 5 days after their filing date use the filing
  date (09:00 ET) for `session_date`.
- `python scripts/sec_edgar.py check` flags unmapped equities, mapped CIKs without filings and
  holding periods that start/end >120 days outside the CIKs' filing span. Known exceptions:
  FRC and SBNY (FDIC filers, no EDGAR filings), HOLX security 2283 (held after going private).
