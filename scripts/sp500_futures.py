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
    a = ap.parse_args()
    s = session()
    if a.check:
        return check(s)

    contracts = es_contracts(a.start.year - 1, a.end.year + 2)
    if not a.dry_run:
        call(s, "POST", "/rest/v1/futures_contracts", json=contracts,
             headers={"Prefer": "resolution=merge-duplicates,return=minimal"})

    # IVV needs a year of earlier distributions for the trailing dividend yield.
    jobs = [(sym, a.start - dt.timedelta(400) if sym == "IVV" else a.start, True) for sym in SPOT_SYMBOLS]
    for sym in RATE_SYMBOLS:
        got = fetch(sym, a.start, a.end)
        if got is None:
            print(f"{sym:10s} no data")
            continue
        rows = [{"symbol": sym, "trade_date": p["d"], "value": p["c"]} for p in got[1]]
        if not a.dry_run:
            call(s, "POST", "/rest/v1/daily_rates", json=rows,
                 headers={"Prefer": "resolution=merge-duplicates,return=minimal"})
        print(f"{sym:10s} {len(rows):5d} rows {rows[0]['trade_date']}..{rows[-1]['trade_date']}")
    jobs += [(c["yahoo_symbol"], a.start, False) for c in contracts
             if c["final_settlement"] >= a.end.isoformat()]
    for sym, start, full in jobs:
        got = fetch(sym, start, a.end)
        if got is None:
            print(f"{sym:10s} no data")
            continue
        meta, prices, actions = got
        if not a.dry_run:
            call(s, "POST", "/rest/v1/rpc/ingest_price_series", json={
                "p_source": SOURCE, "p_symbol": sym, "p_currency": meta["currency"],
                "p_exchange": meta["exchange"], "p_full": full,
                "p_prices": prices, "p_actions": actions})
        print(f"{sym:10s} {len(prices):5d} rows {prices[0]['d']}..{prices[-1]['d']}  actions {len(actions)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
