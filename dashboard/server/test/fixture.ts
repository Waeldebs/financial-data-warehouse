// Tiny synthetic warehouse for offline tests: 4 sessions, 4 securities, Yahoo prices, futures rows.
import { WarehouseCore, DayHoldings, Security, Attribute, PriceMap, FuturesRow } from '../src/core.ts';

export function fixture() {
  const w = new WarehouseCore();
  const sec = (id: number, key: string, ac = 'Equity'): Security => ({ security_id: id, security_key: key, isin: key, cusip: null, sedol: null, asset_class: ac, security_type: null });
  // 1 AAA (IT), 2 BBB (Energy, first listed "when issued"), 3 warrant line, 4 cash
  [sec(1, 'US0000000001'), sec(2, 'US0000000002'), sec(3, 'US0000000003'), sec(4, 'USD', 'Cash')].forEach(s => w.securities.set(s.security_id, s));
  const attr = (aid: number, sid: number, ticker: string, name: string, sector: string, a: string, b: string): Attribute =>
    ({ attribute_id: aid, security_id: sid, ticker, name, sector, exchange: 'X', country: 'US', currency: 'USD', first_seen: a, last_seen: b });
  [attr(1, 1, 'AAA', 'ALPHA INC', 'Information Technology', '2024-01-02', '2024-01-05'),
   attr(2, 2, 'BBB WI', 'BETA WHEN ISSUED', 'Energy', '2024-01-02', '2024-01-02'),
   attr(3, 2, 'BBB', 'BETA CORP', 'Energy', '2024-01-03', '2024-01-05'),
   attr(4, 3, 'AAA/WS', 'ALPHA WARRANTS', 'Information Technology', '2024-01-02', '2024-01-05'),
   attr(5, 4, 'USD', 'USD CASH', 'Cash and/or Derivatives', '2024-01-02', '2024-01-05')].forEach(a => w.attributes.set(a.attribute_id, a));
  const pm = (sid: number, series: number | null, status = 'verified'): PriceMap => ({ security_id: sid, series_id: series, status, matched_ticker: null, tried_symbols: null, overlap_days: 4, match_pct: 100, median_diff_pct: 0, ivv_days: 4, missing_days: 0, discrepancy_days: 0, reason: null, match_method: 'ticker', checked_at: '2024-01-06' });
  w.priceMap.set(1, pm(1, 101)); w.priceMap.set(2, pm(2, 102)); w.priceMap.set(3, pm(3, null, 'not_found'));
  w.dates = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];
  w.dateIdx = new Map(w.dates.map((d, i) => [d, i]));
  // Yahoo closes: AAA +10%, -5%, +2% ; BBB -10%, +20%, 0%
  const px = { 101: [100, 110, 104.5, 106.59], 102: [50, 45, 54, 54] } as Record<number, number[]>;
  for (const [id, c] of Object.entries(px)) w.ohlcv.set(Number(id), { fp: '', d: w.dates, o: c, h: c, l: c, c, a: c, v: c.map(() => 1000) });
  // weights (%): AAA 60 / BBB 30 / warrant 1 / cash 9 on every day, IVV prices equal Yahoo closes
  w.days = w.dates.map((_, t): DayHoldings => ({
    sid: [1, 2, 3, 4], aid: [1, t === 0 ? 2 : 3, 4, 5], units: [1, 1, 1, 1],
    price: [px[101][t], px[102][t], 0.5, 1], mv: [60, 30, 1, 9], wd: [60, 30, 1, 9], wp: [null, null, null, null],
  }));
  const fut = (d: string, p: number, s: number): FuturesRow => ({ trade_date: d, price_1m: p, method: 'front_carry_adjusted', front_contract: 'ESH24', final_settlement: '2024-03-15', tau_days: 70, front_price: p, spx_close: s, fair_value_1m: p, rate: 0.05, dividend_yield: 0.015, carry: 0.035, implied_carry: 0.035, irx_discount_pct: 5, market_carry: 0.035 });
  w.futures = [fut('2024-01-02', 4800, 4790), fut('2024-01-03', 4848, 4838), fut('2024-01-04', 4799.5, 4790), fut('2024-01-05', 4823.5, 4814)];
  const fil = (sid: number, acc: string, form: string, items: string[] | null, filed: string, session: string | null) =>
    ({ security_id: sid, accession_no: acc, cik: 1000 + sid, form, filed_date: filed, accepted_at: `${filed}T21:05:00+00:00`, report_date: filed, items, primary_doc: 'doc.htm', session_date: session });
  w.filings = [fil(1, '0001-24-000001', '8-K', ['2.02', '9.01'], '2024-01-03', '2024-01-04'), fil(1, '0001-24-000002', '10-Q', null, '2024-01-04', '2024-01-05'),
    fil(2, '0002-24-000001', '8-K', ['5.02'], '2024-01-03', '2024-01-04'), fil(2, '0002-24-000001', '8-K', ['5.02'], '2024-01-03', '2024-01-04')];
  // headlines newest first: article 3 tagged to both companies; article 1 is date-only (00:00 UTC -> session 2024-01-03)
  const nl = (sid: number, aid: number, ts: string) => ({ security_id: sid, article_id: aid, published_at: ts, headline: `h${aid}`, url: null, publisher: null, n_symbols: 1 });
  w.newsLocal = [nl(1, 3, '2024-01-04T15:00:00+00:00'), nl(2, 3, '2024-01-04T15:00:00+00:00'), nl(2, 2, '2024-01-03T22:00:00+00:00'), nl(1, 1, '2024-01-03T00:00:00+00:00')];
  w.derive();
  w.status = 'ready';
  return w;
}
