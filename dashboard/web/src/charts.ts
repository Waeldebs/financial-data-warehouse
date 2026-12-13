/* Reusable ECharts option builders. Each takes plain data + theme and returns an option. */
import { fmt, retColor, sectorColor, seriesColor, themeInk } from './lib.tsx';

type Theme = 'dark' | 'light';
export interface Holding { security_id: number; ticker: string; name: string | null; sector: string | null; weight: number | null; ret?: number | null }

/** Market heatmap: sector -> company treemap, area = IVV weight, colour = period return (or sector colour). */
export function treemap(rows: Holding[], theme: Theme, opts: { colorBy: 'return' | 'sector'; sector?: string | null; retLim?: number }) {
  const t = themeInk(theme);
  const lim = opts.retLim ?? 0.2;
  const bySector = new Map<string, Holding[]>();
  for (const r of rows) {
    if (!r.weight || r.weight <= 0) continue;
    const s = r.sector ?? 'Unknown';
    if (opts.sector && s !== opts.sector) continue;
    if (!bySector.has(s)) bySector.set(s, []);
    bySector.get(s)!.push(r);
  }
  const total = [...bySector.values()].flat().reduce((a, b) => a + (b.weight ?? 0), 0);
  const small = (w: number | null) => (w ?? 0) / total < 0.006; // ~ under 40x30 px at the default size
  const data = [...bySector].map(([s, list]) => ({
    name: s, id: `sector:${s}`,
    value: list.reduce((a, b) => a + (b.weight ?? 0), 0),
    itemStyle: { borderColor: t.surface, borderWidth: 2, gapWidth: 1, color: opts.colorBy === 'sector' ? sectorColor(s, theme) : undefined },
    children: list.map(r => ({
      name: r.ticker, id: `sec:${r.security_id}`, value: r.weight, sid: r.security_id, full: r.name, ret: r.ret, sector: s,
      // the return line only on tiles big enough to hold it; mid-size tiles show the ticker alone
      full2: (r.weight ?? 0) / total >= 0.02,
      itemStyle: { color: opts.colorBy === 'return' ? retColor(r.ret, lim, theme) : sectorColor(s, theme), borderColor: t.surface },
      label: { show: !small(r.weight), color: opts.colorBy === 'return' && theme === 'light' && Math.abs((r.ret ?? 0) / lim) < 0.45 ? t.ink : '#fff' },
    })),
  }));
  return {
    tooltip: {
      formatter: (p: any) => {
        const d = p.data;
        if (d.sid == null) return `<b>${d.name}</b><br/>Weight ${fmt.pct(d.value)}`;
        return `<b>${d.name}</b> · ${d.full ?? ''}<br/>${d.sector}<br/>IVV weight <b>${fmt.pct(d.value, 3)}</b>${d.ret !== undefined ? `<br/>Period return <b>${fmt.ret(d.ret)}</b>` : ''}`;
      },
    },
    series: [{
      type: 'treemap', data, roam: false, nodeClick: false, breadcrumb: { show: false }, width: '100%', height: '100%', top: 0, left: 0,
      squareRatio: 0.75, leafDepth: 2, visibleMin: 30,
      // A label wider than its tile: turn it vertical on tall narrow tiles, otherwise shrink it.
      labelLayout: (p: any) => {
        const r = p.rect, l = p.labelRect;
        if (!r || !l || l.width <= r.width - 2) return {};
        if (r.height > r.width * 1.3 && l.width <= r.height - 2) return { rotate: 90 };
        return { fontSize: 9 };
      },
      label: { show: true, formatter: (p: any) => (p.data.sid == null ? '' : opts.colorBy === 'return' && p.data.ret != null && p.data.full2 ? `${p.name}\n${fmt.ret(p.data.ret, 1)}` : p.name), color: '#fff', fontSize: 11, lineHeight: 13, overflow: 'none' },
      upperLabel: { show: true, height: 18, color: t.ink, fontSize: 11, fontWeight: 600, backgroundColor: 'transparent' },
      levels: [
        { itemStyle: { borderColor: t.surface, borderWidth: 0, gapWidth: 3 }, upperLabel: { show: false } },
        { itemStyle: { borderColor: t.surface, borderWidth: 2, gapWidth: 1 }, upperLabel: { show: true, color: t.ink, backgroundColor: theme === 'dark' ? '#1a1e24' : '#eef0f3' } },
        { itemStyle: { borderColor: t.surface, borderWidth: 1, gapWidth: 1 } },
      ],
    }],
  };
}

