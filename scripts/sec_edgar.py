"""SEC EDGAR filings (8-K, 10-K, 10-Q, 20-F, 6-K, 40-F and amendments) for IVV securities.

Two steps, both idempotent:

1. map    Link each equity security to its SEC registrant (CIK) -> table security_cik.
          a) by ticker: the security's IVV tickers (most recent first) against SEC's current
             company_tickers.json, accepted only if the SEC name shares a word with the IVV
             name (guards against reused tickers);
          b) by name, for delisted names: EDGAR's company autocomplete on the IVV name.
          Unmatched securities are printed for a manual fix (match_method='manual';
          such rows are never overwritten). See docs/SEC_EDGAR.md for the manual list.
2. fetch  For each CIK, read data.sec.gov/submissions/CIK##########.json. The 'recent' block
          holds about a year or 1,000 filings, so the first (full) run also reads the older
          files[] pages that reach back to --start. Later runs read only 'recent'.
          Rows are upserted on accession_no; sec_cik_state records progress per CIK.

SEC fair-access rules: a User-Agent with a contact email is required, at most 10 requests
per second (this script uses ~8).

Env: SEC_USER_AGENT ("Name email@example.com"), SUPABASE_URL, SUPABASE_SECRET_KEY
     (the key may be omitted when a proxy injects it).

Usage:
    python scripts/sec_edgar.py map [--tickers AAPL,PARA]
    python scripts/sec_edgar.py fetch [--tickers AAPL] [--start 2019-01-01] [--full]
    python scripts/sec_edgar.py show AAPL 2020-10-12      # filings for one ticker around a date
    python scripts/sec_edgar.py check                     # flag doubtful CIK mappings (exit 1 if any)
"""
from __future__ import annotations

import argparse
import datetime as dt
import os
import re
import sys
import time

import requests

from ishares_load import call, session

FORMS = {"8-K", "8-K/A", "10-K", "10-K/A", "10-Q", "10-Q/A", "20-F", "20-F/A", "6-K", "6-K/A", "40-F", "40-F/A"}
UA = os.environ.get("SEC_USER_AGENT", "")
MIN_INTERVAL = 0.125  # ~8 requests/second
PAGE = 1000
STOP = {"INC", "CORP", "CORPORATION", "CO", "COMPANY", "LTD", "PLC", "THE", "GROUP", "HOLDINGS",
        "HOLDING", "CLASS", "CL", "A", "B", "C", "NV", "SA", "AG", "LP", "LLC", "TRUST", "REIT", "&", "AND", "OF",
        # generic industry words: a shared one alone must not confirm a (possibly reused) ticker
        "PETROLEUM", "FINANCIAL", "ENERGY", "BANK", "BANCORP", "BANCSHARES", "SYSTEMS", "TECHNOLOGIES",
        "TECHNOLOGY", "INTERNATIONAL", "INDUSTRIES", "RESOURCES", "SERVICES", "HEALTH", "HEALTHCARE",
        "CAPITAL", "PROPERTIES", "REALTY", "COMMUNICATIONS", "PHARMACEUTICALS", "US", "USA", "AMERICA",
        "AMERICAN", "NATIONAL", "GLOBAL", "NEW", "FIRST", "ENTERPRISES", "PARTNERS", "SOLUTIONS", "BRANDS"}
GRACE_DAYS = 120  # check: holding period may start/end this long before/after the CIK's filings
FDIC_FILERS = {"FRC", "SBNY"}  # banks that file with the FDIC, not the SEC: no EDGAR filings expected
# Known, explained span gaps: HOLX (security 2283) stayed in IVV after Hologic stopped filing
# (taken private, April 2026).
SPAN_OK = {2283}

_last = 0.0


def sec_get(url: str, **kw) -> requests.Response:
    global _last
    if not UA or "@" not in UA:
        sys.exit("Set SEC_USER_AGENT to 'Name email@example.com' (SEC requires a contact).")
    for attempt in range(5):
        wait = MIN_INTERVAL - (time.monotonic() - _last)
        if wait > 0:
            time.sleep(wait)
        _last = time.monotonic()
        r = requests.get(url, headers={"User-Agent": UA, "Accept-Encoding": "gzip, deflate"}, timeout=60, **kw)
        if r.status_code in (429, 500, 502, 503, 504):
            time.sleep(2 ** attempt * 2)
            continue
        return r
    return r


