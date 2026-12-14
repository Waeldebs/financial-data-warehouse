/**
 * Export a compact, read-only snapshot of the warehouse for the browser-only build
 * (Claude artifact). Output: <out>/meta.json, holdings.bin.gz, prices.bin.gz.
 * Usage: NODE_USE_ENV_PROXY=1 npx tsx server/scripts/export-snapshot.ts dist-snapshot/data
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Warehouse, EQUITY } from '../src/warehouse.ts';
import { getAll, count, rpc } from '../src/rest.ts';
import { Writer } from '../src/codec.ts';

const out = path.resolve(process.argv[2] ?? 'dist-snapshot/data');
fs.mkdirSync(out, { recursive: true });
const w = new Warehouse();
await w.load({ onProgress: s => console.log('[load]', s) });

const D = w.dates.length;
// ---- holdings: per security, the sessions it is held ----
const secIds = [...w.securities.keys()].sort((a, b) => a - b);
const attrIds = [...w.attributes.keys()].sort((a, b) => a - b);
const attrIdx = new Map(attrIds.map((a, i) => [a, i]));
const per = new Map<number, { t: number[]; aid: number[]; wd: number[]; px: number[]; wp: number[] }>();
const totals: number[] = [];
for (let t = 0; t < D; t++) {
  const h = w.days[t];
  let mv = 0, wd = 0;
  for (let k = 0; k < h.sid.length; k++) {
    if (Number.isFinite(h.mv[k]) && Number.isFinite(h.wd[k]) && h.wd[k] > 0) { mv += h.mv[k]; wd += h.wd[k]; }
    let p = per.get(h.sid[k]);
    if (!p) { p = { t: [], aid: [], wd: [], px: [], wp: [] }; per.set(h.sid[k], p); }
    p.t.push(t); p.aid.push(attrIdx.get(h.aid[k])!); p.wd.push(h.wd[k]); p.px.push(h.price[k]); p.wp.push(h.wp[k] == null ? NaN : h.wp[k]!);
  }
  totals.push(wd > 0 ? (mv / wd) * 100 : NaN);
}
const hw = new Writer();
const held = secIds.filter(s => per.has(s));
hw.ints(held);
hw.ints(held.map(s => per.get(s)!.t.length));
const cat = (f: (p: any) => number[]) => held.flatMap(s => f(per.get(s)!));
hw.delta(cat(p => p.t), 1);
hw.delta(cat(p => p.aid), 1);
hw.delta(cat(p => p.wd), 1e6);
hw.delta(cat(p => p.px), 1e4);
hw.delta(cat(p => p.wp), 100);


// ---- prices: per Yahoo listing ----
const calIdx = w.calIdx;
const sids = [...w.ohlcv.keys()].sort((a, b) => a - b);
const pw = new Writer();
pw.ints(sids);
pw.ints(sids.map(s => w.ohlcv.get(s)!.d.length));
const pc = (f: (p: any) => number[]) => sids.flatMap(s => f(w.ohlcv.get(s)!));
pw.delta(pc(p => p.d.map((d: string) => calIdx.get(d)!)), 1);
pw.delta(pc(p => p.c), 1e4);
pw.delta(pc(p => p.a.map((a: number, i: number) => a / p.c[i])), 1e6);
// OHLV in a second file, loaded lazily by the Stock Explorer.
const xw = new Writer();
xw.fixed(pc(p => p.o.map((o: number, i: number) => o - p.c[i])), 1e4);
xw.fixed(pc(p => p.h.map((o: number, i: number) => o - p.c[i])), 1e4);
xw.fixed(pc(p => p.l.map((o: number, i: number) => o - p.c[i])), 1e4);
xw.delta(pc(p => p.v.map((v: number) => Math.floor((v ?? NaN) / 1e6))), 1);
xw.fixed(pc(p => p.v.map((v: number) => (v ?? NaN) % 1e6)), 1);

// ---- reference tables ----
const actions = await getAll<any>('corporate_actions?select=series_id,ex_date,action_type,value,split_class,ivv_units_ratio&order=series_id,ex_date,action_type');
const tickerHist = await getAll<any>('security_ticker_history?select=security_id,ticker,first_seen,last_seen&order=security_id,first_seen');
const funds = await getAll<any>('funds?select=*&order=fund_id');
const sources = await getAll<any>('data_sources?select=*&order=source_id');
const tables = ['news_articles', 'news_article_securities', 'sec_filings_by_security', 'sp500_futures_1m', 'fund_holdings', 'daily_prices', 'corporate_actions', 'securities', 'security_attributes', 'fund_holding_dates', 'price_series', 'security_price_map'];
const counts = Object.fromEntries(await Promise.all(tables.map(async t => [t, await count(t).catch(() => null)])));
const dbBytes = await rpc<number>('warehouse_db_bytes').catch(() => null);

const meta = {
  exportedAt: new Date().toISOString(), dates: w.dates, cal: w.cal,
  securities: secIds.map(s => w.securities.get(s)), attributes: attrIds.map(a => w.attributes.get(a)),
  priceMap: [...w.priceMap.values()], series: [...w.series.values()], ledger: w.ledger.map(({ raw_sha256, ...l }) => l),
  totals, actions, tickerHistory: tickerHist, funds, sources, counts, dbBytes, futures: w.futures,
};
fs.writeFileSync(path.join(out, 'meta.json.gz'), zlib.gzipSync(JSON.stringify(meta), { level: 9 }));
fs.writeFileSync(path.join(out, 'holdings.bin.gz'), zlib.gzipSync(hw.bytes(), { level: 9 }));
fs.writeFileSync(path.join(out, 'prices.bin.gz'), zlib.gzipSync(pw.bytes(), { level: 9 }));
fs.writeFileSync(path.join(out, 'ohlcv.bin.gz'), zlib.gzipSync(xw.bytes(), { level: 9 }));
// ---- SEC filings: column store with dictionaries (deterministic order) ----
{
  const fl = [...w.filings].sort((a, b) => a.security_id - b.security_id || a.accession_no.localeCompare(b.accession_no) || a.cik - b.cik);
  const dict = (vals: (string | null)[]) => { const d: string[] = []; const ix = new Map<string, number>(); return { d, idx: vals.map(v => { if (v == null) return -1; let i = ix.get(v); if (i == null) { i = d.length; d.push(v); ix.set(v, i); } return i; }) }; };
  const forms = dict(fl.map(f => f.form)), items = dict(fl.map(f => (f.items ? f.items.join(',') : null)));
  const ev = {
    n: fl.length, sid: fl.map(f => f.security_id), acc: fl.map(f => f.accession_no), cik: fl.map(f => f.cik),
    form: forms.idx, forms: forms.d, items: items.idx, itemSets: items.d,
    filed: fl.map(f => f.filed_date), accepted: fl.map(f => f.accepted_at), report: fl.map(f => f.report_date), session: fl.map(f => f.session_date), doc: fl.map(f => f.primary_doc),
  };
  fs.writeFileSync(path.join(out, 'events.json.gz'), zlib.gzipSync(JSON.stringify(ev), { level: 9 }));
}
// ---- News headlines (FNSPID): links sorted newest first, column store; date-only stamps stored as YYYY-MM-DD ----
{
  const arts = await getAll<any>('news_articles?select=article_id,published_at,headline,url,publisher,n_symbols&order=article_id');
  const links = await getAll<any>('news_article_securities?select=article_id,security_id&order=article_id,security_id');
  const byId = new Map(arts.map(a => [a.article_id, a]));
  const ls = links.filter(l => byId.has(l.article_id)).map(l => ({ ...l, a: byId.get(l.article_id), t: Date.parse(byId.get(l.article_id).published_at) }))
    .sort((x, y) => y.t - x.t || y.article_id - x.article_id || x.security_id - y.security_id);
  const dict = (vals: (string | null)[]) => { const d: string[] = []; const ix = new Map<string, number>(); return { d, idx: vals.map(v => { if (v == null) return -1; let i = ix.get(v); if (i == null) { i = d.length; d.push(v); ix.set(v, i); } return i; }) }; };
  const pubs = dict(ls.map(l => l.a.publisher));
  const iso = (ts: string) => new Date(ts).toISOString();
  const news = {
    n: ls.length, sid: ls.map(l => l.security_id), aid: ls.map(l => l.article_id),
    ts: ls.map(l => { const z = iso(l.a.published_at); return z.endsWith('T00:00:00.000Z') ? z.slice(0, 10) : z.slice(0, 19) + 'Z'; }),
    hl: ls.map(l => l.a.headline), url: ls.map(l => l.a.url), pub: pubs.idx, pubs: pubs.d, ns: ls.map(l => l.a.n_symbols),
  };
  fs.writeFileSync(path.join(out, 'news.json.gz'), zlib.gzipSync(JSON.stringify(news), { level: 9 }));
}
// Artifact hosting serves text types only: also write base64 copies.
for (const f of fs.readdirSync(out).filter(f => f.endsWith('.gz'))) fs.writeFileSync(path.join(out, `${f}.b64.txt`), fs.readFileSync(path.join(out, f)).toString('base64'));
for (const f of fs.readdirSync(out)) console.log(f, (fs.statSync(path.join(out, f)).size / 1e6).toFixed(2), 'MB');
void EQUITY;
