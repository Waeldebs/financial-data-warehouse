import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moments, rolling, riskReport } from '../src/risk.ts';
import { Writer, Reader } from '../src/codec.ts';
import { fixture } from './fixture.ts';
import { classify, filingTitle, filingUrl } from '../src/events.ts';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('moments: beta 2, correlation 1, pairwise NaN skipped', () => {
  const y = [0.01, -0.02, 0.03, 0.005, NaN], x = y.map(v => 2 * v);
  const m = moments(x, y);
  assert.equal(m.n, 4); close(m.beta, 2); close(m.corr, 1);
});

test('moments: uncorrelated series and too-few observations', () => {
  close(moments([1, -1, 1, -1], [1, 1, -1, -1]).corr, 0);
  assert.ok(Number.isNaN(moments([1, 2], [1, 2]).beta));
});

test('rolling: first window-1 points are null', () => {
  const r = rolling([0.01, 0.02, -0.01, 0.03, 0.0], [0.01, 0.01, -0.02, 0.02, 0.01], 3);
  assert.deepEqual(r.vol.slice(0, 2), [null, null]);
  assert.ok(r.vol[2]! > 0 && r.beta[4] != null);
});

test('codec round-trip keeps values and NaN', () => {
  const wr = new Writer();
  wr.ints([1, -2, 3]); wr.delta([100.1234, 101.5, NaN, 99.0001], 1e4); wr.fixed([0.5, NaN, -1.25], 1e6);
  const rd = new Reader(wr.bytes().slice().buffer);
  assert.deepEqual([...rd.ints()], [1, -2, 3]);
  const d = rd.delta(1e4); close(d[0], 100.1234, 1e-9); close(d[1], 101.5); assert.ok(Number.isNaN(d[2])); close(d[3], 99.0001, 1e-9);
  const f = rd.fixed(1e6); close(f[0], 0.5); assert.ok(Number.isNaN(f[1])); close(f[2], -1.25);
});

test('core: instrument lines use the latest name (when-issued history is not a warrant)', () => {
  const w = fixture();
  assert.ok(w.instrumentLines.has(3), 'warrant excluded');
  assert.ok(!w.instrumentLines.has(2), 'BBB traded when-issued once but is a normal stock now');
});

test('core: reconstructed index return = weighted Yahoo returns over covered equities', () => {
  const w = fixture();
  // day 1: (60*0.10 + 30*-0.10)/90 ; warrant has no price so is not covered
  close(w.indexRet[1], (60 * 0.1 + 30 * -0.1) / 91 * 91 / 90);
  close(w.indexCov[1], 90 / 91);
  close(w.sectorRet.get('Energy')![2], 0.2);
});

test('core: futures aligned on sessions', () => {
  const w = fixture();
  const f = w.futuresOnSessions('price_1m');
  assert.deepEqual([...f], [4800, 4848, 4799.5, 4823.5]);
});

test('risk: sector variance shares sum to 1 against the proxy index', () => {
  const w = fixture();
  const r = riskReport(w, { key: 'index', label: 'idx', ret: w.indexRet, note: '' }, 0, 3, { window: 2 });
  close(r.sectors.reduce((a, s) => a + (s.riskShare ?? 0), 0), 1, 1e-5);
  close(r.stats.worstDay!, Math.min(...[...w.indexRet].filter(Number.isFinite)), 1e-6);
});

test('core is deterministic: two derives give identical panels (idempotent)', () => {
  const a = fixture(), b = fixture();
  b.derive();
  assert.deepEqual([...a.indexRet], [...b.indexRet]);
  assert.deepEqual(a.changes, b.changes);
  assert.deepEqual([...a.instrumentLines], [...b.instrumentLines]);
});

test('events: 8-K items classify into event kinds; exhibits never decide', () => {
  assert.equal(classify({ form: '8-K', items: ['2.02', '9.01'] }), 'earnings');
  assert.equal(classify({ form: '8-K', items: ['9.01', '5.02'] }), 'leadership');
  assert.equal(classify({ form: '8-K/A', items: ['4.02'] }), 'risk');
  assert.equal(classify({ form: '10-K/A', items: null }), 'annual');
  assert.equal(classify({ form: '8-K', items: ['9.01'] }), 'other');
  assert.equal(filingTitle({ form: '8-K', items: ['2.02', '9.01'] }), '8-K: Results of operations');
  assert.equal(filingUrl({ cik: 320193, accession_no: '0000320193-24-000123', primary_doc: 'a.htm' }), 'https://www.sec.gov/Archives/edgar/data/320193/000032019324000123/a.htm');
});

test('events: duplicate accession rows are indexed once per company', () => {
  const w = fixture();
  assert.equal(w.filingsByCo.get(2)!.length, 1);
  assert.equal(w.filingsBySession.get('2024-01-04')!.length, 2);
});
