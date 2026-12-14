/** Runs the snapshot export twice and checks the binary files are byte-identical (idempotent export). */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const run = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-'));
  execFileSync(process.execPath, ['--import', 'tsx', 'server/scripts/export-snapshot.ts', dir], { stdio: 'ignore', env: process.env });
  const out: Record<string, string> = {};
  for (const f of ['holdings.bin.gz', 'prices.bin.gz', 'ohlcv.bin.gz', 'events.json.gz', 'news.json.gz']) out[f] = createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
  const meta = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'meta.json.gz'))).toString());
  delete meta.exportedAt; delete meta.counts; delete meta.dbBytes;
  out['meta (minus timestamps/counts)'] = createHash('sha256').update(JSON.stringify(meta)).digest('hex');
  fs.rmSync(dir, { recursive: true });
  return out;
};
const a = run(), b = run();
let ok = true;
for (const k of Object.keys(a)) { const same = a[k] === b[k]; ok &&= same; console.log(same ? 'PASS' : 'FAIL', k, a[k].slice(0, 12), b[k].slice(0, 12)); }
process.exit(ok ? 0 : 1);
