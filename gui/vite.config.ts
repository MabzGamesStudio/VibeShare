import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { clientFavicon, webModules } from './vite.web.config';

// The client daemon serves the built GUI. During development, run the daemon
// (`npm run client` in the repository root) and `npm run dev` here, then open the
// URL the daemon prints with ?t=… but on port 5173.
const daemon = process.env.VIBESHARE_DAEMON ?? 'http://127.0.0.1:7700';
// VIBESHARE_BUILD_STAMP pins the page-built timestamp for reproducible builds, the
// same way vite.web.config.ts does for the web client. Without it the current UTC
// minute is used, so every build gets a fresh stamp and fresh asset hashes.
const buildStamp = process.env.VIBESHARE_BUILD_STAMP?.trim() || new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

export default defineConfig({
  // The GUI always runs in a browser: shared modules get the browser crypto here too.
  plugins: [react(), webModules(), clientFavicon()],
  base: '/',
  define: { __VIBESHARE_WEB__: 'false', __VS_BUILD__: JSON.stringify(buildStamp) },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      input: { main: resolve(__dirname, 'index.html'), admin: resolve(__dirname, 'admin.html') },
    },
  },
  server: {
    fs: { allow: ['..'] },
    proxy: {
      '/api': daemon,
      '/stream': daemon,
    },
  },
});
