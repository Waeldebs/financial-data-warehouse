import React, { useMemo, useState } from 'react';
import { useApi, useApp, q, fmt, cls, sectorColor, shiftYears, themeInk, seriesColor } from '../lib.tsx';
import { Card, Chart, DataTable, Loading, ErrorBox, ProxyBadge, WeightBar } from '../components.tsx';
import { treemap, stackedArea } from '../charts.ts';

export function Composition() {
  const { s, set, theme, meta, openStock } = useApp();
  const dateB = s.dateB ?? meta.dates.find(d => d >= shiftYears(s.date, -1)) ?? meta.first;
  const comp = useApi<any>(q('composition', { date: s.date }));
  const cmp = useApi<any>(q('composition/compare', { a: dateB, b: s.date }));
  const chg = useApi<any>(q('composition/changes', { start: s.start, end: s.end }));
  const top = useApi<any>(q('weights/top', { start: s.start, end: s.end, n: 8, sector: s.sector ?? undefined }));
  const [assetFilter, setAssetFilter] = useState<'Equity' | 'all'>('Equity');
  const [cmpFilter, setCmpFilter] = useState<'all' | 'added' | 'removed' | 'held'>('all');

  const rows = useMemo(() => (comp.data?.rows ?? []).filter((r: any) => (assetFilter === 'all' || r.asset_class === 'Equity') && (!s.sector || r.sector === s.sector)), [comp.data, assetFilter, s.sector]);
  const tm = useMemo(() => comp.data && treemap(comp.data.rows.filter((r: any) => r.asset_class === 'Equity'), theme, { colorBy: 'sector', sector: s.sector }), [comp.data, theme, s.sector]);
  const area = useMemo(() => top.data && stackedArea(top.data.dates, [...top.data.series.map((x: any) => ({ name: x.ticker, data: x.data, id: String(x.security_id) })), { name: 'Other', data: top.data.others, color: theme === 'dark' ? '#3a414b' : '#cfd4da', hidden: true }], theme, { zoom: true }), [top.data, theme]);
  const t = themeInk(theme);
  const chgOpt = useMemo(() => {
    if (!chg.data) return null;
    const ev = chg.data.events as any[];
    // monthly buckets, identifier changes excluded from counts
    const m = new Map<string, { a: number; r: number }>();
    for (const e of ev) {
      const k = e.date.slice(0, 7);
      const x = m.get(k) ?? { a: 0, r: 0 };
      x.a += e.added.length; x.r += e.removed.length; m.set(k, x);
    }
    const months: string[] = []; for (let d = s.start.slice(0, 7); d <= s.end.slice(0, 7);) { months.push(d); const [y, mo] = d.split('-').map(Number); d = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; }
    return {
      tooltip: { trigger: 'axis' }, legend: { top: 0 }, grid: { left: 36, right: 12, top: 30, bottom: 24 },
      xAxis: { type: 'category', data: months }, yAxis: { type: 'value', minInterval: 1 },
      series: [
        { name: 'Entered', type: 'bar', stack: 'c', data: months.map(k => m.get(k)?.a ?? 0), color: t.up, barMaxWidth: 14, itemStyle: { borderRadius: [3, 3, 0, 0] } },
        { name: 'Left', type: 'bar', stack: 'c', data: months.map(k => -(m.get(k)?.r ?? 0)), color: t.down, barMaxWidth: 14, itemStyle: { borderRadius: [0, 0, 3, 3] } },
      ],
    };
  }, [chg.data, theme, s.start, s.end]);
  const secCmp = useMemo(() => cmp.data && {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v: number) => `${v.toFixed(2)}%` }, legend: { top: 0 }, grid: { left: 8, right: 44, top: 30, bottom: 8, containLabel: true },
    xAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${v}%` } },
    yAxis: { type: 'category', inverse: true, data: cmp.data.sectors.filter((x: any) => x.weight_a > 0 || x.weight_b > 0).sort((a: any, b: any) => b.weight_b - a.weight_b).map((x: any) => x.sector) },
    series: [['a', cmp.data.a, seriesColor(1, theme)], ['b', cmp.data.b, seriesColor(0, theme)]].map(([k, n, c]) => ({
      name: n, type: 'bar', barGap: '10%', barMaxWidth: 10, color: c, itemStyle: { borderRadius: [0, 3, 3, 0] },
      label: { show: true, position: 'right', fontSize: 10, color: t.ink2, formatter: (p: any) => `${p.value.toFixed(1)}%` },
      data: cmp.data.sectors.filter((x: any) => x.weight_a > 0 || x.weight_b > 0).sort((a: any, b: any) => b.weight_b - a.weight_b).map((x: any) => x[`weight_${k}`]),
    })),
  }, [cmp.data, theme]);

  const cmpRows = useMemo(() => (cmp.data?.rows ?? []).filter((r: any) => (cmpFilter === 'all' || r.status === cmpFilter) && (!s.sector || r.sector === s.sector)), [cmp.data, cmpFilter, s.sector]);
  const maxW = Math.max(...rows.map((r: any) => r.weight ?? 0), 0.01);
  const events = (chg.data?.events ?? []).slice().reverse();

  return (
    <div className="grid">
      <div className="c12 row">
        <label className="ctl">Portfolio date <input type="date" min={meta.first} max={meta.last} value={s.date} onChange={e => e.target.value && set({ date: e.target.value })} /></label>
        <span className="muted">→ nearest IVV session on or before: <b>{comp.data?.date ?? '…'}</b></span>
        <button className="btn" onClick={() => set({ date: s.end })}>Use period end</button>
        <span style={{ flex: 1 }} />
        <ProxyBadge />
      </div>

      <Card className="c7" title="Portfolio on date" sub={`${comp.data?.date ?? ''} · area = weight · click a sector to filter, a company to open it`}>
        {comp.loading && !comp.data ? <Loading /> : comp.error ? <ErrorBox error={comp.error} /> : <Chart option={tm} height={460} onClick={p => { const d = p.data; if (d?.sid != null) openStock(d.sid); else if (d?.id?.startsWith('sector:')) set({ sector: s.sector === d.name ? null : d.name }); }} />}
      </Card>
      <Card className="c5" title="Holdings" sub={comp.data?.date}>
        {!comp.data ? <Loading /> : (
          <DataTable rows={rows} csvName={`ivv_holdings_${comp.data.date}`} initialSort={['weight', 'desc']} onRow={(r: any) => openStock(r.security_id)} maxHeight={410}
            extra={<div className="seg"><button className={assetFilter === 'Equity' ? 'on' : ''} onClick={() => setAssetFilter('Equity')}>Equities</button><button className={assetFilter === 'all' ? 'on' : ''} onClick={() => setAssetFilter('all')}>All lines</button></div>}
            cols={[
              { key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> },
              { key: 'name', label: 'Name', render: (r: any) => <span title={r.name}>{(r.name ?? '').slice(0, 18)}</span> },
              { key: 'sector', label: 'Sector', render: (r: any) => <span><span className="legend-dot" style={{ background: sectorColor(r.sector ?? '', theme) }} />{r.sector}</span> },
              { key: 'weight', label: 'Weight', num: true, render: (r: any) => <WeightBar w={r.weight} max={maxW} /> },
              { key: 'weight_published', label: 'Published', num: true, render: (r: any) => r.weight_published == null ? <span className="dim">—</span> : fmt.pct(r.weight_published) },
              { key: 'units', label: 'Shares', num: true, render: (r: any) => fmt.num(r.units) },
              { key: 'price', label: 'Price', num: true, render: (r: any) => fmt.px(r.price) },
              { key: 'market_value', label: 'IVV position $', num: true, render: (r: any) => fmt.big(r.market_value) },
              { key: 'asset_class', label: 'Class' },
            ]} />
        )}
      </Card>

      <div className="c12 row" style={{ marginTop: 4 }}>
        <h3 style={{ margin: 0, fontSize: 14 }}>Compare two dates</h3>
        <label className="ctl">From <input type="date" min={meta.first} max={meta.last} value={dateB} onChange={e => e.target.value && set({ dateB: e.target.value })} /></label>
        <label className="ctl">To <input type="date" min={meta.first} max={meta.last} value={s.date} onChange={e => e.target.value && set({ date: e.target.value })} /></label>
        {cmp.data && <span className="muted">{cmp.data.a} → {cmp.data.b}: <span className="up">{cmp.data.summary.added} entered</span> · <span className="down">{cmp.data.summary.removed} left</span> · {cmp.data.summary.held} held throughout{cmp.data.summary.idChanges ? ` · ${cmp.data.summary.idChanges} identifier change(s) merged` : ""}</span>}
      </div>
      <Card className="c4" title="Sector weights" sub="from vs to">
        {!secCmp ? <Loading /> : <Chart option={secCmp} height={420} onClick={p => set({ sector: s.sector === p.name ? null : p.name })} />}
      </Card>
      <Card className="c8" title="Weight changes" sub="click a row to open the stock">
        {!cmp.data ? <Loading /> : (
          <DataTable rows={cmpRows} csvName={`ivv_compare_${cmp.data.a}_${cmp.data.b}`} initialSort={['change', 'desc']} onRow={(r: any) => openStock(r.security_id)} maxHeight={370}
            extra={<div className="seg">{(['all', 'added', 'removed', 'held'] as const).map(k => <button key={k} className={cmpFilter === k ? 'on' : ''} onClick={() => setCmpFilter(k)}>{k === 'added' ? 'Entered' : k === 'removed' ? 'Left' : k === 'held' ? 'Held' : 'All'}</button>)}</div>}
            cols={[
              { key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> },
              { key: 'name', label: 'Name', render: (r: any) => <span title={`${r.name} · ${r.sector}`}>{(r.name ?? '').slice(0, 18)}</span> },
              { key: 'status', label: 'Status', render: (r: any) => <span><span className={`tag ${r.status === 'added' ? 'ok' : r.status === 'removed' ? 'bad' : ''}`}>{r.status === 'added' ? 'entered' : r.status === 'removed' ? 'left' : 'held'}</span>{r.idChange && <span className="tag warn" title="Same company under a new identifier (ISIN change): merged into one row" style={{ marginLeft: 4 }}>ID change</span>}{r.instrument && <span className="tag" title="Warrant, right or when-issued line: not an index constituent" style={{ marginLeft: 4 }}>instrument</span>}</span> },
              { key: 'weight_a', label: `Wt ${cmp.data.a.slice(2)}`, num: true, render: (r: any) => fmt.pct(r.weight_a, 3) },
              { key: 'weight_b', label: `Wt ${cmp.data.b.slice(2)}`, num: true, render: (r: any) => fmt.pct(r.weight_b, 3) },
              { key: 'change', label: 'Δ weight', num: true, render: (r: any) => <span className={cls(r.change)}>{fmt.pp(r.change, 3)}</span> },
              { key: 'ret', label: 'TR', num: true, csv: (r: any) => (r.ret == null ? null : +(r.ret * 100).toFixed(4)), csvLabel: 'tr_pct', render: (r: any) => <span className={cls(r.ret)}>{fmt.ret(r.ret)}</span> },
            ]} />
        )}
      </Card>

      <Card className="c6" title="Companies entering and leaving" sub={`per month, ${s.start} → ${s.end} · ISIN changes and warrants/rights excluded`}>
        {!chgOpt ? <Loading /> : <Chart option={chgOpt} height={300} />}
      </Card>
      <Card className="c6" title="Index changes log" sub="each IVV session where the equity line-up changed">
        {!chg.data ? <Loading /> : (
          <div className="tbl-wrap" style={{ maxHeight: 300 }}>
            <table className="tbl">
              <thead><tr><th>Date</th><th>Entered</th><th>Left</th></tr></thead>
              <tbody>{events.map((e: any) => (
                <tr key={e.date}>
                  <td>{e.date}</td>
                  <td style={{ whiteSpace: 'normal' }}>{e.added.map((a: any) => <a key={a.security_id} onClick={() => openStock(a.security_id)} title={`${a.name} · ${fmt.pct(a.weight, 3)}`} style={{ marginRight: 8 }} className="up">{a.ticker}</a>)}</td>
                  <td style={{ whiteSpace: 'normal' }}>{e.removed.map((a: any) => <a key={a.security_id} onClick={() => openStock(a.security_id)} title={`${a.name} · ${fmt.pct(a.weight, 3)}`} style={{ marginRight: 8 }} className="down">{a.ticker}</a>)}
                    {e.identifierChanges.map((x: string) => <span key={x} className="tag warn" title="Same company under a new identifier: not an index change" style={{ marginRight: 6 }}>ID change: {x.split(' (')[0]}</span>)}</td>
                </tr>))}
              </tbody>
            </table>
            {!events.length && <div className="empty">No changes in period</div>}
          </div>
        )}
      </Card>

      <Card className="c12" title="Historical weights" sub={`top 8 at ${s.end}${s.sector ? ` in ${s.sector}` : ''} · stacked · zoom with the slider or scroll`}>
        {!area ? <Loading /> : <Chart option={area} height={400} onClick={p => p.seriesId && /^\d+$/.test(p.seriesId) && openStock(Number(p.seriesId))} />}
      </Card>
    </div>
  );
}
