import React, { useMemo, useState } from 'react';
import { useApi, useApp, q, fmt, cls, sectorColor, themeInk } from '../lib.tsx';
import { Card, Chart, DataTable, Kpi, Loading, ErrorBox, ProxyBadge } from '../components.tsx';
import { hbars } from '../charts.ts';
import { lines } from './Futures.tsx';

type Theme = 'dark' | 'light';
const SHORT: Record<string, string> = { futures: '1M futures', spx: 'S&P 500 (^GSPC)', index: 'IVV proxy (TR)' };
const pct = (x: number | null | undefined, d = 1) => (x == null || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const n2 = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : x.toFixed(d));

/** Diverging blue (+) / orange (−) with a neutral midpoint, for correlation and covariance cells. */
function divColor(v: number | null, lim: number, theme: Theme) {
  const t = themeInk(theme);
  if (v == null) return t.mid;
  const x = Math.max(-1, Math.min(1, v / lim)), k = Math.pow(Math.abs(x), 0.85);
  const h = (s: string) => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16));
  const a = h(t.mid), b = h(x >= 0 ? (theme === 'dark' ? '#338ced' : '#257de0') : (theme === 'dark' ? '#e76624' : '#f47230'));
  return `rgb(${a.map((c, i) => Math.round(c + (b[i] - c) * k)).join(',')})`;
}

function matrix(names: string[], m: (number | null)[][], theme: Theme, mode: 'corr' | 'cov') {
  const t = themeInk(theme);
  const short = (s: string) => s.replace('Information Technology', 'Info Tech').replace('Consumer Discretionary', 'Cons Disc').replace('Consumer Staples', 'Cons Staples').replace('Communication', 'Comm').replace('Real Estate', 'Real Est');
  const lim = mode === 'corr' ? 1 : Math.max(...m.flat().map(v => Math.abs(v ?? 0)));
  const data: any[] = [];
  m.forEach((row, i) => row.forEach((v, j) => data.push({ value: [j, i, v], itemStyle: { color: divColor(v, lim, theme), borderColor: t.surface, borderWidth: 2 } })));
  const f = (v: number | null) => v == null ? '—' : mode === 'corr' ? v.toFixed(2) : (v * 1e4).toFixed(0);
  return {
    tooltip: { formatter: (p: any) => `<b>${names[p.value[1]]}</b> × <b>${names[p.value[0]]}</b><br/>${mode === 'corr' ? 'Correlation' : 'Covariance (annualised, ×10⁴)'} <b>${f(p.value[2])}</b>` },
    grid: { left: 8, right: 8, top: 8, bottom: 8, containLabel: true },
    xAxis: { type: 'category', data: names.map(short), axisLabel: { rotate: 45, fontSize: 10, color: t.ink2 }, axisTick: { show: false }, axisLine: { show: false } },
    yAxis: { type: 'category', data: names.map(short), inverse: true, axisLabel: { fontSize: 10, color: t.ink2 }, axisTick: { show: false }, axisLine: { show: false } },
    series: [{ type: 'heatmap', data, label: { show: true, fontSize: 9, color: t.ink, formatter: (p: any) => f(p.value[2]) } }],
  };
}

function scatter(rows: any[], theme: Theme) {
  const t = themeInk(theme);
  const maxW = Math.max(...rows.map(r => r.weight ?? 0));
  const bySector = new Map<string, any[]>();
  for (const r of rows) { const s = r.sector ?? 'Unknown'; if (!bySector.has(s)) bySector.set(s, []); bySector.get(s)!.push(r); }
  return {
    tooltip: { formatter: (p: any) => { const r = p.data.r; return `<b>${r.ticker}</b> · ${r.name ?? ''}<br/>${r.sector}<br/>Beta <b>${n2(r.beta)}</b> · volatility <b>${pct(r.vol)}</b><br/>Correlation ${n2(r.corr)} · weight ${fmt.pct(r.weight)}<br/>Share of benchmark variance ${pct(r.riskShare, 2)}`; } },
    legend: { type: 'plain', top: 0, itemGap: 8, textStyle: { fontSize: 10 } },
    grid: { left: 56, right: 16, top: 64, bottom: 36 },
    xAxis: { type: 'value', name: 'Beta', nameLocation: 'middle', nameGap: 24, scale: true, splitLine: { lineStyle: { color: t.grid } } },
    yAxis: { type: 'value', name: 'Volatility', nameLocation: 'middle', nameGap: 38, axisLabel: { formatter: (v: number) => `${(v * 100).toFixed(0)}%` }, scale: true },
    series: [...bySector].map(([s, list]) => ({
      name: s, type: 'scatter', color: sectorColor(s, theme),
      data: list.map(r => ({ value: [r.beta, r.vol], r, symbolSize: 6 + 22 * Math.sqrt((r.weight ?? 0) / maxW) })),
      itemStyle: { borderColor: t.surface, borderWidth: 1, opacity: 0.9 },
      markLine: s === [...bySector.keys()][0] ? { silent: true, symbol: 'none', label: { show: false }, lineStyle: { color: t.axis, type: 'dashed' }, data: [{ xAxis: 1 }] } : undefined,
    })),
  };
}

