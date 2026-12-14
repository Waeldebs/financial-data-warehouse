import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApi, useApp, q, fmt, cls, sectorColor, seriesColor, themeInk, kindColor, KIND_SHORT } from '../lib.tsx';
import { EventList } from './Events.tsx';
import { Card, Chart, DataTable, Loading, ErrorBox, ProxyBadge, Icon } from '../components.tsx';
import { perfLines } from '../charts.ts';

interface Sec { security_id: number; ticker: string; name: string | null; sector: string | null; asset_class: string; isin: string | null; tickers: string[]; first_held: string | null; last_held: string | null; current: boolean; weight: number | null; price_status: string | null; symbol: string | null }

export function SecurityPicker({ onPick, placeholder = 'Search ticker, name or ISIN…' }: { onPick: (s: Sec) => void; placeholder?: string }) {
  const list = useApi<Sec[]>('/api/securities');
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { const on = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false); document.addEventListener('mousedown', on); return () => document.removeEventListener('mousedown', on); }, []);
  const matches = useMemo(() => {
    const t = term.trim().toUpperCase();
    const eq = (list.data ?? []).filter(x => x.asset_class === 'Equity');
    if (!t) return eq.filter(x => x.current).sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0)).slice(0, 30);
    const score = (x: Sec) => (x.ticker?.toUpperCase() === t ? 0 : x.tickers.some(k => k?.toUpperCase() === t) ? 1 : x.ticker?.toUpperCase().startsWith(t) ? 2 : 3);
    return eq.filter(x => x.ticker?.toUpperCase().includes(t) || x.tickers.some(k => k?.toUpperCase().includes(t)) || (x.name ?? '').toUpperCase().includes(t) || (x.isin ?? '').includes(t))
      .sort((a, b) => score(a) - score(b) || (b.weight ?? 0) - (a.weight ?? 0)).slice(0, 40);
  }, [list.data, term]);
  const pick = (x: Sec) => { onPick(x); setTerm(''); setOpen(false); };
  return (
    <div className="dropdown" ref={ref}>
      <input className="search" style={{ width: 300 }} placeholder={placeholder} value={term} onFocus={() => setOpen(true)}
        onChange={e => { setTerm(e.target.value); setOpen(true); setHi(0); }}
        onKeyDown={e => { if (e.key === 'ArrowDown') setHi(Math.min(hi + 1, matches.length - 1)); else if (e.key === 'ArrowUp') setHi(Math.max(0, hi - 1)); else if (e.key === 'Enter' && matches[hi]) pick(matches[hi]); }} />
      {open && (
        <div className="menu">
          {matches.map((x, i) => (
            <div key={x.security_id} className={i === hi ? 'on' : ''} onMouseDown={() => pick(x)}>
              <b style={{ width: 64 }}>{x.ticker}</b><span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.name}</span>
              <span className="dim">{x.current ? fmt.pct(x.weight, 2) : `left ${x.last_held?.slice(0, 7)}`}</span>
            </div>))}
          {!matches.length && <div className="dim">No match</div>}
        </div>
      )}
    </div>
  );
}

