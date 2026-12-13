/* Shared client utilities: API access, global state (URL-synced), formatting. */
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';

// ---------------- API ----------------
const cache = new Map<string, Promise<any>>();
export function fetchJson<T = any>(url: string): Promise<T> {
  if (!cache.has(url)) {
    const p = fetch(url).then(async r => {
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `${r.status} ${r.statusText}`);
      return r.json();
    });
    p.catch(() => cache.delete(url));
    cache.set(url, p);
    if (cache.size > 300) cache.delete(cache.keys().next().value!);
  }
  return cache.get(url)!;
}
export function useApi<T = any>(url: string | null): { data: T | null; error: string | null; loading: boolean } {
  const [s, set] = useState<{ data: T | null; error: string | null; loading: boolean; url: string | null }>({ data: null, error: null, loading: !!url, url });
  useEffect(() => {
    if (!url) return;
    let live = true;
    set(p => ({ ...p, loading: true, error: null, url }));
    fetchJson<T>(url).then(d => live && set({ data: d, error: null, loading: false, url }), e => live && set({ data: null, error: String(e.message ?? e), loading: false, url }));
    return () => { live = false; };
  }, [url]);
  return s;
}
export const q = (path: string, params: Record<string, string | number | undefined | null>) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return `/api/${path}${s ? `?${s}` : ''}`;
};

// ---------------- Formatting ----------------
export const fmt = {
  pct: (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : `${x.toFixed(d)}%`),
  ret: (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`),
  pp: (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(d)} pp`),
  num: (x: number | null | undefined, d = 0) => (x == null || !Number.isFinite(x) ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })),
  px: (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })),
  big: (x: number | null | undefined) => {
    if (x == null || !Number.isFinite(x)) return '—';
    const a = Math.abs(x);
    return a >= 1e12 ? `${(x / 1e12).toFixed(2)}T` : a >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(x / 1e3).toFixed(1)}K` : x.toFixed(0);
  },
  bytes: (x: number | null | undefined) => (x == null ? '—' : `${(x / 1024 / 1024).toFixed(0)} MB`),
  date: (d: string | null | undefined) => d ?? '—',
};
export const cls = (x: number | null | undefined) => (x == null || !Number.isFinite(x) || x === 0 ? '' : x > 0 ? 'up' : 'down');

// ---------------- Global state (synchronised with the URL hash) ----------------
export type Page = 'overview' | 'composition' | 'sectors' | 'stock' | 'quality' | 'raw';
export interface AppState {
  page: Page; start: string; end: string; date: string; sector: string | null; sid: number | null; compare: number[]; dateB: string | null; table: string | null;
}
export interface Meta { dates: string[]; first: string; last: string; sectors: string[]; notes: { weights: string; index: string; publishedFrom: string }; loadedAt: string }

interface Ctx { s: AppState; set: (p: Partial<AppState>) => void; meta: Meta; theme: 'dark' | 'light'; setTheme: (t: 'dark' | 'light') => void; go: (page: Page, p?: Partial<AppState>) => void; openStock: (sid: number) => void }
const StateCtx = createContext<Ctx>(null as any);
export const useApp = () => useContext(StateCtx);

function parseHash(meta: Meta): AppState {
  const [page, qstr] = location.hash.replace(/^#\/?/, '').split('?');
  const p = new URLSearchParams(qstr ?? '');
  const lastYear = meta.dates.find(d => d >= shiftYears(meta.last, -1)) ?? meta.first;
  return {
    page: (['overview', 'composition', 'sectors', 'stock', 'quality', 'raw'].includes(page) ? page : 'overview') as Page,
    start: p.get('start') ?? lastYear, end: p.get('end') ?? meta.last, date: p.get('date') ?? meta.last,
    sector: p.get('sector'), sid: p.get('sid') ? Number(p.get('sid')) : null,
    compare: (p.get('compare') ?? '').split(',').filter(Boolean).map(Number), dateB: p.get('dateB'), table: p.get('table'),
  };
}
function toHash(s: AppState) {
  const p = new URLSearchParams();
  p.set('start', s.start); p.set('end', s.end); p.set('date', s.date);
  if (s.sector) p.set('sector', s.sector);
  if (s.sid != null) p.set('sid', String(s.sid));
  if (s.compare.length) p.set('compare', s.compare.join(','));
  if (s.dateB) p.set('dateB', s.dateB);
  if (s.table) p.set('table', s.table);
  return `#/${s.page}?${p.toString()}`;
}
export function shiftYears(d: string, y: number) { const x = new Date(d + 'T00:00:00Z'); x.setUTCFullYear(x.getUTCFullYear() + y); return x.toISOString().slice(0, 10); }
export function shiftMonths(d: string, m: number) { const x = new Date(d + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() + m); return x.toISOString().slice(0, 10); }

