import React, { useEffect, useState } from 'react';
import { useApi, useApp, fmt, apiGet, saveCsv, SNAPSHOT } from '../lib.tsx';
import { Card, Loading, ErrorBox, Icon } from '../components.tsx';

interface Filter { col: string; op: string; val: string }
const OPS = [['eq', '='], ['neq', '≠'], ['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['ilike', 'contains'], ['is', 'is (null/true/false)']];

export function Raw() {
  const { s, set } = useApp();
  const tables = useApi<string[]>('/api/raw');
  const table = s.table ?? 'fund_holdings_detail';
  const [filters, setFilters] = useState<Filter[]>([]);
  const [draft, setDraft] = useState<Filter>({ col: '', op: 'eq', val: '' });
  const [sort, setSort] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(100);
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [cols, setCols] = useState<string[]>([]);

  useEffect(() => { setFilters([]); setSort(null); setOffset(0); setCols([]); }, [table]);
  const params = () => {
    const u = new URLSearchParams();
    for (const f of filters) u.append('f', `${f.col}.${f.op}.${f.val}`);
    if (sort) u.set('sort', sort);
    return u;
  };
  useEffect(() => {
    const u = params(); u.set('offset', String(offset)); u.set('limit', String(limit));
    setLoading(true); setErr(null);
    let live = true;
    apiGet(`/api/raw/${table}?${u}`)
      .then(j => { if (!live) return; setData(j); if (j.rows.length) setCols(Object.keys(j.rows[0])); }, e => live && setErr(String(e.message)))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [table, JSON.stringify(filters), sort, offset, limit]);

  const addFilter = () => { if (draft.col && draft.val !== '') { setFilters([...filters, draft]); setDraft({ ...draft, val: '' }); setOffset(0); } };
  const csvUrl = () => { const u = params(); u.set('max', '100000'); return `/api/raw/${table}/csv?${u}`; };
  const total = data?.total;

  return (
    <div className="grid">
      <Card className="c12" title="Raw data explorer" sub="read-only access to every warehouse table and view · server-side filtering, sorting and paging">
        <div className="tbl-bar">
          <label className="ctl">Table <select value={table} onChange={e => set({ table: e.target.value })}>{(tables.data ?? [table]).map(t => <option key={t}>{t}</option>)}</select></label>
          <span className="dim">|</span>
          <select className="search" value={draft.col} onChange={e => setDraft({ ...draft, col: e.target.value })} style={{ height: 28 }}><option value="">column…</option>{cols.map(c => <option key={c}>{c}</option>)}</select>
          <select className="search" value={draft.op} onChange={e => setDraft({ ...draft, op: e.target.value })} style={{ height: 28 }}>{OPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <input className="search" placeholder="value (e.g. 2024-06-28, AAPL, null)" value={draft.val} onChange={e => setDraft({ ...draft, val: e.target.value })} onKeyDown={e => e.key === 'Enter' && addFilter()} />
          <button className="btn" onClick={addFilter}>Add filter</button>
          {filters.map((f, i) => <span key={i} className="chip">{f.col} {OPS.find(o => o[0] === f.op)?.[1]} {f.val}<button onClick={() => { setFilters(filters.filter((_, j) => j !== i)); setOffset(0); }}>×</button></span>)}
          <span style={{ flex: 1 }} />
          <button className="btn" title="Exports up to 100,000 rows with the current filters and sort" onClick={() => apiGet<string>(csvUrl(), true).then(t => saveCsv(table, t))}><Icon n="download" s={14} />{SNAPSHOT ? 'Copy CSV (filtered)' : 'CSV (filtered)'}</button>
        </div>
        {SNAPSHOT && <div className="dim" style={{ marginBottom: 8 }}>Snapshot: holdings tables show the latest session unless you filter on as_of_date or security_id; price tables show one listing unless you filter on security_id or series_id.</div>}
        {err && <ErrorBox error={err} />}
        <div className="tbl-wrap" style={{ maxHeight: 'calc(100vh - 260px)', opacity: loading ? 0.6 : 1 }}>
          {!data && loading ? <Loading /> : data && (
            <table className="tbl">
              <thead><tr>{cols.map(c => <th key={c} className={typeof data.rows[0]?.[c] === 'number' ? 'n' : ''} onClick={() => { setSort(sort === `${c}.asc` ? `${c}.desc` : `${c}.asc`); setOffset(0); }}>{c}{sort === `${c}.asc` ? ' ▲' : sort === `${c}.desc` ? ' ▼' : ''}</th>)}</tr></thead>
              <tbody>{data.rows.map((r: any, i: number) => <tr key={i}>{cols.map(c => <td key={c} className={typeof r[c] === 'number' ? 'n' : ''} title={r[c] != null ? String(typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c]) : ''}>{r[c] == null ? <span className="dim">null</span> : typeof r[c] === 'object' ? JSON.stringify(r[c]) : String(r[c])}</td>)}</tr>)}</tbody>
            </table>
          )}
          {data && !data.rows.length && <div className="empty">No rows</div>}
        </div>
        <div className="tbl-bar" style={{ marginTop: 8 }}>
          <button className="btn" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>‹ Prev</button>
          <span className="muted">Rows {fmt.num(offset + 1)}–{fmt.num(offset + (data?.rows.length ?? 0))} of {total == null ? '?' : `${data?.countKind === 'estimate' ? '~' : ''}${fmt.num(total)}`}</span>
          <button className="btn" disabled={!data || data.rows.length < limit} onClick={() => setOffset(offset + limit)}>Next ›</button>
          <label className="ctl">Page size <select value={limit} onChange={e => { setLimit(Number(e.target.value)); setOffset(0); }}>{[50, 100, 250, 500, 1000].map(n => <option key={n}>{n}</option>)}</select></label>
        </div>
      </Card>
    </div>
  );
}