export function Stock() {
  const { s, set, theme, openStock } = useApp();
  const top = useApi<Sec[]>('/api/securities');
  // Default to the largest current constituent.
  useEffect(() => {
    if (s.sid == null && top.data) {
      const best = top.data.filter(x => x.current && x.asset_class === 'Equity').sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))[0];
      if (best) set({ sid: best.security_id });
    }
  }, [s.sid, top.data]);
  const st = useApi<any>(s.sid != null ? `/api/stock/${s.sid}` : null);
  const [adj, setAdj] = useState(false);
  const [kind, setKind] = useState<'candle' | 'line'>('candle');
  const compareIds = s.compare.length ? s.compare : [];
  const cmp = useApi<any>(compareIds.length ? q('compare', { ids: [s.sid, ...compareIds.filter(x => x !== s.sid)].join(','), start: s.start, end: s.end }) : null);
  const t = themeInk(theme);

  const d = st.data;
  const priceOpt = useMemo(() => {
    if (!d?.prices) return null;
    const p = d.prices;
    const i0 = Math.max(0, p.d.findIndex((x: string) => x >= s.start)), i1 = p.d.findLastIndex((x: string) => x <= s.end);
    const n = p.d.length - 1;
    const f = (i: number) => (adj ? p.a[i] / p.c[i] : 1);
    const candles = p.d.map((_: string, i: number) => [p.o[i] * f(i), p.c[i] * f(i), p.l[i] * f(i), p.h[i] * f(i)]);
    const closes = p.d.map((_: string, i: number) => (adj ? p.a[i] : p.c[i]));
    const vols = p.v.map((v: number, i: number) => ({ value: v, itemStyle: { color: p.c[i] >= p.o[i] ? (theme === 'dark' ? 'rgba(63,191,106,.45)' : 'rgba(15,122,42,.4)') : (theme === 'dark' ? 'rgba(235,91,92,.45)' : 'rgba(200,48,47,.4)') } }));
    const divs = (d.actions as any[]).filter(a => a.action_type === 'dividend' && p.d.includes(a.ex_date));
    const splits = (d.actions as any[]).filter(a => a.action_type === 'split');
    // SEC filings on the session they can affect; one marker row per event kind under the lows
    const evBy = new Map<string, any[]>();
    for (const e of (d.events ?? []) as any[]) { const k = e.session ?? e.filed; if (!evBy.has(k)) evBy.set(k, []); evBy.get(k)!.push(e); }
    const evKinds = ['earnings', 'annual', 'quarterly', 'leadership', 'deal', 'capital', 'risk'];
    const lowAt = (dd: string) => { const i = p.d.indexOf(dd); return i < 0 ? null : p.l[i] * f(i); };
    // stack same-day markers just under the candle's low
    const slot = new Map<string, number>(), pos = new Map<any, number>();
    for (const e of ((d.events ?? []) as any[]).filter(e => evKinds.includes(e.kind) && e.session && p.d.includes(e.session)).sort((a, b) => evKinds.indexOf(a.kind) - evKinds.indexOf(b.kind))) {
      const j = slot.get(e.session) ?? 0; slot.set(e.session, j + 1); pos.set(e, (lowAt(e.session) ?? 0) * (0.985 - 0.014 * j));
    }
    const evSeries = evKinds.map(k => ({
      name: KIND_SHORT[k], type: 'scatter', symbol: 'triangle', symbolSize: 8, color: kindColor(k, theme), z: 5,
      data: [...pos].filter(([e]) => e.kind === k).map(([e, y]) => [e.session, y]),
    })).filter(x => x.data.length);
    return {
      animation: false,
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'cross', link: [{ xAxisIndex: 'all' }] }, confine: true,
        formatter: (ps: any[]) => {
          const i = ps[0]?.dataIndex; if (i == null) return '';
          return `<b>${p.d[i]}</b>${adj ? ' · adjusted' : ''}<br/>O ${fmt.px(p.o[i] * f(i))} H ${fmt.px(p.h[i] * f(i))}<br/>L ${fmt.px(p.l[i] * f(i))} C <b>${fmt.px(p.c[i] * f(i))}</b><br/>Adj. close ${fmt.px(p.a[i])}<br/>Volume ${fmt.big(p.v[i])}` + (evBy.get(p.d[i]) ?? []).map((e: any) => `<br/><span style="color:${kindColor(e.kind, theme)}">▲</span> ${e.title.length > 60 ? e.title.slice(0, 60) + '…' : e.title}`).join('');
        },
      },
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      grid: [{ left: 60, right: 16, top: 12, height: '60%' }, { left: 60, right: 16, top: '74%', bottom: 76 }],
      xAxis: [{ type: 'category', data: p.d, boundaryGap: true, axisLabel: { show: false } }, { type: 'category', gridIndex: 1, data: p.d, boundaryGap: true }],
      yAxis: [{ type: 'value', scale: true, axisLabel: { formatter: (v: number) => v.toFixed(0) } }, { type: 'value', gridIndex: 1, axisLabel: { formatter: (v: number) => fmt.big(v) }, splitNumber: 2 }],
      dataZoom: [{ type: 'inside', xAxisIndex: [0, 1], startValue: i0, endValue: i1 }, { type: 'slider', xAxisIndex: [0, 1], startValue: i0, endValue: i1, bottom: 30 }],
      series: [
        kind === 'candle'
          ? { name: 'OHLC', type: 'candlestick', data: candles, itemStyle: { color: t.up, color0: t.down, borderColor: t.up, borderColor0: t.down }, barMaxWidth: 8,
              markPoint: { symbol: 'pin', symbolSize: 26, label: { fontSize: 9, color: '#fff', formatter: (m: any) => m.data.lbl }, data: splits.filter(a => p.d.includes(a.ex_date)).map(a => ({ coord: [a.ex_date, p.h[p.d.indexOf(a.ex_date)] * f(p.d.indexOf(a.ex_date))], lbl: a.split_class === 'split' ? 'S' : 'X', value: a.value, itemStyle: { color: a.split_class === 'split' ? '#9887ef' : '#d28e05' } })) } }
          : { name: adj ? 'Adj. close' : 'Close', type: 'line', data: closes, showSymbol: false, color: seriesColor(0, theme), lineStyle: { width: 1.6 }, sampling: 'lttb' },
        { name: 'Volume', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vols, barMaxWidth: 6 },
        { name: 'Dividends', type: 'scatter', symbol: 'diamond', symbolSize: 7, color: '#00a888', data: divs.map(a => [a.ex_date, p.l[p.d.indexOf(a.ex_date)] * f(p.d.indexOf(a.ex_date)) * 0.97]), tooltip: { show: false } },
        ...evSeries,
      ],
      legend: evSeries.length ? { type: 'plain', bottom: 4, left: 60, itemWidth: 10, itemHeight: 8, textStyle: { fontSize: 10 }, data: evSeries.map(x => x.name) } : undefined,
    };

  }, [d, adj, kind, theme, s.start, s.end]);

  const weightOpt = useMemo(() => {
    if (!d?.weights?.length) return null;
    const w = d.weights as any[];
    return {
      tooltip: { trigger: 'axis', formatter: (ps: any[]) => { const r = w[ps[0].dataIndex]; return `<b>${r.date}</b><br/>Derived weight <b>${fmt.pct(r.weight, 4)}</b><br/>Published ${r.weight_published == null ? '— (not published before 2024-03-27)' : fmt.pct(r.weight_published, 2)}<br/>Shares held ${fmt.num(r.units)}<br/>IVV price ${fmt.px(r.price_ivv)}`; } },
      legend: { top: 0 },
      grid: { left: 52, right: 16, top: 30, bottom: 56 },
      xAxis: { type: 'category', data: w.map(x => x.date), boundaryGap: false },
      yAxis: { type: 'value', scale: true, axisLabel: { formatter: (v: number) => `${v.toFixed(2)}%` } },
      dataZoom: [{ type: 'inside', startValue: Math.max(0, w.findIndex(x => x.date >= s.start)), endValue: w.length - 1 - Math.max(0, [...w].reverse().findIndex(x => x.date <= s.end)) }, { type: 'slider', startValue: Math.max(0, w.findIndex(x => x.date >= s.start)), endValue: w.length - 1 - Math.max(0, [...w].reverse().findIndex(x => x.date <= s.end)) }],
      series: [
        { name: 'IVV weight (derived)', type: 'line', showSymbol: false, data: w.map(x => x.weight), color: seriesColor(0, theme), lineStyle: { width: 2 }, areaStyle: { opacity: 0.1 } },
        { name: 'Published weight', type: 'line', showSymbol: false, data: w.map(x => x.weight_published), color: seriesColor(1, theme), lineStyle: { width: 1.2, type: 'dashed' } },
      ],
    };
  }, [d, theme, s.start, s.end]);

  const cmpOpt = useMemo(() => cmp.data && perfLines(cmp.data.dates, [
    ...cmp.data.series.map((x: any, i: number) => ({ name: x.ticker + (x.available ? '' : ' (no Yahoo prices)'), data: x.data, color: seriesColor(i, theme) })),
    ...(cmp.data.index ? [{ name: 'IVV proxy index', data: cmp.data.index.data, color: theme === 'dark' ? '#e8eaed' : '#16191d' }] : []),
  ], theme, { zoom: true }), [cmp.data, theme]);
  const cmpW = useMemo(() => cmp.data && {
    tooltip: { trigger: 'axis', valueFormatter: (v: number) => fmt.pct(v, 3) }, legend: { top: 0 }, grid: { left: 52, right: 16, top: 30, bottom: 28 },
    xAxis: { type: 'category', data: cmp.data.dates, boundaryGap: false }, yAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${v}%` } },
    dataZoom: [{ type: 'inside' }],
    series: cmp.data.series.map((x: any, i: number) => ({ name: x.ticker, type: 'line', showSymbol: false, connectNulls: true, data: x.weights, color: seriesColor(i, theme), lineStyle: { width: 1.6 } })),
  }, [cmp.data, theme]);

  const lastW = d?.weights?.[d.weights.length - 1];
  const p = d?.prices;
  const { periodRet, vol, mdd, sharpe } = useMemo(() => {
    if (!p) return { periodRet: null, vol: null, mdd: null, sharpe: null };
    const i0 = p.d.findIndex((x: string) => x >= s.start), i1 = p.d.findLastIndex((x: string) => x <= s.end);
    if (!(i0 >= 0 && i1 > i0)) return { periodRet: null, vol: null, mdd: null, sharpe: null };
    const rs: number[] = []; let peak = p.a[i0], dd = 0;
    for (let i = i0 + 1; i <= i1; i++) { if (p.a[i - 1] > 0 && p.a[i] > 0) rs.push(p.a[i] / p.a[i - 1] - 1); peak = Math.max(peak, p.a[i]); dd = Math.min(dd, p.a[i] / peak - 1); }
    const m = rs.reduce((a, b) => a + b, 0) / rs.length;
    const sd = Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, rs.length - 1));
    return { periodRet: p.a[i1] / p.a[i0] - 1, vol: sd * Math.sqrt(252), mdd: dd, sharpe: sd > 0 ? (m * 252) / (sd * Math.sqrt(252)) : null };
  }, [p, s.start, s.end]);

  return (
    <div className="grid">
      <div className="c12 row">
        <SecurityPicker onPick={x => openStock(x.security_id)} />
        <span className="muted">Compare with:</span>
        <SecurityPicker placeholder="Add a stock to compare…" onPick={x => set({ compare: [...new Set([...s.compare, x.security_id])].slice(0, 9) })} />
        {s.compare.length > 0 && <button className="btn" onClick={() => set({ compare: [] })}>Clear comparison</button>}
        <span style={{ flex: 1 }} />
        <ProxyBadge />
      </div>
      {st.loading && !d ? <div className="c12"><Loading /></div> : st.error ? <div className="c12">{/unknown security/i.test(st.error) ? <div className="empty">No security with id {s.sid} in the warehouse. Search for a ticker, name or ISIN above.</div> : <ErrorBox error={st.error} />}</div> : d && (<>
        <div className="c12 title-line">
          <h2>{d.ticker}</h2>
          <span style={{ fontSize: 15 }}>{d.latest?.name}</span>
          {d.latest?.sector && <span className="tag"><span className="legend-dot" style={{ background: sectorColor(d.latest.sector, theme) }} />{d.latest.sector}</span>}
          <span className={`tag ${d.priceMap?.status === 'verified' ? 'ok' : 'warn'}`}>{d.priceMap?.status === 'verified' ? `Yahoo ${d.series?.symbol} · verified` : `Yahoo: ${d.priceMap?.status ?? 'unmapped'}`}</span>
          {p && <span className="muted">Latest close {fmt.px(p.c[p.c.length - 1])} on {p.d[p.d.length - 1]} · period TR <span className={cls(periodRet)}>{fmt.ret(periodRet)}</span> · vol {fmt.pct(vol == null ? null : vol * 100, 1)} · max DD <span className="down">{fmt.ret(mdd, 1)}</span> · Sharpe {sharpe == null ? '—' : sharpe.toFixed(2)} (rf 0%)</span>}
          {lastW && <span className="muted">IVV weight {fmt.pct(lastW.weight, 3)} on {lastW.date}{d.last_held !== lastW.date ? '' : ''}</span>}
          {s.compare.length === 0 && <button className="btn" onClick={() => set({ compare: [d.security.security_id] })}>Compare…</button>}
        </div>

        {cmp.data && (<>
          <Card className="c7" title="Comparison · total return" sub="Yahoo adjusted close, rebased 100 at first available day in period"
            tools={<span className="row">{cmp.data.series.slice(1).map((x: any) => <span key={x.security_id} className="chip">{x.ticker}<button onClick={() => set({ compare: s.compare.filter(c => c !== x.security_id) })}>×</button></span>)}</span>}>
            <Chart option={cmpOpt} height={340} />
          </Card>
          <Card className="c5" title="Comparison · IVV weight"><Chart option={cmpW} height={340} /></Card>
        </>)}

        <Card className="c12" title="Price" sub={p ? `${d.series.symbol} · ${d.series.exchange} · ${d.series.currency} · S = split, X = spin-off/unverified ratio, ◆ = dividend, ▲ = SEC filing (hover for details)` : ''}
          tools={p && <>
            <div className="seg"><button className={kind === 'candle' ? 'on' : ''} onClick={() => setKind('candle')}>Candles</button><button className={kind === 'line' ? 'on' : ''} onClick={() => setKind('line')}>Line</button></div>
            <div className="seg"><button className={!adj ? 'on' : ''} onClick={() => setAdj(false)}>Price</button><button className={adj ? 'on' : ''} onClick={() => setAdj(true)}>Adjusted</button></div>
          </>}
          note={d.notes.prices}>
          {p ? <Chart option={priceOpt} height={480} group="stock" /> : <div className="empty">No verified Yahoo Finance listing for this security{d.priceMap?.reason ? ` (${d.priceMap.reason})` : ''}. IVV-reported prices are shown in the weight history tooltip.</div>}
        </Card>

        <Card className="c12" title="Events & filings" sub={`SEC EDGAR filings${(d.headlines ?? []).length ? ' and news headlines' : ''} · ${s.start} → ${s.end}`} note={d.notes?.events}>
          <EventList rows={((d.events ?? []) as any[]).filter(e => (e.session ?? e.filed) >= s.start && (e.session ?? e.filed) <= s.end)} headlines={((d.headlines ?? []) as any[]).filter(h => (h.session_date ?? '') >= s.start && (h.session_date ?? '') <= s.end)} csvName={`${d.ticker}_events`} showTicker={false} />
        </Card>

        <Card className="c8" title="IVV weight history" sub={`held ${d.first_held ?? '—'} → ${d.last_held ?? '—'} · ${d.weights.length} sessions`} note={d.notes.weights}>
          {weightOpt ? <Chart option={weightOpt} height={300} /> : <div className="empty">Never held as an equity line.</div>}
        </Card>
        <Card className="c4" title="Company information">
          <table className="tbl"><tbody>
            {[
              ['Name', d.latest?.name], ['Sector', d.latest?.sector], ['Asset class', d.security.asset_class], ['ISIN', d.security.isin], ['CUSIP', d.security.cusip], ['SEDOL', d.security.sedol],
              ['Exchange (IVV)', d.latest?.exchange], ['Country', d.latest?.country], ['Currency', d.latest?.currency], ['Security key', d.security.security_key],
              ['Yahoo symbol', d.series?.symbol], ['Mapping', d.priceMap ? `${d.priceMap.status}${d.priceMap.match_method ? ` (${d.priceMap.match_method})` : ''}${d.priceMap.match_pct != null ? ` · ${fmt.num(d.priceMap.match_pct, 1)}% match` : ''}` : '—'],
              ['First / last in IVV', `${d.first_held ?? '—'} / ${d.last_held ?? '—'}`],
            ].map(([k, v]) => <tr key={k as string}><td className="muted">{k}</td><td style={{ whiteSpace: 'normal' }}>{v ?? <span className="dim">—</span>}</td></tr>)}
          </tbody></table>
        </Card>

        <Card className="c4" title="Historical tickers" sub="as reported by IVV">
          <DataTable rows={d.tickerHistory} search={false} maxHeight={260} cols={[{ key: 'ticker', label: 'Ticker' }, { key: 'first_seen', label: 'First seen' }, { key: 'last_seen', label: 'Last seen' }]} />
        </Card>
        <Card className="c4" title="Dividends & corporate actions" sub={`Yahoo Finance · ${s.start} → ${s.end}`}>
          <DataTable rows={(d.actions as any[]).filter((a: any) => a.ex_date >= s.start && a.ex_date <= s.end).reverse()} search={false} csvName={`${d.ticker}_actions`} maxHeight={260}
            cols={[{ key: 'ex_date', label: 'Ex-date' }, { key: 'action_type', label: 'Type', render: (r: any) => r.action_type === 'split' ? <span className={`tag ${r.split_class === 'split' ? 'ok' : 'warn'}`}>{r.split_class === 'split' ? 'split' : r.split_class === 'spinoff' ? 'spin-off adj.' : 'split (unverified)'}</span> : 'dividend' },
              { key: 'value', label: 'Value', num: true, render: (r: any) => r.action_type === 'dividend' ? `$${r.value.toFixed(4)}` : `${r.value}:1` }]} />
        </Card>
        <Card className="c4" title="Attribute history" sub="name / sector / exchange as reported over time">
          <DataTable rows={d.attributes} search={false} maxHeight={260} cols={[{ key: 'ticker', label: 'Ticker' }, { key: 'name', label: 'Name' }, { key: 'sector', label: 'Sector' }, { key: 'first_seen', label: 'From' }, { key: 'last_seen', label: 'To' }]} />
        </Card>

        <Card className="c12" title="Daily prices" sub="raw Yahoo rows for the selected period">
          {p ? <PriceTable p={p} start={s.start} end={s.end} ticker={d.ticker} /> : <div className="empty">—</div>}
        </Card>
      </>)}
    </div>
  );
}

function PriceTable({ p, start, end, ticker }: { p: any; start: string; end: string; ticker: string }) {
  const rows = useMemo(() => {
    const out = [];
    for (let i = p.d.length - 1; i >= 0; i--) if (p.d[i] >= start && p.d[i] <= end) out.push({ date: p.d[i], open: p.o[i], high: p.h[i], low: p.l[i], close: p.c[i], adj_close: p.a[i], volume: p.v[i], chg: i > 0 ? p.a[i] / p.a[i - 1] - 1 : null });
    return out;
  }, [p, start, end]);
  return <DataTable rows={rows} csvName={`${ticker}_prices_${start}_${end}`} maxHeight={360} search={false}
    cols={[{ key: 'date', label: 'Date' }, ...['open', 'high', 'low', 'close', 'adj_close'].map(k => ({ key: k, label: k === 'adj_close' ? 'Adj. close' : k[0].toUpperCase() + k.slice(1), num: true, render: (r: any) => fmt.px(r[k]) })),
      { key: 'chg', label: 'Daily TR', num: true, render: (r: any) => <span className={cls(r.chg)}>{fmt.ret(r.chg)}</span> }, { key: 'volume', label: 'Volume', num: true, render: (r: any) => fmt.num(r.volume) }]} />;
}
