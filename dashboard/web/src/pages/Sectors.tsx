import React, { useMemo, useState } from 'react';
import { useApi, useApp, q, fmt, cls, sectorColor } from '../lib.tsx';
import { Card, Chart, DataTable, Loading, ProxyBadge, WeightBar } from '../components.tsx';
import { stackedArea, perfLines, treemap, hbars } from '../charts.ts';

export function Sectors() {
  const { s, set, theme, meta, openStock } = useApp();
  const hist = useApi<any>(q('sectors/history', { start: s.start, end: s.end }));
  const idx = useApi<any>(q('index', { start: s.start, end: s.end }));
  const ov = useApi<any>(q('overview', { start: s.start, end: s.end }));
  const det = useApi<any>(s.sector ? q(`sectors/${encodeURIComponent(s.sector)}`, { start: s.start, end: s.end }) : null);
  const top = useApi<any>(s.sector ? q('weights/top', { start: s.start, end: s.end, n: 8, sector: s.sector }) : null);

  const sectors: string[] = (meta.sectors ?? []).filter(x => x !== 'Other' && x !== 'Unknown');
  const [allLines, setAllLines] = useState(false);
  // Default: index + the selected sector, or the three largest sectors; "All" shows every sector.
  const shownSectors = useMemo(() => {
    if (allLines) return sectors;
    if (s.sector) return [s.sector];
    const last = hist.data ? (x: string) => hist.data.sectors[x]?.[hist.data.sectors[x].length - 1] ?? 0 : () => 0;
    return [...sectors].sort((a, b) => last(b) - last(a)).slice(0, 3);
  }, [allLines, s.sector, hist.data]);
  const areaOpt = useMemo(() => hist.data && stackedArea(hist.data.dates, sectors.map(x => ({ name: x, data: hist.data.sectors[x], color: sectorColor(x, theme) })), theme, { zoom: true, selected: s.sector, percent: true }), [hist.data, theme, s.sector]);
  const perfOpt = useMemo(() => idx.data && perfLines(idx.data.series.map((x: any) => x.date), [
    { name: 'IVV proxy (all)', data: idx.data.series.map((x: any) => x.level), color: theme === 'dark' ? '#e8eaed' : '#16191d' },
    ...shownSectors.map(x => ({ name: x, data: idx.data.sectors[x], color: sectorColor(x, theme) })),
  ], theme, { zoom: true }), [idx.data, theme, shownSectors]);

  // Sector summary table
  const table = useMemo(() => {
    if (!ov.data || !idx.data) return [];
    return ov.data.sectors.filter((x: any) => x.sector !== 'Other').map((x: any) => {
      const lv = idx.data.sectors[x.sector] as (number | null)[] | undefined;
      const members = ov.data.constituents.filter((c: any) => c.sector === x.sector);
      const hhi = members.reduce((a: number, c: any) => a + ((c.weight ?? 0) / x.weight) ** 2, 0);
      const topName = members.sort((a: any, b: any) => (b.weight ?? 0) - (a.weight ?? 0))[0];
      return { sector: x.sector, weight: x.weight, weightStart: x.weightStart, change: x.weight - x.weightStart, ret: lv ? (lv[lv.length - 1] ?? 100) / 100 - 1 : null, n: members.length, effN: hhi ? 1 / hhi : null, top: topName ? `${topName.ticker} ${fmt.pct((topName.weight / x.weight) * 100, 1)}` : '' };
    });
  }, [ov.data, idx.data]);
  const retBars = useMemo(() => table.length ? hbars(table.slice().sort((a: any, b: any) => b.ret - a.ret).map((x: any) => ({ name: x.sector, value: x.ret * 100, color: s.sector && s.sector !== x.sector ? (theme === 'dark' ? '#2d333c' : '#dde1e6') : sectorColor(x.sector, theme) })), theme, { format: v => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%` }) : null, [table, theme, s.sector]);
  const concBars = useMemo(() => table.length ? hbars(table.slice().sort((a: any, b: any) => a.effN - b.effN).map((x: any) => ({ name: x.sector, value: x.effN, color: s.sector && s.sector !== x.sector ? (theme === 'dark' ? '#2d333c' : '#dde1e6') : sectorColor(x.sector, theme), label: `${x.n} constituents` })), theme, { format: v => v.toFixed(1) }) : null, [table, theme, s.sector]);

  const tm = useMemo(() => det.data && treemap(det.data.constituents, theme, { colorBy: 'return', retLim: 0.3 }), [det.data, theme]);
  const secTop = useMemo(() => top.data && stackedArea(top.data.dates, [...top.data.series.map((x: any) => ({ name: x.ticker, data: x.data, id: String(x.security_id) })), { name: `Other ${s.sector}`, data: top.data.others, color: theme === 'dark' ? '#3a414b' : '#cfd4da', hidden: true }], theme, {}), [top.data, theme]);
  const maxW = Math.max(...(det.data?.constituents ?? []).map((r: any) => r.weight ?? 0), 0.01);

  return (
    <div className="grid">
      <div className="c12 row" style={{ justifyContent: 'space-between' }}>
        <span className="muted">Click any sector (chart, bar or table row) to drill down · {s.start} → {s.end}</span>
        <ProxyBadge />
      </div>
      <Card className="c7" title="Historical sector weights" sub="stacked, % of fund">
        {!areaOpt ? <Loading /> : <Chart option={areaOpt} height={380} onClick={p => set({ sector: s.sector === p.seriesName ? null : p.seriesName })} />}
      </Card>
      <Card className="c5" title="Sector performance" sub={allLines ? 'all sectors' : s.sector ? 'vs index' : 'index + 3 largest sectors'} note={meta.notes.index}
        tools={<div className="seg"><button className={!allLines ? 'on' : ''} onClick={() => setAllLines(false)}>Focus</button><button className={allLines ? 'on' : ''} onClick={() => setAllLines(true)}>All</button></div>}>
        {!perfOpt ? <Loading /> : <Chart option={perfOpt} height={346} onClick={p => p.seriesName && !p.seriesName.startsWith('IVV') && set({ sector: p.seriesName })} />}
      </Card>
      <Card className="c4" title="Period return by sector">
        {!retBars ? <Loading /> : <Chart option={retBars} height={360} onClick={p => set({ sector: s.sector === p.name ? null : p.name })} />}
      </Card>
      <Card className="c4" title="Sector concentration" sub="effective number of companies (1/HHI within sector)">
        {!concBars ? <Loading /> : <Chart option={concBars} height={360} onClick={p => set({ sector: s.sector === p.name ? null : p.name })} />}
      </Card>
      <Card className="c4" title="Sector summary" sub={`as of ${ov.data?.end ?? ''}`}>
        <DataTable rows={table} search={false} csvName="sector_summary" initialSort={['weight', 'desc']} maxHeight={330} onRow={(r: any) => set({ sector: s.sector === r.sector ? null : r.sector })} selected={(r: any) => r.sector === s.sector}
          cols={[
            { key: 'sector', label: 'Sector', render: (r: any) => <span><span className="legend-dot" style={{ background: sectorColor(r.sector, theme) }} />{r.sector}</span> },
            { key: 'weight', label: 'Weight', num: true, render: (r: any) => fmt.pct(r.weight) },
            { key: 'change', label: 'Δ', num: true, render: (r: any) => <span className={cls(r.change)}>{fmt.pp(r.change)}</span> },
            { key: 'ret', label: 'TR', num: true, csv: (r: any) => (r.ret == null ? null : +(r.ret * 100).toFixed(4)), csvLabel: 'tr_pct', render: (r: any) => <span className={cls(r.ret)}>{fmt.ret(r.ret, 1)}</span> },
            { key: 'n', label: 'N', num: true },
            { key: 'top', label: 'Largest' },
          ]} />
      </Card>

      {s.sector ? (<>
        <div className="c12 title-line" style={{ marginTop: 8, marginBottom: 0 }}>
          <h2><span className="legend-dot" style={{ background: sectorColor(s.sector, theme), width: 12, height: 12 }} />{s.sector}</h2>
          {det.data && <span className="muted">weight {fmt.pct(det.data.weight)} · period TR <span className={cls(det.data.periodReturn)}>{fmt.ret(det.data.periodReturn)}</span> · {det.data.constituents.length} companies · effective N {fmt.num(det.data.effectiveN, 1)}</span>}
          <button className="btn" onClick={() => set({ sector: null })}>Clear drill-down</button>
        </div>
        <Card className="c7" title="Companies" sub="area = weight · colour = period return · click to open">
          {!tm ? <Loading /> : <Chart option={tm} height={420} onClick={p => p.data?.sid != null && openStock(p.data.sid)} />}
        </Card>
        <Card className="c5" title="Weight evolution in sector" sub="top 8 at period end">
          {!secTop ? <Loading /> : <Chart option={secTop} height={420} onClick={p => p.seriesId && /^\d+$/.test(p.seriesId) && openStock(Number(p.seriesId))} />}
        </Card>
        <Card className="c12" title="Sector constituents">
          {!det.data ? <Loading /> : (
            <DataTable rows={det.data.constituents} csvName={`sector_${s.sector}_${det.data.end}`} initialSort={['weight', 'desc']} onRow={(r: any) => openStock(r.security_id)} maxHeight={480}
              cols={[
                { key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> },
                { key: 'name', label: 'Name' },
                { key: 'weight', label: 'IVV weight', num: true, render: (r: any) => <WeightBar w={r.weight} max={maxW} /> },
                { key: 'share', label: 'Share of sector', num: true, value: (r: any) => (r.weight / det.data.weight) * 100, render: (r: any) => fmt.pct((r.weight / det.data.weight) * 100) },
                { key: 'ret', label: 'Period TR', num: true, csv: (r: any) => (r.ret == null ? null : +(r.ret * 100).toFixed(4)), csvLabel: 'tr_pct', render: (r: any) => <span className={cls(r.ret)}>{fmt.ret(r.ret)}</span> },
                { key: 'market_value', label: 'IVV position $', num: true, render: (r: any) => fmt.big(r.market_value) },
              ]} />
          )}
        </Card>
      </>) : <div className="c12 empty">Select a sector to drill down into its companies.</div>}
    </div>
  );
}
