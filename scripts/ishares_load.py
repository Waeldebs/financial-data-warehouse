"""Load cached iShares holdings snapshots into Supabase.

Each date is sent as one batch to the `ingest_fund_holdings` database function,
which writes the whole date atomically (securities, attribute history, holdings,
ledger row). The ledger stores the raw file's SHA-256, so dates already loaded
from an identical file are skipped: the loader is incremental and resumable, and
re-running it is a no-op. Use --force to reload anyway (still idempotent).

Optionally (--upload-raw) the verbatim gzipped source files are archived in the
private Supabase Storage bucket `raw`, at ishares/<FUND>/<YYYYMMDD>.json.gz.

Env: SUPABASE_URL (https://<ref>.supabase.co) and SUPABASE_SECRET_KEY (a secret /
service-role key). The key may be omitted if a proxy injects the apikey header.

Usage:
    python scripts/ishares_load.py --fund IVV [--start 2019-01-01] [--end ...] [--force] [--upload-raw]
"""
from __future__ import annotations

import argparse
import datetime as dt
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

from ishares_common import FUNDS, RAW_DIR, holdings_url, load_raw, parse_holdings, sha256

URL = os.environ.get("SUPABASE_URL", "https://tjjzzxeaxstiyvovntxd.supabase.co").rstrip("/")
KEY = os.environ.get("SUPABASE_SECRET_KEY")


def session() -> requests.Session:
    s = requests.Session()
    if KEY:
        s.headers.update({"apikey": KEY})
        if not KEY.startswith("sb_"):  # legacy JWT service_role key
            s.headers["Authorization"] = f"Bearer {KEY}"
    return s


def call(s: requests.Session, method: str, path: str, retries: int = 4, **kw) -> requests.Response:
    for attempt in range(retries):
        r = s.request(method, f"{URL}{path}", timeout=120, **kw)
        if r.status_code < 500 and r.status_code != 429:
            if r.status_code >= 400:
                raise RuntimeError(f"{method} {path} -> {r.status_code}: {r.text[:500]}")
            return r
        time.sleep(2 ** attempt)
    raise RuntimeError(f"{method} {path} -> {r.status_code}: {r.text[:500]}")


def loaded_checksums(s: requests.Session, fund: str) -> dict[str, str]:
    out, start, page = {}, 0, 1000
    while True:
        r = call(s, "GET", "/rest/v1/fund_holding_dates",
                 params={"select": "as_of_date,raw_sha256,funds!inner(ticker)",
                         "funds.ticker": f"eq.{fund}", "order": "as_of_date"},
                 headers={"Range": f"{start}-{start + page - 1}"})
        rows = r.json()
        out.update({x["as_of_date"]: x["raw_sha256"] for x in rows})
        if len(rows) < page:
            return out
        start += page


def load_one(s, fund, day, path, upload_raw) -> int:
    raw, payload = load_raw(path)
    _, rows = parse_holdings(payload, day)
    if upload_raw:
        call(s, "POST", f"/storage/v1/object/raw/ishares/{fund}/{day:%Y%m%d}.json.gz", data=raw,
             headers={"Content-Type": "application/gzip", "x-upsert": "true"})
    fetched = dt.datetime.fromtimestamp(path.stat().st_mtime, dt.timezone.utc).isoformat()
    r = call(s, "POST", "/rest/v1/rpc/ingest_fund_holdings", json={
        "p_fund_ticker": fund, "p_as_of_date": day.isoformat(),
        "p_source_url": holdings_url(FUNDS[fund]["portfolio_id"], day),
        "p_raw_sha256": sha256(raw), "p_fetched_at": fetched, "p_rows": rows})
    n = r.json()
    if n != len(rows):
        raise RuntimeError(f"{day}: inserted {n} of {len(rows)} rows")
    return n


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fund", default="IVV", choices=sorted(FUNDS))
    ap.add_argument("--start", type=dt.date.fromisoformat, default=dt.date(2019, 1, 1))
    ap.add_argument("--end", type=dt.date.fromisoformat, default=dt.date.today())
    ap.add_argument("--dates", help="comma-separated YYYY-MM-DD list (overrides start/end)")
    ap.add_argument("--force", action="store_true", help="reload even if checksum matches")
    ap.add_argument("--upload-raw", action="store_true")
    ap.add_argument("--workers", type=int, default=4)
    a = ap.parse_args()

    files = sorted((RAW_DIR / a.fund).glob("*.json.gz"))
    todo = []
    wanted = {dt.date.fromisoformat(x) for x in a.dates.split(",")} if a.dates else None
    s = session()
    done = {} if a.force else loaded_checksums(s, a.fund)
    for p in files:
        day = dt.datetime.strptime(p.name[:8], "%Y%m%d").date()
        if (wanted is not None and day not in wanted) or (wanted is None and not a.start <= day <= a.end):
            continue
        if done.get(day.isoformat()) == sha256(p.read_bytes()):
            continue
        todo.append((day, p))
    print(f"{len(todo)} dates to load ({len(files)} cached files)", flush=True)

    total, errors = 0, []
    with ThreadPoolExecutor(a.workers) as ex:
        futs = {ex.submit(load_one, session(), a.fund, d, p, a.upload_raw): d for d, p in todo}
        for i, f in enumerate(as_completed(futs), 1):
            try:
                total += f.result()
            except Exception as e:  # keep going; failed dates stay unloaded and retry next run
                errors.append((futs[f], str(e)))
            if i % 100 == 0:
                print(f"{i}/{len(todo)} dates, {total} rows", flush=True)
    print(f"loaded {len(todo) - len(errors)} dates, {total} rows, {len(errors)} errors")
    for d, e in sorted(errors):
        print("ERROR", d, e[:300])
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