def words(name: str | None) -> set[str]:
    return {w for w in re.sub(r"[^A-Z0-9& ]", " ", (name or "").upper()).split() if w not in STOP and len(w) > 1}


def norm_ticker(t: str) -> str:
    return re.sub(r"[ ./]", "-", t.strip().upper())


# --- Supabase helpers ---------------------------------------------------------------
def get_all(s, path, params):
    """All rows, paged with Range. A stable order is required: without it pages can overlap
    or skip rows once a table passes one page."""
    if "order" not in params:
        raise ValueError(f"get_all({path}) needs an 'order' param for stable paging")
    out, start = [], 0
    while True:
        r = call(s, "GET", path, params=params, headers={"Range": f"{start}-{start + PAGE - 1}"})
        rows = r.json()
        out += rows
        if len(rows) < PAGE:
            return out
        start += PAGE


def upsert(s, table, rows, conflict, ignore_existing=False):
    """merge-duplicates updates existing rows; ignore_existing only inserts new keys (no rewrites)."""
    mode = "ignore-duplicates" if ignore_existing else "merge-duplicates"
    for i in range(0, len(rows), 500):
        call(s, "POST", f"/rest/v1/{table}", params={"on_conflict": conflict}, json=rows[i:i + 500],
             headers={"Prefer": f"resolution={mode},return=minimal"})


def count(s, table, params) -> int:
    r = call(s, "HEAD", f"/rest/v1/{table}", params=params, headers={"Prefer": "count=exact", "Range": "0-0"})
    return int(r.headers.get("Content-Range", "*/0").split("/")[-1])


def universe(s, tickers: set[str] | None):
    """security_id -> {'tickers': [most recent first], 'name': latest IVV name}."""
    attrs = get_all(s, "/rest/v1/security_attributes",
                    {"select": "security_id,ticker,name,last_seen,securities!inner(asset_class)",
                     "securities.asset_class": "eq.Equity", "order": "security_id,last_seen.desc,attribute_id"})
    out: dict[int, dict] = {}
    for a in attrs:
        u = out.setdefault(a["security_id"], {"tickers": [], "name": a["name"]})
        if a["ticker"] and a["ticker"] not in u["tickers"]:
            u["tickers"].append(a["ticker"])
    if tickers:
        out = {k: v for k, v in out.items() if {norm_ticker(t) for t in v["tickers"]} & tickers}
    return out


# --- step 1: map securities to CIKs -------------------------------------------------
def name_lookup(name: str) -> tuple[int, str] | None:
    r = sec_get("https://efts.sec.gov/LATEST/search-index", params={"keysTyped": name})
    if r.status_code != 200:
        return None
    want = words(name)
    best = None
    for h in r.json().get("hits", {}).get("hits", []):
        src = h.get("_source", {})
        ent = (src.get("entity") or "").split(" (")[0]
        cik = h.get("_id") or src.get("cik")
        if not cik or not str(cik).isdigit():
            continue
        got = words(ent)
        score = len(want & got) / max(len(want | got), 1)  # Jaccard: extra words count against
        if score >= 0.6 and (best is None or score > best[0]):
            best = (score, int(cik), ent)
    return (best[1], best[2]) if best else None


