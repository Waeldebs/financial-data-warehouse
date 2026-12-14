"""Load FNSPID headlines (from scripts/fnspid_extract.py output) into news_articles.

Rules (see the news plan):
- Only articles tagged with a ticker that maps to a security IVV held on the session the
  article can first affect (16:00 ET cut; fund_held_ranges() handles leave-and-return gaps).
  The ticker -> security step uses security_attributes ticker windows +-3 days.
  Tickers are normalized (BRK.B = BRK-B = BRK/B).
- Roundups are dropped: an article (URL) tagged with more than --max-symbols tickers in
  FNSPID, counted before the IVV filter.
- Headline + URL + publisher only. provider_id = the URL (or a hash of time + headline when
  the URL is missing).
- Idempotent: ingest_news() inserts new articles/links only; a re-run writes nothing.

Usage:
    python scripts/news_fnspid.py FILE.tsv.gz [FILE2 ...] --dry-run     # counts + size estimate
    python scripts/news_fnspid.py FILE.tsv.gz [FILE2 ...]
    options: --start 2019-01-01 --end 2099-01-01 --max-symbols 5
"""
from __future__ import annotations

import argparse
import bisect
import collections
import csv
import datetime as dt
import gzip
import hashlib
import sys
import zoneinfo

from ishares_load import call, session
from sec_edgar import get_all, norm_ticker

ET = zoneinfo.ZoneInfo("America/New_York")
EDGE = dt.timedelta(days=3)
BATCH = 1000
BYTES_PER_ARTICLE = 120  # row + PK + unique + time index overhead, plus the text lengths
BYTES_PER_LINK = 60


def key(url: str, ts: str, headline: str) -> str:
    """Stable compact id: 16 hex chars of a hash of the URL (or of time + headline without URL).
    Kept short because it is stored twice (column + unique index)."""
    basis = url.strip() or f"{ts}|{headline}"
    return hashlib.blake2b(basis.encode(), digest_size=8).hexdigest()


def rows(paths, start, end):
    csv.field_size_limit(10**9)
    for p in paths:
        with gzip.open(p, "rt", newline="", errors="replace") as f:
            for r in csv.reader(f, delimiter="\t"):
                if len(r) < 5 or not r[0][:4].isdigit() or not (start <= r[0][:10] < end):
                    continue
                yield r


def windows(s):
    w = collections.defaultdict(list)
    for a in get_all(s, "/rest/v1/security_attributes", {"select": "security_id,ticker,first_seen,last_seen",
                                                              "order": "attribute_id"}):
        if a["ticker"]:
            w[norm_ticker(a["ticker"])].append((dt.date.fromisoformat(a["first_seen"]) - EDGE,
                                               dt.date.fromisoformat(a["last_seen"]) + EDGE, a["security_id"]))
    return w


def held_ranges(s):
    out = collections.defaultdict(list)
    for r in call(s, "POST", "/rest/v1/rpc/fund_held_ranges", json={"p_fund": "IVV"},
                  headers={"Range": "0-999999"}).json():
        out[r["security_id"]].append((dt.date.fromisoformat(r["from_date"]), dt.date.fromisoformat(r["to_date"])))
    return out


def sessions(s):
    fid = call(s, "GET", "/rest/v1/funds", params={"ticker": "eq.IVV", "select": "fund_id"}).json()[0]["fund_id"]
    return sorted(dt.date.fromisoformat(r["as_of_date"]) for r in get_all(
        s, "/rest/v1/fund_holding_dates", {"select": "as_of_date", "fund_id": f"eq.{fid}", "is_session": "eq.true",
                                              "order": "as_of_date"}))


def session_of(sess, when: dt.datetime):
    """First IVV session the item can affect: same ET day before 16:00, else the next session."""
    et = when.astimezone(ET)
    day = et.date() + (dt.timedelta(days=1) if et.time() >= dt.time(16) else dt.timedelta())
    i = bisect.bisect_left(sess, day)
    return sess[i] if i < len(sess) else None


