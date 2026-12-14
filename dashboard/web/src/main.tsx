import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { AppProvider, Meta, Page, useApp, shiftMonths, shiftYears, fetchJson, apiGet, SNAPSHOT, toast } from './lib.tsx';
import { Icon } from './components.tsx';
import { Overview } from './pages/Overview.tsx';
import { Daily } from './pages/Daily.tsx';
import { Futures } from './pages/Futures.tsx';
import { Events } from './pages/Events.tsx';
import { Risk } from './pages/Risk.tsx';
import { Composition } from './pages/Composition.tsx';
import { Sectors } from './pages/Sectors.tsx';
import { Stock } from './pages/Stock.tsx';
import { Quality } from './pages/Quality.tsx';
import { Raw } from './pages/Raw.tsx';

const NAV: [Page, string, string][] = [
  ['overview', 'S&P 500 Overview', 'overview'],
  ['daily', 'Daily Brief', 'daily'],
  ['events', 'News & Events', 'events'],
  ['futures', 'S&P 500 Futures', 'futures'],
  ['risk', 'Risk & Covariance', 'risk'],
  ['composition', 'Historical Composition', 'composition'],
  ['sectors', 'Sector Analysis', 'sectors'],
  ['stock', 'Stock Explorer', 'stock'],
  ['quality', 'Data Quality', 'quality'],
  ['raw', 'Raw Data Explorer', 'raw'],
];

function Shell() {
  const { s, go, theme, setTheme, meta } = useApp();
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem('nav') === 'c'; } catch { return false; } });
  const [mobileNav, setMobileNav] = useState(false);
  useEffect(() => { try { localStorage.setItem('nav', collapsed ? 'c' : 'o'); } catch { /* storage unavailable */ } }, [collapsed]);
  useEffect(() => setMobileNav(false), [s.page]);
  const Page = { overview: Overview, daily: Daily, events: Events, futures: Futures, risk: Risk, composition: Composition, sectors: Sectors, stock: Stock, quality: Quality, raw: Raw }[s.page];
  return (
    <div className="app">
      {mobileNav && <div className="scrim" onClick={() => setMobileNav(false)} />}
      <nav className={`nav ${collapsed ? 'collapsed' : ''} ${mobileNav ? 'open' : ''}`}>
        <div className="brand">
          <span className="logo"><svg width="14" height="14" viewBox="0 0 16 16"><path d="M2 12l4-5 3 3 5-7" stroke="#fff" strokeWidth="1.8" fill="none" /></svg></span>
          <div><b>S&amp;P 500 Intelligence</b><small>IVV holdings warehouse</small></div>
        </div>
        {NAV.map(([p, label, icon]) => (
          <a key={p} className={`item ${s.page === p ? 'active' : ''}`} onClick={() => go(p)} title={label}><Icon n={icon} />{!collapsed && label}</a>
        ))}
        <div className="spacer" />
        <a className="item" onClick={() => setCollapsed(!collapsed)} title="Collapse navigation"><Icon n="menu" />{!collapsed && 'Collapse'}</a>
        {!collapsed && <div className="foot">Data {meta.first} → {meta.last}<br />{meta.dates.length.toLocaleString()} IVV sessions</div>}
      </nav>
      <div className="main">
        <div className="topbar">
          <button className="iconbtn burger" title="Menu" onClick={() => setMobileNav(!mobileNav)}><Icon n="menu" /></button>
          <h1>{NAV.find(n => n[0] === s.page)?.[1]}</h1>
          {s.page !== 'quality' && s.page !== 'raw' && s.page !== 'daily' && <PeriodControl />}
          <span className="grow" />
          {SNAPSHOT && <span className="snapbadge" title="Static copy of the warehouse embedded in this page. It does not update; the live app reads Supabase directly.">Snapshot · data to {meta.last} · exported {meta.loadedAt?.slice(0, 16).replace('T', ' ')} UTC</span>}
          <button className="iconbtn" title="Toggle dark / light" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}><Icon n={theme === 'dark' ? 'sun' : 'moon'} /></button>
        </div>
        <div className="content"><Page /></div>
      </div>
    </div>
  );
}

function PeriodControl() {
  const { s, set, meta } = useApp();
  const last = meta.last;
  // An inverted range is swapped rather than silently collapsed.
  const setRange = (start: string, end: string) => {
    if (start > end) { toast(`Dates swapped: ${end} → ${start}`); set({ start: end, end: start }); } else set({ start, end });
  };
  const presets: [string, string][] = [
    ['1M', shiftMonths(last, -1)], ['3M', shiftMonths(last, -3)], ['YTD', `${last.slice(0, 4)}-01-01`], ['1Y', shiftYears(last, -1)],
    ['3Y', shiftYears(last, -3)], ['5Y', shiftYears(last, -5)], ['Max', meta.first],
  ];
  const snapUp = (d: string) => meta.dates.find(x => x >= d) ?? meta.first;
  const active = s.end === last ? presets.find(([, d]) => snapUp(d) === s.start)?.[0] : undefined;
  return (
    <div className="row period">
      <div className="seg">{presets.map(([k, d]) => <button key={k} className={active === k ? 'on' : ''} onClick={() => set({ start: snapUp(d), end: last })}>{k}</button>)}</div>
      <label className="ctl">From <input type="date" min={meta.first} max={meta.last} value={s.start} onChange={e => e.target.value && setRange(e.target.value, s.end)} /></label>
      <label className="ctl">To <input type="date" min={meta.first} max={meta.last} value={s.end} onChange={e => e.target.value && setRange(s.start, e.target.value)} /></label>
      {s.sector && <span className="chip">Sector: {s.sector}<button onClick={() => set({ sector: null })}>×</button></span>}
    </div>
  );
}

function Boot() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [status, setStatus] = useState('Connecting to warehouse…');
  useEffect(() => {
    try { document.documentElement.dataset.theme = localStorage.getItem('theme') ?? 'dark'; } catch { document.documentElement.dataset.theme = 'dark'; }
    let stop = false;
    const poll = async () => {
      try {
        const st = await apiGet('/api/status');
        if (st.status === 'ready') { setMeta(await fetchJson<Meta>('/api/meta')); return; }
        setStatus(st.status === 'error' ? `Warehouse load failed: ${st.error}` : SNAPSHOT ? `Loading data snapshot… ${st.progress ?? ''}` : `Building analytical cache from Supabase… ${st.progress ?? ''}`);
      } catch { setStatus('API server not reachable'); }
      if (!stop) setTimeout(poll, 1500);
    };
    poll();
    return () => { stop = true; };
  }, []);
  if (!meta) return <div className="boot"><div className="loading">{status}</div></div>;
  return <AppProvider meta={meta}><Shell /></AppProvider>;
}

createRoot(document.getElementById('root')!).render(<Boot />);