def cmd_map(s, args):
    uni = universe(s, args.tickers)
    sec = sec_get("https://www.sec.gov/files/company_tickers.json").json()
    by_ticker = {norm_ticker(v["ticker"]): (int(v["cik_str"]), v["title"]) for v in sec.values()}
    existing = get_all(s, "/rest/v1/security_cik", {"select": "security_id,cik,edgar_name,match_method,matched_value",
                                                    "order": "security_id,cik"})
    manual = {r["security_id"] for r in existing if r["match_method"] == "manual"}
    auto = {r["security_id"]: r for r in existing if r["match_method"] != "manual"}
    rows, missing = [], []
    for sid, u in uni.items():
        if sid in manual:  # hand-verified rows are never overwritten
            continue
        hit = None
        for t in u["tickers"]:
            m = by_ticker.get(norm_ticker(t))
            if m and words(m[1]) & words(u["name"]):
                hit = {"cik": m[0], "edgar_name": m[1], "match_method": "ticker", "matched_value": t}
                break
        if not hit:
            m = name_lookup(u["name"])
            if m:
                hit = {"cik": m[0], "edgar_name": m[1], "match_method": "name", "matched_value": u["name"]}
        if hit:
            rows.append({"security_id": sid, **hit, "checked_at": dt.datetime.now(dt.timezone.utc).isoformat()})
        else:
            missing.append(f"{sid} {u['tickers'][:3]} {u['name']}")
    changed = []
    for r in rows:
        old = auto.get(r["security_id"])
        if old and all(old[k] == r[k] for k in ("cik", "edgar_name", "match_method", "matched_value")):
            continue  # unchanged: no write, so re-runs are no-ops
        if old and old["cik"] != r["cik"]:
            call(s, "DELETE", "/rest/v1/security_cik",
                 params={"security_id": f"eq.{old['security_id']}", "cik": f"eq.{old['cik']}"})
        changed.append(r)
    upsert(s, "security_cik", changed, "security_id,cik")
    print(f"rows written: {len(changed)}")
    by = {}
    for r in rows:
        by[r["match_method"]] = by.get(r["match_method"], 0) + 1
    print(f"mapped {len(rows)}/{len(uni)} {by}; unmatched {len(missing)}")
    for m in missing:
        print("  unmatched:", m)


# --- step 2: fetch filings -----------------------------------------------------------
def rows_from(block: dict, cik: int, start: str) -> list[dict]:
    out = []
    n = len(block.get("accessionNumber", []))
    for i in range(n):
        form, filed = block["form"][i], block["filingDate"][i]
        if form not in FORMS or filed < start:
            continue
        items = block.get("items", [""] * n)[i]
        acc = block.get("acceptanceDateTime", [""] * n)[i]
        out.append({
            "accession_no": block["accessionNumber"][i],
            "cik": cik,
            "form": form,
            "filed_date": filed,
            "accepted_at": acc or None,
            "report_date": block.get("reportDate", [""] * n)[i] or None,
            "items": [x for x in items.split(",") if x] if items else None,
            "primary_doc": block.get("primaryDocument", [""] * n)[i] or None,
            "size_bytes": block.get("size", [None] * n)[i],
        })
    return out


def cmd_fetch(s, args):
    maps = get_all(s, "/rest/v1/security_cik", {"select": "security_id,cik", "order": "security_id,cik"})
    if args.tickers:
        keep = set(universe(s, args.tickers))
        maps = [m for m in maps if m["security_id"] in keep]
    state = {r["cik"]: r for r in get_all(s, "/rest/v1/sec_cik_state", {"select": "*", "order": "cik"})}
    ciks = sorted({m["cik"] for m in maps})
    total = 0
    for k, cik in enumerate(ciks, 1):
        full = args.full or not state.get(cik, {}).get("full_history_done")
        r = sec_get(f"https://data.sec.gov/submissions/CIK{cik:010d}.json")
        if r.status_code != 200:
            print(f"  CIK {cik}: HTTP {r.status_code}")
            continue
        d = r.json()
        rows = rows_from(d["filings"]["recent"], cik, args.start)
        if full:
            for f in d["filings"].get("files", []):
                if f.get("filingTo", "9999") < args.start:
                    continue
                p = sec_get(f"https://data.sec.gov/submissions/{f['name']}")
                if p.status_code == 200:
                    rows += rows_from(p.json(), cik, args.start)
        # Filings never change after acceptance (amendments get their own accession), so only
        # new (accession_no, cik) keys are inserted: a re-run rewrites nothing.
        upsert(s, "sec_filings", rows, "accession_no,cik", ignore_existing=True)
        total += len(rows)
        upsert(s, "sec_cik_state", [{
            "cik": cik, "edgar_name": d.get("name"),
            "filings_loaded": count(s, "sec_filings", {"cik": f"eq.{cik}"}),
            "last_filed_date": max([x["filed_date"] for x in rows] + [state.get(cik, {}).get("last_filed_date") or ""]) or None,
            "last_fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            "full_history_done": full or state.get(cik, {}).get("full_history_done", False),
        }], "cik")
        if k % 50 == 0 or k == len(ciks):
            print(f"  {k}/{len(ciks)} CIKs, {total} filings read")


