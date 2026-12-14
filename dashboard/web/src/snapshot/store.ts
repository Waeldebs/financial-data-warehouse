/* Loads the static snapshot files into the shared analytical core (browser-only build). */
import { WarehouseCore, DayHoldings } from '../../../server/src/core.ts';
import { Reader } from '../../../server/src/codec.ts';

export interface SnapshotMeta {
  exportedAt: string; dates: string[]; cal: string[]; securities: any[]; attributes: any[]; priceMap: any[]; series: any[]; ledger: any[];
  totals: number[]; actions: any[]; tickerHistory: any[]; funds: any[]; sources: any[]; counts: Record<string, number | null>; dbBytes: number | null; futures?: any[];
}
export const snap: { w: WarehouseCore; meta: SnapshotMeta | null; ohlcv: Promise<void> | null; progress: string } = { w: new WarehouseCore(), meta: null, ohlcv: null, progress: '' };

async function fetchGz(url: string, label: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  let got = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({ transform(c, ctl) { got += c.byteLength; snap.progress = `${label} ${(got / 1e6).toFixed(1)} MB`; ctl.enqueue(c); } });
  // Files are base64 text of gzip (artifact hosting serves text types only).
  const b64 = await new Response(res.body.pipeThrough(counter)).text();
  const bin = atob(b64.trim());
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const raw = bytes.buffer;
  const u = new Uint8Array(raw, 0, 2);
  if (!(u[0] === 0x1f && u[1] === 0x8b)) return raw; // already decoded by the host (Content-Encoding)
  return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip') as any)).arrayBuffer();
}

export async function loadSnapshot() {
  const [metaBuf, hBuf, pBuf] = await Promise.all([fetchGz('data/meta.json.gz.b64.txt', 'metadata'), fetchGz('data/holdings.bin.gz.b64.txt', 'holdings'), fetchGz('data/prices.bin.gz.b64.txt', 'prices')]);
  const meta: SnapshotMeta = JSON.parse(new TextDecoder().decode(metaBuf));
  snap.meta = meta;
  const w = snap.w;
  snap.progress = 'building panels';
  w.securities = new Map(meta.securities.map(s => [s.security_id, s]));
  w.attributes = new Map(meta.attributes.map(a => [a.attribute_id, a]));
  w.priceMap = new Map(meta.priceMap.map(p => [p.security_id, p]));
  w.series = new Map(meta.series.map(s => [s.series_id, s]));
  w.ledger = meta.ledger;
  w.futures = meta.futures ?? [];
  w.dates = meta.dates; w.dateIdx = new Map(meta.dates.map((d, i) => [d, i]));

  // holdings: per-security runs -> per-date columns
  const hr = new Reader(hBuf);
  const sids = hr.ints(), counts = hr.ints();
  const t = hr.delta(1), aidIdx = hr.delta(1), wd = hr.delta(1e6), px = hr.delta(1e4), wp = hr.delta(100);
  const attrIds = meta.attributes.map(a => a.attribute_id);
  const D = meta.dates.length;
  const days: DayHoldings[] = Array.from({ length: D }, () => ({ sid: [], aid: [], units: [], price: [], mv: [], wd: [], wp: [] }));
  let k = 0;
  for (let s = 0; s < sids.length; s++) {
    for (let j = 0; j < counts[s]; j++, k++) {
      const d = days[t[k]], mv = (wd[k] * meta.totals[t[k]]) / 100;
      d.sid.push(sids[s]); d.aid.push(attrIds[aidIdx[k]]); d.wd.push(wd[k]); d.price.push(px[k]); d.mv.push(mv);
      d.units.push(px[k] > 0 ? Math.round(mv / px[k]) : NaN); d.wp.push(Number.isNaN(wp[k]) ? null : wp[k]);
    }
  }
  w.days = days;

  // prices (close + adj); OHLV are filled in later by ensureOhlcv()
  const pr = new Reader(pBuf);
  const ps = pr.ints(), pn = pr.ints();
  const di = pr.delta(1), c = pr.delta(1e4), ar = pr.delta(1e6);
  w.ohlcv = new Map();
  let o = 0;
  for (let s = 0; s < ps.length; s++) {
    const n = pn[s], d: string[] = [], cc: number[] = [], aa: number[] = [];
    for (let j = 0; j < n; j++, o++) { d.push(meta.cal[di[o]]); cc.push(c[o]); aa.push(c[o] * ar[o]); }
    w.ohlcv.set(ps[s], { fp: '', d, c: cc, a: aa, o: [], h: [], l: [], v: [] });
  }
  w.derive();
  w.loadedAt = meta.exportedAt;
  w.status = 'ready';
}

/** Candle data is ~10 MB, so it is fetched only when a page first needs it. */
export function ensureOhlcv(): Promise<void> {
  if (!snap.ohlcv) snap.ohlcv = (async () => {
    const r = new Reader(await fetchGz('data/ohlcv.bin.gz.b64.txt', 'price candles'));
    const o = r.fixed(1e4), h = r.fixed(1e4), l = r.fixed(1e4), vhi = r.delta(1), vlo = r.fixed(1);
    let k = 0;
    const ids = [...snap.w.ohlcv.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      const p = snap.w.ohlcv.get(id)!;
      for (let j = 0; j < p.d.length; j++, k++) { p.o.push(p.c[j] + o[k]); p.h.push(p.c[j] + h[k]); p.l.push(p.c[j] + l[k]); p.v.push(vhi[k] * 1e6 + vlo[k]); }
    }
  })();
  return snap.ohlcv;
}

/** SEC filings (~4 MB) are fetched only when an events view first needs them. */
let evP: Promise<void> | null = null;
export function ensureEvents(): Promise<void> {
  if (!evP) evP = (async () => {
    // fetch headlines in parallel (optional file: older snapshots have none)
    const newsBuf = fetchGz('data/news.json.gz.b64.txt', 'news headlines').catch(() => null);
    const e = JSON.parse(new TextDecoder().decode(await fetchGz('data/events.json.gz.b64.txt', 'SEC filings')));
    const out = new Array(e.n);
    for (let i = 0; i < e.n; i++) out[i] = {
      security_id: e.sid[i], accession_no: e.acc[i], cik: e.cik[i], form: e.forms[e.form[i]], items: e.items[i] < 0 ? null : e.itemSets[e.items[i]].split(','),
      filed_date: e.filed[i], accepted_at: e.accepted[i], report_date: e.report[i], session_date: e.session[i], primary_doc: e.doc[i],
    };
    snap.w.filings = out;
    snap.w.indexFilings();
    try {
      const buf = await newsBuf; if (!buf) throw new Error('no headlines file');
      const n = JSON.parse(new TextDecoder().decode(buf));
      const links = new Array(n.n);
      for (let i = 0; i < n.n; i++) {
        const ts: string = n.ts[i];
        links[i] = { security_id: n.sid[i], article_id: n.aid[i], published_at: ts.length === 10 ? `${ts}T00:00:00+00:00` : ts, headline: n.hl[i], url: n.url[i], publisher: n.pub[i] < 0 ? null : n.pubs[n.pub[i]], n_symbols: n.ns[i] };
      }
      snap.w.newsLocal = links;
    } catch { snap.w.newsLocal = null; }
  })();
  return evP;
}
