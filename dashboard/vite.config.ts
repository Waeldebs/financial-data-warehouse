import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// `vite build --mode snapshot` produces a static, server-less build (Claude artifact):
// the API code runs in the browser on files exported by server/scripts/export-snapshot.ts.
export default defineConfig(({ mode }) => {
  const snapshot = mode === 'snapshot';
  return {
    root: 'web',
    base: snapshot ? './' : '/',
    plugins: [react(), {
      name: 'snapshot-shims',
      enforce: 'pre',
      resolveId(id, importer) {
        if (id === 'express') return path.resolve(import.meta.dirname, 'web/src/snapshot/express-shim.ts');
        if (id.endsWith('/rest.ts') && importer?.includes('/server/src/')) return path.resolve(import.meta.dirname, 'web/src/snapshot/rest-shim.ts');
        return null;
      },
    }],
    define: { 'import.meta.env.VITE_SNAPSHOT': JSON.stringify(snapshot ? '1' : '0') },
    build: { outDir: snapshot ? '../dist-snapshot' : '../dist', emptyOutDir: !snapshot, chunkSizeWarningLimit: 3000 },
    server: { port: 5173, proxy: { '/api': 'http://localhost:8787' } },
  };
});
