"""Daily prices, dividends and splits from Yahoo Finance (yfinance) for IVV securities.

Universe: the equity securities already in the warehouse (every IVV constituent since
2019, including those that left the index). For each security:

1. Symbol resolution (first run, or --remap): the security's as-reported IVV tickers,
   most recent first, are converted to Yahoo symbols (BRK.B / "BRK B" -> BRK-B) and
   tried in order. A symbol is accepted only if Yahoo's close, un-adjusted for later
   splits, matches IVV's own reported price on >= 90% of shared dates (within 1%).
   This catches ticker changes (FB -> META), reused tickers and symbol-format quirks.
   Securities with no matching symbol are recorded as not_found / mismatch.
2. Load: one atomic call to ingest_price_series() per Yahoo listing. Several securities
   can share a listing (ISIN changes such as GE 2021, XOM 2026); prices are stored once.
3. Incremental runs: for an already-mapped security only the last --overlap days are
   fetched. If any overlapping value changed (a new dividend or split re-bases Yahoo's
   adjusted history) or a new corporate action appears, the full history is refetched.
   Re-running is idempotent: unchanged rows are not rewritten.

Env: SUPABASE_URL, SUPABASE_SECRET_KEY (the key may be omitted when a proxy injects it).

Usage:
    python scripts/yahoo_prices.py --tickers AAPL,META,BRK.B      # any historical IVV ticker
    python scripts/yahoo_prices.py --all                          # whole universe
    options: --start 2019-01-01  --end YYYY-MM-DD (exclusive, default today)
             --full (refetch full history)  --remap (re-resolve symbols, retry missing)  --dry-run
"""
from __future__ import annotations

import argparse
import datetime as dt
import math
import statistics
import sys
import time

import yfinance as yf

yf.config.debug.hide_exceptions = False  # raise instead of printing, so failures are visible

from ishares_load import call, session

SOURCE = "yahoo"
FUND = "IVV"
TOL = 0.01          # price match tolerance vs IVV (1%)
MIN_MATCH_PCT = 90.0
MIN_OVERLAP = 20       # shared days needed to verify identity (or all IVV days if fewer)
SUCCESSOR_MIN_PCT = 98.0
PAGE = 1000


# --- Supabase helpers ---------------------------------------------------------------
def get_all(s, path, params):
    """All rows, paged with Range headers. Paging needs a total order, else pages overlap."""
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


def _issuer(security_key: str) -> str | None:
    """CUSIP issuer code (first 6 characters) from an ISIN:US... / CUSIP:... key."""
    if security_key.startswith("ISIN:US") or security_key.startswith("ISIN:CA"):
        return security_key[7:13]
    if security_key.startswith("CUSIP:"):
        return security_key[6:12]
    return None


def load_universe(s):
    """Return (security_id -> as-reported tickers, most recent first;
    security_id -> [(successor ticker, method)]).

    Successor candidates are the tickers of OTHER securities that are plausibly the same
    company under a new identifier: same as-reported name ('successor_name', e.g. BB&T's
    old ISIN already named TRUIST FINANCIAL CORP -> TFC), or same CUSIP issuer code
    ('successor_issuer'). Identity guard: a candidate security must not have been held
    by IVV at the same time as this one (more than 5 days of overlap means it is a
    different share class or company, e.g. GOOG vs GOOGL). Candidates are tried only
    after the security's own tickers and must pass the stricter successor price check.
    """
    rows = get_all(s, "/rest/v1/security_attributes", {
        "select": "security_id,ticker,name,first_seen,last_seen,securities!inner(asset_class,security_key)",
        "securities.asset_class": "eq.Equity", "ticker": "not.is.null",
        "order": "security_id,last_seen.desc"})
    uni: dict[int, list[str]] = {}
    span: dict[int, list] = {}
    groups: dict[tuple, set[int]] = {}
    for r in rows:
        sid = r["security_id"]
        t = uni.setdefault(sid, [])
        if r["ticker"] not in t:
            t.append(r["ticker"])
        sp = span.setdefault(sid, [r["first_seen"], r["last_seen"]])
        sp[0], sp[1] = min(sp[0], r["first_seen"]), max(sp[1], r["last_seen"])
        if r["name"]:
            groups.setdefault(("successor_name", r["name"].upper()), set()).add(sid)
        iss = _issuer(r["securities"]["security_key"])
        if iss:
            groups.setdefault(("successor_issuer", iss), set()).add(sid)

    def overlap_days(a_, b_):
        lo, hi = max(span[a_][0], span[b_][0]), min(span[a_][1], span[b_][1])
        return (dt.date.fromisoformat(hi) - dt.date.fromisoformat(lo)).days if lo <= hi else -1

    succ: dict[int, list[tuple[str, str]]] = {}
    for (method, _), sids in sorted(groups.items()):
        for sid in sids:
            others = sorted((o for o in sids if o != sid and overlap_days(sid, o) <= 5),
                            key=lambda o: span[o][1], reverse=True)
            for o in others:
                for tk in uni[o]:
                    lst = succ.setdefault(sid, [])
                    if tk not in uni[sid] and tk not in [x for x, _ in lst]:
                        lst.append((tk, method))
    for sid in succ:                    # name matches before issuer matches
        succ[sid].sort(key=lambda x: x[1] != "successor_name")
    return uni, succ


