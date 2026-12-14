import React, { useMemo, useState } from 'react';
import { useApi, useApp, fmt, seriesColor, themeInk } from '../lib.tsx';
import { Card, Chart, DataTable, Kpi, Loading, PageSkeleton, ErrorBox } from '../components.tsx';

export function Quality() {
  const { theme, openStock } = useApp();
  const qd = useApi<any>('/api/quality');
  const [disc, setDisc] = useState<any | null>(null);
  const dd = useApi<any[]>(disc ? `/api/quality/discrepancy/${disc.security_id}` : null);
  const t = themeInk(theme);
  const d = qd.data;

  const covOpt = useMemo(() => d && {
    tooltip: { trigger: 'axis', valueFormatter: (v: number) => (v == null ? '—' : `${v.toFixed(2)}%`) }, legend: { top: 0 },
    grid: { left: 48, right: 16, top: 30, bottom: 56 },
    xAxis: { type: 'category', data: d.coverage.map((x: any) => x.date), boundaryGap: false },
    yAxis: { type: 'value', min: (v: any) => Math.floor(v.min - 1), max: 100, axisLabel: { formatter: (v: number) => `${v}%` } },
    dataZoom: [{ type: 'inside' }, { type: 'slider' }],
    series: [
      { name: 'Equity weight with Yahoo prices', type: 'line', showSymbol: false, data: d.coverage.map((x: any) => x.yahooCoverage == null ? null : x.yahooCoverage * 100), color: seriesColor(0, theme), lineStyle: { width: 1.6 } },
    ],
  }, [d, theme]);
  const cntOpt = useMemo(() => d && {
    tooltip: { trigger: 'axis' }, legend: { top: 0 }, grid: { left: 44, right: 16, top: 30, bottom: 56 },
    xAxis: { type: 'category', data: d.coverage.map((x: any) => x.date), boundaryGap: false },
    yAxis: { type: 'value', scale: true },
    dataZoom: [{ type: 'inside' }, { type: 'slider' }],
    series: [
      { name: 'All holding lines', type: 'line', showSymbol: false, data: d.coverage.map((x: any) => x.rows), color: seriesColor(1, theme), lineStyle: { width: 1.4 } },
      { name: 'Equities', type: 'line', showSymbol: false, data: d.coverage.map((x: any) => x.equities), color: seriesColor(0, theme), lineStyle: { width: 1.6 } },
    ],
  }, [d, theme]);
  const pubOpt = useMemo(() => {
    if (!d) return null;
    const rows = d.coverage.filter((x: any) => x.publishedRows > 0);
    return {
      tooltip: { trigger: 'axis', formatter: (ps: any[]) => { const r = rows[ps[0].dataIndex]; return `<b>${r.date}</b><br/>Max |published − derived| <b>${r.maxPubDiff?.toFixed(4)} pp</b><br/>Equity rows with a published weight: ${r.publishedRows} of ${r.equities}`; } },
      grid: { left: 56, right: 16, top: 14, bottom: 56 },
      xAxis: { type: 'category', data: rows.map((x: any) => x.date), boundaryGap: false },
      yAxis: { type: 'value', name: 'pp', axisLabel: { formatter: (v: number) => v.toFixed(3) } },
      dataZoom: [{ type: 'inside' }, { type: 'slider' }],
      series: [{ name: 'Max abs diff (pp)', type: 'line', showSymbol: false, data: rows.map((x: any) => x.maxPubDiff), color: seriesColor(3, theme), lineStyle: { width: 1.4 } }],
    };
  }, [d, theme]);
  const discOpt = useMemo(() => dd.data && {
    tooltip: { trigger: 'axis' }, legend: { top: 0 }, grid: [{ left: 56, right: 16, top: 30, height: '50%' }, { left: 56, right: 16, top: '70%', bottom: 28 }],
    xAxis: [{ type: 'category', data: dd.data.map(x => x.trade_date), axisLabel: { show: false } }, { type: 'category', gridIndex: 1, data: dd.data.map(x => x.trade_date) }],
    yAxis: [{ type: 'value', scale: true }, { type: 'value', gridIndex: 1, name: 'diff %', axisLabel: { formatter: (v: number) => `${v}%` } }],
    axisPointer: { link: [{ xAxisIndex: 'all' }] }, dataZoom: [{ type: 'inside', xAxisIndex: [0, 1] }],
    series: [
      { name: 'IVV price', type: 'line', showSymbol: false, data: dd.data.map(x => x.ivv_close), color: seriesColor(0, theme) },
      { name: 'Yahoo close (split-unadjusted)', type: 'line', showSymbol: false, data: dd.data.map(x => x.yahoo_close_unadjusted), color: seriesColor(1, theme), lineStyle: { type: 'dashed' } },
      { name: 'Diff %', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: dd.data.map(x => x.diff_pct), color: t.down, barMaxWidth: 3 },
    ],
  }, [dd.data, theme]);

  if (qd.error) return <ErrorBox error={qd.error} />;
  if (!d) return <PageSkeleton text="Auditing warehouse" />;
  const S = d.summary;
  const usedPct = S.dbBytes ? (S.dbBytes / S.dbLimitBytes) * 100 : null;
  return (
    <div className="grid">
      <div className="c12 kpis">
        <Kpi label="IVV sessions loaded" value={fmt.num(S.sessions)} delta={`${S.first} → ${S.last}`} />
        <Kpi label="Missing / stale dates" value={fmt.num((S.ledger.no_data ?? 0) + (S.ledger.stale_snapshot ?? 0))} delta={`${S.ledger.no_data ?? 0} no data (incl. weekends/holidays) · ${S.ledger.stale_snapshot ?? 0} stale holiday snapshots`} />
        <Kpi label="Securities" value={fmt.num(S.securities)} delta={`${S.equities} equities`} />
        <Kpi label="Yahoo price mapping" value={`${S.priceStatus.verified ?? 0} verified`} delta={`${S.priceStatus.not_found ?? 0} not found · ${S.priceStatus.delisted_stub ?? 0} delisted (Yahoo 1-day stub) · ${S.priceStatus.mismatch ?? 0} real mismatch`} />
        <Kpi label="Database storage" value={fmt.bytes(S.dbBytes)} delta={usedPct != null ? `${usedPct.toFixed(0)}% of 500 MB free-plan limit` : ''} cls={usedPct != null && usedPct > 85 ? 'down' : ''} />
        <Kpi label="Last ingestion" value={S.lastHoldingsLoad?.slice(0, 10) ?? '—'} delta={`holdings ${S.lastHoldingsLoad?.slice(11, 16) ?? ''} UTC · prices ${S.lastPriceFetch?.slice(0, 16).replace('T', ' ') ?? ''} UTC · cache ${S.dashboardCache?.slice(11, 16)} UTC`} />
      </div>

      <Card className="c6" title="Historical price coverage" sub="share of IVV equity weight with a verified Yahoo return">
        <Chart option={covOpt} height={280} />
      </Card>
      <Card className="c6" title="Observations per session" sub="holding lines and equities per IVV date">
        <Chart option={cntOpt} height={280} />
      </Card>
      <Card className="c6" title="Published vs calculated weights" sub={`from ${S.publishedFrom ?? '—'} (iShares publishes no weights earlier)`} note="Derived weight = units × price / fund total (cash lines 1/100, futures 0). Published weights are rounded to 2 dp by iShares.">
        <Chart option={pubOpt} height={260} />
      </Card>
      <Card className="c6" title="Storage & tables" sub="row counts are planner estimates for large tables">
        <div style={{ marginBottom: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}><span className="muted">Database size</span><b>{fmt.bytes(S.dbBytes)} / 500 MB</b></div>
          <div style={{ height: 8, background: 'var(--surface-3)', borderRadius: 4, marginTop: 4 }}><div style={{ width: `${Math.min(100, usedPct ?? 0)}%`, height: '100%', borderRadius: 4, background: (usedPct ?? 0) > 85 ? t.down : (usedPct ?? 0) > 70 ? '#fbb315' : seriesColor(0, theme) }} /></div>
        </div>
        <DataTable rows={d.tables} search={false} maxHeight={200} cols={[{ key: 'table', label: 'Table' }, { key: 'rows', label: 'Rows', num: true, render: (r: any) => fmt.num(r.rows) }]} />
      </Card>

      <Card className="c6" title="Securities without Yahoo prices" sub="IVV-reported prices remain available (ivv_security_prices)">
        <DataTable rows={d.unmapped} csvName="unmapped_securities" initialSort={['ivv_days', 'desc']} maxHeight={360} onRow={(r: any) => openStock(r.security_id)}
          cols={[{ key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> }, { key: 'name', label: 'Name' },
            { key: 'status', label: 'Status', render: (r: any) => r.status === 'mismatch' && r.reason === 'stub_only' ? <span className="tag" title="Yahoo keeps only a 1-day stub for this delisted ticker">delisted stub</span> : <span className={`tag ${r.status === 'mismatch' ? 'warn' : 'bad'}`}>{r.status === 'mismatch' ? 'real mismatch' : r.status}</span> }, { key: 'reason', label: 'Reason' },
            { key: 'ivv_days', label: 'IVV days', num: true }, { key: 'last_held', label: 'Last held' }, { key: 'tried_symbols', label: 'Tried', value: (r: any) => (r.tried_symbols ?? []).join(' ') }]} />
      </Card>
      <Card className="c6" title="Price discrepancies" sub="Yahoo vs IVV close, days > 1% apart · click to inspect">
        <DataTable rows={d.discrepancies} csvName="price_discrepancies" initialSort={['discrepancy_days', 'desc']} maxHeight={360} onRow={(r: any) => setDisc(r)} selected={(r: any) => r.security_id === disc?.security_id}
          cols={[{ key: 'ticker', label: 'Ticker', render: (r: any) => <b>{r.ticker}</b> }, { key: 'symbol', label: 'Yahoo' }, { key: 'overlap_days', label: 'Overlap', num: true },
            { key: 'discrepancy_days', label: '>1% days', num: true }, { key: 'match_pct', label: 'Match %', num: true, render: (r: any) => fmt.num(r.match_pct, 2) }, { key: 'median_diff_pct', label: 'Median diff %', num: true, render: (r: any) => fmt.num(r.median_diff_pct, 4) }, { key: 'missing_days', label: 'Missing', num: true }]} />
      </Card>
      {disc && (
        <Card className="c12" title={`Price check · ${disc.ticker}`} sub={`IVV close vs Yahoo close (split-unadjusted) · ${disc.name ?? ''}`} tools={<button className="btn" onClick={() => setDisc(null)}>Close</button>}>
          {dd.loading ? <Loading /> : dd.error ? <ErrorBox error={dd.error} /> : <Chart option={discOpt} height={340} />}
        </Card>
      )}

      <Card className="c12" title="Dates without a usable snapshot" sub="no_data = iShares returned no holdings (weekends, holidays, source gaps) · stale = holiday file identical to previous session">
        <DataTable rows={d.missingDates.filter((x: any) => !isWeekend(x.date))} csvName="missing_dates" initialSort={['date', 'desc']} maxHeight={300}
          extra={<span className="dim">weekends hidden</span>}
          cols={[{ key: 'date', label: 'Date' }, { key: 'weekday', label: 'Day', value: (r: any) => new Date(r.date + 'T00:00:00Z').toUTCString().slice(0, 3) }, { key: 'status', label: 'Status', render: (r: any) => <span className={`tag ${r.status === 'loaded' ? 'warn' : 'bad'}`}>{r.status === 'loaded' ? 'stale snapshot' : r.status}</span> }, { key: 'row_count', label: 'Rows', num: true }]} />
      </Card>
    </div>
  );
}
const isWeekend = (d: string) => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w === 0 || w === 6; };
