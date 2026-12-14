import express, { Request, Response } from 'express';
import { WarehouseCore as Warehouse, EQUITY } from './core.ts';
import { classify, filingTitle, filingUrl, KINDS, KIND_LABEL, Filing } from './events.ts';
import { riskReport, rolling, moments, Bench, ANN } from './risk.ts';
import { get, getAll, getPage, count, rpc, Row } from './rest.ts';

const WEIGHT_NOTE = 'IVV proxy weights: iShares Core S&P 500 ETF holdings (units x price / fund total). Not official S&P Dow Jones index weights.';
const INDEX_NOTE = 'Reconstructed from IVV holdings: previous-session IVV weights x Yahoo adjusted-close total returns, renormalised over covered equities. Not the official S&P 500 index level; excludes fees and cash drag.';

/** Annualised volatility and max drawdown from daily returns. */
function riskStats(daily: number[]) {
  if (daily.length < 2) return { volatility: null, maxDrawdown: null, sharpe: null };
  const m = daily.reduce((a, b) => a + b, 0) / daily.length;
  const sd = Math.sqrt(daily.reduce((a, b) => a + (b - m) ** 2, 0) / (daily.length - 1));
  let lvl = 1, peak = 1, mdd = 0;
  for (const r of daily) { lvl *= 1 + r; peak = Math.max(peak, lvl); mdd = Math.min(mdd, lvl / peak - 1); }
  // Sharpe with a 0% risk-free rate (no rates series in the warehouse yet): annualised mean / annualised vol.
  const sharpe = sd > 0 ? (m * 252) / (sd * Math.sqrt(252)) : null;
  return { volatility: Math.round(sd * Math.sqrt(252) * 1e6) / 1e6, maxDrawdown: Math.round(mdd * 1e6) / 1e6, sharpe: sharpe == null ? null : Math.round(sharpe * 1000) / 1000 };
}
const r6 = (x: number) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null);
const qs = (req: Request, k: string) => (typeof req.query[k] === 'string' ? (req.query[k] as string) : undefined);

