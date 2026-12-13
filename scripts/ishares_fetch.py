"""Download daily iShares fund holdings snapshots into a local raw cache.

One request per business day. Each response is stored verbatim (gzipped JSON) at
data/raw/ishares/<FUND>/<YYYYMMDD>.json.gz. Files already in the cache are never
downloaded again, so the script is idempotent and resumable: rerun it after any
interruption, or daily to pick up new dates.

Dates for which iShares has no holdings (market holidays) are written too: the
response simply contains zero rows, and the loader records them as `no_data`.

Usage:
    python scripts/ishares_fetch.py --fund IVV --start 2019-01-01 [--end YYYY-MM-DD]
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import requests

from ishares_common import FUNDS, RAW_DIR, holdings_url, raw_path

UA = "Mozilla/5.0 (compatible; fdw-ingest/1.0)"


def business_days(start: dt.date, end: dt.date):
    d = start
    while d <= end:
        if d.weekday() < 5:
            yield d
        d += dt.timedelta(days=1)


def fetch_one(session: requests.Session, fund: str, day: dt.date, retries: int = 4) -> str:
    path = raw_path(fund, day)
    if path.exists():
        return "cached"
    url = holdings_url(FUNDS[fund]["portfolio_id"], day)
    for attempt in range(retries):
        try:
            r = session.get(url, timeout=60)
            if r.status_code == 200:
                payload = json.loads(r.content)  # validate before caching
                if "componentsByNameMap" not in payload:
                    raise ValueError("unexpected payload shape")
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                tmp.write_bytes(gzip.compress(r.content, mtime=0))
                tmp.replace(path)  # atomic: a partial file never looks cached
                return "downloaded"
            err = f"HTTP {r.status_code}"
        except (requests.RequestException, ValueError) as e:
            err = str(e)
        time.sleep(2 ** attempt)
    return f"failed: {err}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fund", default="IVV", choices=sorted(FUNDS))
    ap.add_argument("--start", type=dt.date.fromisoformat, default=dt.date(2019, 1, 1))
    ap.add_argument("--end", type=dt.date.fromisoformat, default=dt.date.today())
    ap.add_argument("--workers", type=int, default=3)
    a = ap.parse_args()

    days = [d for d in business_days(a.start, a.end) if not raw_path(a.fund, d).exists()]
    print(f"{len(days)} business days to download into {RAW_DIR}", flush=True)
    session = requests.Session()
    session.headers["User-Agent"] = UA
    counts: dict[str, int] = {}
    failed = []
    with ThreadPoolExecutor(a.workers) as ex:
        futs = {ex.submit(fetch_one, session, a.fund, d): d for d in days}
        for i, fut in enumerate(as_completed(futs), 1):
            res = fut.result()
            key = res.split(":")[0]
            counts[key] = counts.get(key, 0) + 1
            if key == "failed":
                failed.append((futs[fut].isoformat(), res))
            if i % 100 == 0:
                print(f"{i}/{len(days)} {counts}", flush=True)
    print("done", counts)
    for d, why in sorted(failed):
        print("FAILED", d, why)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