/** Stacked area of weights over time (sectors or securities). */
export function stackedArea(dates: string[], series: { name: string; data: (number | null)[]; color?: string; id?: string; hidden?: boolean }[], theme: Theme, opts: { percent?: boolean; zoom?: boolean; selected?: string | null } = {}) {
  const hidden = Object.fromEntries(series.filter(s => s.hidden).map(s => [s.name, false]));
  return {
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'line' }, confine: true,
      formatter: (ps: any[]) => {
        const rows = [...ps].filter(p => p.value != null).sort((a, b) => b.value - a.value);
        const tot = rows.reduce((s, p) => s + (p.value ?? 0), 0);
        return `<b>${ps[0]?.axisValue}</b> · total ${fmt.pct(tot)}<br/>` + rows.map(p => `${p.marker}${p.seriesName} <b style="float:right;margin-left:16px">${fmt.pct(p.value)}</b>`).join('<br/>');
      },
    },
    legend: { type: 'plain', top: 0, selected: hidden, itemGap: 8, textStyle: { fontSize: 11 } },
    grid: { left: 48, right: 16, top: series.length > 6 ? 58 : 34, bottom: opts.zoom ? 56 : 28 },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${v}%` }, max: opts.percent ? 100 : undefined },
    dataZoom: opts.zoom ? [{ type: 'inside' }, { type: 'slider' }] : [{ type: 'inside' }],
    series: series.map((s, i) => ({
      name: s.name, id: s.id ?? s.name, type: 'line', stack: 'w', data: s.data, showSymbol: false, smooth: false, sampling: 'lttb',
      lineStyle: { width: 0.5 }, color: s.color ?? seriesColor(i, theme),
      areaStyle: { opacity: opts.selected && opts.selected !== s.name ? 0.25 : 0.85 },
      emphasis: { focus: 'series' },
    })),
  };
}

/** Rebased performance lines (100 = start). */
export function perfLines(dates: string[], series: { name: string; data: (number | null)[]; color?: string }[], theme: Theme, opts: { zoom?: boolean; area?: boolean; markArea?: [string, string] | null; log?: boolean } = {}) {
  const t = themeInk(theme);
  return {
    tooltip: {
      trigger: 'axis', confine: true,
      formatter: (ps: any[]) => `<b>${ps[0]?.axisValue}</b><br/>` + [...ps].sort((a, b) => (b.value ?? -1e9) - (a.value ?? -1e9)).map(p => `${p.marker}${p.seriesName} <b style="float:right;margin-left:16px">${p.value == null ? '—' : `${p.value.toFixed(2)} (${fmt.ret(p.value / 100 - 1)})`}</b>`).join('<br/>'),
    },
    legend: series.length > 1 ? { type: 'scroll', top: 0 } : undefined,
    grid: { left: 52, right: 16, top: series.length > 1 ? 34 : 14, bottom: opts.zoom ? 56 : 28 },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: { type: opts.log ? 'log' : 'value', scale: true, axisLabel: { formatter: (v: number) => v.toFixed(0) } },
    dataZoom: opts.zoom ? [{ type: 'inside' }, { type: 'slider' }] : [{ type: 'inside' }],
    series: series.map((s, i) => ({
      name: s.name, type: 'line', data: s.data, showSymbol: false, sampling: 'lttb', connectNulls: false,
      lineStyle: { width: 2 }, color: s.color ?? seriesColor(i, theme),
      areaStyle: opts.area && series.length === 1 ? { opacity: 0.12 } : undefined,
      markLine: i === 0 ? { silent: true, symbol: 'none', lineStyle: { color: t.axis, type: 'dashed' }, label: { show: false }, data: [{ yAxis: 100 }] } : undefined,
      markArea: i === 0 && opts.markArea ? { silent: true, itemStyle: { color: theme === 'dark' ? 'rgba(51,140,237,.08)' : 'rgba(37,125,224,.07)' }, data: [[{ xAxis: opts.markArea[0] }, { xAxis: opts.markArea[1] }]] } : undefined,
    })),
  };
}

/** Horizontal bars, e.g. best/worst returns or sector weights. */
export function hbars(items: { name: string; value: number | null; color?: string; id?: any; label?: string }[], theme: Theme, opts: { format: (v: number) => string; diverging?: boolean } ) {
  const t = themeInk(theme);
  return {
    tooltip: { trigger: 'item', formatter: (p: any) => `<b>${p.name}</b>${p.data.label ? ` · ${p.data.label}` : ''}<br/>${opts.format(p.value)}` },
    grid: { left: 8, right: 56, top: 6, bottom: 6, containLabel: true },
    xAxis: { type: 'value', axisLabel: { show: false }, splitLine: { show: false } },
    yAxis: { type: 'category', inverse: true, data: items.map(i => i.name), axisLine: { show: false }, axisLabel: { color: t.ink2, fontSize: 11 } },
    series: [{
      type: 'bar', barMaxWidth: 14, barCategoryGap: '30%',
      data: items.map(i => ({ value: i.value, id: i.id, label: i.label, itemStyle: { color: i.color ?? (opts.diverging ? ((i.value ?? 0) >= 0 ? t.up : t.down) : seriesColor(0, theme)), borderRadius: (i.value ?? 0) >= 0 ? [0, 3, 3, 0] : [3, 0, 0, 3] } })),
      label: { show: true, position: 'right', color: t.ink2, fontSize: 11, formatter: (p: any) => opts.format(p.value) },
    }],
  };
}
