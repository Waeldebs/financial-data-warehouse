/**
 * Analytical core: data structures and derived panels. No Node or network imports,
 * so the same code runs in the API server and in the browser snapshot build.
 */


export interface Security { security_id: number; security_key: string; isin: string | null; cusip: string | null; sedol: string | null; asset_class: string; security_type: string | null }
export interface Attribute { attribute_id: number; security_id: number; ticker: string | null; name: string | null; sector: string | null; exchange: string | null; country: string | null; currency: string | null; first_seen: string; last_seen: string }
export interface PriceMap { security_id: number; series_id: number | null; status: string; matched_ticker: string | null; tried_symbols: string[] | null; overlap_days: number | null; match_pct: number | null; median_diff_pct: number | null; ivv_days: number | null; missing_days: number | null; discrepancy_days: number | null; reason: string | null; match_method: string | null; checked_at: string }
export interface Series { series_id: number; symbol: string; currency: string; exchange: string; first_date: string; last_date: string; row_count: number; last_fetched_at: string }
export interface Ledger { as_of_date: string; status: string; row_count: number; weight_sum: number | null; is_session: boolean; raw_sha256: string | null; loaded_at: string | null; fetched_at: string | null }

/** Holdings of one date, columnar. Weights in percent. */
export interface DayHoldings {
  sid: number[]; aid: number[];
  units: number[]; price: number[]; mv: number[];
  wd: number[];            // derived weight (units x price / total), consistent since 2019
  wp: (number | null)[];   // published weight (iShares, only from 2024-03-27)
}

export interface CacheFile {
  version: number;
  holdings: Record<string, { fp: string; h: DayHoldings }>;
  prices: Record<string, { fp: string; d: string[]; o: number[]; h: number[]; l: number[]; c: number[]; a: number[]; v: number[] }>;
}

export interface FuturesRow {
  trade_date: string; price_1m: number | null; method: string; front_contract: string | null; final_settlement: string | null; tau_days: number | null;
  front_price: number | null; spx_close: number | null; fair_value_1m: number | null; rate: number | null; dividend_yield: number | null;
  carry: number | null; implied_carry: number | null; irx_discount_pct: number | null; market_carry?: number | null;
}
import type { Filing } from './events.ts';
export const EQUITY = 'Equity';
export interface NewsLink { security_id: number; article_id: number; published_at: string; headline: string; url: string | null; publisher: string | null; n_symbols: number | null }

export class WarehouseCore {
  loadedAt = '';
  status: 'empty' | 'loading' | 'ready' | 'error' = 'empty';
  progress = '';
  error = '';

  securities = new Map<number, Security>();
  attributes = new Map<number, Attribute>();
  priceMap = new Map<number, PriceMap>();
  series = new Map<number, Series>();
  ledger: Ledger[] = [];

  /** IVV session dates (stale holiday snapshots and no_data dates excluded). */
  dates: string[] = [];
  dateIdx = new Map<string, number>();
  days: DayHoldings[] = [];

  /** Trading calendar from Yahoo prices; per series adjusted close aligned on it. */
  cal: string[] = [];
  calIdx = new Map<string, number>();
  adj = new Map<number, Float64Array>();     // series_id -> adj close on cal (NaN = missing)
  ohlcv = new Map<number, CacheFile['prices'][string]>();

  // ---- derived panels (built in derive()) ----
  /** security_id -> weight (derived, %) per session date; NaN when not held. */
  weightPanel = new Map<number, Float64Array>();
  sectors: string[] = [];
  /** sector -> weight per date (equities only, % of fund). */
  sectorWeights = new Map<string, Float64Array>();
  /** Reconstructed IVV-proxy total return per session interval i (dates[i-1] -> dates[i]). */
  indexRet!: Float64Array;
  indexCov!: Float64Array;               // share of equity weight with a Yahoo return
  sectorRet = new Map<string, Float64Array>();
  /** Sector share of the covered (priced) equity weight used in indexRet at each interval; sums to 1. */
  sectorShare = new Map<string, Float64Array>();
  concentration!: { n: Int32Array; top5: Float64Array; top10: Float64Array; hhi: Float64Array; eqWeight: Float64Array; pubDiffMax: Float64Array; pubN: Int32Array };
  changes: { date: string; prev: string; added: number[]; removed: number[]; idChanges: { from: number; to: number }[] }[] = [];
  /** Securities that are the same company under a new identifier (ISIN change): sid -> canonical (oldest) sid. */
  alias = new Map<number, number>();
  members = new Map<number, number[]>();
  /** Warrants, rights, when-issued and contra lines: held by IVV but not index constituents. */
  instrumentLines = new Set<number>();

