import React, { useMemo } from 'react';
import { useApi, useApp, q, fmt, cls, sectorColor } from '../lib.tsx';
import { Card, Chart, DataTable, Kpi, Loading, ErrorBox, ProxyBadge } from '../components.tsx';
import { treemap, hbars } from '../charts.ts';
import { EventList } from './Events.tsx';

/** What changed on one IVV session versus the previous one. */
export function Daily() {
  const { s, set, theme, meta, openStock } = useApp();
  const d = useApi<any>(q('daily', { date: s.date }));
  const data = d.data;
  const idx = data ? meta.dates.indexOf(data.date) : -1;
  const go = (k: number) => { const x = meta.dates[Math.min(meta.dates.length - 1, Math.max(1, idx + k))]; if (x) set({ date: x }); };

  const rows: any[] = data?.rows ?? [];
  const withRet = useMemo(() => rows.filter(r => r.ret != null).sort((a, b) => b.ret - a.ret), [rows]);
  const contrib = useMemo(() => rows.filter(r => r.contribution != null).sort((a, b) => b.contribution - a.contribution), [rows]);
  const fmtR = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
  const gainers = useMemo(() => hbars(withRet.slice(0, 10).map(r => ({ name: r.ticker, value: r.ret * 100, id: r.security_id, label: r.name })), theme, { format: fmtR, diverging: true }), [withRet, theme]);
  const losers = useMemo(() => hbars(withRet.slice(-10).reverse().map(r => ({ name: r.ticker, value: r.ret * 100, id: r.security_id, label: r.name })), theme, { format: fmtR, diverging: true }), [withRet, theme]);
  const contribBars = useMemo(() => hbars([...contrib.slice(0, 6), ...contrib.slice(-6)].filter((x, i, a) => a.indexOf(x) === i).map(r => ({ name: r.ticker, value: r.contribution * 100, id: r.security_id, label: `${fmt.ret(r.ret)} on ${fmt.pct(r.weight_prev)} weight` })), theme, { format: v => `${v >= 0 ? '+' : ''}${v.toFixed(1)} bp`, diverging: true }), [contrib, theme]);
  const secBars = useMemo(() => data && hbars(data.sectors.filter((x: any) => x.ret != null).sort((a: any, b: any) => b.ret - a.ret).map((x: any) => ({ name: x.sector, value: x.ret * 100, color: sectorColor(x.sector, theme), label: `weight ${fmt.pct(x.weight)}` })), theme, { format: fmtR }), [data, theme]);
  const heat = useMemo(() => data && treemap(rows, theme, { colorBy: 'return', retLim: 0.03 }), [rows, theme]);
  const best = contrib[0], worst = contrib[contrib.length - 1];

  return (
    <div className="grid">
      <div className="c12 row">
        <button className="btn" onClick={() => go(-1)} disabled={idx <= 1}>‹ Previous session</button>
        <label className="ctl">Session <input type="date" min={meta.dates[1]} max={meta.last} value={s.date} onChange={e => e.target.value && set({ date: e.target.value })} /></label>
        <button className="btn" onClick={() => go(1)} disabled={idx >= meta.dates.length - 1}>Next session ›</button>
        <button className="btn" onClick={() => set({ date: meta.last })}>Latest</button>
        {data && <span className="muted">{data.prev} → <b>{data.date}</b></span>}
        <span style={{ flex: 1 }} />
        <ProxyBadge />
      </div>
      {d.error ? <div className="c12"><ErrorBox error={d.error} /></div> : !data ? <div className="c12"><Loading /></div> : (<>
        {data.firstSessionAsked && <div className="c12 note">{data.firstSessionAsked} is the first IVV session in the warehouse, so it has no previous session to compare with. Showing the next move instead: {data.prev} → {data.date}.</div>}
        <div className="c12 kpis">
          <Kpi label="Index day return (proxy TR)" value={fmt.ret(data.indexReturn)} cls={cls(data.indexReturn)} delta={`price coverage ${fmt.pct(data.coverage * 100, 1)} of equity weight`} />
          <Kpi label="Breadth" value={<span><span className="up">{data.breadth.up}</span> / <span className="down">{data.breadth.down}</span></span>} delta={`advancers / decliners · ${data.breadth.flat} unchanged`} />
          <Kpi label="Top contributor" value={best?.ticker ?? '—'} delta={best && `${(best.contribution * 100).toFixed(1)} bp · ${fmt.ret(best.ret)}`} />
          <Kpi label="Top detractor" value={worst?.ticker ?? '—'} delta={worst && `${(worst.contribution * 100).toFixed(1)} bp · ${fmt.ret(worst.ret)}`} />
          <Kpi label="Index changes" value={`${data.entered.length} in · ${data.left.length} out`} delta={data.idChanges.length ? `${data.idChanges.length} identifier change(s)` : 'vs previous session'} />
          <Kpi label="Best · worst sector" value={(() => { const x = data.sectors.filter((x: any) => x.ret != null).sort((a: any, b: any) => b.ret - a.ret)[0]; return x ? <span className={cls(x.ret)}>{fmt.ret(x.ret)}</span> : '—'; })()} delta={(() => { const x = data.sectors.filter((x: any) => x.ret != null).sort((a: any, b: any) => b.ret - a.ret); return x.length ? `${x[0].sector} · worst ${x[x.length - 1].sector} ${fmt.ret(x[x.length - 1].ret)}` : ''; })()} />
        </div>

        <Card className="c8" title="Day heatmap" sub="area = IVV weight · colour = day return (±3% scale) · click a company to open it">
          <Chart option={heat} height={420} onClick={p => p.data?.sid != null && openStock(p.data.sid)} />
        </Card>
        <Card className="c4" title="Sectors" sub="day return · click to filter the other pages">
          <Chart option={secBars} height={420} onClick={p => set({ sector: p.name })} />
        </Card>

        <Card className="c4" title="Top gainers"><Chart option={gainers} height={300} onClick={p => openStock(p.data.id)} /></Card>
        <Card className="c4" title="Top losers"><Chart option={losers} height={300} onClick={p => openStock(p.data.id)} /></Card>
        <Card className="c4" title="Contribution to index move" sub="previous weight × day return, basis points"><Chart option={contribBars} height={300} onClick={p => openStock(p.data.id)} /></Card>

        <Card className="c12" title="News & filings this session" sub={`SEC filings that reached the market for ${data.date} (after the previous 16:00 ET close), biggest movers first`}>
          <EventList rows={data.events ?? []} headlines={data.headlines ?? []} headlinesError={data.headlinesError} csvName={`events_${data.date}`} maxHeight={320} />
        </Card>

        {(data.entered.length > 0 || data.left.length > 0 || data.idChanges.length > 0) && (
          <Card className="c12" title="Composition changes this session">
            <div className="row">
              {data.entered.map((x: any) => <a key={x.security_id} className="tag ok" onClick={() => openStock(x.security_id)}>+ {x.ticker} {x.name}</a>)}
              {data.left.map((x: any) => <a key={x.security_id} className="tag bad" onClick={() => openStock(x.security_id)}>− {x.ticker} {x.name}</a>)}
              {data.idChanges.map((x: any) => <span key={x.to.security_id} className="tag warn">ID change: {x.to.ticker} {x.to.name}</span>)}
            </div>
          </Card>
        )}

        <Card className="c12" title="All constituents" sub={`${data.date} vs ${data.prev} · click a row to open the stock`}>
          <DataTable rows={rows} csvName={`daily_${data.date}`} initialSort={['contribution', 'desc']} onRow={(r: any) => openStock(r.security_id)} maxHeight={480}
            cols={[
              { key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> },
              { key: 'name', label: 'Name', render: (r: any) => <span title={r.name}>{(r.name ?? '').slice(0, 26)}</span> },
              { key: 'sector', label: 'Sector' },
              { key: 'ret', label: 'Day TR', num: true, csv: (r: any) => (r.ret == null ? null : +(r.ret * 100).toFixed(4)), csvLabel: 'day_tr_pct', render: (r: any) => <span className={cls(r.ret)}>{fmt.ret(r.ret)}</span> },
              { key: 'contribution', label: 'Contrib. bp', num: true, csv: (r: any) => (r.contribution == null ? null : +(r.contribution * 100).toFixed(3)), csvLabel: 'contribution_bp', render: (r: any) => <span className={cls(r.contribution)}>{r.contribution == null ? '—' : (r.contribution * 100).toFixed(2)}</span> },
              { key: 'weight', label: 'Weight', num: true, csvLabel: 'weight_pct', render: (r: any) => fmt.pct(r.weight, 3) },
              { key: 'weight_change', label: 'Δ weight', num: true, csvLabel: 'weight_change_pp', render: (r: any) => <span className={cls(r.weight_change)}>{fmt.pp(r.weight_change, 4)}</span> },
              { key: 'price', label: 'IVV price', num: true, render: (r: any) => fmt.px(r.price) },
            ]} />
        </Card>
      </>)}
    </div>
  );
}