def match(w, held, sym, day, sess_day):
    """Security that had this ticker around `day` AND was held by IVV on the session."""
    if sess_day is None:
        return None
    hits = {sid for lo, hi, sid in w.get(sym, ()) if lo <= day <= hi
            and any(a <= sess_day <= b for a, b in held.get(sid, ()))}
    return hits.pop() if len(hits) == 1 else None  # ambiguous (two securities share it) -> skip


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+")
    ap.add_argument("--start", default="2019-01-01")
    ap.add_argument("--end", default="2099-01-01")
    ap.add_argument("--max-symbols", type=int, default=5)
    ap.add_argument("--per-day", type=int, default=0,
                    help="keep at most N articles per security and ET day (0 = no cap); the most "
                         "specific articles (fewest tickers), then the earliest, are kept")
    ap.add_argument("--prune", action="store_true",
                    help="delete this source's articles that the current rules no longer select "
                         "(makes the loaded set exactly match the rules)")
    ap.add_argument("--max-db-mb", type=float, default=440.0,
                    help="stop inserting when the database reaches this size (MiB); re-run to resume")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    s = session()
    w, held, sess = windows(s), held_ranges(s), sessions(s)

    # pass 1: symbols per article (all FNSPID tags, before the IVV filter)
    nsym = collections.Counter()
    seen_pair = set()
    for r in rows(args.files, args.start, args.end):
        k = key(r[3], r[0], r[2])
        h = hashlib.blake2b(f"{k}|{norm_ticker(r[1])}".encode(), digest_size=8).digest()
        if h not in seen_pair:
            seen_pair.add(h)
            nsym[hashlib.blake2b(k.encode(), digest_size=8).digest()] += 1
    del seen_pair

    # pass 2: build articles with IVV links
    arts: dict[str, dict] = {}
    stats = collections.Counter()
    for r in rows(args.files, args.start, args.end):
        stats["rows"] += 1
        ts, sym, headline, url, publisher = r[0], norm_ticker(r[1]), r[2].strip(), r[3].strip(), r[4].strip()
        k = key(url, ts, headline)
        n = nsym[hashlib.blake2b(k.encode(), digest_size=8).digest()]
        if n > args.max_symbols:
            stats["roundup_rows"] += 1
            continue
        when = dt.datetime.fromisoformat(ts.replace(" UTC", "").strip()).replace(tzinfo=dt.timezone.utc)
        sid = match(w, held, sym, when.astimezone(ET).date(), session_of(sess, when))
        if sid is None:
            stats["not_ivv_rows"] += 1
            continue
        a = arts.get(k)
        if a is None:
            a = arts[k] = {"provider_id": k, "published_at": when.isoformat(), "headline": headline[:500],
                           "url": url[:500], "publisher": publisher[:100], "n_symbols": n, "links": []}
        if all(l["security_id"] != sid for l in a["links"]):
            a["links"].append({"security_id": sid, "symbol_raw": r[1]})

    if args.per_day:
        by_day = collections.defaultdict(list)
        for k, a in arts.items():
            day = dt.datetime.fromisoformat(a["published_at"]).astimezone(ET).date()
            for l in a["links"]:
                by_day[(l["security_id"], day)].append((a["n_symbols"], a["published_at"], k))
        keep = collections.defaultdict(set)
        for (sid, day), v in by_day.items():
            for _, _, k in sorted(v)[:args.per_day]:
                keep[k].add(sid)
        before = len(arts)
        arts = {k: {**a, "links": [l for l in a["links"] if l["security_id"] in keep[k]]}
                for k, a in arts.items() if k in keep}
        stats["capped_articles"] = before - len(arts)
        print(f"per-day cap {args.per_day}: dropped {stats['capped_articles']:,} articles")
    links = sum(len(a["links"]) for a in arts.values())
    est = sum(BYTES_PER_ARTICLE + len(a["headline"]) + len(a["url"]) + len(a["publisher"]) + len(a["provider_id"])
              for a in arts.values()) + links * BYTES_PER_LINK
    per_year = collections.Counter(a["published_at"][:4] for a in arts.values())
    print(f"rows {stats['rows']:,}  roundup rows dropped {stats['roundup_rows']:,}  non-IVV rows {stats['not_ivv_rows']:,}")
    print(f"articles {len(arts):,}  links {links:,}  est. {est / 1e6:.0f} MB  by year {sorted(per_year.items())}")
    if args.dry_run:
        return
    src = call(s, "GET", "/rest/v1/data_sources", params={"code": "eq.fnspid", "select": "source_id"}).json()[0]["source_id"]
    if args.prune:
        have = get_all(s, "/rest/v1/news_articles", {"select": "article_id,provider_id,published_at",
                                                      "source_id": f"eq.{src}", "order": "article_id"})
        lo, hi = args.start, args.end
        drop = [h["article_id"] for h in have
                if lo <= h["published_at"][:10] < hi and h["provider_id"] not in arts]
        for i in range(0, len(drop), 200):
            call(s, "DELETE", "/rest/v1/news_articles",
                 params={"article_id": f"in.({','.join(map(str, drop[i:i + 200]))})"})
        print(f"pruned {len(drop):,} articles no longer selected")
        # links of kept articles that the per-day cap no longer selects
        want = {h["article_id"]: {l["security_id"] for l in arts[h["provider_id"]]["links"]}
                for h in have if h["provider_id"] in arts}
        stale = [(l["article_id"], l["security_id"])
                 for l in get_all(s, "/rest/v1/news_article_securities", {"select": "article_id,security_id",
                                                                         "order": "article_id,security_id"})
                 if l["article_id"] in want and l["security_id"] not in want[l["article_id"]]]
        for i in range(0, len(stale), 100):  # batched: or=(and(...),and(...))
            cond = ",".join(f"and(article_id.eq.{a},security_id.eq.{b})" for a, b in stale[i:i + 100])
            call(s, "DELETE", "/rest/v1/news_article_securities", params={"or": f"({cond})"})
        print(f"pruned {len(stale):,} links no longer selected")

    ins_a = ins_l = 0
    batch = []
    items = sorted(arts.values(), key=lambda a: a["published_at"])
    stopped = None
    for i, a in enumerate(items, 1):
        batch.append(a)
        if len(batch) == BATCH or i == len(items):
            mb = call(s, "POST", "/rest/v1/rpc/warehouse_db_bytes", json={}).json() / 2**20
            if mb >= args.max_db_mb:
                stopped = batch[0]["published_at"]
                print(f"  stopped: database at {mb:.0f} MiB (cap {args.max_db_mb:.0f}); next article {stopped}")
                break
            res = call(s, "POST", "/rest/v1/rpc/ingest_news", json={"p_source": "fnspid", "p_rows": batch}).json()
            ins_a += res[0]["articles_inserted"]; ins_l += res[0]["links_inserted"]
            batch = []
            if i % 50000 < BATCH or i == len(items):
                print(f"  {i:,}/{len(items):,} sent, inserted {ins_a:,} articles / {ins_l:,} links", flush=True)
    call(s, "POST", "/rest/v1/news_fetch_log", params={"on_conflict": "source_id,scope,window_start,window_end"},
         headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
         json=[{"source_id": src, "scope": "files:" + ",".join(p.rsplit("/", 1)[-1] for p in args.files),
                "window_start": items[0]["published_at"] if items else args.start,
                "window_end": items[-1]["published_at"] if items else args.end,
                "rows_fetched": stats["rows"], "rows_kept": len(arts), "status": "ok",
                "note": f"inserted {ins_a} articles, {ins_l} links; max_symbols={args.max_symbols}; "
                        f"per_day={args.per_day}" + (f"; STOPPED at DB cap before {stopped}" if stopped else "")}])
    print(f"done: inserted {ins_a:,} articles, {ins_l:,} links (0 and 0 on a re-run)")


if __name__ == "__main__":
    sys.exit(main())