def ivv_prices(s, fund_id, security_id):
    rows = get_all(s, "/rest/v1/fund_holdings", {
        "select": "as_of_date,price", "fund_id": f"eq.{fund_id}",
        "security_id": f"eq.{security_id}", "price": "not.is.null", "order": "as_of_date"})
    return {r["as_of_date"]: float(r["price"]) for r in rows if float(r["price"]) > 0}


# --- Yahoo ----------------------------------------------------------------------------
def yahoo_symbol(ticker: str) -> str | None:
    t = ticker.strip().upper()
    if t.endswith(" WI") or not t or any(c.isdigit() for c in t):
        return None                     # when-issued lines, internal ids
    return t.replace(".", "-").replace(" ", "-").replace("/", "-")


def _f(x, nd=6):
    return None if x is None or (isinstance(x, float) and math.isnan(x)) else round(float(x), nd)


def fetch(symbol, start: dt.date, end: dt.date):
    """Return (meta, prices, actions) or None if Yahoo has no data. Deterministic:
    rows on/after `end` (e.g. today's unfinished session) are dropped."""
    for attempt in range(7):
        try:
            t = yf.Ticker(symbol)
            df = t.history(start=start.isoformat(), end=end.isoformat(), interval="1d",
                           auto_adjust=False, actions=True, repair=False)
            break
        except Exception as e:  # noqa: BLE001  (yfinance raises many types)
            msg = str(e).lower()
            if any(k in msg for k in ("delisted", "no data", "not found", "no timezone", "404")):
                return None
            if attempt == 6:
                raise
            rate_limited = type(e).__name__ == "YFRateLimitError" or "too many" in msg or "rate limit" in msg
            time.sleep(60 * (attempt + 1) if rate_limited else 2 ** (attempt + 1))  # 2,4,..,64 s
    if df is None or df.empty:
        return None
    meta = getattr(t, "history_metadata", {}) or {}
    prices, actions = [], []
    for ts, r in df.iterrows():
        d = ts.date()
        if d >= end:
            continue
        row = {"d": d.isoformat(), "o": _f(r.get("Open")), "h": _f(r.get("High")),
               "l": _f(r.get("Low")), "c": _f(r.get("Close")), "a": _f(r.get("Adj Close")),
               "v": None if _f(r.get("Volume")) is None else int(r["Volume"])}
        if row["c"] is not None:
            row["fixes"] = repair_ohlc(row)
            prices.append(row)
        if (_f(r.get("Dividends")) or 0) > 0:
            actions.append({"d": d.isoformat(), "t": "dividend", "v": _f(r["Dividends"], 8)})
        if (_f(r.get("Stock Splits")) or 0) > 0:
            actions.append({"d": d.isoformat(), "t": "split", "v": _f(r["Stock Splits"], 8)})
    if not prices:
        return None
    return {"currency": meta.get("currency"), "exchange": meta.get("exchangeName")}, prices, actions


def changed(old, new, rel=1e-5):
    """Yahoo's adjusted close jitters ~1e-6 between identical requests; ignore that."""
    if old is None or new is None:
        return (old is None) != (new is None)
    return abs(old - new) > rel * abs(old)