export function AppProvider({ meta, children }: { meta: Meta; children: React.ReactNode }) {
  const [s, setS] = useState<AppState>(() => parseHash(meta));
  const [theme, setThemeS] = useState<'dark' | 'light'>(() => (localStorage.getItem('theme') as any) ?? 'dark');
  const skip = useRef(false);
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('theme', theme); }, [theme]);
  useEffect(() => {
    const h = toHash(s);
    if (location.hash !== h) { skip.current = true; history.pushState(null, '', h); }
  }, [s]);
  useEffect(() => {
    const on = () => setS(parseHash(meta));
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, [meta]);
  const ctx = useMemo<Ctx>(() => ({
    s, meta, theme, setTheme: setThemeS,
    set: p => setS(prev => ({ ...prev, ...p })),
    go: (page, p) => { setS(prev => ({ ...prev, ...p, page })); document.querySelector('.content')?.scrollTo(0, 0); },
    openStock: sid => { setS(prev => ({ ...prev, page: 'stock', sid })); document.querySelector('.content')?.scrollTo(0, 0); },
  }), [s, meta, theme]);
  return <StateCtx.Provider value={ctx}>{children}</StateCtx.Provider>;
}

// ---------------- Colors ----------------
// Fixed entity -> colour assignment (never by rank). Eight validated categorical slots;
// the three smallest sectors use neutral steps and always appear with labels/tooltips.
export const CAT_DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
export const CAT_LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const SECTOR_ORDER = ['Information Technology', 'Financials', 'Health Care', 'Consumer Discretionary', 'Communication', 'Industrials', 'Consumer Staples', 'Energy', 'Utilities', 'Real Estate', 'Materials'];
const NEUTRAL_DARK = ['#8d96a3', '#6b7480', '#b7bec8'], NEUTRAL_LIGHT = ['#7b8490', '#a3abb5', '#545c66'];
export function sectorColor(sector: string, theme: 'dark' | 'light') {
  const i = SECTOR_ORDER.indexOf(sector);
  const cat = theme === 'dark' ? CAT_DARK : CAT_LIGHT, neu = theme === 'dark' ? NEUTRAL_DARK : NEUTRAL_LIGHT;
  if (i >= 0 && i < 8) return cat[i];
  if (i >= 8) return neu[i - 8];
  return theme === 'dark' ? '#4a515c' : '#c3c9d0';
}
export function seriesColor(i: number, theme: 'dark' | 'light') { const c = theme === 'dark' ? CAT_DARK : CAT_LIGHT; return c[i % c.length]; }
export function themeInk(theme: 'dark' | 'light') {
  return theme === 'dark'
    ? { ink: '#e8eaed', ink2: '#9aa2ad', ink3: '#6b7380', grid: '#262b33', axis: '#3a414b', surface: '#13161b', up: '#3fbf6a', down: '#eb5b5c', mid: '#2a2f37', tip: '#1d2128' }
    : { ink: '#16191d', ink2: '#5b6470', ink3: '#8a929c', grid: '#eceef1', axis: '#c2c7ce', surface: '#ffffff', up: '#0f7a2a', down: '#c8302f', mid: '#e4e6ea', tip: '#ffffff' };
}
/** Diverging colour for a return (green up / red down, neutral at 0), clamped at +-lim. */
export function retColor(r: number | null | undefined, lim: number, theme: 'dark' | 'light') {
  const t = themeInk(theme);
  if (r == null || !Number.isFinite(r)) return t.mid;
  const x = Math.max(-1, Math.min(1, r / lim));
  const a = hex(t.mid), b = hex(x >= 0 ? (theme === 'dark' ? '#1f9d4c' : '#2e9e52') : (theme === 'dark' ? '#d8403f' : '#d84a49'));
  const k = Math.pow(Math.abs(x), 0.8);
  return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(',')})`;
}
function hex(h: string) { return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)); }

// ---------------- CSV ----------------
export function downloadCsv(name: string, rows: Record<string, any>[], cols?: string[]) {
  if (!rows.length) return;
  const c = cols ?? Object.keys(rows[0]);
  const esc = (v: any) => { if (v == null) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob([[c.join(','), ...rows.map(r => c.map(k => esc(r[k])).join(','))].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name.endsWith('.csv') ? name : `${name}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
