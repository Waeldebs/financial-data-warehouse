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
import type { Filing } from './events.ts';
import { WarehouseCore, CacheFile, DayHoldings, Security, Attribute, PriceMap, Series, Ledger, FuturesRow } from './core.ts';
export * from './core.ts';

const CACHE_DIR = process.env.DASHBOARD_CACHE_DIR ?? path.resolve(import.meta.dirname, '../../.cache');
const CACHE_VERSION = 1;
const FUND_ID = 1;

export class Warehouse extends WarehouseCore {
  async load(opts: { onProgress?: (s: string) => void } = {}) {
    this.status = 'loading';
    const say = (s: string) => { this.progress = s; opts.onProgress?.(s); };
    try {
      const cache = readCache();
      say('reference tables');
      const [secs, attrs, pmap, series, ledger, futures, filings] = await Promise.all([
        getAll<Security>('securities?select=security_id,security_key,isin,cusip,sedol,asset_class,security_type&order=security_id'),
        getAll<Attribute>('security_attributes?select=attribute_id,security_id,ticker,name,sector,exchange,country,currency,first_seen,last_seen&order=attribute_id'),
        getAll<PriceMap>('security_price_map?select=security_id,series_id,status,matched_ticker,tried_symbols,overlap_days,match_pct,median_diff_pct,ivv_days,missing_days,discrepancy_days,reason,match_method,checked_at&source_id=eq.2&order=security_id'),
        getAll<Series>('price_series?select=series_id,symbol,currency,exchange,first_date,last_date,row_count,last_fetched_at&order=series_id'),
        getAll<Ledger>(`fund_holding_dates?select=as_of_date,status,row_count,weight_sum,is_session,raw_sha256,loaded_at,fetched_at&fund_id=eq.${FUND_ID}&order=as_of_date`),
        getAll<FuturesRow>('sp500_futures_1m?select=*&order=trade_date').catch(() => [] as FuturesRow[]),
        // The view computes session_date per row, so deep offsets time out: read it in small security_id batches.
        // A failing batch is split down to single companies; anything still failing is reported in filingsStatus.
        (async () => {
          const ids = [...new Set((await getAll<{ security_id: number }>('security_cik?select=security_id,cik&order=security_id,cik')).map(r => r.security_id))];
          const failed: number[] = []; let lastErr = '';
          const fetchBatch = async (b: number[]): Promise<Filing[]> => {
            try {
              return await getAll<Filing>(`sec_filings_by_security?select=security_id,accession_no,cik,form,filed_date,accepted_at,report_date,items,primary_doc,session_date&security_id=in.(${b.join(',')})&order=security_id,accession_no,cik`);
            } catch (e: any) {
              lastErr = String(e?.message ?? e).slice(0, 200);
              if (b.length === 1) { failed.push(b[0]); return []; }
              const m = b.length >> 1; return [...await fetchBatch(b.slice(0, m)), ...await fetchBatch(b.slice(m))];
            }
          };
          const batches: number[][] = []; for (let i = 0; i < ids.length; i += 20) batches.push(ids.slice(i, i + 20));
          const parts = await pool(batches, 6, fetchBatch);
          this.filingsStatus = { companies: ids.length, failed, error: failed.length ? lastErr : null };
          if (failed.length) console.warn('[sec filings] failed for', failed.length, 'securities:', lastErr);
          return parts.flat();
        })().catch(e => { this.filingsStatus = { companies: 0, failed: [], error: String(e?.message ?? e).slice(0, 200) }; console.warn('[sec filings]', this.filingsStatus.error); return [] as Filing[]; }),
      ]);
      const fk = new Set<string>();
      this.filings = filings.filter(f => { const k = `${f.security_id}|${f.accession_no}|${f.cik}`; return fk.has(k) ? false : (fk.add(k), true); });
      this.futures = futures;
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
