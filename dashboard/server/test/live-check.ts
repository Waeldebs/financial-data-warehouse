/**
 * Data-quality invariants on the LIVE warehouse (read-only). Exits 1 on any failure.
 * Usage: NODE_USE_ENV_PROXY=1 npx tsx server/test/live-check.ts
 */
import { Warehouse, EQUITY } from '../src/warehouse.ts';

const w = new Warehouse();
await w.load({});
const D = w.dates.length;
const results: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, bad: string[], total: number) => results.push({ check: name, ok: bad.length === 0, detail: bad.length ? `${bad.length}/${total} fail: ${bad.slice(0, 5).join('; ')}` : `${total} ok` });

const sumW = [], eqN = [], dup = [], cov = [], ret = [], share = [];
for (let t = 0; t < D; t++) {
  const h = w.days[t], d = w.dates[t];
  const s = h.wd.reduce((a, x) => a + x, 0);
  if (Math.abs(s - 100) > 0.5) sumW.push(`${d} ${s.toFixed(3)}`);
  const n = w.concentration.n[t];
  if (n < 495 || n > 515) eqN.push(`${d} ${n}`);
  if (new Set(h.sid).size !== h.sid.length) dup.push(d);
  if (t > 0) {
    if (!(w.indexCov[t] >= 0.9)) cov.push(`${d} ${(w.indexCov[t] * 100).toFixed(1)}%`);
    if (!Number.isFinite(w.indexRet[t]) || Math.abs(w.indexRet[t]) > 0.15) ret.push(`${d} ${w.indexRet[t]}`);
    const ss = [...w.sectorShare.values()].reduce((a, x) => a + x[t], 0);
    if (Number.isFinite(w.indexRet[t]) && Math.abs(ss - 1) > 1e-9) share.push(`${d} ${ss}`);
  }
}
check('weights sum to 100% per session (±0.5pp)', sumW, D);
check('495-515 equities per session', eqN, D);
check('no duplicate security per session', dup, D);
check('Yahoo price coverage >= 90% of equity weight', cov, D - 1);
check('index return finite and |r| < 15%', ret, D - 1);
check('sector shares of priced weight sum to 1', share, D - 1);

// every equity line that is not a warrant/right should be a constituent with a price source
const unpricedBig: string[] = [];
const h = w.days[D - 1];
for (let k = 0; k < h.sid.length; k++) {
  const sid = h.sid[k];
  if (w.securities.get(sid)?.asset_class !== EQUITY || w.instrumentLines.has(sid)) continue;
  if (w.priceMap.get(sid)?.status !== 'verified' && h.wd[k] > 0.05) unpricedBig.push(`${w.ticker(sid)} ${h.wd[k].toFixed(3)}%`);
}
check('latest session: no constituent > 0.05% without verified Yahoo prices', unpricedBig, h.sid.length);

// instrument lines must not be current S&P constituents (when-issued history must not exclude a stock)
const wrong = [...w.instrumentLines].filter(sid => /WHEN ISSUED/i.test(w.latestAttr.get(sid)?.name ?? '') === false && w.lastHeld.get(sid) === w.dates[D - 1] && !/WARRAN|RIGHT|\/WS|CONTRA|ACCRUAL/i.test(`${w.latestAttr.get(sid)?.name} ${w.latestAttr.get(sid)?.ticker}`)).map(sid => w.ticker(sid));
check('instrument lines held today are warrants/rights/accruals only', wrong, w.instrumentLines.size);

// futures series
const fut = w.futures, badF: string[] = [];
const fd = new Set(fut.map(f => f.trade_date));
for (const f of fut) if (!(f.price_1m! > 0) || !(f.spx_close! > 0) || Math.abs(f.price_1m! / f.spx_close! - 1) > 0.03) badF.push(`${f.trade_date} ${f.price_1m}/${f.spx_close}`);
check('futures: price_1m within 3% of spot', badF, fut.length);
const missF = w.dates.filter(d => d >= (fut[0]?.trade_date ?? '9') && !fd.has(d));
check('futures: a row for every IVV session', missF, D);
const dupF = fut.length - fd.size;
check('futures: one row per date', dupF ? [`${dupF} duplicates`] : [], fut.length);

// idempotence: deriving again gives identical panels
const before = JSON.stringify([[...w.indexRet], w.changes, [...w.instrumentLines]]);
w.derive();
check('derive() is idempotent', JSON.stringify([[...w.indexRet], w.changes, [...w.instrumentLines]]) === before ? [] : ['panels changed'], 1);

console.table(results.map(r => ({ ok: r.ok ? 'PASS' : 'FAIL', check: r.check, detail: r.detail })));
process.exit(results.every(r => r.ok) ? 0 : 1);
