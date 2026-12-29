import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), {
    name: 'planner-build-id',
    apply: 'build',
    // Vite hashes the browser assets already. Include server-only changes in the same installation ID.
    transformIndexHtml(html) {
      const hash = createHash('sha256').update(html).update(readFileSync('package-lock.json'));
      for (const dir of ['src/server', 'src/shared']) {
        for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
          if (file.endsWith('.ts')) hash.update(readFileSync(join(dir, file)));
        }
      }
      return [{ tag: 'meta', attrs: { name: 'bwp-build', content: hash.digest('hex') } }];
    }
  }],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3777',
      '/auth': 'http://127.0.0.1:3777'
    }
  },
  build: {
    outDir: 'dist/client'
  }
});