HIST_DAYS = 7   # Yahoo may revise the latest bars; older OHLCV changes are logged as "historical"


def diff_rows(existing: list[dict], prices: list[dict], full: bool, today: dt.date) -> dict:
    """What an ingest will change, with the same rules as ingest_price_series: counts of
    inserted/updated/deleted bars, historical (older than HIST_DAYS) OHLCV changes, adj-only
    changes, and up to 5 sample historical changes with old and new values."""
    hist = str(today - dt.timedelta(days=HIST_DAYS))
    have = {r["trade_date"]: r for r in existing}
    sent = {p["d"]: p for p in prices}
    out = {"rows_sent": len(prices), "inserted": 0, "updated": 0, "deleted": 0,
           "hist_ohlcv_changed": 0, "hist_adj_only_changed": 0, "sample": []}
    keys = (("open", "o"), ("high", "h"), ("low", "l"), ("close", "c"), ("volume", "v"))
    for d, p in sorted(sent.items()):
        o = have.get(d)
        if o is None:
            out["inserted"] += 1
            continue
        ohlcv = any(o[k] != p[j] for k, j in keys)
        if not (ohlcv or changed(o["adj_close"], p["a"])):
            continue
        out["updated"] += 1
        if d < hist:
            out["hist_ohlcv_changed" if ohlcv else "hist_adj_only_changed"] += 1
            if ohlcv and len(out["sample"]) < 5:
                out["sample"].append({"d": d, "kind": "update",
                                      "old": {j: o[k] for k, j in keys} | {"a": o["adj_close"]},
                                      "new": {j: p[j] for _, j in keys} | {"a": p["a"]}})
    if full and sent:
        lo, hi = min(sent), max(sent)
        for d, o in sorted(have.items()):
            if lo <= d <= hi and d not in sent:
                out["deleted"] += 1
                if d < hist:
                    out["hist_ohlcv_changed"] += 1
                    if len(out["sample"]) < 5:
                        out["sample"].append({"d": d, "kind": "delete", "old": {k: o[k] for k in o}, "new": None})
    out["sample"] = out["sample"] or None
    return out


def repair_ohlc(row: dict) -> list[dict]:
    """Rule 'ohlc_bounds': a bar's high/low must bracket open and close. Yahoo
    occasionally sends a low above the open (UA, HUBB 2021-05-05). Widen high/low to
    the bar's own extremes and return what was changed (kept in price_corrections).
    Deterministic, so re-runs store the same repaired bar."""
    vals = [v for v in (row["o"], row["h"], row["l"], row["c"]) if v is not None]
    if len(vals) < 4:
        return []
    fixes = []
    for key, field, want in (("h", "high", max(vals)), ("l", "low", min(vals))):
        if row[key] != want:
            fixes.append({"trade_date": row["d"], "field": field, "vendor_value": row[key],
                          "stored_value": want, "rule": "ohlc_bounds"})
            row[key] = want
    return fixes


def match_stats(prices, actions, ivv, calendar):
    """Compare Yahoo with IVV's reported (unadjusted) price on every day IVV held it.

    Yahoo's close is split-adjusted (spin-offs too, which Yahoo books as splits), so it
    is multiplied back by every later split ('split_unadjusted_close'). Dividends do
    not affect Yahoo's close (only adj_close). As a fallback for listings Yahoo did not
    adjust, the raw close is also tried ('raw_close'); the better basis is kept.
    IVV days that were not trading days (iShares publishes on some holidays) are ignored.
    """
    splits = sorted((a["d"], a["v"]) for a in actions if a["t"] == "split")
    by_day = {p["d"]: p["c"] for p in prices}
    days = [d for d in sorted(ivv) if d in calendar]
    best = None
    for basis in ("split_unadjusted_close", "raw_close"):
        diffs, missing = [], 0
        for d in days:
            c = by_day.get(d)
            if c is None:
                missing += 1
                continue
            f = math.prod(v for x, v in splits if x > d) if basis == "split_unadjusted_close" else 1.0
            diffs.append(abs(c * f - ivv[d]) / ivv[d])
        if not diffs:
            res = {"n": 0, "pct": None, "med": None, "basis": basis, "ivv_days": len(days),
                   "missing": missing, "disc": None}
        else:
            res = {"n": len(diffs), "pct": round(100 * sum(x <= TOL for x in diffs) / len(diffs), 2),
                   "med": round(100 * statistics.median(diffs), 4), "basis": basis,
                   "ivv_days": len(days), "missing": missing, "disc": sum(x > TOL for x in diffs)}
        if best is None or (res["pct"] or 0) > (best["pct"] or 0):
            best = res
        if not splits:
            break                       # both bases are identical
    return best


