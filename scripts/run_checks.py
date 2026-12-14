"""Run every warehouse check in one go.

1. Offline unit tests (tests/test_units.py).
2. Data-quality checks inside the database (public.dq_checks, groups holdings / prices /
   security). Each check returns pass / warn / fail.
3. Optional --idempotency: fingerprint the warehouse tables, re-run the loaders on a
   small sample (holdings: the cached dates, forced; prices: a few listings, incremental
   and full, capped at the latest loaded session so no new data can arrive), then
   fingerprint again. Any content change, or any write to securities/attributes, fails.

Needs only the Supabase URL and service key (or the agent proxy that injects it).
Exit code 1 if anything fails.

Usage:
    python scripts/run_checks.py                 # unit + data-quality
    python scripts/run_checks.py --idempotency   # + loader re-run test
    python scripts/run_checks.py --group prices  # one data-quality group
"""
from __future__ import annotations

import argparse
import datetime as dt
import subprocess
import sys
from pathlib import Path

from ishares_load import call, session

ROOT = Path(__file__).resolve().parent.parent
TABLES = ["fund_holding_dates", "fund_holdings", "fund_daily_totals", "securities", "security_attributes",
          "price_series", "security_price_map", "daily_prices", "corporate_actions"]
SAMPLE_TICKERS = "AAPL,BRK.B,GE,XOM,NVDA"


def unit_tests() -> bool:
    print("== unit tests")
    r = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-q"], cwd=ROOT)
    return r.returncode == 0


# Heavy checks run in slices ('name@k/n') so each API call stays under the 8 s timeout.
PARTS = {"ivv_vs_yahoo_return_gaps": 16, "series_session_gaps": 8, "adj_factor_moves_off_dividend": 8,
         "extreme_daily_moves": 8, "min_daily_weight_coverage_pct": 4,
         "daily_totals_match_facts": 16, "session_flags_current": 8}
RANK = {"pass": 0, "warn": 1, "fail": 2}


def run_one(s, g, c) -> dict:
    n = PARTS.get(c, 1)
    parts = []
    for k in range(n):
        name = f"{c}@{k}/{n}" if n > 1 else c
        try:
            parts += call(s, "POST", "/rest/v1/rpc/dq_run", json={"p_group": g, "p_check": name}).json()
        except RuntimeError as e:
            return {"status": "fail", "check_name": c, "observed": None, "expected": "",
                    "detail": f"check did not run ({name}): {str(e)[:120]}"}
    if len(parts) == 1:
        return parts[0]
    obs = [p["observed"] for p in parts if p["observed"] is not None]
    worst = max(parts, key=lambda p: RANK[p["status"]])
    total = (min(obs) if c.startswith("min_") else sum(obs)) if obs else None
    status = worst["status"]
    exp = worst["expected"] or ""
    if total is not None and exp[:2] in ("<=", ">=") and status != "fail":
        # count limits apply to the whole check, not to each slice
        limit = float(exp[2:])
        status = "pass" if (total <= limit if exp[:2] == "<=" else total >= limit) else "warn"
    details = "; ".join(p["detail"] for p in parts if p["status"] != "pass" and p["detail"])
    return {"status": status, "check_name": c, "observed": total, "expected": exp,
            "detail": f"[{n} slices] {details or worst['detail']}"[:400]}


def dq(s, groups) -> bool:
    """One API call per check (or per slice), worst slice status wins."""
    ok = True
    names = call(s, "POST", "/rest/v1/rpc/dq_check_names", json={}).json()
    for g in groups:
        print(f"== data quality: {g}")
        for c in (x["check_name"] for x in names if x["grp"] == g):
            r = run_one(s, g, c)
            mark = {"pass": "ok  ", "warn": "WARN", "fail": "FAIL"}[r["status"]]
            print(f"  {mark} {r['check_name']:<36} {r['observed']!s:>9}  (expected {r['expected']})  {r['detail']}",
                  flush=True)
            ok &= r["status"] != "fail"
    return ok


