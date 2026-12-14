/* Routes /api/* calls to the shared API code running on the in-browser snapshot. */
import { api } from '../../../server/src/api.ts';
import { snap, loadSnapshot, ensureOhlcv, ensureEvents } from './store.ts';

let router: any = null;
let loading: Promise<void> | null = null;
const NEEDS_OHLCV = /^\/(stock\/|quality\/discrepancy|raw\/(daily_prices|security_daily_prices|price_vs_ivv))/;

export async function localApi(url: string): Promise<{ status: number; body: any; text: string }> {
  const path = url.replace(/^\/api/, '');
  if (!loading) loading = loadSnapshot().catch(e => { snap.w.status = 'error'; snap.w.error = String(e?.message ?? e); });
  if (path.startsWith('/status')) return { status: 200, body: { status: snap.w.status === 'ready' ? 'ready' : snap.w.status === 'error' ? 'error' : 'loading', progress: snap.progress, error: snap.w.error, snapshot: snap.meta?.exportedAt ?? null }, text: '' };
  await loading;
  if (NEEDS_OHLCV.test(path)) await ensureOhlcv();
  if (/^\/(events|stock\/|daily)/.test(path)) await ensureEvents();
  if (!router) router = api(snap.w as any);
  return router.handle(path);
}