function histogram(bins: { x: number; n: number }[], theme: Theme) {
  const t = themeInk(theme);
  return {
    tooltip: { formatter: (p: any) => `${p.name}% to ${(Number(p.name) + 0.5).toFixed(1)}%<br/><b>${p.value}</b> sessions` },
    grid: { left: 36, right: 8, top: 8, bottom: 28 },
    xAxis: { type: 'category', data: bins.map(b => b.x.toFixed(1)), axisLabel: { interval: 3, fontSize: 10 } },
    yAxis: { type: 'value' },
    series: [{ type: 'bar', barCategoryGap: '8%', data: bins.map(b => ({ value: b.n, itemStyle: { color: b.x < 0 ? t.down : t.up, borderRadius: [3, 3, 0, 0] } })) }],
  };
}

export function Risk() {
  const { s, theme, openStock, set } = useApp();
  const [bench, setBench] = useState<string | null>(null);
  const [win, setWin] = useState(63);
  const [mode, setMode] = useState<'corr' | 'cov'>('corr');
  const d = useApi<any>(q('risk', { start: s.start, end: s.end, bench: bench ?? undefined, window: win }));
  const data = d.data, st = data?.stats;
  const sr = data?.series;

  const vol = useMemo(() => sr && lines(sr.dates, [{ name: `Rolling ${data.window}d volatility`, data: sr.rollVol.map((x: number | null) => x == null ? null : x * 100), area: true }], theme, { unit: v => `${v.toFixed(1)}%`, axis: v => `${v.toFixed(0)}%` }), [sr, theme]);
  const dd = useMemo(() => sr && lines(sr.dates, [{ name: 'Drawdown', data: sr.drawdown.map((x: number | null) => x == null ? null : x * 100), area: true, color: themeInk(theme).down }], theme, { unit: v => `${v.toFixed(1)}%`, axis: v => `${v.toFixed(0)}%` }), [sr, theme]);
  const secs: any[] = data?.sectors ?? [];
  const betas = useMemo(() => data && hbars([...secs].sort((a, b) => b.beta - a.beta).map(x => ({ name: x.sector, value: x.beta, color: sectorColor(x.sector, theme), label: `correlation ${n2(x.corr)} · vol ${pct(x.vol)}` })), theme, { format: v => v.toFixed(2) }), [data, theme]);
  const share = useMemo(() => data && hbars([...secs].sort((a, b) => b.riskShare - a.riskShare).map(x => ({ name: x.sector, value: x.riskShare * 100, color: sectorColor(x.sector, theme), label: `weight ${fmt.pct(x.weight)}` })), theme, { format: v => `${v.toFixed(1)}%` }), [data, theme]);
  const hist = useMemo(() => data && histogram(data.hist, theme), [data, theme]);
  const mat = useMemo(() => data && matrix(data.matrix.sectors, mode === 'corr' ? data.matrix.corr : data.matrix.cov, theme, mode), [data, theme, mode]);
  const rb = useMemo(() => sr && lines(sr.dates, secs.slice(0, 8).map(x => ({ name: x.sector, data: x.rollBeta, color: sectorColor(x.sector, theme) })), theme, { unit: v => v.toFixed(2), axis: v => v.toFixed(1), wrapLegend: true }), [sr, theme]);
  const sc = useMemo(() => data && scatter(data.stocks, theme), [data, theme]);

  const cols = [
    { key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> },
    { key: 'name', label: 'Name' },
    { key: 'sector', label: 'Sector' },
    { key: 'weight', label: 'Weight', num: true, render: (r: any) => fmt.pct(r.weight) },
    { key: 'beta', label: 'Beta', num: true, render: (r: any) => n2(r.beta) },
    { key: 'corr', label: 'Corr', num: true, render: (r: any) => n2(r.corr) },
    { key: 'r2', label: 'R²', num: true, render: (r: any) => n2(r.r2) },
    { key: 'vol', label: 'Vol', num: true, render: (r: any) => pct(r.vol) },
    { key: 'idioVol', label: 'Idio vol', num: true, render: (r: any) => pct(r.idioVol) },
    { key: 'riskShare', label: 'Risk share', num: true, render: (r: any) => pct(r.riskShare, 2) },
  ];

  if (d.error) return <div className="grid"><div className="c12"><ErrorBox error={d.error} /></div></div>;
  if (!data) return <div className="grid"><div className="c12"><Loading /></div></div>;
  return (
    <div className="grid">
      <div className="c12 row">
        <span className="muted">Benchmark</span>
        <div className="seg">{data.benches.map((b: any) => <button key={b.key} title={b.label} className={data.bench.key === b.key ? 'on' : ''} onClick={() => setBench(b.key)}>{SHORT[b.key] ?? b.label}</button>)}</div>
        <span className="muted">Window</span>
        <div className="seg">{[21, 63, 126, 252].map(n => <button key={n} className={win === n ? 'on' : ''} onClick={() => setWin(n)}>{n}d</button>)}</div>
        <span style={{ flex: 1 }} />
        <ProxyBadge />
      </div>
      <div className="c12 kpis">
        <Kpi label="Volatility (annualised)" value={pct(st.vol)} delta={`daily ${pct(st.dailyVol, 2)} · ${data.n} sessions`} />
        <Kpi label="Variance (annualised)" value={n2(st.variance, 4)} delta={`σ² of ${data.bench.label}`} />
        <Kpi label="1-day VaR 95% · CVaR" value={pct(st.var95, 2)} cls="down" delta={`historical · expected shortfall ${pct(st.cvar95, 2)}`} />
        <Kpi label="Max drawdown" value={pct(st.maxDrawdown)} cls={cls(st.maxDrawdown)} delta={`worst day ${pct(st.worstDay, 2)} · best ${pct(st.bestDay, 2)}`} />
        <Kpi label="Skew · excess kurtosis" value={`${n2(st.skew)} · ${n2(st.excessKurtosis)}`} delta="fat tails when kurtosis > 0" />
        <Kpi label="Top risk sector" value={[...secs].sort((a, b) => b.riskShare - a.riskShare)[0]?.sector ?? '—'} delta={(() => { const x = [...secs].sort((a, b) => b.riskShare - a.riskShare)[0]; return x ? `${pct(x.riskShare)} of variance on ${fmt.pct(x.weight)} weight` : ''; })()} />
      </div>

      <Card className="c4" title={`Rolling volatility · ${data.bench.label}`} sub="annualised"><Chart option={vol} height={240} group="risk" /></Card>
      <Card className="c4" title="Drawdown" sub="from running peak"><Chart option={dd} height={240} group="risk" /></Card>
      <Card className="c4" title="Daily return distribution" sub="0.5% bins, clipped at ±6%"><Chart option={hist} height={240} /></Card>

      <Card className="c4" title="Sector beta" sub={`to ${data.bench.label} · click to filter other pages`}><Chart option={betas} height={320} onClick={p => set({ sector: p.name })} /></Card>
      <Card className="c4" title="Contribution to variance" sub="sector weight × covariance ÷ benchmark variance"><Chart option={share} height={320} onClick={p => set({ sector: p.name })} /></Card>
      <Card className="c4" title={mode === 'corr' ? 'Sector correlation matrix' : 'Sector covariance matrix'} sub={mode === 'corr' ? 'daily returns over the period' : 'annualised, ×10⁴'}
        tools={<div className="seg"><button className={mode === 'corr' ? 'on' : ''} onClick={() => setMode('corr')}>Corr</button><button className={mode === 'cov' ? 'on' : ''} onClick={() => setMode('cov')}>Cov</button></div>}>
        <Chart option={mat} height={320} />
      </Card>

      <Card className="c6" title={`Rolling sector beta (${data.window}d)`} sub={`8 largest sectors · to ${data.bench.label}`}><Chart option={rb} height={340} group="risk" /></Card>
      <Card className="c6" title="Beta vs volatility" sub={`${data.stocks.length} largest constituents · size = IVV weight · click a dot to open the stock`}>
        <Chart option={sc} height={340} onClick={p => p.data?.r && openStock(p.data.r.security_id)} />
      </Card>

      <Card className="c12" title="Constituent risk" sub={`${data.stocks.length} largest of ${data.stocksCount} priced constituents · beta, correlation and idiosyncratic vol vs ${data.bench.label}`} note={<>{data.bench.note} <b>Why some 2026 correlations are low:</b> over 2026 several mega caps (e.g. AAPL) moved much less with the market than in 2019–2021, and energy and staples moved against it. The figures come from daily Yahoo adjusted closes and were checked against SQL on the raw prices, so they reflect the data, not a calculation error. Compare periods with the date bar.</>}>
        <DataTable rows={data.stocks} cols={cols as any} csvName={`risk_${data.bench.key}_${data.start}_${data.end}`} onRow={(r: any) => openStock(r.security_id)} maxHeight={460} />
      </Card>
    </div>
  );
}
