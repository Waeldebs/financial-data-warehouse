import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import { api } from '../src/api.ts';
import { fixture } from './fixture.ts';

let server: Server, base = '';
const get = async (p: string) => { const r = await fetch(base + p); assert.equal(r.status, 200, `${p} -> ${r.status}`); return r.json() as Promise<any>; };

before(async () => {
  const app = express(); app.use('/api', api(fixture()));
  await new Promise<void>(ok => { server = app.listen(0, '127.0.0.1', () => ok()); });
  const a = server.address(); base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
after(() => server.close());

test('daily: breadth counts every priced equity, warrants excluded', async () => {
  const d = await get('/api/daily?date=2024-01-03');
  assert.deepEqual(d.rows.map((r: any) => r.ticker).sort(), ['AAA', 'BBB']);
  assert.equal(d.breadth.up + d.breadth.down + d.breadth.flat, d.rows.filter((r: any) => r.ret != null).length);
  assert.deepEqual(d.breadth, { up: 1, down: 1, flat: 0 });
});

test('daily: contributions reproduce the index return', async () => {
  const d = await get('/api/daily?date=2024-01-04');
  const c = d.rows.filter((r: any) => r.contribution != null);
  const sum = c.reduce((a: number, r: any) => a + r.contribution, 0), wsum = c.reduce((a: number, r: any) => a + r.weight_prev, 0);
  assert.ok(Math.abs(sum / wsum - d.indexReturn) < 1e-5);
});

test('daily: first session asks are flagged', async () => {
  const d = await get('/api/daily?date=2024-01-02');
  assert.equal(d.firstSessionAsked, '2024-01-02'); assert.equal(d.date, '2024-01-03');
});

test('overview: inverted range is swapped, not collapsed', async () => {
  const a = await get('/api/overview?start=2024-01-05&end=2024-01-02'), b = await get('/api/overview?start=2024-01-02&end=2024-01-05');
  assert.equal(a.start, '2024-01-02'); assert.equal(a.kpi.periodReturn, b.kpi.periodReturn);
});

test('futures: period returns and correlation are consistent', async () => {
  const f = await get('/api/futures?start=2024-01-02&end=2024-01-05');
  assert.ok(Math.abs(f.kpi.retFutures - (4823.5 / 4800 - 1)) < 1e-6);
  assert.equal(f.series.length, 4);
  assert.ok(f.kpi.corrIndex <= 1 && f.kpi.corrIndex >= -1);
});

test('risk: every benchmark answers; index shares sum to 1', async () => {
  for (const b of ['index', 'futures', 'spx']) {
    const r = await get(`/api/risk?start=2024-01-02&end=2024-01-05&bench=${b}`);
    assert.equal(r.bench.key, b);
    if (b === 'index') assert.ok(Math.abs(r.sectors.reduce((a: number, s: any) => a + s.riskShare, 0) - 1) < 1e-5);
  }
});

test('responses are idempotent: same request, same body', async () => {
  for (const p of ['/api/daily?date=2024-01-04', '/api/risk?bench=index', '/api/overview']) assert.deepEqual(await get(p), await get(p));
});
