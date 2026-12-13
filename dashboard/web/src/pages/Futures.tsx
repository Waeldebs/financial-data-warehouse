import React, { useMemo, useState } from 'react';
import { useApi, useApp, q, fmt, cls, seriesColor, themeInk } from '../lib.tsx';
import { Card, Chart, DataTable, Kpi, Loading, ErrorBox } from '../components.tsx';

type Theme = 'dark' | 'light';
const bp = (x: number | null | undefined, d = 1) => (x == null || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${(x * 1e4).toFixed(d)} bp`);
const pct = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);

/** Shared line chart on one y-axis (same unit for every series). */
export function lines(dates: string[], series: { name: string; data: (number | null)[]; color?: string; dots?: boolean; dashed?: boolean; area?: boolean }[], theme: Theme, opts: { unit: (v: number) => string; axis?: (v: number) => string; zoom?: boolean; zero?: boolean; marks?: string[]; scale?: boolean; group?: string; wrapLegend?: boolean }) {
  const t = themeInk(theme);
  return {
    tooltip: { trigger: 'axis', confine: true, formatter: (ps: any[]) => `<b>${ps[0]?.axisValue}</b><br/>` + ps.map(p => `${p.marker}${p.seriesName} <b style="float:right;margin-left:16px">${p.value == null ? '—' : opts.unit(p.value)}</b>`).join('<br/>') },
    legend: series.length > 1 ? { type: 'plain', top: 0, itemGap: 8, textStyle: { fontSize: 11 } } : undefined,
    grid: { left: 58, right: 16, top: series.length > 1 ? (opts.wrapLegend || series.length > 2 ? 52 : 34) : 14, bottom: opts.zoom ? 56 : 28 },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: { type: 'value', scale: opts.scale ?? true, axisLabel: { formatter: opts.axis ?? opts.unit } },
    dataZoom: opts.zoom ? [{ type: 'inside' }, { type: 'slider' }] : [{ type: 'inside' }],
    series: series.map((s, i) => ({
      name: s.name, type: s.dots ? 'scatter' : 'line', data: s.data, showSymbol: false, symbolSize: s.dots ? 3 : undefined, sampling: s.dots ? undefined : 'lttb',
      lineStyle: { width: 2, type: s.dashed ? 'dashed' : 'solid' }, color: s.color ?? seriesColor(i, theme), areaStyle: s.area ? { opacity: 0.12 } : undefined,
      markLine: i === 0 && (opts.zero || opts.marks?.length) ? {
        silent: true, symbol: 'none', label: { show: false },
        data: [...(opts.zero ? [{ yAxis: 0, lineStyle: { color: t.axis, type: 'solid' } }] : []), ...(opts.marks ?? []).map(d => ({ xAxis: d, lineStyle: { color: t.axis, type: 'dotted', width: 1 } }))],
      } : undefined,
    })),
  };
}

export function Futures() {
  const { s, theme, meta } = useApp();
  const [win, setWin] = useState(63);
  const d = useApi<any>(q('futures', { start: s.start, end: s.end, window: win }));
  const data = d.data, k = data?.kpi;
  const ser: any[] = data?.series ?? [];
  const dates = useMemo(() => ser.map(x => x.date), [ser]);
  // Roll dates: first session on a new front contract
  const marks = useMemo(() => ser.filter((x, i) => i > 0 && x.contract && ser[i - 1].contract && x.contract !== ser[i - 1].contract).map(x => x.date), [ser]);

  const price = useMemo(() => data && lines(dates, [
    { name: 'S&P 500 1M futures', data: ser.map(x => x.price) },
    { name: 'S&P 500 spot (^GSPC)', data: ser.map(x => x.spx) },
    { name: 'IVV proxy index, total return (rebased)', data: ser.map(x => x.indexProxy), dashed: true },
  ], theme, { unit: v => fmt.px(v), axis: v => v.toFixed(0), zoom: true, marks }), [data, theme, marks]);

  const basis = useMemo(() => data && lines(dates, [
    { name: '1M futures premium to spot', data: ser.map(x => x.premium1m == null ? null : x.premium1m * 1e4) },
    { name: 'T-bill model fair premium (r − q, 30 days)', data: ser.map(x => x.fairPremium == null ? null : x.fairPremium * 1e4), dashed: true },
    { name: 'Front contract basis', data: ser.map(x => x.basisPts == null || !x.spx ? null : (x.basisPts / x.spx) * 1e4), dots: true },
  ], theme, { unit: v => `${v.toFixed(1)} bp`, axis: v => `${v.toFixed(0)}`, zero: true, marks }), [data, theme, marks]);

  const carry = useMemo(() => data && lines(dates, [
    { name: 'Rate r (13w T-bill)', data: ser.map(x => x.rate == null ? null : x.rate * 100) },
    { name: 'Dividend yield q', data: ser.map(x => x.q == null ? null : x.q * 100) },
    { name: 'Model carry r − q', data: ser.map(x => x.carry == null ? null : x.carry * 100) },
    { name: 'Market carry (60-session mean, drives 1M price)', data: ser.map(x => x.marketCarry == null ? null : x.marketCarry * 100) },
    { name: 'Implied carry ln(F/S)/τ', data: ser.map(x => x.impliedCarry == null ? null : x.impliedCarry * 100), dots: true },
  ], theme, { unit: v => `${v.toFixed(2)}%`, axis: v => `${v.toFixed(1)}%`, zero: true }), [data, theme]);

  const rich = useMemo(() => data && lines(dates, [
    { name: '1M futures minus model fair value', data: ser.map(x => x.richCheap == null ? null : x.richCheap * 1e4), area: true },
  ], theme, { unit: v => `${v.toFixed(1)} bp of spot`, axis: v => `${v.toFixed(0)}`, zero: true, marks }), [data, theme, marks]);

  const roll = data?.rolling;
  const rvol = useMemo(() => roll && lines(roll.dates, [
    { name: '1M futures', data: roll.volFutures.map((x: number | null) => x == null ? null : x * 100) },
    { name: 'IVV proxy index', data: roll.volIndex.map((x: number | null) => x == null ? null : x * 100), dashed: true },
  ], theme, { unit: v => `${v.toFixed(1)}%`, axis: v => `${v.toFixed(0)}%` }), [roll, theme]);
  const rcorr = useMemo(() => roll && lines(roll.dates, [
    { name: 'Correlation', data: roll.corr },
    { name: 'Beta of index to futures', data: roll.beta },
  ], theme, { unit: v => v.toFixed(3), axis: v => v.toFixed(3) }), [roll, theme]);

  const cols = [
    { key: 'date', label: 'Date' },
    { key: 'contract', label: 'Front' },
    { key: 'tau', label: 'Days to expiry', num: true },
    { key: 'price', label: '1M futures', num: true, render: (r: any) => fmt.px(r.price) },
    { key: 'spx', label: 'S&P 500', num: true, render: (r: any) => fmt.px(r.spx) },
    { key: 'front', label: 'Front close', num: true, render: (r: any) => fmt.px(r.front) },
    { key: 'premium1m', label: 'Premium', num: true, render: (r: any) => bp(r.premium1m) },
    { key: 'fair', label: 'Model fair value', num: true, render: (r: any) => fmt.px(r.fair) },
    { key: 'richCheap', label: 'vs model', num: true, render: (r: any) => <span className={cls(r.richCheap)}>{bp(r.richCheap)}</span> },
    { key: 'marketCarry', label: 'Market carry', num: true, render: (r: any) => pct(r.marketCarry) },
    { key: 'carry', label: 'Model r−q', num: true, render: (r: any) => pct(r.carry) },
    { key: 'method', label: 'Method' },
  ];

  if (d.error) return <div className="grid"><div className="c12"><ErrorBox error={d.error} /></div></div>;
  if (!data) return <div className="grid"><div className="c12"><Loading /></div></div>;
  return (
    <div className="grid">
      <div className="c12 row">
        <span className="muted">Period <b>{data.start}</b> → <b>{data.end}</b> · rolling window</span>
        <div className="seg">{[21, 63, 126, 252].map(n => <button key={n} className={win === n ? 'on' : ''} onClick={() => setWin(n)}>{n}d</button>)}</div>
        <span style={{ flex: 1 }} />
        <span className="proxy" title={data.note}>Synthetic constant 1-month maturity · not a traded contract</span>
      </div>
      <div className="c12 kpis">
        <Kpi label={`1M futures · ${k.date}`} value={fmt.px(k.price)} delta={`front ${k.front} ${fmt.px(k.frontPrice)} · ${k.tau}d to expiry`} />
        <Kpi label="Premium to spot" value={bp(k.premium)} delta={`S&P 500 ${fmt.px(k.spx)} · priced at market carry ${pct(k.marketCarry ?? k.carry)} p.a.`} />
        <Kpi label="Market carry" value={pct(k.marketCarry ?? k.carry)} delta={`model r − q ${pct(k.carry)} (r ${pct(k.rate)}, q ${pct(k.divYield)}) · implied median ${pct(k.impliedCarryMedian)}`} />
        <Kpi label="Period return" value={fmt.ret(k.retFutures)} cls={cls(k.retFutures)} delta={`S&P 500 price ${fmt.ret(k.retSpx)} · IVV proxy TR ${fmt.ret(k.retIndexTR)}`} />
        <Kpi label="Volatility · variance" value={pct(k.volFutures, 1)} delta={`annualised · variance ${k.varianceFutures?.toFixed(4)} · index ${pct(k.volIndex, 1)}`} />
        <Kpi label="Correlation to index" value={k.corrIndex?.toFixed(4) ?? '—'} delta={`beta ${k.betaIndex?.toFixed(3)} · tracking error ${pct(k.trackingError)} · ${k.n} sessions`} />
      </div>

      <Card className="c12" title="Price" sub="index points · dotted lines = contract rolls · the IVV proxy index is rebased to the futures price at the period start" note={<>{data.note} IVV proxy index: {data.indexNote}</>}>
        <Chart option={price} height={380} group="fut" />
      </Card>
      <Card className="c6" title="Basis and premium" sub="basis points of spot · the 1M premium follows the market carry over 30 days">
        <Chart option={basis} height={300} group="fut" />
      </Card>
      <Card className="c6" title="Carry inputs" sub="annual rates · implied carry is noisy because futures and spot closes are not synchronous">
        <Chart option={carry} height={300} group="fut" />
      </Card>
      <Card className="c4" title="Market vs T-bill model" sub="1M futures minus T-bill model fair value, bp of spot · positive = market carry above r − q">
        <Chart option={rich} height={260} group="fut" />
      </Card>
      <Card className="c4" title={`Rolling volatility (${data.window}d)`} sub="annualised">
        <Chart option={rvol} height={260} />
      </Card>
      <Card className="c4" title={`Index vs futures (${data.window}d)`} sub="rolling correlation and beta of the IVV proxy index to the futures">
        <Chart option={rcorr} height={260} />
      </Card>
      <Card className="c12" title="Daily futures series" sub={`${ser.length} sessions · front contracts ${data.rolls.map((r: any) => r.contract).join(', ')}`}>
        <DataTable rows={[...ser].reverse()} cols={cols as any} csvName="sp500_futures_1m" maxHeight={420} />
      </Card>
    </div>
  );
}