FP_SLICES = {"fund_holdings": 24, "daily_prices": 16, "security_attributes": 2}


def fingerprints(s):
    """Order-independent hash of every row, summed over page-range slices (8 s API timeout)."""
    out = {}
    for t in TABLES:
        n, rows, fp = FP_SLICES.get(t, 1), 0, 0
        for k in range(n):
            r = call(s, "POST", "/rest/v1/rpc/table_fingerprint", json={"p_table": t, "p_k": k, "p_n": n}).json()[0]
            rows += r["row_count"]
            fp += int(r["fingerprint"])
        out[t] = (rows, fp)
    return out


def counters(s):
    return {r["table_name"]: r for r in call(s, "POST", "/rest/v1/rpc/table_write_counters", json={}).json()}


def run(cmd) -> bool:
    print("  $", " ".join(cmd))
    return subprocess.run([sys.executable, *cmd], cwd=ROOT).returncode == 0


def idempotency(s, force_reload: bool) -> bool:
    print("== idempotency")
    raw = sorted((ROOT / "data" / "raw" / "ishares" / "IVV").glob("*.json.gz"))[-3:]
    if not raw:  # fetch the two most recent business days into the raw cache (2 requests)
        end = dt.date.today()
        run(["scripts/ishares_fetch.py", "--fund", "IVV", "--start", str(end - dt.timedelta(days=6)), "--end", str(end)])
        raw = sorted((ROOT / "data" / "raw" / "ishares" / "IVV").glob("*.json.gz"))[-3:]
    dates = ",".join(f"{p.name[:4]}-{p.name[4:6]}-{p.name[6:8]}" for p in raw)
    last = max(r["last_date"] for r in call(s, "GET", "/rest/v1/price_series", params={"select": "last_date"}).json())
    end = str(dt.date.fromisoformat(last) + dt.timedelta(days=1))   # no bar after the loaded data

    # bring the sample up to date first, so the measured re-run must be a no-op
    ok = run(["scripts/ishares_load.py", "--fund", "IVV", "--dates", dates])
    before, c0 = fingerprints(s), counters(s)
    ok &= run(["scripts/ishares_load.py", "--fund", "IVV", "--dates", dates]
              + (["--force"] if force_reload else []))
    ok &= run(["scripts/yahoo_prices.py", "--tickers", SAMPLE_TICKERS, "--end", end])
    ok &= run(["scripts/yahoo_prices.py", "--tickers", SAMPLE_TICKERS, "--end", end, "--full"])
    after, c1 = fingerprints(s), counters(s)

    for t in TABLES:
        same = before[t] == after[t]
        ok &= same
        print(f"  {'ok  ' if same else 'FAIL'} {t:<22} rows {before[t][0]} -> {after[t][0]}"
              + ("" if same else "  content changed"))
    for t in ("securities", "security_attributes", "daily_prices", "corporate_actions"):
        w = sum(c1[t][k] - c0[t][k] for k in ("n_ins", "n_upd", "n_del"))
        print(f"  {'ok  ' if w == 0 else 'FAIL'} {t:<22} writes during re-run: {w}")
        ok &= w == 0
    return ok


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--group", choices=["holdings", "prices", "security"], action="append")
    ap.add_argument("--idempotency", action="store_true")
    ap.add_argument("--skip-unit", action="store_true")
    ap.add_argument("--force-reload", action="store_true",
                    help="also force-reload the holdings sample (needs migration 20261214031000)")
    a = ap.parse_args()
    s = session()
    ok = True
    if not a.skip_unit:
        ok &= unit_tests()
    ok &= dq(s, a.group or ["holdings", "prices", "security"])
    if a.idempotency:
        ok &= idempotency(s, a.force_reload)
    print("ALL CHECKS PASSED" if ok else "CHECKS FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