  /** Constant 1-month-maturity S&P 500 futures series (view sp500_futures_1m), one row per S&P session. */
  futures: FuturesRow[] = [];

  /** A futures-view field on every IVV session date (last row on or before it; NaN when none). */
  futuresOnSessions(field: 'price_1m' | 'spx_close' = 'price_1m') {
    const out = new Float64Array(this.dates.length).fill(NaN);
    let j = 0; const f = this.futures;
    for (let t = 0; t < this.dates.length; t++) {
      while (j + 1 < f.length && f[j + 1].trade_date <= this.dates[t]) j++;
      if (f.length && f[j].trade_date <= this.dates[t] && f[j][field] != null) out[t] = f[j][field] as number;
    }
    return out;
  }

  /** SEC filings per security (view sec_filings_by_security), insert-only. */
  filings: Filing[] = [];
  /** Load outcome of the SEC filings read (null = not attempted, e.g. offline tests). */
  filingsStatus: { companies: number; failed: number[]; error: string | null } | null = null;
  /** Snapshot only: every headline link (newest first), served in memory instead of PostgREST. */
  newsLocal: NewsLink[] | null = null;
  /** canonical company id -> filings (deduplicated by accession), newest first */
  filingsByCo = new Map<number, Filing[]>();
  /** session date -> filings that can affect that session */
  filingsBySession = new Map<string, Filing[]>();

  indexFilings() {
    this.filingsByCo = new Map(); this.filingsBySession = new Map();
    const seen = new Set<string>();
    const sorted = [...this.filings].sort((a, b) => (b.accepted_at ?? b.filed_date).localeCompare(a.accepted_at ?? a.filed_date) || a.accession_no.localeCompare(b.accession_no) || a.security_id - b.security_id);
    for (const f of sorted) {
      const co = this.canon(f.security_id), key = `${co}|${f.accession_no}`;
      if (seen.has(key)) continue; seen.add(key);
      let a = this.filingsByCo.get(co); if (!a) this.filingsByCo.set(co, a = []); a.push(f);
      if (f.session_date) { let b = this.filingsBySession.get(f.session_date); if (!b) this.filingsBySession.set(f.session_date, b = []); b.push(f); }
    }
  }

  latestTicker = new Map<number, string>();
  latestAttr = new Map<number, Attribute>();
  firstHeld = new Map<number, string>();
  lastHeld = new Map<number, string>();

