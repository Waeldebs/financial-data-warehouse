import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as echarts from 'echarts';
import { useApp, themeInk, downloadCsv, SNAPSHOT } from './lib.tsx';

// ---------------- Icons (inline, 16px) ----------------
const P: Record<string, string> = {
  overview: 'M2 13h12M4 11V7M7 11V4M10 11V8M13 11V5',
  daily: 'M2.5 3.5h11v10h-11zM2.5 6.5h11M5.5 2v3M10.5 2v3M5 9.5h2M9 9.5h2M5 11.5h2',
  events: 'M3 2.5h7l3 3v8h-10zM10 2.5v3h3M5 8h6M5 10.5h6M5 5.5h3',
  futures: 'M2 12l3-4 3 2 3-5 3 2M2 14h12',
  risk: 'M8 1.5L14.5 13.5h-13zM8 6v3.5M8 11.5v.5',
  composition: 'M2 2h5v5H2zM9 2h5v3H9zM9 7h5v7H9zM2 9h5v5H2z',
  sectors: 'M8 2a6 6 0 1 0 6 6H8z M9.5 1.5v5h5a5 5 0 0 0-5-5z',
  stock: 'M4 3v10M4 5h-1.5v5H4M10 2v12M10 4h1.5v6H10',
  quality: 'M8 1.5l5.5 2v4c0 3.5-2.4 6-5.5 7-3.1-1-5.5-3.5-5.5-7v-4zM5.5 8l2 2 3-3.5',
  raw: 'M2 3h12v10H2zM2 6.5h12M2 10h12M6 3v10',
  expand: 'M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4',
  shrink: 'M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4',
  menu: 'M2 4h12M2 8h12M2 12h12',
  sun: 'M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6L13 13M3 13l1.4-1.4M11.6 4.4L13 3',
  moon: 'M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z',
  download: 'M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 13.5h11',
  table: 'M2 3h12v10H2zM2 6.5h12M7 6.5V13',
  close: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
};
export function Icon({ n, s = 16 }: { n: string; s?: number }) {
  return <svg width={s} height={s} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d={P[n]} /></svg>;
}

// ---------------- Card (with full-screen toggle) ----------------
export function Card({ title, sub, tools, note, className = '', children, csv }: { title: React.ReactNode; sub?: React.ReactNode; tools?: React.ReactNode; note?: React.ReactNode; className?: string; children: React.ReactNode; csv?: () => void }) {
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) return;
    const on = (e: KeyboardEvent) => e.key === 'Escape' && setFull(false);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [full]);
  useEffect(() => { window.dispatchEvent(new Event('resize')); }, [full]);
  return (
    <section className={`card ${className} ${full ? 'fullscreen' : ''}`}>
      <header>
        <h3>{title}</h3>{sub && <span className="sub">{sub}</span>}
        <div className="tools">
          {tools}
          {csv && <button className="iconbtn" title="Export CSV" onClick={csv}><Icon n="download" /></button>}
          <button className="iconbtn" title={full ? 'Exit full screen (Esc)' : 'Full screen'} onClick={() => setFull(!full)}><Icon n={full ? 'shrink' : 'expand'} /></button>
        </div>
      </header>
      <div className="body">{children}</div>
      {note && <div className="note">{note}</div>}
    </section>
  );
}

// ---------------- ECharts wrapper ----------------
export function Chart({ option, height = 320, onClick, onEvents, group }: { option: echarts.EChartsCoreOption | null; height?: number | string; onClick?: (p: any) => void; onEvents?: Record<string, (p: any, chart: echarts.ECharts) => void>; group?: string }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const { theme } = useApp();
  const handlers = useRef({ onClick, onEvents });
  handlers.current = { onClick, onEvents };
  useEffect(() => {
    const c = echarts.init(el.current!, undefined, { renderer: 'canvas' });
    chart.current = c;
    c.on('click', p => handlers.current.onClick?.(p));
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current!);
    const onR = () => c.resize();
    window.addEventListener('resize', onR);
    return () => { ro.disconnect(); window.removeEventListener('resize', onR); c.dispose(); };
  }, []);
  useEffect(() => {
    const c = chart.current; if (!c) return;
    if (group) { c.group = group; echarts.connect(group); }
  }, [group]);
  useEffect(() => {
    const c = chart.current; if (!c || !option) return;
    c.setOption(withTheme(option, theme), { notMerge: true });
    const ev = handlers.current.onEvents ?? {};
    for (const k of Object.keys(ev)) { c.off(k); c.on(k, (p: any) => handlers.current.onEvents?.[k]?.(p, c)); }
  }, [option, theme]);
  return <div ref={el} className="chart" style={{ height, width: '100%' }} />;
}

