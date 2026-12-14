/**
 * Read-only PostgREST client. Only GET/HEAD requests are ever issued, so the
 * dashboard cannot modify the warehouse even when given a privileged key.
 */
export const SUPABASE_URL = (process.env.SUPABASE_URL ?? 'https://tjjzzxeaxstiyvovntxd.supabase.co').replace(/\/$/, '');
// In Claude cloud sessions the proxy injects the key; elsewhere set SUPABASE_KEY.
const KEY = process.env.SUPABASE_KEY ?? 'proxy-injected';
const PAGE = 1000; // PostgREST max-rows on this project

export type Row = Record<string, any>;

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { apikey: KEY, Accept: 'application/json', ...extra };
  if (KEY.startsWith('eyJ')) h.Authorization = `Bearer ${KEY}`; // legacy JWT keys
  return h;
}

async function request(path: string, init: { method?: 'GET' | 'HEAD'; headers?: Record<string, string> } = {}, attempt = 0): Promise<Response> {
  const method = init.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') throw new Error('read-only client');
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers: headers(init.headers) });
    if ((res.status >= 500 || res.status === 429) && attempt < 4) {
      // A statement timeout (57014) is deterministic for the same query: fail fast instead of retrying 4 x 8 s.
      const body = await res.text();
      if (body.includes('57014')) throw new Error(`PostgREST ${res.status} ${path}: ${body.slice(0, 300)}`);
      await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
      return request(path, init, attempt + 1);
    }
    if (!res.ok && res.status !== 206) throw new Error(`PostgREST ${res.status} ${path}: ${(await res.text()).slice(0, 300)}`);
    return res;
  } catch (e: any) {
    if (attempt < 4 && !String(e.message).startsWith('PostgREST')) {
      await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
      return request(path, init, attempt + 1);
    }
    throw e;
  }
}

export async function get<T = Row>(path: string, range?: [number, number]): Promise<T[]> {
  const h: Record<string, string> = {};
  if (range) h.Range = `${range[0]}-${range[1]}`;
  const res = await request(path, { headers: h });
  return res.json() as Promise<T[]>;
}

/** Fetch every row of a query, paging by offset. The query must contain an `order`. */
export async function getAll<T = Row>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let off = 0; ; off += PAGE) {
    const rows = await get<T>(path, [off, off + PAGE - 1]);
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/** Query with a page window and a row count (exact for small tables, planner estimate otherwise). */
export async function getPage(path: string, offset: number, limit: number, count: 'exact' | 'planned' | 'estimated' = 'estimated') {
  const res = await request(path, { headers: { Range: `${offset}-${offset + limit - 1}`, Prefer: `count=${count}` } });
  const total = Number((res.headers.get('content-range') ?? '').split('/')[1]);
  return { rows: (await res.json()) as Row[], total: Number.isFinite(total) ? total : null };
}

export async function count(table: string, kind: 'exact' | 'estimated' = 'estimated'): Promise<number | null> {
  const res = await request(`${table}?select=*&limit=1`, { headers: { Prefer: `count=${kind}` } });
  const n = Number((res.headers.get('content-range') ?? '').split('/')[1]);
  return Number.isFinite(n) ? n : null;
}

export async function rpc<T = unknown>(fn: string): Promise<T> {
  const res = await request(`rpc/${fn}`);
  return res.json() as Promise<T>;
}

/** Run async tasks with bounded concurrency. */
export async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
