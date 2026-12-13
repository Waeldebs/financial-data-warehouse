/**
 * In-memory analytical store built from the Supabase warehouse.
 *
 * The browser never sees raw million-row tables: the server pulls holdings and
 * adjusted closes once (cached on disk, refreshed incrementally from the ledger
 * fingerprints), then serves small aggregated payloads.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { get, getAll, pool, Row } from './rest.ts';

const CACHE_DIR = process.env.DASHBOARD_CACHE_DIR ?? path.resolve(import.meta.dirname, '../../.cache');
const CACHE_VERSION = 1;
const FUND_ID = 1;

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

interface CacheFile {
  version: number;
  holdings: Record<string, { fp: string; h: DayHoldings }>;
  prices: Record<string, { fp: string; d: string[]; o: number[]; h: number[]; l: number[]; c: number[]; a: number[]; v: number[] }>;
}

export const EQUITY = 'Equity';

export class Warehouse {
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
  concentration!: { n: Int32Array; top5: Float64Array; top10: Float64Array; hhi: Float64Array; eqWeight: Float64Array; pubDiffMax: Float64Array; pubN: Int32Array };
  changes: { date: string; prev: string; added: number[]; removed: number[] }[] = [];

  latestTicker = new Map<number, string>();
  latestAttr = new Map<number, Attribute>();
  firstHeld = new Map<number, string>();
  lastHeld = new Map<number, string>();

  // ----------------------------------------------------------------------------------
  async load(opts: { onProgress?: (s: string) => void } = {}) {
    this.status = 'loading';
    const say = (s: string) => { this.progress = s; opts.onProgress?.(s); };
    try {
      const cache = readCache();
      say('reference tables');
      const [secs, attrs, pmap, series, ledger] = await Promise.all([
        getAll<Security>('securities?select=security_id,security_key,isin,cusip,sedol,asset_class,security_type&order=security_id'),
        getAll<Attribute>('security_attributes?select=attribute_id,security_id,ticker,name,sector,exchange,country,currency,first_seen,last_seen&order=attribute_id'),
        getAll<PriceMap>('security_price_map?select=security_id,series_id,status,matched_ticker,tried_symbols,overlap_days,match_pct,median_diff_pct,ivv_days,missing_days,discrepancy_days,reason,match_method,checked_at&source_id=eq.2&order=security_id'),
        getAll<Series>('price_series?select=series_id,symbol,currency,exchange,first_date,last_date,row_count,last_fetched_at&order=series_id'),
        getAll<Ledger>(`fund_holding_dates?select=as_of_date,status,row_count,weight_sum,is_session,raw_sha256,loaded_at,fetched_at&fund_id=eq.${FUND_ID}&order=as_of_date`),
      ]);
      const securities = new Map(secs.map(s => [s.security_id, s]));
      const attributes = new Map(attrs.map(a => [a.attribute_id, a]));
      const priceMap = new Map(pmap.map(p => [p.security_id, p]));
      const seriesMap = new Map(series.map(s => [s.series_id, s]));

      // Holdings: one request per session date, only for dates whose fingerprint changed.
      const sessions = ledger.filter(l => l.status === 'loaded' && l.is_session).map(l => l.as_of_date);
      const fp = (l: Ledger) => `${l.raw_sha256}|${l.loaded_at}|${l.row_count}`;
      const ledgerBy = new Map(ledger.map(l => [l.as_of_date, l]));
      const holdings: CacheFile['holdings'] = {};
      const todo: string[] = [];
      for (const d of sessions) {
        const c = cache?.holdings[d];
        if (c && c.fp === fp(ledgerBy.get(d)!)) holdings[d] = c; else todo.push(d);
      }
      let done = 0;
      await pool(todo, 12, async d => {
        const rows = await getAll<Row>(`fund_holdings_detail?select=security_id,attribute_id,units_held,price,market_value_derived,weight_pct_derived,weight_pct_published&fund_id=eq.${FUND_ID}&as_of_date=eq.${d}&order=security_id`);
        const h: DayHoldings = { sid: [], aid: [], units: [], price: [], mv: [], wd: [], wp: [] };
        for (const r of rows) {
          h.sid.push(r.security_id); h.aid.push(r.attribute_id);
          h.units.push(num(r.units_held)); h.price.push(num(r.price)); h.mv.push(num(r.market_value_derived));
          h.wd.push(num(r.weight_pct_derived)); h.wp.push(r.weight_pct_published == null ? null : Number(r.weight_pct_published));
        }
        holdings[d] = { fp: fp(ledgerBy.get(d)!), h };
        if (++done % 50 === 0) say(`holdings ${done}/${todo.length}`);
      });

      // Prices: per Yahoo listing used by a verified mapping, refetched when the series changed.
      const usedSeries = [...new Set(pmap.filter(p => p.status === 'verified' && p.series_id != null).map(p => p.series_id!))];
      const prices: CacheFile['prices'] = {};
      const sfp = (s: Series) => `${s.last_fetched_at}|${s.row_count}|${s.last_date}`;
      const ptodo: number[] = [];
      for (const id of usedSeries) {
        const s = seriesMap.get(id); if (!s) continue;
        const c = cache?.prices[id];
        if (c && c.fp === sfp(s)) prices[id] = c; else ptodo.push(id);
      }
      done = 0;
      await pool(ptodo, 12, async id => {
        const rows = await getAll<Row>(`daily_prices?select=trade_date,open,high,low,close,adj_close,volume&series_id=eq.${id}&order=trade_date`);
        prices[id] = {
          fp: sfp(seriesMap.get(id)!), d: rows.map(r => r.trade_date),
          o: rows.map(r => r.open), h: rows.map(r => r.high), l: rows.map(r => r.low),
          c: rows.map(r => r.close), a: rows.map(r => r.adj_close), v: rows.map(r => r.volume),
        };
        if (++done % 50 === 0) say(`prices ${done}/${ptodo.length}`);
      });

      if (todo.length || ptodo.length || !cache) writeCache({ version: CACHE_VERSION, holdings, prices });

      // Swap in atomically.
      this.securities = securities; this.attributes = attributes; this.priceMap = priceMap; this.series = seriesMap; this.ledger = ledger;
      this.dates = sessions; this.dateIdx = new Map(sessions.map((d, i) => [d, i]));
      this.days = sessions.map(d => holdings[d].h);
      this.ohlcv = new Map(Object.entries(prices).map(([k, v]) => [Number(k), v]));
      say('deriving panels');
      this.derive();
      this.loadedAt = new Date().toISOString();
      this.status = 'ready';
      say(`ready: ${sessions.length} dates (${todo.length} fetched), ${usedSeries.length} price series (${ptodo.length} fetched)`);
    } catch (e: any) {
      this.status = this.dates.length ? 'ready' : 'error';
      this.error = String(e?.message ?? e);
      say(`error: ${this.error}`);
      throw e;
    }
  }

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
        const sector = this.attributes.get(h.aid[k])?.sector ?? 'Unknown';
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
        const sector = this.attributes.get(h.aid[k])?.sector ?? 'Unknown';
        sNum.set(sector, (sNum.get(sector) ?? 0) + w * r);
        sDen.set(sector, (sDen.get(sector) ?? 0) + w);
      }
      if (den > 0) { this.indexRet[t] = num_ / den; this.indexCov[t] = den / all; }
      for (const [s, d] of sDen) if (d > 0) this.sectorRet.get(s)![t] = sNum.get(s)! / d;
    }

    // constituent changes between consecutive sessions (equities only)
    this.changes = [];
    let prev = new Set<number>();
    for (let t = 0; t < D; t++) {
      const cur = new Set<number>();
      const h = this.days[t];
      for (let k = 0; k < h.sid.length; k++) if (this.securities.get(h.sid[k])?.asset_class === EQUITY) cur.add(h.sid[k]);
      if (t > 0) {
        const added = [...cur].filter(s => !prev.has(s)), removed = [...prev].filter(s => !cur.has(s));
        if (added.length || removed.length) this.changes.push({ date: this.dates[t], prev: this.dates[t - 1], added, removed });
      }
      prev = cur;
    }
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

function num(x: any): number { return x == null ? NaN : Number(x); }

function cachePath() { return path.join(CACHE_DIR, `warehouse-v${CACHE_VERSION}.json.gz`); }
function readCache(): CacheFile | null {
  try {
    const c = JSON.parse(zlib.gunzipSync(fs.readFileSync(cachePath())).toString()) as CacheFile;
    if (c.version !== CACHE_VERSION) return null;
    // JSON turns NaN into null: restore it for numeric columns.
    const fix = (a: any[]) => { for (let i = 0; i < a.length; i++) if (a[i] == null) a[i] = NaN; };
    for (const { h } of Object.values(c.holdings)) { fix(h.units); fix(h.price); fix(h.mv); fix(h.wd); }
    return c;
  } catch { return null; }
}
function writeCache(c: CacheFile) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = cachePath() + '.tmp';
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(c), { level: 6 }));
  fs.renameSync(tmp, cachePath());
}

export { get };
