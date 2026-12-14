import React, { useMemo, useState } from 'react';
import { useApi, useApp, q, fmt, cls, kindColor, KIND_SHORT, themeInk } from '../lib.tsx';
import { Card, Chart, DataTable, Kpi, PageSkeleton, ErrorBox } from '../components.tsx';
import { SecurityPicker } from './Stock.tsx';

const KINDS = ['earnings', 'annual', 'quarterly', 'leadership', 'deal', 'capital', 'risk', 'vote', 'disclosure', 'other'];
// FNSPID headlines carry a date only (stored at 00:00 UTC): show the date, not a fake 20:00 ET time.
const dateOnly = (ts: string) => /T00:00(:00(\.0+)?)?(Z|\+00(:?00)?)$/.test(ts);
const pubTime = (ts: string | null) => (ts && dateOnly(ts) ? new Date(ts).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) + ' (date only)' : time(ts));
const time = (ts: string | null) => (ts ? new Date(ts).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' ET' : '—');

export function KindTag({ kind }: { kind: string }) {
  const { theme } = useApp();
  return <span className="tag" style={{ borderColor: kindColor(kind, theme), color: themeInk(theme).ink }}><span style={{ color: kindColor(kind, theme) }}>▲</span> {KIND_SHORT[kind] ?? kind}</span>;
}

/** Filings (and headlines, when loaded) as a filterable list. */
/** Filings list. Uncontrolled: chips filter the given rows. Controlled (counts + selected + onChange): chips show
 *  whole-period counts and the caller filters on the server, so counts and rows always agree. */
