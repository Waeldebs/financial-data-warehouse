// Risk analytics on IVV session intervals: variance, volatility, covariance, correlation, beta,
// risk contribution. Pure functions over WarehouseCore panels, shared by server and browser snapshot.
import { WarehouseCore, EQUITY } from './core.ts';

export const ANN = 252;
const r6 = (x: number) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null);

/** Pairwise-complete moments of two return arrays. */
export function moments(x: ArrayLike<number>, y: ArrayLike<number>) {
  let n = 0, sx = 0, sy = 0;
  for (let i = 0; i < x.length; i++) if (Number.isFinite(x[i]) && Number.isFinite(y[i])) { n++; sx += x[i]; sy += y[i]; }
  if (n < 3) return { n, cov: NaN, vx: NaN, vy: NaN, corr: NaN, beta: NaN };
  const mx = sx / n, my = sy / n;
  let cxy = 0, cxx = 0, cyy = 0;
  for (let i = 0; i < x.length; i++) if (Number.isFinite(x[i]) && Number.isFinite(y[i])) {
    const a = x[i] - mx, b = y[i] - my; cxy += a * b; cxx += a * a; cyy += b * b;
  }
  const cov = cxy / (n - 1), vx = cxx / (n - 1), vy = cyy / (n - 1);
  return { n, cov, vx, vy, corr: cov / Math.sqrt(vx * vy), beta: cov / vy };
}

/** Rolling annualised vol, beta and correlation of x on benchmark y over `win` observations. */
export function rolling(x: ArrayLike<number>, y: ArrayLike<number> | null, win: number) {
  const vol: (number | null)[] = [], beta: (number | null)[] = [], corr: (number | null)[] = [];
  for (let i = 0; i < x.length; i++) {
    if (i + 1 < win) { vol.push(null); beta.push(null); corr.push(null); continue; }
    const xs = Array.prototype.slice.call(x, i + 1 - win, i + 1) as number[];
    const ys = y ? (Array.prototype.slice.call(y, i + 1 - win, i + 1) as number[]) : xs;
    const m = moments(xs, ys);
    const ok = m.n >= win * 0.8;
    vol.push(ok ? r6(Math.sqrt(m.vx * ANN)) : null);
    beta.push(ok && y ? r6(m.beta) : null);
    corr.push(ok && y ? r6(m.corr) : null);
  }
  return { vol, beta, corr };
}

export interface Bench { key: string; label: string; ret: Float64Array; note: string }

/** Session-interval returns of a security (with identifier-change members), NaN where unpriced. */
export function companyReturns(w: WarehouseCore, sid: number, t0: number, t1: number) {
  const out = new Float64Array(t1 - t0).fill(NaN);
  const group = w.group(sid);
  for (let t = t0 + 1; t <= t1; t++) {
    const c0 = w.calSnap(w.dates[t - 1]), c1 = w.calSnap(w.dates[t]);
    if (c0 < 0 || c1 < 0 || c0 === c1) continue;
    for (const g of group) { const r = w.secReturn(g, c0, c1); if (r != null) { out[t - t0 - 1] = r; break; } }
  }
  return out;
}

