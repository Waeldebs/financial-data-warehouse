import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { Warehouse } from './warehouse.ts';
import { api } from './api.ts';

const PORT = Number(process.env.PORT ?? 8787);
const REFRESH_MIN = Number(process.env.REFRESH_MINUTES ?? 60);
const w = new Warehouse();
const app = express();
app.disable('x-powered-by');
app.use('/api', api(w));

const dist = path.resolve(import.meta.dirname, '../../dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { maxAge: '1h', index: false }));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.listen(PORT, () => console.log(`S&P 500 dashboard API on http://localhost:${PORT}`));

const refresh = () => w.load({ onProgress: s => console.log(`[warehouse] ${s}`) }).catch(e => console.error('[warehouse] load failed', e.message));
refresh();
// Pick up new or reloaded dates from the ingestion pipeline (only changed dates/series are refetched).
if (REFRESH_MIN > 0) setInterval(() => { if (w.status !== 'loading') refresh(); }, REFRESH_MIN * 60_000);