  // ----------------------------------------------------------------------------------
  derive() {
    const D = this.dates.length;
    // calendar
    const calSet = new Set<string>();
    for (const p of this.ohlcv.values()) for (const d of p.d) calSet.add(d);
    this.cal = [...calSet].sort();
    this.calIdx = new Map(this.cal.map((d, i) => [d, i]));
    this.adj = new Map();
    for (const [id, p] of this.ohlcv) {
      const a = new Float64Array(this.cal.length).fill(NaN);
      p.d.forEach((d, i) => { a[this.calIdx.get(d)!] = p.a[i]; });
      this.adj.set(id, a);
    }

    // latest attributes / tickers
    const byDate = [...this.attributes.values()].sort((a, b) => a.last_seen.localeCompare(b.last_seen));
    for (const a of byDate) {
      this.latestAttr.set(a.security_id, a);
      if (a.ticker) this.latestTicker.set(a.security_id, a.ticker);
    }
    this.instrumentLines = new Set();
    // Judge by the latest name/ticker: a stock that first traded "when issued" (HWM, VTRS, VYLR) is a normal constituent afterwards.
    for (const a of this.latestAttr.values()) {
      if (/WARRAN|RIGHTS|CONTRA|CASH ACCRUAL|DUMMY STOCK|WHEN ISSUED/i.test(a.name ?? '') || /(\/| )(WS|WI|RT)\b/.test(a.ticker ?? '') || this.securities.get(a.security_id)?.security_type === 'WARRANT')
        this.instrumentLines.add(a.security_id);
    }
    // Lines IVV reports without any ticker, keyed only by CUSIP/SEDOL (CVRs, accruals, distributions).
    for (const s of this.securities.values()) if (/^(CUSIP|SEDOL):/.test(s.security_key) && !this.latestTicker.has(s.security_id)) this.instrumentLines.add(s.security_id);

    // weight panel, sector weights, concentration
    this.weightPanel = new Map();
    const sectorSet = new Set<string>();
    const sw = new Map<string, Float64Array>();
    const conc = { n: new Int32Array(D), top5: new Float64Array(D), top10: new Float64Array(D), hhi: new Float64Array(D), eqWeight: new Float64Array(D), pubDiffMax: new Float64Array(D).fill(NaN), pubN: new Int32Array(D) };
    this.firstHeld = new Map(); this.lastHeld = new Map();
    for (let t = 0; t < D; t++) {
      const h = this.days[t];
      const eqW: number[] = [];
      for (let k = 0; k < h.sid.length; k++) {
        const sid = h.sid[k];
        let wp = this.weightPanel.get(sid);
        if (!wp) { wp = new Float64Array(D).fill(NaN); this.weightPanel.set(sid, wp); }
        wp[t] = h.wd[k];
        if (this.securities.get(sid)?.asset_class !== EQUITY) continue;
        if (!this.firstHeld.has(sid)) this.firstHeld.set(sid, this.dates[t]);
        this.lastHeld.set(sid, this.dates[t]);
        const sector = this.sectorOf(sid, h.aid[k]);
        sectorSet.add(sector);
        let arr = sw.get(sector);
        if (!arr) { arr = new Float64Array(D); sw.set(sector, arr); }
        arr[t] += h.wd[k];
        eqW.push(h.wd[k]);
        if (h.wp[k] != null) {
          conc.pubN[t]++;
          const diff = Math.abs(h.wp[k]! - h.wd[k]);
          if (!(diff <= conc.pubDiffMax[t])) conc.pubDiffMax[t] = diff;
        }
      }
      eqW.sort((a, b) => b - a);
      const tot = eqW.reduce((s, x) => s + x, 0);
      conc.n[t] = eqW.length; conc.eqWeight[t] = tot;
      conc.top5[t] = eqW.slice(0, 5).reduce((s, x) => s + x, 0);
      conc.top10[t] = eqW.slice(0, 10).reduce((s, x) => s + x, 0);
      conc.hhi[t] = tot > 0 ? eqW.reduce((s, x) => s + (x / tot) ** 2, 0) : NaN;
    }
    this.sectors = [...sectorSet].sort();
    this.sectorWeights = sw;
    this.concentration = conc;

    // Reconstructed IVV-proxy total return: weights at the previous session x Yahoo adj-close returns,
    // renormalised over the covered equity weight.
    this.indexRet = new Float64Array(D).fill(NaN);
    this.indexCov = new Float64Array(D).fill(NaN);
    this.sectorRet = new Map(this.sectors.map(s => [s, new Float64Array(D).fill(NaN)]));
    this.sectorShare = new Map(this.sectors.map(s => [s, new Float64Array(D).fill(0)]));
    for (let t = 1; t < D; t++) {
      const h = this.days[t - 1];
      const c0 = this.calIdx.get(this.dates[t - 1]), c1 = this.calIdx.get(this.dates[t]);
      if (c0 == null || c1 == null) continue;
      let num_ = 0, den = 0, all = 0;
      const sNum = new Map<string, number>(), sDen = new Map<string, number>();
      for (let k = 0; k < h.sid.length; k++) {
        const sid = h.sid[k];
        if (this.securities.get(sid)?.asset_class !== EQUITY) continue;
        const w = h.wd[k]; all += w;
        const r = this.secReturn(sid, c0, c1);
        if (r == null) continue;
        num_ += w * r; den += w;
        const sector = this.sectorOf(sid, h.aid[k]);
        sNum.set(sector, (sNum.get(sector) ?? 0) + w * r);
        sDen.set(sector, (sDen.get(sector) ?? 0) + w);
      }
      if (den > 0) { this.indexRet[t] = num_ / den; this.indexCov[t] = den / all; }
      for (const [s, d] of sDen) if (d > 0) { this.sectorRet.get(s)![t] = sNum.get(s)! / d; this.sectorShare.get(s)![t] = d / den; }
    }

    // constituent changes between consecutive sessions (equities only, instrument lines excluded);
    // a removal and an addition of the same company on the same day is an identifier change.
    const norm = (x: string | null | undefined) => (x ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const parent = new Map<number, number>();
    const root = (x: number): number => { const p = parent.get(x); return p == null || p === x ? x : root(p); };
    this.changes = [];
    let prev = new Set<number>();
    for (let t = 0; t < D; t++) {
      const cur = new Set<number>();
      const h = this.days[t];
      for (let k = 0; k < h.sid.length; k++) if (this.securities.get(h.sid[k])?.asset_class === EQUITY && !this.instrumentLines.has(h.sid[k])) cur.add(h.sid[k]);
      if (t > 0) {
        let added = [...cur].filter(s => !prev.has(s)), removed = [...prev].filter(s => !cur.has(s));
        const idChanges: { from: number; to: number }[] = [];
        for (const a of added) {
          const aa = this.latestAttr.get(a);
          const r = removed.find(r => { const ra = this.latestAttr.get(r); return (norm(ra?.name) && norm(ra?.name) === norm(aa?.name)) || (this.ticker(r) === this.ticker(a)); });
          if (r != null) { idChanges.push({ from: r, to: a }); removed = removed.filter(x => x !== r); parent.set(a, root(r)); }
        }
        added = added.filter(a => !idChanges.some(c => c.to === a));
        if (added.length || removed.length || idChanges.length) this.changes.push({ date: this.dates[t], prev: this.dates[t - 1], added, removed, idChanges });
      }
      prev = cur;
    }
    // Merge identifier-change groups: shared weight history and holding span.
    this.alias = new Map(); this.members = new Map();
    for (const sid of parent.keys()) {
      const r = root(sid);
      for (const x of [sid, r]) { this.alias.set(x, r); const m = this.members.get(r) ?? [r]; if (!m.includes(x)) m.push(x); this.members.set(r, m); }
    }
    for (const [r, ms] of this.members) {
      const comb = new Float64Array(D).fill(NaN);
      for (const m of ms) { const p = this.weightPanel.get(m); if (p) for (let t = 0; t < D; t++) if (!isNaN(p[t])) comb[t] = (isNaN(comb[t]) ? 0 : comb[t]) + p[t]; }
      const first = ms.map(m => this.firstHeld.get(m)).filter(Boolean).sort()[0], last = ms.map(m => this.lastHeld.get(m)).filter(Boolean).sort().pop();
      for (const m of ms) { this.weightPanel.set(m, comb); if (first) this.firstHeld.set(m, first); if (last) this.lastHeld.set(m, last); }
      void r;
    }
    this.indexFilings();
  }

  /** Canonical company id (first identifier) for a security. */
  canon(sid: number) { return this.alias.get(sid) ?? sid; }
  /** All securities of the same company (identifier changes), oldest first. */
  group(sid: number) { return this.members.get(this.canon(sid)) ?? [sid]; }

  /** Sector at a date; falls back to the company's latest known sector when IVV reported none/"Other". */
  sectorOf(sid: number, aid: number): string {
    const s = this.attributes.get(aid)?.sector;
    if (s && s !== 'Other' && s !== '-') return s;
    for (const m of this.group(sid).slice().reverse()) { const l = this.latestAttr.get(m)?.sector; if (l && l !== 'Other') return l; }
    return s ?? 'Unknown';
  }

  /** Total return of a security between two calendar indices, from Yahoo adj close (verified mappings only). */
  secReturn(sid: number, c0: number, c1: number): number | null {
    const pm = this.priceMap.get(sid);
    if (!pm || pm.status !== 'verified' || pm.series_id == null) return null;
    const a = this.adj.get(pm.series_id); if (!a) return null;
    const p0 = a[c0], p1 = a[c1];
    if (!(p0 > 0) || !(p1 > 0)) return null;
    return p1 / p0 - 1;
  }

  /** Snap any date to the closest IVV session on or before it (or the first one). */
  snap(d?: string | null): number {
    const D = this.dates.length;
    if (!d) return D - 1;
    let lo = 0, hi = D - 1, ans = 0;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (this.dates[m] <= d) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans;
  }

  /** Calendar index of the last Yahoo trading day on or before d. */
  calSnap(d: string): number {
    let lo = 0, hi = this.cal.length - 1, ans = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (this.cal[m] <= d) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans;
  }

  attr(aid: number) { return this.attributes.get(aid); }
  ticker(sid: number, aid?: number) { return (aid != null ? this.attributes.get(aid)?.ticker : null) ?? this.latestTicker.get(sid) ?? this.securities.get(sid)?.security_key ?? String(sid); }
}
