/*
 * Browser stand-in for server/src/rest.ts: answers the same PostgREST-style queries
 * from the embedded snapshot (no network, no credentials).
 */
import { snap } from './store.ts';

export type Row = Record<string, any>;
export const SUPABASE_URL = 'snapshot';

interface Filter { col: string; op: string; val: string }
function parse(path: string) {
  const [table, qs] = path.split('?');
  const filters: Filter[] = [];
  let order: [string, boolean][] = [];
  for (const [k, v] of new URLSearchParams(qs ?? '')) {
    if (k === 'select' || k === 'limit') continue;
    if (k === 'order') { order = v.split(',').map(o => { const [c, d] = o.split('.'); return [c, d === 'desc']; }); continue; }
    const i = v.indexOf('.');
    filters.push({ col: k, op: v.slice(0, i), val: v.slice(i + 1) });
  }
  return { table, filters, order };
}
const eqVal = (fs: Filter[], col: string) => fs.find(f => f.col === col && f.op === 'eq')?.val;

function cmp(a: any, b: string) {
  if (typeof a === 'number') return a - Number(b);
  return String(a) < b ? -1 : String(a) > b ? 1 : 0;
}
function match(r: Row, f: Filter) {
  const v = r[f.col];
  switch (f.op) {
    case 'is': return f.val === 'null' ? v == null : String(v) === f.val;
    case 'ilike': return v != null && String(v).toLowerCase().includes(f.val.replace(/\*/g, '').toLowerCase());
    case 'eq': return v != null && cmp(v, f.val) === 0;
    case 'neq': return v == null || cmp(v, f.val) !== 0;
    case 'gt': return v != null && cmp(v, f.val) > 0;
    case 'gte': return v != null && cmp(v, f.val) >= 0;
    case 'lt': return v != null && cmp(v, f.val) < 0;
    case 'lte': return v != null && cmp(v, f.val) <= 0;
  }
  return true;
}

const r6 = (x: number) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null);

function holdingsRows(fs: Filter[]): Row[] {
  const w = snap.w, out: Row[] = [];
  const date = eqVal(fs, 'as_of_date'), sid = eqVal(fs, 'security_id');
  const ts = date ? [w.dateIdx.get(date)].filter((x): x is number => x != null) : sid ? w.dates.map((_, i) => i) : [w.dates.length - 1];
  for (const t of ts) {
    const h = w.days[t];
    for (let k = 0; k < h.sid.length; k++) {
      if (sid && h.sid[k] !== Number(sid)) continue;
      const a = w.attributes.get(h.aid[k]), s = w.securities.get(h.sid[k]);
      out.push({ as_of_date: w.dates[t], security_id: h.sid[k], ticker: a?.ticker ?? null, name: a?.name ?? null, sector: a?.sector ?? null, asset_class: s?.asset_class, isin: s?.isin ?? null,
        units_held: h.units[k], price: h.price[k], market_value_derived: r6(h.mv[k]), weight_pct_derived: r6(h.wd[k]), weight_pct_published: h.wp[k] });
    }
  }
  return out;
}
function seriesFor(fs: Filter[]): number[] {
  const w = snap.w;
  const s = eqVal(fs, 'series_id'), sid = eqVal(fs, 'security_id');
  if (s) return [Number(s)];
  if (sid) { const m = w.priceMap.get(Number(sid)); return m?.series_id != null && m.status === 'verified' ? [m.series_id] : []; }
  return [[...w.ohlcv.keys()][0]];
}
function priceRows(fs: Filter[]): Row[] {
  const w = snap.w, out: Row[] = [];
  const secOf = new Map([...w.priceMap.values()].filter(p => p.status === 'verified').map(p => [p.series_id, p.security_id]));
  for (const id of seriesFor(fs)) {
    const p = w.ohlcv.get(id); if (!p) continue;
    const sym = w.series.get(id)?.symbol;
    for (let i = 0; i < p.d.length; i++) out.push({ series_id: id, security_id: secOf.get(id) ?? null, symbol: sym, trade_date: p.d[i], open: p.o[i] ?? null, high: p.h[i] ?? null, low: p.l[i] ?? null, close: p.c[i], adj_close: p.a[i], volume: p.v[i] ?? null });
  }
  return out;
}
function ivvPriceRows(fs: Filter[]): Row[] {
  return holdingsRows(fs).filter(r => r.asset_class === 'Equity').map(r => ({ security_id: r.security_id, trade_date: r.as_of_date, close_unadjusted: r.price }));
}
/** IVV close vs Yahoo close with later splits undone (Yahoo closes are split-adjusted). */
function priceVsIvv(fs: Filter[]): Row[] {
  const w = snap.w, sid = Number(eqVal(fs, 'security_id'));
  const pm = w.priceMap.get(sid); if (!pm?.series_id) return [];
  const p = w.ohlcv.get(pm.series_id); if (!p) return [];
  const splits = (snap.meta!.actions as any[]).filter(a => a.series_id === pm.series_id && a.action_type === 'split');
  const yahoo = new Map(p.d.map((d, i) => [d, p.c[i] * splits.filter(s => s.ex_date > d).reduce((m, s) => m * s.value, 1)]));
  return ivvPriceRows([{ col: 'security_id', op: 'eq', val: String(sid) }]).filter(r => yahoo.has(r.trade_date)).map(r => {
    const y = yahoo.get(r.trade_date)!;
    return { security_id: sid, symbol: w.series.get(pm.series_id!)?.symbol, trade_date: r.trade_date, ivv_close: r.close_unadjusted, yahoo_close_unadjusted: y, diff_pct: r.close_unadjusted > 0 ? r6((y / r.close_unadjusted - 1) * 100) : null };
  });
}

