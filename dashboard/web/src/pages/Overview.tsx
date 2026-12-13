import React, { useMemo, useState } from 'react';
import { useApi, useApp, q, fmt, cls, sectorColor, seriesColor } from '../lib.tsx';
import { Card, Chart, DataTable, Kpi, Loading, ErrorBox, ProxyBadge, WeightBar } from '../components.tsx';
import { treemap, stackedArea, perfLines, hbars, Holding } from '../charts.ts';

export function Overview() {
  const { s, set, theme, meta, openStock } = useApp();
  const ov = useApi<any>(q('overview', { start: s.start, end: s.end, sector: s.sector ?? undefined }));
  const idx = useApi<any>(q('index', { start: meta.first, end: meta.last }));
  const conc = useApi<any[]>(q('concentration', { start: s.start, end: s.end }));
  const top = useApi<any>(q('weights/top', { start: s.start, end: s.end, n: 8, sector: s.sector ?? undefined }));
  const [colorBy, setColorBy] = useState<'return' | 'sector'>('return');

  const rows: Holding[] = ov.data?.constituents ?? [];
  const filtered = useMemo(() => rows.filter(r => !s.sector || r.sector === s.sector), [rows, s.sector]);
  const withRet = filtered.filter(r => r.ret != null).sort((a, b) => b.ret! - a.ret!);

  const idxOpt = useMemo(() => idx.data && perfLines(idx.data.series.map((x: any) => x.date), [{ name: 'IVV-proxy S&P 500 TR (reconstructed)', data: idx.data.series.map((x: any) => x.level) }], theme, { zoom: true, area: true, markArea: [s.start, s.end], log: false }), [idx.data, theme, s.start, s.end]);
  const tmOpt = useMemo(() => ov.data && treemap(rows, theme, { colorBy, sector: s.sector, retLim: Math.max(0.05, Math.min(0.5, quantileAbs(rows.map(r => r.ret), 0.9))) }), [rows, theme, colorBy, s.sector]);
  const secOpt = useMemo(() => ov.data && hbars(ov.data.sectors.filter((x: any) => x.weight > 0).sort((a: any, b: any) => b.weight - a.weight).map((x: any) => ({ name: x.sector, value: x.weight, id: x.sector, color: s.sector && s.sector !== x.sector ? (theme === 'dark' ? '#2d333c' : '#dde1e6') : sectorColor(x.sector, theme), label: `start ${fmt.pct(x.weightStart)} · Δ ${fmt.pp(x.weight - x.weightStart)}` })), theme, { format: v => fmt.pct(v) }), [ov.data, theme, s.sector]);
  const bestOpt = useMemo(() => hbars(withRet.slice(0, 12).map(r => ({ name: r.ticker, value: (r.ret ?? 0) * 100, id: r.security_id, label: r.name ?? '' })), theme, { format: v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`, diverging: true }), [withRet, theme]);
  const worstOpt = useMemo(() => hbars(withRet.slice(-12).reverse().map(r => ({ name: r.ticker, value: (r.ret ?? 0) * 100, id: r.security_id, label: r.name ?? '' })), theme, { format: v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`, diverging: true }), [withRet, theme]);
  const topOpt = useMemo(() => top.data && stackedArea(top.data.dates, [...top.data.series.map((x: any) => ({ name: x.ticker, data: x.data, id: String(x.security_id) })), { name: s.sector ? `Other ${s.sector}` : 'Other constituents', data: top.data.others, color: theme === 'dark' ? '#3a414b' : '#cfd4da', hidden: true }], theme, { zoom: false }), [top.data, theme, s.sector]);
  const concOpt = useMemo(() => conc.data && {
    tooltip: { trigger: 'axis' }, legend: { top: 0 }, grid: { left: 44, right: 12, top: 30, bottom: 24 },
    xAxis: { type: 'category', data: conc.data.map(x => x.date), boundaryGap: false },
    yAxis: { type: 'value', scale: true, axisLabel: { formatter: (v: number) => `${v}%` } },
    dataZoom: [{ type: 'inside' }],
    series: [['Top 10', 'top10'], ['Top 5', 'top5']].map(([n, k], i) => ({ name: n, type: 'line', showSymbol: false, data: conc.data!.map(x => x[k]), color: seriesColor(i, theme), lineStyle: { width: 2 } })),
  }, [conc.data, theme]);

  // Synchronised timeline: zooming the index chart redefines the global period.
  const onZoom = (_p: any, chart: any) => {
    const o = chart.getOption(); const z = o.dataZoom?.[0]; const dates = o.xAxis[0].data as string[];
    if (!z || !dates) return;
    const a = dates[Math.max(0, Math.round((z.start / 100) * (dates.length - 1)))], b = dates[Math.min(dates.length - 1, Math.round((z.end / 100) * (dates.length - 1)))];
    clearTimeout((window as any).__zt); (window as any).__zt = setTimeout(() => set({ start: a, end: b }), 400);
  };
  // Full history stays loaded (the slider sets the period), but levels are rebased to 100 at the period start.
  const idxWithZoom = useMemo(() => {
    if (!idxOpt || !idx.data) return null;
    const n = idx.data.series.length - 1, ds = idx.data.series.map((x: any) => x.date) as string[];
    const i0 = Math.max(0, ds.findIndex(d => d >= s.start)), i1 = Math.max(0, ds.findLastIndex(d => d <= s.end));
    const base = idx.data.series[i0].level / 100;
    const o: any = idxOpt;
    return { ...o, series: [{ ...o.series[0], name: 'IVV-proxy S&P 500 TR (reconstructed)', data: idx.data.series.map((x: any) => x.level / base) }], dataZoom: [{ type: 'inside', start: (i0 / n) * 100, end: (i1 / n) * 100 }, { type: 'slider', start: (i0 / n) * 100, end: (i1 / n) * 100 }] };
  }, [idxOpt, idx.data, s.start, s.end]);

  if (ov.error) return <ErrorBox error={ov.error} />;
  const k = ov.data?.kpi;
  const sec = k?.scope === 'sector';
  const largest = filtered.slice().sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))[0];
  const maxW = Math.max(...filtered.map(r => r.weight ?? 0), 0.01);
  return (
    <div className="grid">
      <div className="c12 row" style={{ justifyContent: 'space-between' }}>
        <span className="muted">Period <b>{ov.data?.start ?? s.start}</b> → <b>{ov.data?.end ?? s.end}</b> · composition as of {ov.data?.end ?? '…'}</span>
        <ProxyBadge />
      </div>
      <div className="c12 kpis">
        <Kpi label={sec ? `${s.sector} return (proxy TR)` : 'Period return (proxy TR)'} value={k ? fmt.ret(k.periodReturn) : '…'} cls={cls(k?.periodReturn)} delta={k && `min. price coverage ${fmt.pct(k.minCoverage * 100, 1)} of equity weight`} />
        <Kpi label="Volatility · max drawdown" value={k ? fmt.pct(k.volatility == null ? null : k.volatility * 100, 1) : '…'} delta={k && `annualised · max DD ${fmt.ret(k.maxDrawdown, 1)} · Sharpe ${k.sharpe == null ? '—' : k.sharpe.toFixed(2)} (rf 0%)`} />
        <Kpi label={sec ? 'Companies in sector' : 'Constituents'} value={k ? fmt.num(k.constituents) : '…'} delta={k && (sec ? `${fmt.pct(k.sectorWeight)} of fund (${fmt.pp(k.sectorWeight - k.sectorWeightStart)})` : `${fmt.num(k.constituentsStart)} at period start`)} />
        <Kpi label={sec ? 'Top-10 share of sector' : 'Top-10 weight'} value={k ? fmt.pct(k.top10) : '…'} delta={k && `${fmt.pp(k.top10 - k.top10Start)} over period`} />
        <Kpi label="Effective N (1/HHI)" value={k ? fmt.num(k.effectiveN, 1) : '…'} delta={k && `HHI ${fmt.num(k.hhi * 10000, 0)} bp²${sec ? ' within sector' : ''}`} />
        <Kpi label={sec ? 'Largest in sector' : 'Largest constituent'} value={largest ? largest.ticker : '…'} delta={largest && `${fmt.pct(largest.weight, 2)} of fund · ${largest.name}`} />
      </div>

      <Card className="c12" title="Index performance" sub={`rebased to 100 at ${ov.data?.start ?? s.start} · zoom or drag the slider to set the period for every chart`}
        note={meta.notes.index}>
        {idx.loading && !idx.data ? <Loading /> : idx.error ? <ErrorBox error={idx.error} /> : <Chart option={idxWithZoom} height={260} onEvents={{ datazoom: onZoom }} />}
      </Card>

      <Card className="c8" title="Market heatmap" sub={`area = IVV weight · ${colorBy === 'return' ? 'colour = period return' : 'colour = sector'} · click a sector to filter, a company to open it`}
        tools={<div className="seg"><button className={colorBy === 'return' ? 'on' : ''} onClick={() => setColorBy('return')}>Return</button><button className={colorBy === 'sector' ? 'on' : ''} onClick={() => setColorBy('sector')}>Sector</button></div>}>
        {!tmOpt ? <Loading /> : <Chart option={tmOpt} height={460} onClick={p => { const d = p.data; if (d?.sid != null) openStock(d.sid); else if (d?.id?.startsWith('sector:')) set({ sector: s.sector === d.name ? null : d.name }); }} />}
      </Card>
      <Card className="c4" title="Sector allocation" sub="click to filter">
        {!secOpt ? <Loading /> : <Chart option={secOpt} height={460} onClick={p => set({ sector: s.sector === p.name ? null : p.name })} />}
      </Card>

      <Card className="c6" title="Best performers" sub={`period total return${s.sector ? ` · ${s.sector}` : ''}`}>
        <Chart option={bestOpt} height={300} onClick={p => openStock(p.data.id)} />
      </Card>
      <Card className="c6" title="Worst performers" sub={`period total return${s.sector ? ` · ${s.sector}` : ''}`}>
        <Chart option={worstOpt} height={300} onClick={p => openStock(p.data.id)} />
      </Card>

      <Card className="c7" title="Largest constituents · weight evolution" sub={`top 8 at ${s.end}${s.sector ? ` in ${s.sector}` : ''}`}>
        {!topOpt ? <Loading /> : <Chart option={topOpt} height={340} onClick={p => p.seriesId && /^\d+$/.test(p.seriesId) && openStock(Number(p.seriesId))} />}
      </Card>
      <Card className="c5" title="Concentration" sub="share of fund in largest holdings">
        {!concOpt ? <Loading /> : <Chart option={concOpt} height={340} />}
      </Card>

      <Card className="c12" title="Constituents" sub={`as of ${ov.data?.end ?? ''}${s.sector ? ` · ${s.sector}` : ''} · click a row to open the stock`}>
        {!ov.data ? <Loading /> : (
          <DataTable rows={filtered} csvName={`constituents_${ov.data.end}`} initialSort={['weight', 'desc']} onRow={r => openStock(r.security_id)} maxHeight={520}
            cols={[
              { key: 'ticker', label: 'Ticker', render: r => <b>{r.ticker}</b> },
              { key: 'name', label: 'Name' },
              { key: 'sector', label: 'Sector', render: r => <span><span className="legend-dot" style={{ background: sectorColor(r.sector ?? '', theme) }} />{r.sector}</span> },
              { key: 'weight', label: 'IVV weight', num: true, csvLabel: 'ivv_weight_pct', render: r => <WeightBar w={r.weight} max={maxW} /> },
              { key: 'weight_published', label: 'Published', num: true, render: (r: any) => r.weight_published == null ? <span className="dim">—</span> : fmt.pct(r.weight_published) },
              { key: 'ret', label: 'Period TR', num: true, csv: r => (r.ret == null ? null : +(r.ret * 100).toFixed(4)), csvLabel: 'period_tr_pct', render: r => <span className={cls(r.ret)}>{fmt.ret(r.ret)}</span> },
              { key: 'price', label: 'IVV price', num: true, render: (r: any) => fmt.px(r.price) },
              { key: 'market_value', label: 'IVV position $', num: true, render: (r: any) => fmt.big(r.market_value) },
            ]} />
        )}
      </Card>
    </div>
  );
}

function quantileAbs(xs: (number | null | undefined)[], q: number) {
  const a = xs.filter((x): x is number => x != null && Number.isFinite(x)).map(Math.abs).sort((x, y) => x - y);
  return a.length ? a[Math.floor(q * (a.length - 1))] : 0.1;
}