# --- main -------------------------------------------------------------------------------
def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--tickers", help="comma-separated IVV tickers (any historical ticker)")
    g.add_argument("--all", action="store_true")
    ap.add_argument("--start", type=dt.date.fromisoformat, default=dt.date(2019, 1, 1))
    ap.add_argument("--end", type=dt.date.fromisoformat, default=dt.date.today())
    ap.add_argument("--overlap", type=int, default=10, help="days re-fetched on incremental runs")
    ap.add_argument("--full", action="store_true")
    ap.add_argument("--remap", action="store_true", help="re-resolve every security")
    ap.add_argument("--retry-missing", action="store_true", help="re-resolve only not_found / mismatch")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--max-db-mb", type=float, default=450, help="stop before the DB exceeds this size")
    a = ap.parse_args()

    s = session()
    uni, succ = load_universe(s)
    if a.tickers:
        want = {x.strip().upper() for x in a.tickers.split(",")}
        norm = {yahoo_symbol(w) for w in want}
        uni = {k: v for k, v in uni.items()
               if want & {t.upper() for t in v} or norm & {yahoo_symbol(t) for t in v}}
    print(f"{len(uni)} securities selected", flush=True)

    src = call(s, "GET", "/rest/v1/data_sources", params={"code": f"eq.{SOURCE}", "select": "source_id"}).json()[0]["source_id"]
    fund_id = call(s, "GET", "/rest/v1/funds", params={"ticker": f"eq.{FUND}", "select": "fund_id"}).json()[0]["fund_id"]
    maps = {m["security_id"]: m for m in get_all(s, "/rest/v1/security_price_map", {
        "select": "security_id,status,price_series(symbol,last_date)", "source_id": f"eq.{src}",
        "order": "security_id"})}

    calendar = {p["d"] for p in fetch("IVV", a.start, a.end)[1]}   # NYSE sessions, via the ETF itself
    done: dict[str, int | None] = {}  # symbol -> series_id loaded this run (None = no data)
    cache: dict[str, tuple | None] = {}
    stats = {"verified": 0, "not_found": 0, "mismatch": 0, "rows_sent": 0, "full": 0, "incremental": 0}

    def ingest(symbol, full, meta, prices, actions):
        stats["rows_sent"] += len(prices)
        stats["full" if full else "incremental"] += 1
        if a.dry_run:
            return -1
        fixes = [f for p in prices for f in p.get("fixes", [])]
        payload = [{k: v for k, v in p.items() if k != "fixes"} for p in prices]
        existing = get_all(s, "/rest/v1/daily_prices", {
            "select": "trade_date,open,high,low,close,adj_close,volume,price_series!inner(symbol,source_id)",
            "price_series.symbol": f"eq.{symbol}", "price_series.source_id": f"eq.{src}",
            "trade_date": f"gte.{min(p['d'] for p in payload)}", "order": "trade_date"}) \
            if payload else []
        existing = [{k: v for k, v in r.items() if k != "price_series"} for r in existing]
        change = diff_rows(existing, payload, full, dt.date.today())
        series_id = call(s, "POST", "/rest/v1/rpc/ingest_price_series", json={
            "p_source": SOURCE, "p_symbol": symbol, "p_currency": meta["currency"],
            "p_exchange": meta["exchange"], "p_full": full,
            "p_prices": payload, "p_actions": actions}).json()
        # trace every load: counts and a sample of changed historical rows (price_load_log)
        call(s, "POST", "/rest/v1/price_load_log",
             json={"series_id": series_id, "mode": "full" if full else "incremental"} | change,
             headers={"Prefer": "return=minimal"})
        if change["hist_ohlcv_changed"]:
            print(f"  {symbol}: {change['hist_ohlcv_changed']} historical bar(s) changed, e.g. {change['sample'][0]}",
                  flush=True)
        if fixes:   # record what the vendor sent; existing rows are left as they are
            call(s, "POST", "/rest/v1/price_corrections", params={"on_conflict": "series_id,trade_date,field"},
                 json=[f | {"series_id": series_id} for f in fixes],
                 headers={"Prefer": "resolution=ignore-duplicates,return=minimal"})
            print(f"  {symbol}: repaired {len(fixes)} OHLC value(s)", flush=True)
        return series_id

    def load_full(symbol):
        if symbol not in cache:
            cache[symbol] = fetch(symbol, a.start, a.end)
        return cache[symbol]

    def incremental(symbol, last_date):
        """Fetch a recent window; fall back to full history when Yahoo re-based it."""
        since = dt.date.fromisoformat(last_date) - dt.timedelta(days=a.overlap)
        got = fetch(symbol, since, a.end)
        if got is None:
            return None, True
        meta, prices, actions = got
        have = {r["trade_date"]: r for r in get_all(s, "/rest/v1/daily_prices", {
            "select": "trade_date,close,adj_close,series_id,price_series!inner(symbol)",
            "price_series.symbol": f"eq.{symbol}", "price_series.source_id": f"eq.{src}",
            "trade_date": f"gte.{since}", "order": "trade_date"})}
        old_actions = {(r["ex_date"], r["action_type"]) for r in get_all(s, "/rest/v1/corporate_actions", {
            "select": "ex_date,action_type,price_series!inner(symbol)",
            "price_series.symbol": f"eq.{symbol}", "price_series.source_id": f"eq.{src}",
            "ex_date": f"gte.{since}", "order": "ex_date,action_type"})}
        rebased = any(p["d"] in have and (have[p["d"]]["close"] != p["c"] or changed(have[p["d"]]["adj_close"], p["a"]))
                      for p in prices)
        new_act = any((x["d"], x["t"]) not in old_actions for x in actions)
        if rebased or new_act:
            return None, True
        return (meta, prices, actions), False

    def process(sec_id, tickers):
        cache.clear()                   # bound memory; shared listings are simply refetched
        m = maps.get(sec_id)
        # 1. already mapped: incremental update of its listing
        if m and m["status"] == "verified" and not (a.remap or a.retry_missing) and m.get("price_series"):
            sym = m["price_series"]["symbol"]
            if sym in done:
                return None
            got, need_full = (None, True) if a.full or not m["price_series"]["last_date"] else incremental(sym, m["price_series"]["last_date"])
            if need_full:
                got = load_full(sym)
            if got is None:
                print(f"  {sec_id}: {sym} returned no data (kept existing rows)", flush=True)
                done[sym] = None
                return None
            done[sym] = ingest(sym, need_full, *got)
            print(f"  {sec_id}: {sym} {'full' if need_full else 'incremental'} {len(got[1])} rows", flush=True)
            return None

        if m and m["status"] == "verified" and a.retry_missing:
            return None
        if m and not (a.remap or a.retry_missing):
            return None                 # known not_found / mismatch: retried with --retry-missing
        # 2. resolve symbol against IVV's own prices
        ivv = ivv_prices(s, fund_id, sec_id)
        tried, best = [], None
        for t, method in [(x, "own_ticker") for x in tickers] + succ.get(sec_id, []):
            sym = yahoo_symbol(t)
            if not sym or sym in tried:
                continue
            tried.append(sym)
            got = load_full(sym)
            if got is None:             # may be a transient Yahoo error: ask once more
                time.sleep(2)
                got = cache[sym] = fetch(sym, a.start, a.end)
            if got is None:
                continue
            st = match_stats(got[1], got[2], ivv, calendar)
            if st["n"] < 0.5 * st["ivv_days"]:
                # Yahoo occasionally returns a truncated history: ask once more
                time.sleep(2)
                again = fetch(sym, a.start, a.end)
                if again is not None:
                    st2 = match_stats(again[1], again[2], ivv, calendar)
                    if st2["n"] > st["n"]:
                        got, st = cache.__setitem__(sym, again) or again, st2
            cand = {"sym": sym, "ticker": t, "got": got, "method": method} | st
            need_n = max(1, min(MIN_OVERLAP, st["ivv_days"]))
            need_pct = MIN_MATCH_PCT if method == "own_ticker" else SUCCESSOR_MIN_PCT
            if st["n"] >= need_n and (st["pct"] or 0) >= need_pct:
                best = cand | {"ok": True}
                break
            if best is None or (st["pct"] or 0) > (best["pct"] or 0):
                best = cand | {"ok": False}

        row = {"security_id": sec_id, "source_id": src, "tried_symbols": tried,
               "checked_at": dt.datetime.now(dt.timezone.utc).isoformat(),
               "ivv_days": len([d for d in ivv if d in calendar])}
        if best:
            row |= {"match_basis": best["basis"], "missing_days": best["missing"], "discrepancy_days": best["disc"]}
        else:
            row |= {"match_basis": None, "missing_days": None, "discrepancy_days": None}
        if best and best["ok"]:
            if best["sym"] not in done:
                done[best["sym"]] = ingest(best["sym"], True, *best["got"])
            row |= {"status": "verified", "series_id": done[best["sym"]], "matched_ticker": best["ticker"],
                    "overlap_days": best["n"], "match_pct": best["pct"], "median_diff_pct": best["med"],
                    "match_method": best["method"], "reason": None}
        elif best:
            if len(best["got"][1]) <= 5 or best["n"] <= 1:
                reason = "stub_only"        # Yahoo keeps only the last day(s) of a delisted listing
            elif (best["pct"] or 0) >= MIN_MATCH_PCT:
                reason = "too_short"
            else:
                reason = "price_mismatch"   # symbol now belongs to another company
            row |= {"status": "mismatch", "series_id": None, "matched_ticker": best["ticker"],
                    "overlap_days": best["n"], "match_pct": best["pct"], "median_diff_pct": best["med"],
                    "match_method": None, "reason": reason}
        else:
            row |= {"status": "not_found", "series_id": None, "matched_ticker": None,
                    "overlap_days": None, "match_pct": None, "median_diff_pct": None,
                    "match_method": None, "reason": "no_data"}
        stats[row["status"]] += 1
        print(f"  {sec_id} {'/'.join(tickers)}: {row['status']} {best['sym'] if best else ''} "
              f"overlap={row['overlap_days']} match={row['match_pct']}% med={row['median_diff_pct']}%", flush=True)
        return row


    def flush(rows):
        if rows and not a.dry_run:
            call(s, "POST", "/rest/v1/security_price_map", params={"on_conflict": "security_id,source_id"},
                 json=rows, headers={"Prefer": "resolution=merge-duplicates,return=minimal"})
        rows.clear()

    map_rows, errors, stopped = [], [], False
    for i, (sec_id, tickers) in enumerate(sorted(uni.items()), 1):
        try:
            row = process(sec_id, tickers)
        except Exception as e:  # noqa: BLE001  isolate failures; unsaved securities retry next run
            errors.append((sec_id, str(e)[:200]))
            print(f"  {sec_id} ERROR {str(e)[:200]}", flush=True)
            continue
        if row:
            map_rows.append(row)
        if len(map_rows) >= 10:
            flush(map_rows)             # saved progress: a rerun resumes after these
        if i % 25 == 0:
            mb = call(s, "POST", "/rest/v1/rpc/warehouse_db_bytes", json={}).json() / 2**20
            print(f"[{i}/{len(uni)}] db={mb:.1f} MB " + " ".join(f"{k}={v}" for k, v in stats.items()), flush=True)
            if mb > a.max_db_mb:
                print(f"STOP: database {mb:.1f} MB exceeds --max-db-mb {a.max_db_mb}", flush=True)
                stopped = True
                break
    flush(map_rows)
    if not a.dry_run:
        print(f"split classifications changed: {call(s, 'POST', '/rest/v1/rpc/classify_splits', json={}).json()}")
    mb = call(s, "POST", "/rest/v1/rpc/warehouse_db_bytes", json={}).json() / 2**20
    print(f"db={mb:.1f} MB errors={len(errors)}")
    for e in errors:
        print("ERROR", *e)
    print(" ".join(f"{k}={v}" for k, v in stats.items()))
    return 1 if errors or stopped else 0


if __name__ == "__main__":
    sys.exit(main())