/** Apply institutional chrome: recessive grid/axes, compact tooltips, theme inks. */
function withTheme(opt: any, theme: 'dark' | 'light') {
  const t = themeInk(theme);
  const axis = (a: any) => a && (Array.isArray(a) ? a.map(x => axis1(x)) : axis1(a));
  const axis1 = (a: any) => ({
    axisLine: { lineStyle: { color: t.axis } }, axisTick: { show: false },
    axisLabel: { color: t.ink2, fontSize: 11, ...(a.axisLabel ?? {}) },
    splitLine: { lineStyle: { color: t.grid }, ...(a.splitLine ?? {}) },
    nameTextStyle: { color: t.ink2, fontSize: 11 }, ...a,
    ...(a.axisLabel ? { axisLabel: { color: t.ink2, fontSize: 11, ...a.axisLabel } } : {}),
  });
  return {
    backgroundColor: 'transparent', animationDuration: 300,
    textStyle: { fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', color: t.ink },
    ...opt,
    xAxis: axis(opt.xAxis), yAxis: axis(opt.yAxis),
    legend: opt.legend && { textStyle: { color: t.ink2, fontSize: 11 }, icon: 'roundRect', itemWidth: 10, itemHeight: 8, pageTextStyle: { color: t.ink2 }, ...opt.legend },
    tooltip: opt.tooltip && { backgroundColor: t.tip, borderColor: t.axis, textStyle: { color: t.ink, fontSize: 12 }, extraCssText: 'box-shadow:0 6px 24px rgba(0,0,0,.25);border-radius:4px;', ...opt.tooltip },
    dataZoom: opt.dataZoom?.map((z: any) => z.type === 'slider' ? { borderColor: t.axis, fillerColor: theme === 'dark' ? 'rgba(51,140,237,.15)' : 'rgba(37,125,224,.12)', handleStyle: { color: t.ink2 }, textStyle: { color: t.ink2 }, dataBackground: { lineStyle: { color: t.axis }, areaStyle: { color: t.grid } }, height: 20, bottom: 6, ...z } : z),
  };
}

// ---------------- Data table ----------------
/** Long text columns hidden on phones so the numbers fit (the ticker stays). */
const MH = new Set(['name', 'sector', 'exchange', 'country', 'isin', 'security_key']);
export interface Col<T> { key: string; label: string; num?: boolean; render?: (r: T) => React.ReactNode; value?: (r: T) => any; width?: number; csv?: (r: T) => any; csvLabel?: string }
export function DataTable<T extends Record<string, any>>({ rows, cols, onRow, selected, maxHeight = 420, search = true, csvName, initialSort, pageSize = 200, extra }: {
  rows: T[]; cols: Col<T>[]; onRow?: (r: T) => void; selected?: (r: T) => boolean; maxHeight?: number | string; search?: boolean; csvName?: string; initialSort?: [string, 'asc' | 'desc']; pageSize?: number; extra?: React.ReactNode;
}) {
  const [sort, setSort] = useState<[string, 'asc' | 'desc'] | null>(initialSort ?? null);
  const [term, setTerm] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const val = (c: Col<T>, r: T) => (c.value ? c.value(r) : r[c.key]);
  const shown = useMemo(() => {
    let out = rows;
    if (term) {
      const t = term.toLowerCase();
      out = out.filter(r => cols.some(c => String(val(c, r) ?? '').toLowerCase().includes(t)));
    }
    if (sort) {
      const c = cols.find(x => x.key === sort[0]);
      if (c) {
        const m = sort[1] === 'asc' ? 1 : -1;
        out = [...out].sort((a, b) => {
          const x = val(c, a), y = val(c, b);
          if (x == null || (typeof x === 'number' && isNaN(x))) return 1;
          if (y == null || (typeof y === 'number' && isNaN(y))) return -1;
          return (x < y ? -1 : x > y ? 1 : 0) * m;
        });
      }
    }
    return out;
  }, [rows, term, sort, cols]);
  return (
    <div>
      {(search || csvName || extra) && (
        <div className="tbl-bar">
          {search && <input className="search" placeholder="Search…" value={term} onChange={e => setTerm(e.target.value)} style={{ width: 220 }} />}
          <span className="dim">{shown.length.toLocaleString()} rows</span>
          {extra}
          <span style={{ flex: 1 }} />
          {csvName && <button className="btn" onClick={() => downloadCsv(csvName, shown.map(r => Object.fromEntries(cols.map(c => [c.csvLabel ?? c.key, c.csv ? c.csv(r) : val(c, r)]))))}><Icon n="download" s={14} />{SNAPSHOT ? 'Copy CSV' : 'CSV'}</button>}
        </div>
      )}
      <div className="tbl-wrap" style={{ maxHeight }}>
        <table className="tbl">
          <thead><tr>{cols.map(c => (
            <th key={c.key} className={`${c.num ? 'n' : ''} ${MH.has(c.key) ? 'mh' : ''}`} style={c.width ? { width: c.width } : undefined}
              onClick={() => setSort(s => (s?.[0] === c.key ? [c.key, s[1] === 'asc' ? 'desc' : 'asc'] : [c.key, c.num ? 'desc' : 'asc']))}>
              {c.label}{sort?.[0] === c.key ? (sort[1] === 'asc' ? ' ▲' : ' ▼') : ''}
            </th>))}</tr></thead>
          <tbody>
            {shown.slice(0, limit).map((r, i) => (
              <tr key={i} className={`${onRow ? 'click' : ''} ${selected?.(r) ? 'sel' : ''}`} onClick={() => onRow?.(r)}>
                {cols.map(c => <td key={c.key} className={`${c.num ? 'n' : ''} ${MH.has(c.key) ? 'mh' : ''}`}>{c.render ? c.render(r) : fmtCell(val(c, r))}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {shown.length > limit && <div className="empty"><button className="btn" onClick={() => setLimit(limit + pageSize * 5)}>Show more ({(shown.length - limit).toLocaleString()} remaining)</button></div>}
        {!shown.length && <div className="empty">No rows</div>}
      </div>
    </div>
  );
}
function fmtCell(v: any) { if (v == null) return <span className="dim">—</span>; if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString('en-US', { maximumFractionDigits: 6 }); if (typeof v === 'object') return JSON.stringify(v); return String(v); }

export function Loading({ text = 'Loading' }: { text?: string }) { return <div className="loading">{text}</div>; }
/** Whole-page placeholder: KPI row and card outlines, so the layout appears at once. */
export function PageSkeleton({ text = 'Loading' }: { text?: string }) {
  return (
    <div className="grid" aria-busy="true">
      <div className="c12 kpis">{Array.from({ length: 6 }, (_, i) => <div key={i} className="kpi sk"><div className="skl w40" /><div className="skl w60 big" /><div className="skl w80" /></div>)}</div>
      <div className="card c8 sk-card"><div className="loading">{text}</div></div>
      <div className="card c4 sk-card" />
      <div className="card c12 sk-card short" />
    </div>
  );
}
export function ErrorBox({ error }: { error: string }) { return <div className="err">Error: {error}</div>; }
export function Kpi({ label, value, delta, cls = '' }: { label: string; value: React.ReactNode; delta?: React.ReactNode; cls?: string }) {
  return <div className="kpi"><div className="l">{label}</div><div className={`v ${cls}`}>{value}</div>{delta && <div className="d">{delta}</div>}</div>;
}
export function ProxyBadge() {
  const { meta } = useApp();
  return <span className="proxy" title={meta.notes.weights}>IVV proxy weights · not official S&P 500 weights</span>;
}
export function WeightBar({ w, max }: { w: number | null; max: number }) {
  return <span><span className="wbar" style={{ width: Math.max(1, ((w ?? 0) / max) * 60) }} />{w == null ? '—' : `${w.toFixed(3)}%`}</span>;
}