def cmd_check(s, args):
    """Flag doubtful mappings: unmapped equities, CIKs without filings, and holding periods
    that start/end more than GRACE_DAYS outside the mapped CIKs' filing span (since --start)."""
    uni = universe(s, args.tickers)
    held = {}
    for a in get_all(s, "/rest/v1/security_attributes", {"select": "security_id,first_seen,last_seen",
                                                          "order": "attribute_id"}):
        lo, hi = held.get(a["security_id"], (a["first_seen"], a["last_seen"]))
        held[a["security_id"]] = (min(lo, a["first_seen"]), max(hi, a["last_seen"]))
    maps = {}
    for m in get_all(s, "/rest/v1/security_cik", {"select": "security_id,cik", "order": "security_id,cik"}):
        maps.setdefault(m["security_id"], []).append(m["cik"])
    span = {}
    for r in get_all(s, "/rest/v1/sec_filings", {"select": "cik,filed_date", "order": "accession_no,cik"}):
        lo, hi = span.get(r["cik"], (r["filed_date"], r["filed_date"]))
        span[r["cik"]] = (min(lo, r["filed_date"]), max(hi, r["filed_date"]))
    issues = 0
    for sid, u in sorted(uni.items()):
        t = u["tickers"][0] if u["tickers"] else "?"
        if sid not in maps:
            if u["tickers"] and not re.search(r"\bWS\b|\bWI\b|RIGHTS|WARRANT|DUMMY|ACCRUAL", u["name"] + " " + t):
                print(f"UNMAPPED   {sid} {t} {u['name']}"); issues += 1
            continue
        spans = [span[c] for c in maps[sid] if c in span]
        if not spans:
            if norm_ticker(t) not in FDIC_FILERS:
                print(f"NO_FILINGS {sid} {t} {u['name']} ciks={maps[sid]}"); issues += 1
            continue
        flo, fhi = min(x[0] for x in spans), max(x[1] for x in spans)
        hlo, hhi = max(held[sid][0], args.start), held[sid][1]
        d = lambda a, b: (dt.date.fromisoformat(b) - dt.date.fromisoformat(a)).days
        if sid not in SPAN_OK and (d(hlo, flo) > GRACE_DAYS or d(fhi, hhi) > GRACE_DAYS):
            print(f"SPAN       {sid} {t} held {hlo}..{hhi} filings {flo}..{fhi} ciks={maps[sid]}"); issues += 1
    print(f"{issues} issue(s)")
    return issues


def cmd_show(s, args):
    sids = list(universe(s, {norm_ticker(args.ticker)}))
    day = dt.date.fromisoformat(args.date)
    rows = get_all(s, "/rest/v1/sec_filings_by_security", {
        "select": "form,filed_date,accepted_at,session_date,items,accession_no",
        "security_id": f"in.({','.join(map(str, sids))})",
        "filed_date": f"gte.{day - dt.timedelta(days=7)}", "and": f"(filed_date.lte.{day + dt.timedelta(days=7)})",
        "order": "filed_date,accession_no,cik"})
    seen = set()
    for r in rows:  # a filing can reach a ticker through several securities/CIKs
        if r["accession_no"] not in seen:
            seen.add(r["accession_no"])
            print(r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["map", "fetch", "show", "check"])
    ap.add_argument("ticker", nargs="?")
    ap.add_argument("date", nargs="?")
    ap.add_argument("--tickers", type=lambda v: {norm_ticker(t) for t in v.split(",")})
    ap.add_argument("--start", default="2019-01-01")
    ap.add_argument("--full", action="store_true")
    args = ap.parse_args()
    s = session()
    res = {"map": cmd_map, "fetch": cmd_fetch, "show": cmd_show, "check": cmd_check}[args.cmd](s, args)
    if args.cmd == "check" and res:
        sys.exit(1)


if __name__ == "__main__":
    main()