/** Full risk report between sessions t0 and t1 against a benchmark return series (indexed by session). */
export function riskReport(w: WarehouseCore, bench: Bench, t0: number, t1: number, opts: { top?: number; window?: number } = {}) {
  const top = opts.top ?? 40, win = opts.window ?? 63;
  const b = bench.ret.subarray(t0 + 1, t1 + 1);
  const dates = w.dates.slice(t0 + 1, t1 + 1);
  const bm = moments(b, b);

  // Benchmark: level, drawdown, rolling vol
  let lvl = 100, peak = 100;
  const level: (number | null)[] = [], dd: (number | null)[] = [];
  for (const r of b) { if (Number.isFinite(r)) lvl *= 1 + r; peak = Math.max(peak, lvl); level.push(r6(lvl)); dd.push(r6(lvl / peak - 1)); }
  const bRoll = rolling(b, null, win);
  const sorted = [...b].filter(Number.isFinite).sort((x, y) => x - y);
  const q = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : NaN;
  const var95 = q(0.05), cvar95 = sorted.length ? sorted.slice(0, Math.max(1, Math.floor(0.05 * sorted.length))).reduce((a, x) => a + x, 0) / Math.max(1, Math.floor(0.05 * sorted.length)) : NaN;
  const mean = sorted.reduce((a, x) => a + x, 0) / (sorted.length || 1);
  const sd = Math.sqrt(bm.vx);
  const skew = sorted.reduce((a, x) => a + ((x - mean) / sd) ** 3, 0) / (sorted.length || 1);
  const kurt = sorted.reduce((a, x) => a + ((x - mean) / sd) ** 4, 0) / (sorted.length || 1) - 3;
  // Histogram of daily returns (0.5% bins, clipped at ±6%)
  const bins: { x: number; n: number }[] = [];
  for (let x = -6; x < 6; x += 0.5) bins.push({ x: Math.round(x * 10) / 10, n: 0 });
  for (const r of sorted) { const k = Math.min(bins.length - 1, Math.max(0, Math.floor((r * 100 + 6) / 0.5))); bins[k].n++; }

  // Sectors
  const wEnd = (s: string) => w.sectorWeights.get(s)![t1];
  const secs = w.sectors.filter(s => wEnd(s) > 0);
  const secRet = secs.map(s => w.sectorRet.get(s)!.subarray(t0 + 1, t1 + 1));
  const eqW = secs.reduce((a, s) => a + wEnd(s), 0);
  const sectors = secs.map((s, i) => {
    const m = moments(secRet[i], b);
    // average share of the sector in the priced index weight over the period (exact variance decomposition for the proxy index)
    const sh = w.sectorShare.get(s)!; let a = 0, k = 0;
    for (let t = t0 + 1; t <= t1; t++) if (Number.isFinite(w.indexRet[t])) { a += sh[t]; k++; }
    const wt = k ? a / k : wEnd(s) / eqW;
    return {
      sector: s, weight: r6(wEnd(s)), vol: r6(Math.sqrt(m.vx * ANN)), variance: r6(m.vx * ANN), beta: r6(m.beta), corr: r6(m.corr),
      // share of benchmark variance explained by this sector's weighted covariance (sums to ~1 for the index benchmark)
      riskShare: r6((wt * m.cov) / bm.vx), n: m.n,
      rollBeta: rolling(secRet[i], b, win).beta,
    };
  }).sort((a, z) => (z.weight ?? 0) - (a.weight ?? 0));
  const order = sectors.map(x => secs.indexOf(x.sector));
  const corrM: (number | null)[][] = [], covM: (number | null)[][] = [];
  for (const i of order) {
    corrM.push(order.map(j => { const m = moments(secRet[i], secRet[j]); return r6(m.corr); }));
    covM.push(order.map(j => { const m = moments(secRet[i], secRet[j]); return r6(m.cov * ANN); }));
  }

  // Largest constituents at the end of the period
  const h = w.days[t1];
  const held = new Map<number, number>();
  for (let k = 0; k < h.sid.length; k++) {
    if (w.securities.get(h.sid[k])?.asset_class !== EQUITY || w.instrumentLines.has(h.sid[k])) continue;
    const c = w.canon(h.sid[k]); held.set(c, (held.get(c) ?? 0) + h.wd[k]);
  }
  const stocks = [];
  for (const [sid, wt] of held) {
    const x = companyReturns(w, sid, t0, t1), m = moments(x, b);
    if (m.n < 20) continue;
    const idio = Math.max(0, m.vx - m.beta * m.beta * bm.vx);
    stocks.push({
      security_id: sid, ticker: w.ticker(sid), name: w.latestAttr.get(sid)?.name ?? null, sector: w.latestAttr.get(sid)?.sector ?? null,
      weight: r6(wt), vol: r6(Math.sqrt(m.vx * ANN)), beta: r6(m.beta), corr: r6(m.corr), r2: r6(m.corr * m.corr),
      idioVol: r6(Math.sqrt(idio * ANN)), riskShare: r6(((wt / 100) * m.cov) / bm.vx), n: m.n,
    });
  }
  stocks.sort((a, z) => (z.weight ?? 0) - (a.weight ?? 0));

  return {
    bench: { key: bench.key, label: bench.label, note: bench.note },
    start: w.dates[t0], end: w.dates[t1], window: win, n: bm.n,
    stats: {
      vol: r6(sd * Math.sqrt(ANN)), variance: r6(bm.vx * ANN), dailyVol: r6(sd), mean: r6(mean * ANN),
      var95: r6(var95), cvar95: r6(cvar95), skew: r6(skew), excessKurtosis: r6(kurt),
      maxDrawdown: r6(Math.min(0, ...dd.map(x => x ?? 0))), worstDay: r6(sorted[0]), bestDay: r6(sorted[sorted.length - 1]),
    },
    series: { dates, level, drawdown: dd, rollVol: bRoll.vol, ret: [...b].map(r6) },
    hist: bins,
    sectors, matrix: { sectors: order.map(i => secs[i]), corr: corrM, cov: covM },
    stocks: stocks.slice(0, top), stocksCount: stocks.length,
  };
}