export function EventList({ rows, headlines = [], headlinesError, csvName, showTicker = true, maxHeight = 420, counts: fullCounts, selected, onChange }: {
  rows: any[]; headlines?: any[]; headlinesError?: string | null; csvName: string; showTicker?: boolean; maxHeight?: number;
  counts?: Record<string, number>; selected?: Set<string>; onChange?: (s: Set<string>) => void;
}) {
  const { openStock } = useApp();
  const [own, setOwn] = useState<Set<string>>(new Set());
  const kinds = selected ?? own, setKinds = (f: (s: Set<string>) => Set<string>) => (onChange ? onChange(f(kinds)) : setOwn(f));
  const localCounts = useMemo(() => { const c: Record<string, number> = {}; for (const r of rows) c[r.kind] = (c[r.kind] ?? 0) + 1; return c; }, [rows]);
  const counts = fullCounts ?? localCounts;
  const shown = !onChange && kinds.size ? rows.filter(r => kinds.has(r.kind)) : rows;
  const toggle = (k: string) => setKinds(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const cols = [
    { key: 'session', label: 'Session', width: 96, render: (r: any) => r.session ?? <span className="dim" title="Filed after the last session in the warehouse">next session</span> },
    { key: 'accepted', label: 'Filed (ET)', render: (r: any) => time(r.accepted), csv: (r: any) => r.accepted },
    ...(showTicker ? [{ key: 'ticker', label: 'Ticker', render: (r: any) => <a onClick={e => { e.stopPropagation(); openStock(r.security_id); }}><b>{r.ticker}</b></a> }, { key: 'name', label: 'Name' }] : []),
    { key: 'kind', label: 'Type', render: (r: any) => <KindTag kind={r.kind} />, csv: (r: any) => r.kind },
    { key: 'title', label: 'Filing', render: (r: any) => <a href={r.url} target="_blank" rel="noreferrer" title={r.title}>{r.title}</a> },
    { key: 'form', label: 'Form' },
    ...(rows.some(r => r.ret !== undefined) ? [{ key: 'ret', label: 'Day return', num: true, render: (r: any) => <span className={cls(r.ret)}>{fmt.ret(r.ret)}</span> }] : []),
    { key: 'url', label: 'URL', csv: (r: any) => r.url, render: (r: any) => <a href={r.url} target="_blank" rel="noreferrer">SEC ↗</a> },
  ];
  return (
    <div>
      <div className="row" style={{ marginBottom: 8 }}>
        {KINDS.filter(k => counts[k]).map(k => (
          <button key={k} className={`chipbtn ${kinds.has(k) ? 'on' : ''}`} onClick={() => toggle(k)}><KindTag kind={k} /> {counts[k]}</button>
        ))}
        {kinds.size > 0 && <button className="btn" onClick={() => setKinds(() => new Set())}>Clear</button>}
        <span className="dim" style={{ fontSize: 11 }}>{fullCounts ? 'counts for the whole period' : 'counts for the rows listed'}</span>
      </div>
      {rows.length ? <DataTable rows={shown} cols={cols as any} csvName={csvName} maxHeight={maxHeight} /> : <div className="empty">No SEC filings in this period.</div>}
      {headlines.length > 0 ? (
        <div style={{ marginTop: 12 }}>
          <div className="dim" style={{ fontSize: 11, marginBottom: 4 }}>{headlines.length} company headlines (one row per article and company, so an article tagged to two companies counts twice)</div>
          <DataTable rows={headlines} csvName={`${csvName}_headlines`} maxHeight={320} cols={[
            { key: 'published_at', label: 'Published (ET)', render: (r: any) => pubTime(r.published_at), csv: (r: any) => r.published_at },
            ...(showTicker ? [{ key: 'ticker', label: 'Ticker' }] : []),
            { key: 'headline', label: 'Headline', render: (r: any) => (r.url ? <a href={r.url} target="_blank" rel="noreferrer" title={r.headline}>{r.headline}</a> : r.headline) },
            { key: 'publisher', label: 'Publisher' },
            ...(headlines.some(h => h.ret !== undefined) ? [{ key: 'ret', label: 'Day return', num: true, render: (r: any) => <span className={cls(r.ret)}>{fmt.ret(r.ret)}</span> }] : []),
          ] as any} />
        </div>
      ) : headlinesError ? <div className="err" style={{ marginTop: 8 }}>Headlines unavailable right now: {headlinesError}</div>
        : <div className="dim" style={{ marginTop: 8, fontSize: 12 }}>No news headlines for this period. Headlines (FNSPID) cover about 2019 to 2023 and are still being ingested.</div>}
    </div>
  );
}

export function Events() {
  const { s, set, theme } = useApp();
  const [sid, setSid] = useState<{ id: number; ticker: string } | null>(null);
  const [term, setTerm] = useState('');
  const [kinds, setKinds] = useState<Set<string>>(new Set());
  const d = useApi<any>(q('events', { start: s.start, end: s.end, security_id: sid?.id, sector: s.sector ?? undefined, q: term || undefined, kinds: [...kinds].join(',') || undefined, limit: 3000 }));
  const cov = useApi<any>(q('events/coverage', {}));
  const data = d.data, c = cov.data;

  const timeline = useMemo(() => {
    if (!data) return null;
    const t = themeInk(theme), months = data.monthly.map((m: any) => m.month);
    const ks = KINDS.filter(k => data.monthly.some((m: any) => m[k]));
    return {
      tooltip: { trigger: 'axis', confine: true, formatter: (ps: any[]) => `<b>${ps[0]?.axisValue}</b><br/>` + ps.filter(p => p.value).map(p => `${p.marker}${p.seriesName} <b style="float:right;margin-left:12px">${p.value}</b>`).join('<br/>') },
      legend: { type: 'plain', top: 0, itemGap: 8, textStyle: { fontSize: 11 } },
      grid: { left: 44, right: 12, top: 52, bottom: 28 },
      xAxis: { type: 'category', data: months },
      yAxis: { type: 'value', splitLine: { lineStyle: { color: t.grid } } },
      series: ks.map(k => ({ name: KIND_SHORT[k], type: 'bar', stack: 'k', barCategoryGap: '20%', color: kindColor(k, theme), data: data.monthly.map((m: any) => m[k] ?? 0) })),
    };
  }, [data, theme]);

  if (d.error) return <div className="grid"><div className="c12"><ErrorBox error={d.error} /></div></div>;
  if (!data) return <PageSkeleton text="Loading SEC filings" />;
  const bk = data.byKind;
  return (
    <div className="grid">
      <div className="c12 row">
        <div style={{ flex: "none" }}><SecurityPicker onPick={x => setSid({ id: x.security_id, ticker: x.ticker })} placeholder="Filter by company…" /></div>
        {sid && <span className="chip">{sid.ticker}<button onClick={() => setSid(null)}>×</button></span>}
        <input className="search" placeholder="Search titles (e.g. restructuring, CEO)…" value={term} onChange={e => setTerm(e.target.value)} style={{ width: 280 }} />
        <span style={{ flex: 1 }} />
        <span className="muted">Period <b>{data.start}</b> → <b>{data.end}</b>{s.sector ? ` · ${s.sector}` : ''}</span>
      </div>
      {data.filingsStatus?.error && <div className="c12 err">SEC filings partly unavailable: {data.filingsStatus.failed.length ? `${data.filingsStatus.failed.length} companies failed to load` : 'the filings read failed'} ({data.filingsStatus.error}). The server retries on its next refresh.</div>}
      <div className="c12 kpis">
        <Kpi label="Filings in period" value={fmt.num(Object.values(data.byKind as Record<string, number>).reduce((a, b) => a + b, 0))} delta={`company links · list shows ${fmt.num(data.rows.length)} of ${fmt.num(data.total)} matching`} />
        <Kpi label="Earnings releases" value={fmt.num(bk.earnings)} delta="8-K item 2.02" />
        <Kpi label="Leadership changes" value={fmt.num(bk.leadership)} delta="8-K item 5.02" />
        <Kpi label="M&A / agreements" value={fmt.num(bk.deal)} delta="items 1.01, 1.02, 2.01, 5.01" />
        <Kpi label="Red flags" value={fmt.num(bk.risk)} cls={bk.risk ? 'down' : ''} delta="impairment, restatement, auditor change, delisting, cyber" />
        <Kpi label="SEC coverage" value={c ? `${c.withFilings} / ${c.constituents}` : '—'} delta={c ? `current constituents with filings · last filed ${c.lastFiled}` : 'loading'} />
      </div>

      <Card className="c8" title="Filings per month" sub="by event type · click legend to hide a type">
        <Chart option={timeline} height={300} />
      </Card>
      <Card className="c4" title="Coverage" note={data.note}>
        {!c ? <div className="loading">Checking coverage</div> : (
          <table className="tbl"><tbody>
            <tr><td className="muted">SEC filings</td><td style={{ whiteSpace: 'normal' }}>{fmt.num(c.uniqueFilings)} unique filings · {fmt.num(c.filings)} company links · {fmt.num(c.companies)} companies</td></tr>
            <tr><td className="muted">Per year</td><td style={{ whiteSpace: 'normal' }}>{Object.entries(c.years).sort().map(([y, n]) => `${y}: ${fmt.num(n as number)}`).join(' · ')}</td></tr>
            <tr><td className="muted">Last filing</td><td>{c.lastFiled}</td></tr>
            <tr><td className="muted">Constituents without filings</td><td style={{ whiteSpace: 'normal' }}>{c.missing.length ? c.missing.map((m: any) => m.ticker).join(', ') : 'none'}</td></tr>
            <tr><td className="muted">News headlines</td><td style={{ whiteSpace: 'normal' }}>{c.news?.rows ? `${fmt.num(c.news.rows)} rows · ${c.news.first?.slice(0, 10)} → ${c.news.last?.slice(0, 10)}` : 'not loaded yet (ingestion in progress)'}</td></tr>
          </tbody></table>
        )}
      </Card>
      <Card className="c12" title="Events" sub={`${fmt.num(data.rows.length)} shown · newest first · click a ticker to open the stock`}>
        <EventList rows={data.rows} headlines={data.headlines} headlinesError={data.headlinesError} counts={data.byKind} selected={kinds} onChange={setKinds} csvName={`sec_events_${data.start}_${data.end}`} maxHeight={560} />
      </Card>
    </div>
  );
}
