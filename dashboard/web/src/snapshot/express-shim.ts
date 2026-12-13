/* Minimal in-browser stand-in for the parts of Express that server/src/api.ts uses. */
type Handler = (req: any, res: any, next: () => void) => any;
interface Route { method: 'GET' | 'USE'; parts: string[]; handlers: Handler[] }

export class Router {
  routes: Route[] = [];
  get(path: string, ...handlers: Handler[]) { this.routes.push({ method: 'GET', parts: path.split('/').filter(Boolean), handlers }); return this; }
  use(...handlers: Handler[]) { this.routes.push({ method: 'USE', parts: [], handlers }); return this; }

  /** Dispatch a GET for `url` (path relative to the router, with query string). Resolves with { status, body, text }. */
  handle(url: string): Promise<{ status: number; body: any; text: string }> {
    const [p, qs] = url.split('?');
    const segs = p.split('/').filter(Boolean).map(decodeURIComponent);
    const query: Record<string, any> = {};
    for (const [k, v] of new URLSearchParams(qs ?? '')) query[k] = k in query ? [].concat(query[k], v as any) : v;
    return new Promise((resolve, reject) => {
      let status = 200, text = '', done = false;
      const res = {
        headersSent: false,
        status(s: number) { status = s; return res; },
        setHeader() { return res; },
        json(b: any) { if (!done) { done = true; resolve({ status, body: b, text: '' }); } return res; },
        write(t: string) { res.headersSent = true; text += t; },
        end() { if (!done) { done = true; resolve({ status, body: null, text }); } },
      };
      const chain: { h: Handler; params: Record<string, string> }[] = [];
      for (const r of this.routes) {
        if (r.method === 'USE') { chain.push(...r.handlers.map(h => ({ h, params: {} }))); continue; }
        if (r.parts.length !== segs.length) continue;
        const params: Record<string, string> = {};
        if (r.parts.every((x, i) => (x.startsWith(':') ? ((params[x.slice(1)] = segs[i]), true) : x === segs[i]))) { chain.push(...r.handlers.map(h => ({ h, params }))); break; }
      }
      let i = 0;
      const next = () => {
        const c = chain[i++];
        if (!c) return res.status(404).json({ error: 'not found' });
        try { Promise.resolve(c.h({ params: c.params, query }, res, next)).catch(reject); } catch (e) { reject(e); }
      };
      next();
    });
  }
}
const express = { Router: () => new Router() };
export default express;
export type Request = any;
export type Response = any;