function tableRows(table: string, fs: Filter[]): Row[] {
  const m = snap.meta!, w = snap.w;
  switch (table) {
    case 'securities': return m.securities;
    case 'news_articles': case 'news_article_securities': case 'news_by_security': return (m as any).headlines ?? [];
    case 'sp500_futures_1m': return w.futures;
    case 'security_attributes': return m.attributes;
    case 'price_series': return m.series;
    case 'security_price_map': return m.priceMap;
    case 'fund_holding_dates': return m.ledger;
    case 'funds': return m.funds;
    case 'data_sources': return m.sources;
    case 'corporate_actions': return m.actions;
    case 'security_ticker_history': return m.tickerHistory;
    case 'fund_daily_totals': return w.dates.map((d, t) => ({ fund_id: 1, as_of_date: d, market_value_derived: m.totals[t] }));
    case 'yahoo_coverage_by_date': return w.dates.map((d, t) => ({ as_of_date: d, covered_weight_pct: r6(w.indexCov[t] * 100), equity_securities: w.concentration.n[t] }));
    case 'fund_holdings': case 'fund_holdings_detail': return holdingsRows(fs);
    case 'daily_prices': case 'security_daily_prices': return priceRows(fs);
    case 'ivv_security_prices': return ivvPriceRows(fs);
    case 'price_vs_ivv': return priceVsIvv(fs);
  }
  throw new Error(`table ${table} is not in the snapshot`);
}

function query(path: string): Row[] {
  const { table, filters, order } = parse(path);
  let rows = tableRows(table, filters).filter(r => filters.every(f => match(r, f)));
  if (order.length) rows = [...rows].sort((a, b) => {
    for (const [c, desc] of order) {
      const x = a[c], y = b[c];
      if (x == y) continue;
      if (x == null) return 1; if (y == null) return -1;
      return (x < y ? -1 : 1) * (desc ? -1 : 1);
    }
    return 0;
  });
  return rows;
}

export async function get<T = Row>(path: string, range?: [number, number]): Promise<T[]> {
  const rows = query(path);
  return (range ? rows.slice(range[0], range[1] + 1) : rows) as T[];
}
export async function getAll<T = Row>(path: string): Promise<T[]> { return query(path) as T[]; }
export async function getPage(path: string, offset: number, limit: number, _count?: string) {
  const rows = query(path);
  return { rows: rows.slice(offset, offset + limit), total: rows.length };
}
export async function count(table: string): Promise<number | null> { return snap.meta?.counts[table] ?? null; }
export async function rpc<T = unknown>(fn: string): Promise<T> {
  if (fn === 'warehouse_db_bytes') return snap.meta?.dbBytes as T;
  throw new Error(`rpc ${fn} not in snapshot`);
}
export async function pool<T, R>(items: T[], _n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> { return Promise.all(items.map(fn)); }
