"""S&P 500 futures at a constant 1-month maturity (view sp500_futures_1m).

Loads, from Yahoo Finance (via yfinance), as ordinary listings in price_series/daily_prices:
  ES=F   front-month E-mini S&P 500 continuous future
  ^GSPC  S&P 500 index (spot)
  ^IRX   13-week T-bill discount yield (rate) -> table daily_rates (can be negative)
  IVV    price + distributions (dividend yield)
  ESxYY.CME  every listed ES contract Yahoo still serves (incremental, kept after expiry:
             Yahoo drops expired contracts, so they can only be collected going forward)
and upserts the ES contract calendar into futures_contracts. The 1-month series itself is the
SQL view sp500_futures_1m (method in migration 20261214010000_sp500_futures_1m.sql).

Idempotent: re-runs rewrite only changed rows. Run daily (or any time) to extend the series.

Env: SUPABASE_URL, SUPABASE_SECRET_KEY (the key may be omitted when a proxy injects it).

Usage:
    python scripts/sp500_futures.py              # load / refresh everything
    python scripts/sp500_futures.py --check      # print validation stats from the view
    options: --start 2019-01-01  --dry-run
"""
from __future__ import annotations

import argparse
import datetime as dt
import math
import statistics
import sys

from ishares_load import call, session
from yahoo_prices import SOURCE, fetch, get_all

MONTH_CODES = {3: "H", 6: "M", 9: "U", 12: "Z"}


def easter(y: int) -> dt.date:
    """Gregorian Easter Sunday (anonymous Gregorian algorithm)."""
    a, b, c = y % 19, y // 100, y % 100
    d, e = b // 4, b % 4
    g = (8 * b + 13) // 25
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l_ = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l_) // 451
    month = (h + l_ - 7 * m + 114) // 31
    return dt.date(y, month, (h + l_ - 7 * m + 114) % 31 + 1)


def exchange_holiday(d: dt.date) -> bool:
    """NYSE/CME holidays that can fall on a quarterly third Friday (day 15-21 of Mar/Jun/Sep/Dec):
    Good Friday, and Juneteenth (from 2022; Saturday -> observed Friday, Sunday -> Monday)."""
    if d == easter(d.year) - dt.timedelta(2):
        return True
    if d.year >= 2022:
        j = dt.date(d.year, 6, 19)
        observed = j - dt.timedelta(1) if j.weekday() == 5 else j + dt.timedelta(1) if j.weekday() == 6 else j
        if d == observed:
            return True
    return False

SPOT_SYMBOLS = ["ES=F", "^GSPC", "IVV"]
RATE_SYMBOLS = ["^IRX"]


def final_settlement(year: int, month: int) -> dt.date:
    d = dt.date(year, month, 15)
    d += dt.timedelta((4 - d.weekday()) % 7)  # third Friday
    while exchange_holiday(d):  # settlement moves to the preceding business day
        d -= dt.timedelta(1)
    return d


def es_contracts(first_year: int, last_year: int) -> list[dict]:
    out = []
    for y in range(first_year, last_year + 1):
        for m, code in MONTH_CODES.items():
            cc = f"ES{code}{y % 100:02d}"
            out.append({"contract_code": cc, "root": "ES", "contract_month": dt.date(y, m, 1).isoformat(),
                        "final_settlement": final_settlement(y, m).isoformat(),
                        "yahoo_symbol": f"{cc}.CME"})
    return out


def same(old: dict | None, new: dict) -> bool:
    """True when every field of `new` equals the stored row (floats within 1e-9 relative)."""
    if old is None:
        return False
    for k, v in new.items():
        o = old.get(k)
        if isinstance(v, float) and isinstance(o, (int, float)):
            if abs(o - v) > 1e-9 * max(1.0, abs(v)):
                return False
        elif o != v:
            return False
    return True


def upsert_changed(s, table: str, rows: list[dict], existing: list[dict | None], dry_run: bool) -> int:
    """Upsert only new or changed rows, so re-runs write nothing (no rewrite, no bloat)."""
    todo = [r for r, old in zip(rows, existing) if not same(old, r)]
    for i in range(0, len(todo), 1000):
        if not dry_run:
            call(s, "POST", f"/rest/v1/{table}", json=todo[i:i + 1000],
                 headers={"Prefer": "resolution=merge-duplicates,return=minimal"})
    return len(todo)


def changed_prices(s, sym: str, prices: list[dict]) -> list[str]:
    """Dates whose bar differs from the stored one by the RPC's own rule (new, or any field
    changed; adj_close within 1e-5 relative counts as unchanged)."""
    ids = get_all(s, "/rest/v1/price_series", {"select": "series_id", "symbol": f"eq.{sym}", "order": "series_id"})
    if not ids:
        return [p["d"] for p in prices]
    stored = {r["trade_date"]: r for r in get_all(
        s, "/rest/v1/daily_prices",
        {"select": "trade_date,open,high,low,close,adj_close,volume",
         "series_id": f"eq.{ids[0]['series_id']}", "order": "trade_date"})}
    out = []
    for p in prices:
        o = stored.get(p["d"])
        if (o is None or (o["open"], o["high"], o["low"], o["close"], o["volume"]) != (p["o"], p["h"], p["l"], p["c"], p["v"])
                or (o["adj_close"] is None) != (p["a"] is None)
                or (p["a"] is not None and abs(o["adj_close"] - p["a"]) > 1e-5 * abs(o["adj_close"]))):
            out.append(p["d"])
    return out