export function api(w: Warehouse) {
  const r = express.Router();
  const ready = (_req: Request, res: Response, next: () => void) => {
    if (w.status !== 'ready') return res.status(503).json({ status: w.status, progress: w.progress, error: w.error });
    next();
  };

  r.get('/status', (_req, res) => res.json({ status: w.status, progress: w.progress, error: w.error, loadedAt: w.loadedAt, filings: w.filingsStatus }));
  r.use(ready);
  // An unknown sector is a client error (400), never a 500 or a silent empty result.
  r.use((req: Request, res: Response, next: () => void) => {
    const sec = qs(req, 'sector');
    if (sec && !w.sectors.includes(sec)) return res.status(400).json({ error: `unknown sector "${sec}"`, sectors: w.sectors });
    next();
  });

  const range = (req: Request) => {
    const a = w.snap(qs(req, 'start') ?? w.dates[0]), b = w.snap(qs(req, 'end'));
    return [Math.min(a, b), Math.max(a, b)] as const; // an inverted range is swapped, never collapsed
  };

  const holdingRow = (t: number, k: number) => {
    const h = w.days[t], sid = h.sid[k], a = w.attr(h.aid[k]), s = w.securities.get(sid)!;
    return {
      security_id: sid, ticker: w.ticker(sid, h.aid[k]), name: a?.name ?? null, sector: w.sectorOf(sid, h.aid[k]),
      asset_class: s.asset_class, isin: s.isin, units: h.units[k], price: h.price[k], market_value: h.mv[k],
      weight: r6(h.wd[k]), weight_published: h.wp[k], country: a?.country ?? null, exchange: a?.exchange ?? null,
    };
  };

  /** Returns of every equity held at t1 between t0 and t1 (Yahoo adj close). */
  const periodReturns = (t0: number, t1: number) => {
    const c0 = w.calSnap(w.dates[t0]), c1 = w.calSnap(w.dates[t1]);
    const h = w.days[t1], out = [];
    for (let k = 0; k < h.sid.length; k++) {
      const sid = h.sid[k];
      if (w.securities.get(sid)?.asset_class !== EQUITY) continue;
      const ret = c0 >= 0 && c1 >= 0 ? w.secReturn(sid, c0, c1) : null;
      const row = holdingRow(t1, k);
      out.push({ ...row, ret: ret == null ? null : r6(ret) });
    }
    return out;
  };

  r.get('/meta', (_req, res) => {
    const D = w.dates.length - 1;
    res.json({
      fund: 'IVV', dates: w.dates, first: w.dates[0], last: w.dates[D], sectors: w.sectors,
      calendarFirst: w.cal[0], calendarLast: w.cal[w.cal.length - 1], loadedAt: w.loadedAt,
      notes: { weights: WEIGHT_NOTE, index: INDEX_NOTE, publishedFrom: '2024-03-27' },
    });
  });

  // ---------- Overview ----------
  r.get('/overview', (req, res) => {
    const [t0, t1] = range(req);
    const c = w.concentration;
    const rows = periodReturns(t0, t1);
    let lvl = 1, cov = 1;
    for (let t = t0 + 1; t <= t1; t++) if (!isNaN(w.indexRet[t])) { lvl *= 1 + w.indexRet[t]; cov = Math.min(cov, w.indexCov[t]); }
    const h = w.days[t1];
    const nonEq = h.sid.map((_, k) => k).filter(k => w.securities.get(h.sid[k])?.asset_class !== EQUITY).map(k => holdingRow(t1, k));
    // Daily series of the (sector or whole) reconstructed index for risk statistics.
    const sector = qs(req, 'sector');
    const rets = sector ? w.sectorRet.get(sector) : w.indexRet;
    const daily: number[] = [];
    if (rets) for (let t = t0 + 1; t <= t1; t++) if (!isNaN(rets[t])) daily.push(rets[t]);
    const risk = riskStats(daily);
    let kpi: any;
    if (sector) {
      // KPIs restricted to the sector: weights expressed as share of the sector.
      const conc = (t: number) => {
        const ws: number[] = []; const hh = w.days[t];
        for (let k = 0; k < hh.sid.length; k++) if (w.securities.get(hh.sid[k])?.asset_class === EQUITY && w.sectorOf(hh.sid[k], hh.aid[k]) === sector) ws.push(hh.wd[k]);
        ws.sort((a, b) => b - a);
        const tot = ws.reduce((a, b) => a + b, 0);
        return { n: ws.length, tot, top5: tot ? (100 * ws.slice(0, 5).reduce((a, b) => a + b, 0)) / tot : NaN, top10: tot ? (100 * ws.slice(0, 10).reduce((a, b) => a + b, 0)) / tot : NaN, hhi: tot ? ws.reduce((a, b) => a + (b / tot) ** 2, 0) : NaN };
      };
      const e = conc(t1), b = conc(t0);
      kpi = { scope: 'sector', sector, constituents: e.n, constituentsStart: b.n, top5: r6(e.top5), top10: r6(e.top10), top10Start: r6(b.top10), hhi: r6(e.hhi), effectiveN: r6(1 / e.hhi), sectorWeight: r6(e.tot), sectorWeightStart: r6(b.tot), periodReturn: r6(daily.reduce((a, x) => a * (1 + x), 1) - 1), minCoverage: r6(cov), ...risk };
    } else {
      kpi = {
        scope: 'index', constituents: c.n[t1], top5: r6(c.top5[t1]), top10: r6(c.top10[t1]), hhi: r6(c.hhi[t1]), effectiveN: r6(1 / c.hhi[t1]),
        equityWeight: r6(c.eqWeight[t1]), periodReturn: r6(lvl - 1), minCoverage: r6(cov),
        constituentsStart: c.n[t0], top10Start: r6(c.top10[t0]), ...risk,
      };
    }
    res.json({
      start: w.dates[t0], end: w.dates[t1], kpi,
      sectors: w.sectors.map(s => ({ sector: s, weight: r6(w.sectorWeights.get(s)![t1]), weightStart: r6(w.sectorWeights.get(s)![t0]) })).filter(s => (s.weight ?? 0) > 0 || (s.weightStart ?? 0) > 0),
      constituents: rows, nonEquity: nonEq, notes: { weights: WEIGHT_NOTE },
    });
  });

  r.get('/index', (req, res) => {
    const [t0, t1] = range(req);
    const out: { date: string; level: number | null; ret: number | null; coverage: number | null }[] = [];
    let lvl = 100;
    for (let t = t0; t <= t1; t++) {
      if (t > t0 && !isNaN(w.indexRet[t])) lvl *= 1 + w.indexRet[t];
      out.push({ date: w.dates[t], level: r6(lvl), ret: t > t0 ? r6(w.indexRet[t]) : null, coverage: t > t0 ? r6(w.indexCov[t]) : null });
    }
    const sectors: Record<string, (number | null)[]> = {};
    for (const s of w.sectors) {
      let l = 100; const arr = w.sectorRet.get(s)!;
      sectors[s] = [];
      for (let t = t0; t <= t1; t++) { if (t > t0 && !isNaN(arr[t])) l *= 1 + arr[t]; sectors[s].push(r6(l)); }
    }
    res.json({ series: out, sectors, note: INDEX_NOTE });
  });

  r.get('/concentration', (req, res) => {
    const [t0, t1] = range(req);
    const c = w.concentration, out = [];
    for (let t = t0; t <= t1; t++) out.push({ date: w.dates[t], n: c.n[t], top5: r6(c.top5[t]), top10: r6(c.top10[t]), hhi: r6(c.hhi[t]), effectiveN: r6(1 / c.hhi[t]) });
    res.json(out);
  });

  r.get('/sectors/history', (req, res) => {
    const [t0, t1] = range(req);
    res.json({ dates: w.dates.slice(t0, t1 + 1), sectors: Object.fromEntries(w.sectors.map(s => [s, Array.from(w.sectorWeights.get(s)!.slice(t0, t1 + 1), r6)])) });
  });

  r.get('/sectors/:sector', (req, res) => {
    const [t0, t1] = range(req);
    const sector = req.params.sector;
    const rows = periodReturns(t0, t1).filter(x => x.sector === sector);
    // contribution to sector return (start weight x return) approximated with end-date membership
    const arr = w.sectorRet.get(sector);
    let l = 1; if (arr) for (let t = t0 + 1; t <= t1; t++) if (!isNaN(arr[t])) l *= 1 + arr[t];
    // constituent count history
    const counts: number[] = [];
    for (let t = t0; t <= t1; t++) { const h = w.days[t]; let n = 0; for (let k = 0; k < h.sid.length; k++) if (w.sectorOf(h.sid[k], h.aid[k]) === sector && w.securities.get(h.sid[k])?.asset_class === EQUITY) n++; counts.push(n); }
    rows.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0));
    const sw = w.sectorWeights.get(sector)?.[t1] ?? 0;
    let hhi = 0; for (const x of rows) hhi += ((x.weight ?? 0) / sw) ** 2;
    res.json({ sector, start: w.dates[t0], end: w.dates[t1], periodReturn: r6(l - 1), weight: r6(sw), hhi: r6(hhi), effectiveN: r6(1 / hhi), constituents: rows, counts: { dates: w.dates.slice(t0, t1 + 1), n: counts } });
  });

  /** Weight history of the top N securities at the end date (stacked area). */
  r.get('/weights/top', (req, res) => {
    const [t0, t1] = range(req);
    const n = Math.min(Number(qs(req, 'n') ?? 10), 50);
    const sector = qs(req, 'sector');
    const h = w.days[t1];
    const ks = h.sid.map((_, k) => k).filter(k => w.securities.get(h.sid[k])?.asset_class === EQUITY && (!sector || w.sectorOf(h.sid[k], h.aid[k]) === sector));
    ks.sort((a, b) => h.wd[b] - h.wd[a]);
    const top = ks.slice(0, n).map(k => h.sid[k]);
    const step = Math.max(1, Math.ceil((t1 - t0 + 1) / 600));
    const idx: number[] = []; for (let t = t0; t <= t1; t += step) idx.push(t); if (idx[idx.length - 1] !== t1) idx.push(t1);
    res.json({
      dates: idx.map(t => w.dates[t]),
      series: top.map(sid => ({ security_id: sid, ticker: w.ticker(sid), name: w.latestAttr.get(sid)?.name, data: idx.map(t => r6(w.weightPanel.get(sid)![t])) })),
      others: idx.map(t => r6((sector ? w.sectorWeights.get(sector)![t] : w.concentration.eqWeight[t]) - top.reduce((s, sid) => s + (w.weightPanel.get(sid)![t] || 0), 0))),
    });
  });

  // ---------- Daily brief: what changed versus the previous IVV session ----------
  r.get('/daily', async (req, res) => {
    const asked = w.snap(qs(req, 'date')), t = Math.max(1, asked), tp = t - 1;
    const c0 = w.calSnap(w.dates[tp]), c1 = w.calSnap(w.dates[t]);
    const h = w.days[t], hp = w.days[tp];
    const prevW = new Map<number, number>();
    for (let k = 0; k < hp.sid.length; k++) prevW.set(w.canon(hp.sid[k]), (prevW.get(w.canon(hp.sid[k])) ?? 0) + hp.wd[k]);
    const rows = [];
    for (let k = 0; k < h.sid.length; k++) {
      const sid = h.sid[k];
      if (w.securities.get(sid)?.asset_class !== EQUITY || w.instrumentLines.has(sid)) continue;
      const row = holdingRow(t, k), wPrev = prevW.get(w.canon(sid));
      let ret = c0 >= 0 && c1 >= 0 ? w.secReturn(sid, c0, c1) : null, src = ret == null ? null : 'yahoo';
      if (ret == null) {
        // Fallback for names without a verified Yahoo series: IVV's own price change (price return, no dividends).
        const kp = hp.sid.findIndex(x => w.canon(x) === w.canon(sid));
        if (kp >= 0 && hp.price[kp] > 0 && h.price[k] > 0) { ret = h.price[k] / hp.price[kp] - 1; src = 'ivv'; }
      }
      // contribution to the reconstructed index move: previous weight x return (in percentage points)
      rows.push({ ...row, ret: ret == null ? null : r6(ret), ret_source: src, weight_prev: wPrev == null ? null : r6(wPrev), weight_change: wPrev == null ? null : r6((row.weight ?? 0) - wPrev), contribution: ret == null || wPrev == null || src !== 'yahoo' ? null : r6(wPrev * ret) });
    }
    const ev = w.changes.find(c => c.date === w.dates[t]);
    const name = (s: number) => ({ security_id: s, ticker: w.ticker(s), name: w.latestAttr.get(s)?.name ?? null });
    const withRet = rows.filter(x => x.ret != null);
    const hlDay = await headlines(null, w.dates[t], w.dates[t], 500);
    res.json({
      headlinesError: hlDay.error ?? null,
      date: w.dates[t], prev: w.dates[tp], firstSessionAsked: asked === 0 ? w.dates[0] : null, indexReturn: r6(w.indexRet[t]), coverage: r6(w.indexCov[t]),
      breadth: { up: withRet.filter(x => x.ret! > 0).length, down: withRet.filter(x => x.ret! < 0).length, flat: withRet.filter(x => x.ret === 0).length },
      sectors: w.sectors.filter(s => s !== 'Other' && s !== 'Unknown').map(s => ({ sector: s, ret: r6(w.sectorRet.get(s)![t]), weight: r6(w.sectorWeights.get(s)![t]), weightChange: r6(w.sectorWeights.get(s)![t] - w.sectorWeights.get(s)![tp]) })),
      rows, entered: (ev?.added ?? []).map(name), left: (ev?.removed ?? []).map(name), idChanges: (ev?.idChanges ?? []).map(x => ({ from: name(x.from), to: name(x.to) })),
      sessions: w.dates.slice(Math.max(0, t - 30), Math.min(w.dates.length, t + 31)),
      events: (() => {
        const byCo = new Map(rows.map(r => [w.canon(r.security_id), r]));
        return (w.filingsBySession.get(w.dates[t]) ?? []).filter(f => byCo.has(w.canon(f.security_id)))
          .map(f => { const r = byCo.get(w.canon(f.security_id))!; return { ...evRow(f), ret: r.ret, contribution: r.contribution, weight: r.weight }; })
          .sort((a, b) => Math.abs(b.ret ?? 0) - Math.abs(a.ret ?? 0)); // biggest movers first
      })(),
      headlines: await (async () => {
        const byCo = new Map(rows.map(r => [w.canon(r.security_id), r]));
        const hl = hlDay;
        return hl.filter(h => byCo.has(h.security_id)).map(h => ({ ...h, ret: byCo.get(h.security_id)!.ret }))
          .sort((a, b) => Math.abs(b.ret ?? 0) - Math.abs(a.ret ?? 0));
      })(),
    });
  });

  // ---------- Composition ----------
  // ---------------- S&P 500 1-month futures and risk ----------------
  const FUT_NOTE = 'Constant 1-month-maturity S&P 500 futures (view sp500_futures_1m): ES front-month close (Yahoo ES=F) carried to 30 days with the market carry (60-session mean of ES-implied carry). Fair value uses the T-bill model r - q (r from 13-week T-bill ^IRX, q = last 4 quarterly IVV dividends), which reads about 0.5%/yr below market. A synthetic constant-maturity price, not a traded contract.';
  const benches = () => {
    const f = w.futuresOnSessions('price_1m'), s = w.futuresOnSessions('spx_close');
    const toRet = (p: Float64Array) => { const r = new Float64Array(p.length).fill(NaN); for (let t = 1; t < p.length; t++) if (p[t] > 0 && p[t - 1] > 0) r[t] = p[t] / p[t - 1] - 1; return r; };
    const out: Record<string, Bench> = {
      index: { key: 'index', label: 'IVV proxy index (TR)', ret: w.indexRet, note: INDEX_NOTE },
    };
    if (w.futures.length) {
      out.futures = { key: 'futures', label: 'S&P 500 1M futures', ret: toRet(f), note: FUT_NOTE };
      out.spx = { key: 'spx', label: 'S&P 500 index (^GSPC, price)', ret: toRet(s), note: 'Official S&P 500 price index close from Yahoo (^GSPC), no dividends.' };
    }
    return out;
  };

  r.get('/futures', (req, res) => {
    if (!w.futures.length) return res.status(404).json({ error: 'futures series not loaded (view sp500_futures_1m)' });
    const [t0, t1] = range(req);
    const d0 = w.dates[t0], d1 = w.dates[t1];
    const rows = w.futures.filter(x => x.trade_date >= d0 && x.trade_date <= d1);
    const B = benches(), win = Math.max(10, Math.min(252, Number(qs(req, 'window')) || 63));
    const fr = B.futures.ret.subarray(t0 + 1, t1 + 1), ir = w.indexRet.subarray(t0 + 1, t1 + 1), sr = B.spx.ret.subarray(t0 + 1, t1 + 1);
    const mFI = moments(ir, fr), mFS = moments(sr, fr);
    // tracking difference of futures vs proxy TR index, session by session
    const te = (() => { const d: number[] = []; for (let i = 0; i < fr.length; i++) if (Number.isFinite(fr[i]) && Number.isFinite(ir[i])) d.push(fr[i] - ir[i]); const m = d.reduce((a, x) => a + x, 0) / (d.length || 1); return Math.sqrt(d.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, d.length - 1) * ANN); })();
    const roll = rolling(ir, fr, win);
    const cum = (rr: ArrayLike<number>) => { let l = 1; for (let i = 0; i < rr.length; i++) if (Number.isFinite(rr[i])) l *= 1 + rr[i]; return l - 1; };
    const first = rows[0], last = rows[rows.length - 1];
    // index proxy level on the futures dates, rebased to the first futures price
    const lvl: Record<string, number> = {}; let L = 1;
    for (let t = t0; t <= t1; t++) { if (t > t0 && Number.isFinite(w.indexRet[t])) L *= 1 + w.indexRet[t]; lvl[w.dates[t]] = L; }
    let lastL = 1;
    const ic = rows.filter(x => x.implied_carry != null && (x.tau_days ?? 0) >= 5).map(x => x.implied_carry!).sort((a, b) => a - b);
    res.json({
      start: d0, end: d1, window: win, note: FUT_NOTE, indexNote: INDEX_NOTE,
      kpi: {
        price: last?.price_1m, spx: last?.spx_close, front: last?.front_contract, frontPrice: last?.front_price, tau: last?.tau_days, date: last?.trade_date,
        premium: last?.price_1m && last.spx_close ? r6(last.price_1m / last.spx_close - 1) : null,
        carry: last?.carry, marketCarry: last?.market_carry ?? null, rate: last?.rate, divYield: last?.dividend_yield,
        impliedCarryMedian: ic.length ? r6(ic[Math.floor(ic.length / 2)]) : null,
        retFutures: r6(cum(fr)), retIndexTR: r6(cum(ir)), retSpx: r6(cum(sr)),
        volFutures: r6(Math.sqrt(mFI.vy * ANN)), volIndex: r6(Math.sqrt(mFI.vx * ANN)), varianceFutures: r6(mFI.vy * ANN),
        corrIndex: r6(mFI.corr), betaIndex: r6(mFI.beta), corrSpx: r6(mFS.corr), betaSpx: r6(mFS.beta), covIndex: r6(mFI.cov * ANN),
        trackingError: r6(te), n: mFI.n,
      },
      series: rows.map(x => {
        const l = lvl[x.trade_date]; if (l != null) lastL = l;
        return {
          date: x.trade_date, price: x.price_1m, spx: x.spx_close, front: x.front_price, fair: x.fair_value_1m, contract: x.front_contract, tau: x.tau_days, method: x.method,
          indexProxy: first?.price_1m ? r6(first.price_1m * (l ?? lastL)) : null,
          basisPts: x.front_price != null && x.spx_close != null ? r6(x.front_price - x.spx_close) : null,
          premium1m: x.price_1m && x.spx_close ? r6(x.price_1m / x.spx_close - 1) : null,
          fairPremium: x.fair_value_1m && x.spx_close ? r6(x.fair_value_1m / x.spx_close - 1) : null,
          richCheap: x.price_1m && x.fair_value_1m && x.spx_close ? r6((x.price_1m - x.fair_value_1m) / x.spx_close) : null,
          rate: x.rate, q: x.dividend_yield, carry: x.carry, marketCarry: x.market_carry ?? null, impliedCarry: (x.tau_days ?? 0) >= 5 ? x.implied_carry : null,
        };
      }),
      rolling: { dates: w.dates.slice(t0 + 1, t1 + 1), corr: roll.corr, beta: roll.beta, volFutures: rolling(fr, null, win).vol, volIndex: rolling(ir, null, win).vol },
      rolls: [...new Map(rows.filter(x => x.front_contract).map(x => [x.front_contract!, { contract: x.front_contract!, finalSettlement: x.final_settlement }])).values()],
    });
  });

  r.get('/risk', (req, res) => {
    const [t0, t1] = range(req);
    const B = benches(), key = qs(req, 'bench') ?? (B.futures ? 'futures' : 'index');
    const bench = B[key] ?? B.index;
    const win = Math.max(10, Math.min(252, Number(qs(req, 'window')) || 63));
    res.json({ ...riskReport(w, bench, t0, t1, { top: 60, window: win }), benches: Object.values(B).map(b => ({ key: b.key, label: b.label })) });
  });

  // ---------------- Company events: SEC filings + headlines ----------------
  const EVENTS_NOTE = 'SEC EDGAR filings (8-K, 10-K, 10-Q, 20-F, 6-K and amendments) for S&P 500 companies since 2019, from view sec_filings_by_security. "Session" = first IVV session a filing can affect (16:00 ET cut-off). Headlines come from view news_by_security when loaded.';
  const evRow = (f: Filing) => {
    const co = w.canon(f.security_id);
    return {
      session: f.session_date, filed: f.filed_date, accepted: f.accepted_at, security_id: co, ticker: w.ticker(co), name: w.latestAttr.get(co)?.name ?? null,
      sector: w.latestAttr.get(co)?.sector ?? null, form: f.form, items: f.items, kind: classify(f), title: filingTitle(f), url: filingUrl(f), accession: f.accession_no,
    };
  };
  // Headlines: read from the base tables (indexed on published_at / security_id); the view's computed
  // session_date times out. The session is derived here with the same 16:00 ET cut-off.
  const etParts = (ts: string) => {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ts));
    const g = (k: string) => p.find(x => x.type === k)?.value ?? '00';
    return { date: `${g('year')}-${g('month')}-${g('day')}`, mins: (Number(g('hour')) % 24) * 60 + Number(g('minute')) };
  };
  const sessionOf = (ts: string) => {
    const { date, mins } = etParts(ts);
    let t = w.snap(date); // last session <= date
    if (w.dates[t] < date || mins >= 16 * 60) t++; // after the close (or a non-session day): next session
    return w.dates[t] ?? null;
  };
  /** UTC instant of 16:00 New York time on a date. */
  const closeUtc = (d: string) => { for (const h of [20, 21]) { const ts = `${d}T${h}:00:00Z`; const e = etParts(ts); if (e.date === d && e.mins === 16 * 60) return ts; } return `${d}T21:00:00Z`; };
  /** Snapshot: same row shapes as the two PostgREST queries above, from the in-memory links (newest first). */
  const localNews = (sids: number[] | null, from: string, to: string, limit: number): any[] => {
    const set = sids ? new Set(sids) : null, out: any[] = [], t0 = Date.parse(from), t1 = Date.parse(to);
    const art = (l: any) => ({ article_id: l.article_id, published_at: l.published_at, headline: l.headline, url: l.url, publisher: l.publisher, n_symbols: l.n_symbols });
    let last: any = null;
    for (const l of w.newsLocal!) {
      const t = Date.parse(l.published_at);
      if (t <= t0) break;
      if (t > t1) continue;
      if (set) { if (set.has(l.security_id)) { out.push({ security_id: l.security_id, news_articles: art(l) }); if (out.length >= limit) break; } continue; }
      if (last?.article_id === l.article_id) { last.news_article_securities.push({ security_id: l.security_id }); continue; }
      if (out.length >= limit) break;
      out.push(last = { ...art(l), news_article_securities: [{ security_id: l.security_id }] });
    }
    return out;
  };
  const hlCache = new Map<string, { at: number; rows: any[]; error: string | null }>();
  const headlines = async (sids: number[] | null, start: string, end: string, limit = 200): Promise<any[] & { error?: string | null }> => {
    const key = `${sids?.join(',') ?? '*'}|${start}|${end}|${limit}`, hit = hlCache.get(key);
    if (hit && Date.now() - hit.at < 600_000) return Object.assign(hit.rows.slice(), { error: hit.error });
    // published window that maps to sessions start..end: (close of the session before start, close of end]
    const t0 = w.dateIdx.get(start) ?? w.snap(start), from = t0 > 0 ? closeUtc(w.dates[t0 - 1]) : `${start}T00:00:00Z`, to = closeUtc(end);
    const cols = 'article_id,published_at,headline,url,publisher,n_symbols';
    const path = sids
      ? `news_article_securities?select=security_id,news_articles!inner(${cols})&security_id=in.(${sids.join(',')})&news_articles.published_at=gt.${from}&news_articles.published_at=lte.${to}&order=news_articles(published_at).desc&limit=${limit}`
      : `news_articles?select=${cols},news_article_securities(security_id)&published_at=gt.${from}&published_at=lte.${to}&order=published_at.desc&limit=${limit}`;
    let rows: any[] = [], error: string | null = null;
    try {
      const raw = w.newsLocal ? localNews(sids, from, to, limit) : await get<any>(path);
      rows = sids
        ? raw.map(r => ({ ...r.news_articles, security_id: w.canon(r.security_id) }))
        : raw.flatMap(a => (a.news_article_securities ?? []).filter((x: any) => w.securities.has(x.security_id)).slice(0, 3).map((x: any) => ({ ...a, news_article_securities: undefined, security_id: w.canon(x.security_id) })));
      rows = rows.map(r => ({ ...r, ticker: w.ticker(r.security_id), session_date: sessionOf(r.published_at) }));
    } catch (e: any) { error = String(e?.message ?? e).slice(0, 200); }
    hlCache.set(key, { at: Date.now(), rows, error });
    if (hlCache.size > 500) hlCache.delete(hlCache.keys().next().value!);
    return Object.assign(rows, { error });
  };

  r.get('/events', async (req, res) => {
    const [t0, t1] = range(req);
    const start = w.dates[t0], end = w.dates[t1];
    const sid = qs(req, 'security_id') ? Number(qs(req, 'security_id')) : null;
    const kinds = new Set((qs(req, 'kinds') ?? '').split(',').filter(Boolean));
    const term = (qs(req, 'q') ?? '').trim().toUpperCase();
    const sector = qs(req, 'sector');
    const src = sid != null ? (w.filingsByCo.get(w.canon(sid)) ?? []) : [...w.filingsByCo.values()].flat();
    const inRange = src.filter(f => (f.session_date ?? f.filed_date) >= start && (f.session_date ?? f.filed_date) <= end).map(evRow)
      .filter(e => !sector || e.sector === sector);
    const byKind: Record<string, number> = Object.fromEntries(KINDS.map(k => [k, 0]));
    for (const e of inRange) byKind[e.kind]++;
    let rows = inRange.filter(e => (!kinds.size || kinds.has(e.kind)) && (!term || e.ticker.toUpperCase().includes(term) || (e.name ?? '').toUpperCase().includes(term) || e.title.toUpperCase().includes(term)));
    rows.sort((a, b) => (b.accepted ?? b.filed).localeCompare(a.accepted ?? a.filed));
    // monthly counts per kind (for the timeline chart)
    const months = new Map<string, Record<string, number>>();
    for (const e of rows) { const m = (e.session ?? e.filed).slice(0, 7); let o = months.get(m); if (!o) months.set(m, o = {}); o[e.kind] = (o[e.kind] ?? 0) + 1; }
    const total = rows.length, limit = Math.min(5000, Number(qs(req, 'limit')) || 2000);
    const news = await headlines(sid != null ? w.group(sid) : null, start, end, sid != null ? 500 : 200);
    res.json({
      start, end, total, truncated: total > limit, rows: rows.slice(0, limit), byKind, kinds: KINDS.map(k => ({ key: k, label: KIND_LABEL[k] })),
      monthly: [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, c]) => ({ month, ...c })),
      headlines: news, headlinesError: (news as any).error ?? null, filingsStatus: w.filingsStatus, note: EVENTS_NOTE,
    });
  });

  r.get('/events/coverage', async (_req, res) => {
    const D = w.dates.length - 1, h = w.days[D];
    const cons = new Set<number>();
    for (let k = 0; k < h.sid.length; k++) if (w.securities.get(h.sid[k])?.asset_class === EQUITY && !w.instrumentLines.has(h.sid[k])) cons.add(w.canon(h.sid[k]));
    const withF = [...cons].filter(c => (w.filingsByCo.get(c)?.length ?? 0) > 0);
    const missing = [...cons].filter(c => !(w.filingsByCo.get(c)?.length)).map(c => ({ security_id: c, ticker: w.ticker(c), name: w.latestAttr.get(c)?.name ?? null }));
    const years: Record<string, number> = {};
    for (const fs of w.filingsByCo.values()) for (const f of fs) years[f.filed_date.slice(0, 4)] = (years[f.filed_date.slice(0, 4)] ?? 0) + 1;
    const last = w.filings.reduce((m, f) => (f.filed_date > m ? f.filed_date : m), '');
    let news: any = null;
    if (w.newsLocal) {
      const n = w.newsLocal;
      news = n.length ? { first: n[n.length - 1].published_at, last: n[0].published_at, rows: new Set(n.map(l => l.article_id)).size } : null;
    } else try {
      const [first, latest] = await Promise.all([get<any>('news_articles?select=published_at&order=published_at.asc&limit=1'), get<any>('news_articles?select=published_at&order=published_at.desc&limit=1')]);
      news = { first: first[0]?.published_at ?? null, last: latest[0]?.published_at ?? null, rows: await count('news_articles').catch(() => null) };
    } catch { news = null; }
    const unique = new Set(w.filings.map(f => `${f.cik}|${f.accession_no}`)).size;
    res.json({ constituents: cons.size, withFilings: withF.length, missing, filings: w.filings.length, uniqueFilings: unique, filingsStatus: w.filingsStatus, failedTickers: (w.filingsStatus?.failed ?? []).map(x => w.ticker(x)), companies: w.filingsByCo.size, lastFiled: last, years, news });
  });

  r.get('/composition', (req, res) => {
    const t = w.snap(qs(req, 'date'));
    const h = w.days[t];
    res.json({ date: w.dates[t], rows: h.sid.map((_, k) => holdingRow(t, k)), note: WEIGHT_NOTE });
  });

  r.get('/composition/compare', (req, res) => {
    const ta = w.snap(qs(req, 'a')), tb = w.snap(qs(req, 'b'));
    const map = new Map<number, any>();
    for (const [t, side] of [[ta, 'a'], [tb, 'b']] as const) {
      const h = w.days[t];
      for (let k = 0; k < h.sid.length; k++) {
        if (w.securities.get(h.sid[k])?.asset_class !== EQUITY) continue;
        const row = holdingRow(t, k);
        const key = w.canon(row.security_id); // identifier changes count as the same company
        const cur = map.get(key) ?? { security_id: row.security_id, ticker: row.ticker, name: row.name, sector: row.sector, weight_a: null, weight_b: null, sid_a: null, sid_b: null };
        cur[`sid_${side}`] = row.security_id;
        cur[`weight_${side}`] = (cur[`weight_${side}`] ?? 0) + (row.weight ?? 0);
        if (side === 'b') { cur.security_id = row.security_id; cur.ticker = row.ticker; cur.name = row.name; cur.sector = row.sector; }
        map.set(key, cur);
      }
    }
    const ca = w.calSnap(w.dates[ta]), cb = w.calSnap(w.dates[tb]);
    const rows = [...map.values()].map(({ sid_a, sid_b, ...x }) => ({ ...x, idChange: sid_a != null && sid_b != null && sid_a !== sid_b })).map(x => ({ ...x, instrument: w.instrumentLines.has(x.security_id), change: r6((x.weight_b ?? 0) - (x.weight_a ?? 0)), status: x.weight_a == null ? 'added' : x.weight_b == null ? 'removed' : 'held', ret: x.weight_a != null && x.weight_b != null ? r6(w.secReturn(x.security_id, ca, cb) ?? NaN) : null }));
    const sectors = w.sectors.map(s => ({ sector: s, weight_a: r6(w.sectorWeights.get(s)![ta]), weight_b: r6(w.sectorWeights.get(s)![tb]) }));
    res.json({ a: w.dates[ta], b: w.dates[tb], rows, sectors, summary: { added: rows.filter(r => r.status === 'added' && !r.instrument).length, removed: rows.filter(r => r.status === 'removed' && !r.instrument).length, idChanges: rows.filter(r => r.idChange).length, held: rows.filter(r => r.status === 'held').length } });
  });

  /** Entries and exits between consecutive sessions. Identifier changes (same name on both sides) are flagged. */
  r.get('/composition/changes', (req, res) => {
    const [t0, t1] = range(req);
    const d0 = w.dates[t0], d1 = w.dates[t1];
    const info = (sid: number, t: string) => ({ security_id: sid, ticker: w.ticker(sid), name: w.latestAttr.get(sid)?.name ?? null, sector: w.latestAttr.get(sid)?.sector ?? null, weight: r6(w.weightPanel.get(sid)![w.dateIdx.get(t)!]) });
    const events = w.changes.filter(c => c.date > d0 && c.date <= d1 && (c.added.length || c.removed.length || c.idChanges.length)).map(c => {
      const added = c.added.map(s => info(s, c.date)), removed = c.removed.map(s => info(s, c.prev));
      const idChange = c.idChanges.map(x => `${w.ticker(x.to)} (${w.latestAttr.get(x.to)?.name ?? ''})`);
      return { date: c.date, prev: c.prev, added, removed, identifierChanges: idChange };
    });
    res.json({ start: d0, end: d1, events });
  });

  // ---------- Securities / Stock explorer ----------
  r.get('/securities', (_req, res) => {
    const D = w.dates.length - 1;
    const rows = [...w.securities.values()].map(s => {
      const a = w.latestAttr.get(s.security_id), pm = w.priceMap.get(s.security_id);
      const tickers = [...new Set([...w.attributes.values()].filter(x => x.security_id === s.security_id && x.ticker).map(x => x.ticker))];
      return {
        security_id: s.security_id, ticker: w.ticker(s.security_id), name: a?.name ?? null, sector: a?.sector ?? null, asset_class: s.asset_class, isin: s.isin,
        tickers, first_held: w.firstHeld.get(s.security_id) ?? null, last_held: w.lastHeld.get(s.security_id) ?? null,
        current: w.lastHeld.get(s.security_id) === w.dates[D], weight: r6(w.weightPanel.get(s.security_id)?.[D] ?? NaN),
        price_status: pm?.status ?? null, symbol: pm?.series_id != null ? w.series.get(pm.series_id)?.symbol ?? null : null,
      };
    });
    res.json(rows);
  });

  r.get('/stock/:id', async (req, res) => {
    const sid = Number(req.params.id);
    const s = w.securities.get(sid);
    if (!s) return res.status(404).json({ error: 'unknown security' });
    const pm = w.priceMap.get(sid) ?? null;
    const series = pm?.series_id != null ? w.series.get(pm.series_id) ?? null : null;
    const attrs = [...w.attributes.values()].filter(a => a.security_id === sid).sort((a, b) => a.first_seen.localeCompare(b.first_seen));
    const tickerHist = await get(`security_ticker_history?security_id=eq.${sid}&order=first_seen`).catch(() => []);
    const wp = w.weightPanel.get(sid);
    const weights: { date: string; weight: number | null; price_ivv: number | null; units: number | null; weight_published: number | null }[] = [];
    if (wp) for (let t = 0; t < w.dates.length; t++) if (!isNaN(wp[t])) {
      const h = w.days[t]; let k = h.sid.indexOf(sid); if (k < 0) k = h.sid.findIndex(x => w.group(sid).includes(x));
      weights.push({ date: w.dates[t], weight: r6(wp[t]), price_ivv: h.price[k], units: h.units[k], weight_published: h.wp[k] });
    }
    let prices: any = null, actions: Row[] = [];
    if (series && w.ohlcv.has(series.series_id)) {
      const p = w.ohlcv.get(series.series_id)!;
      prices = { d: p.d, o: p.o, h: p.h, l: p.l, c: p.c, a: p.a, v: p.v };
      actions = await getAll(`corporate_actions?select=ex_date,action_type,value,split_class,ivv_units_ratio&series_id=eq.${series.series_id}&order=ex_date`).catch(() => []);
    }
    res.json({
      security: s, latest: w.latestAttr.get(sid) ?? null, ticker: w.ticker(sid), attributes: attrs, tickerHistory: tickerHist,
      priceMap: pm, series, prices, actions, weights,
      events: (w.filingsByCo.get(w.canon(sid)) ?? []).map(evRow), headlines: await headlines(w.group(sid), w.dates[0], w.dates[w.dates.length - 1], 1000),
      first_held: w.firstHeld.get(sid) ?? null, last_held: w.lastHeld.get(sid) ?? null,
      notes: { events: EVENTS_NOTE, weights: WEIGHT_NOTE, prices: pm?.status === 'verified' ? 'Yahoo Finance daily OHLCV (split-adjusted close; adj. close also dividend-adjusted).' : 'No verified Yahoo listing: only IVV-reported prices are available.' },
    });
  });

  /** Normalised total-return comparison of several securities. */
  r.get('/compare', (req, res) => {
    const ids = (qs(req, 'ids') ?? '').split(',').map(Number).filter(Boolean).slice(0, 10);
    const start = qs(req, 'start') ?? w.cal[0], end = qs(req, 'end') ?? w.cal[w.cal.length - 1];
    const c0 = Math.max(0, w.calSnap(start)), c1 = w.calSnap(end);
    const dates = w.cal.slice(c0, c1 + 1);
    const series = ids.map(sid => {
      const pm = w.priceMap.get(sid);
      const a = pm?.series_id != null ? w.adj.get(pm.series_id) : undefined;
      let base = NaN;
      const data = dates.map((_, i) => {
        const v = a ? a[c0 + i] : NaN;
        if (isNaN(base) && v > 0) base = v;
        return v > 0 ? r6(100 * v / base) : null;
      });
      const wp = w.weightPanel.get(sid);
      const weights = dates.map(d => { const t = w.dateIdx.get(d); return t != null && wp ? r6(wp[t]) : null; });
      return { security_id: sid, ticker: w.ticker(sid), name: w.latestAttr.get(sid)?.name ?? null, available: !!a, data, weights };
    });
    // IVV-proxy index on the same calendar (carried forward over non-IVV days), rebased like the stocks.
    let lvl = 1, base = NaN; const idx: (number | null)[] = [];
    const t0 = w.snap(dates[0]);
    for (const d of dates) {
      const t = w.dateIdx.get(d);
      if (t != null && t > t0 && !isNaN(w.indexRet[t])) lvl *= 1 + w.indexRet[t];
      if (isNaN(base)) base = lvl;
      idx.push(r6((100 * lvl) / base));
    }
    res.json({ dates, series, index: { ticker: 'IVV proxy (S&P 500 TR, reconstructed)', data: idx } });
  });

  // ---------- Data quality ----------
  let tableStats: { at: number; p: Promise<(number | null)[]> } | null = null;
  r.get('/quality', async (_req, res) => {
    const c = w.concentration;
    const coverage = w.dates.map((d, t) => ({ date: d, rows: w.days[t].sid.length, equities: c.n[t], equityWeight: r6(c.eqWeight[t]), yahooCoverage: r6(w.indexCov[t]), publishedRows: c.pubN[t], maxPubDiff: r6(c.pubDiffMax[t]) }));
    const statusCounts: Record<string, number> = {};
    for (const l of w.ledger) { const k = l.status === 'loaded' && !l.is_session ? 'stale_snapshot' : l.status; statusCounts[k] = (statusCounts[k] ?? 0) + 1; }
    const priceStatus: Record<string, number> = {};
    for (const p of w.priceMap.values()) { const k = p.status === 'mismatch' && p.reason === 'stub_only' ? 'delisted_stub' : p.status; priceStatus[k] = (priceStatus[k] ?? 0) + 1; }
    const unmapped = [...w.priceMap.values()].filter(p => p.status !== 'verified').map(p => ({ ...p, ticker: w.ticker(p.security_id), name: w.latestAttr.get(p.security_id)?.name ?? null, first_held: w.firstHeld.get(p.security_id) ?? null, last_held: w.lastHeld.get(p.security_id) ?? null }));
    const discrepancies = [...w.priceMap.values()].filter(p => p.status === 'verified' && (p.discrepancy_days ?? 0) > 0).map(p => ({ security_id: p.security_id, ticker: w.ticker(p.security_id), name: w.latestAttr.get(p.security_id)?.name ?? null, symbol: p.series_id != null ? w.series.get(p.series_id)?.symbol : null, overlap_days: p.overlap_days, discrepancy_days: p.discrepancy_days, match_pct: p.match_pct, median_diff_pct: p.median_diff_pct, missing_days: p.missing_days, match_method: p.match_method })).sort((a, b) => (b.discrepancy_days ?? 0) - (a.discrepancy_days ?? 0));
    const equityIds = [...w.securities.values()].filter(s => s.asset_class === EQUITY).map(s => s.security_id);
    const tables = ['fund_holdings', 'daily_prices', 'corporate_actions', 'securities', 'security_attributes', 'fund_holding_dates', 'price_series', 'security_price_map'];
    // Exact row counts on million-row tables cost ~1 s: cache them for 10 minutes.
    if (!tableStats || Date.now() - tableStats.at > 600_000) tableStats = { at: Date.now(), p: Promise.all([rpc<number>('warehouse_db_bytes').catch(() => null), ...tables.map(t => count(t).catch(() => null))]) };
    const [dbBytes, ...counts] = await tableStats.p;
    const lastLoaded = w.ledger.reduce((m, l) => (l.loaded_at && l.loaded_at > m ? l.loaded_at : m), '');
    const lastPrice = [...w.series.values()].reduce((m, s) => (s.last_fetched_at > m ? s.last_fetched_at : m), '');
    res.json({
      summary: {
        ledger: statusCounts, sessions: w.dates.length, first: w.dates[0], last: w.dates[w.dates.length - 1],
        securities: w.securities.size, equities: equityIds.length, priceStatus, priceSeries: w.series.size,
        dbBytes, dbLimitBytes: 500 * 1024 * 1024, lastHoldingsLoad: lastLoaded, lastPriceFetch: lastPrice, dashboardCache: w.loadedAt,
        publishedFrom: w.dates.find((_, t) => c.pubN[t] > 0) ?? null,
      },
      tables: tables.map((t, i) => ({ table: t, rows: counts[i] })),
      missingDates: w.ledger.filter(l => l.status !== 'loaded' || !l.is_session).map(l => ({ date: l.as_of_date, status: l.status, is_session: l.is_session, row_count: l.row_count })),
      coverage, unmapped, discrepancies,
    });
  });

  r.get('/quality/discrepancy/:id', async (req, res) => {
    const rows = await getAll(`price_vs_ivv?select=trade_date,ivv_close,yahoo_close_unadjusted,diff_pct&security_id=eq.${Number(req.params.id)}&order=trade_date`);
    res.json(rows);
  });

  // ---------- Raw data explorer (server-side paging, GET-only passthrough) ----------
  const RAW: Record<string, { order: string; big?: boolean }> = {
    fund_holdings_detail: { order: 'as_of_date.desc,weight_pct_derived.desc.nullslast', big: true },
    fund_holdings: { order: 'as_of_date.desc,security_id', big: true },
    daily_prices: { order: 'series_id,trade_date.desc', big: true },
    security_daily_prices: { order: 'security_id,trade_date.desc', big: true },
    price_vs_ivv: { order: 'security_id,trade_date.desc', big: true },
    ivv_security_prices: { order: 'security_id,trade_date.desc', big: true },
    sp500_futures_1m: { order: 'trade_date.desc' },
    corporate_actions: { order: 'ex_date.desc' },
    securities: { order: 'security_id' },
    security_attributes: { order: 'attribute_id' },
    security_ticker_history: { order: 'security_id,first_seen' },
    fund_holding_dates: { order: 'as_of_date.desc' },
    fund_daily_totals: { order: 'as_of_date.desc' },
    price_series: { order: 'series_id' },
    security_price_map: { order: 'security_id' },
    yahoo_coverage_by_date: { order: 'as_of_date.desc' },
    funds: { order: 'fund_id' },
    data_sources: { order: 'source_id' },
  };
  const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'ilike', 'is']);
  const ident = /^[a-z_][a-z0-9_]*$/;
  const buildQuery = (req: Request) => {
    const table = String(req.params.table);
    const cfg = RAW[table]; if (!cfg) throw Object.assign(new Error('table not allowed'), { status: 400 });
    const parts = ['select=*'];
    const filters = ([] as string[]).concat((req.query.f as any) ?? []);
    for (const f of filters) {
      const m = /^([a-z_][a-z0-9_]*)\.([a-z]+)\.(.*)$/s.exec(String(f));
      if (!m || !OPS.has(m[2])) throw Object.assign(new Error(`bad filter ${f}`), { status: 400 });
      const val = m[2] === 'ilike' ? `*${m[3].replace(/[*,()]/g, '')}*` : m[3];
      parts.push(`${m[1]}=${m[2]}.${encodeURIComponent(val)}`);
    }
    const sort = qs(req, 'sort');
    if (sort) {
      const [col, dir] = sort.split('.');
      if (!ident.test(col) || !['asc', 'desc'].includes(dir ?? 'asc')) throw Object.assign(new Error('bad sort'), { status: 400 });
      parts.push(`order=${col}.${dir ?? 'asc'}.nullslast`);
    } else parts.push(`order=${cfg.order}`);
    return { table, cfg, q: `${table}?${parts.join('&')}` };
  };

  r.get('/raw', (_req, res) => res.json(Object.keys(RAW)));
  r.get('/raw/:table', async (req, res) => {
    try {
      const { cfg, q } = buildQuery(req);
      const offset = Math.max(0, Number(qs(req, 'offset') ?? 0)), limit = Math.min(1000, Math.max(1, Number(qs(req, 'limit') ?? 100)));
      const hasFilter = !!req.query.f;
      const page = await getPage(q, offset, limit, cfg.big && !hasFilter ? 'planned' : hasFilter && cfg.big ? 'estimated' : 'exact');
      res.json({ ...page, offset, limit, countKind: cfg.big ? 'estimate' : 'exact' });
    } catch (e: any) { res.status(e.status ?? 500).json({ error: e.message }); }
  });
  r.get('/raw/:table/csv', async (req, res) => {
    try {
      const { table, q } = buildQuery(req);
      const max = Math.min(Number(qs(req, 'max') ?? 50000), 200000);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${table}.csv"`);
      let cols: string[] | null = null;
      const esc = (v: any) => { if (v == null) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      for (let off = 0; off < max; off += 1000) {
        const rows = await get(q, [off, Math.min(off + 999, max - 1)]);
        if (!cols && rows.length) { cols = Object.keys(rows[0]); res.write(cols.join(',') + '\n'); }
        for (const row of rows) res.write(cols!.map(c => esc(row[c])).join(',') + '\n');
        if (rows.length < 1000) break;
      }
      res.end();
    } catch (e: any) { if (!res.headersSent) res.status(e.status ?? 500).json({ error: e.message }); else res.end(); }
  });

  return r;
}
