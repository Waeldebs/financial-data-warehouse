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