def check(s) -> int:
    rows = get_all(s, "/rest/v1/sp500_futures_1m", {"select": "*", "order": "trade_date"})
    print(f"rows {len(rows)}  {rows[0]['trade_date']} .. {rows[-1]['trade_date']}")
    gap = [math.log(r["price_1m"] / r["fair_value_1m"]) * 1e4 for r in rows
           if r["method"] == "front_carry_adjusted" and r["fair_value_1m"]]
    print(f"market vs fair value (bp): median {statistics.median(gap):.1f}, "
          f"median |gap| {statistics.median(map(abs, gap)):.1f}, "
          f"p95 |gap| {sorted(map(abs, gap))[int(.95 * len(gap))]:.1f}")
    by_year: dict[str, list] = {}
    for r in rows:
        if r["implied_carry"] is not None and r["tau_days"] >= 20:
            by_year.setdefault(r["trade_date"][:4], []).append((r["implied_carry"], r["carry"]))
    print("year  implied carry (ES vs SPX)  model carry (r - q)   [median, tau >= 20 days]")
    for y, v in sorted(by_year.items()):
        print(f"{y}  {statistics.median(x for x, _ in v):+.4f}  {statistics.median(m for _, m in v):+.4f}")
    print("expiry-day rows (fair value used):", sum(r["method"] != "front_carry_adjusted" for r in rows))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", type=dt.date.fromisoformat, default=dt.date(2019, 1, 1))
    ap.add_argument("--end", type=dt.date.fromisoformat, default=dt.date.today())
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--check-idempotent", action="store_true",
                    help="dry run; exit 1 if a re-run would rewrite anything older than --settle days")
    ap.add_argument("--settle", type=int, default=7, help="days Yahoo may still revise (default 7)")
    a = ap.parse_args()
    if a.check_idempotent:
        a.dry_run = True
    cutoff = (a.end - dt.timedelta(a.settle)).isoformat()
    stale_writes: list[str] = []
    s = session()
    if a.check:
        return check(s)

    contracts = es_contracts(a.start.year - 1, a.end.year + 2)
    have = {r["contract_code"]: r for r in get_all(s, "/rest/v1/futures_contracts", {"select": "*", "order": "contract_code"})}
    n = upsert_changed(s, "futures_contracts", contracts, [have.get(c["contract_code"]) for c in contracts],
                       a.dry_run)
    print(f"futures_contracts {len(contracts)} rows  {'would write' if a.dry_run else 'written'} {n}")
    stale_writes += ["futures_contracts"] * n

    # IVV needs a year of earlier distributions for the trailing dividend yield.
    jobs = [(sym, a.start - dt.timedelta(400) if sym == "IVV" else a.start, True) for sym in SPOT_SYMBOLS]
    for sym in RATE_SYMBOLS:
        got = fetch(sym, a.start, a.end)
        if got is None:
            print(f"{sym:10s} no data")
            continue
        rows = [{"symbol": sym, "trade_date": p["d"], "value": p["c"]} for p in got[1]]
        have = {r["trade_date"]: r for r in get_all(s, "/rest/v1/daily_rates",
                                                    {"select": "*", "symbol": f"eq.{sym}", "order": "trade_date"})}
        n = upsert_changed(s, "daily_rates", rows, [have.get(r["trade_date"]) for r in rows], a.dry_run)
        old = [r["trade_date"] for r in rows if not same(have.get(r["trade_date"]), r) and r["trade_date"] < cutoff]
        stale_writes += [f"{sym} {d}" for d in old]
        print(f"{sym:10s} {len(rows):5d} rows {rows[0]['trade_date']}..{rows[-1]['trade_date']}  "
              f"{'would write' if a.dry_run else 'written'} {n}")
    jobs += [(c["yahoo_symbol"], a.start, False) for c in contracts
             if c["final_settlement"] >= a.end.isoformat()]
    for sym, start, full in jobs:
        got = fetch(sym, start, a.end)
        if got is None:
            print(f"{sym:10s} no data")
            continue
        meta, prices, actions = got
        if full:
            # p_full deletes and re-inserts every corporate action; only needed when Yahoo
            # removed one. Otherwise an upsert of the whole history rewrites nothing.
            ids = get_all(s, "/rest/v1/price_series", {"select": "series_id", "symbol": f"eq.{sym}", "order": "series_id"})
            stored = {(r["ex_date"], r["action_type"]) for r in get_all(
                s, "/rest/v1/corporate_actions",
                {"select": "ex_date,action_type", "series_id": f"eq.{ids[0]['series_id']}",
                 "order": "ex_date,action_type"})} if ids else set()
            full = not stored or bool(stored - {(x["d"], x["t"]) for x in actions})
            if full and stored:
                stale_writes.append(f"{sym} corporate actions replaced (Yahoo removed one)")
        if a.dry_run:
            diff = changed_prices(s, sym, prices)
            stale_writes += [f"{sym} {d}" for d in diff if d < cutoff]
            print(f"{sym:10s} would write {len(diff)} rows" + (f" (latest {diff[-1]})" if diff else ""))
        else:
            call(s, "POST", "/rest/v1/rpc/ingest_price_series", json={
                "p_source": SOURCE, "p_symbol": sym, "p_currency": meta["currency"],
                "p_exchange": meta["exchange"], "p_full": full,
                "p_prices": prices, "p_actions": actions})
        print(f"{sym:10s} {len(prices):5d} rows {prices[0]['d']}..{prices[-1]['d']}  actions {len(actions)}"
              f"  mode {'full' if full else 'upsert'}")
    if a.check_idempotent:
        if stale_writes:
            print(f"NOT IDEMPOTENT: {len(stale_writes)} settled rows would be rewritten, e.g. {stale_writes[:10]}")
            return 1
        print(f"idempotent: a re-run rewrites nothing older than {cutoff}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
