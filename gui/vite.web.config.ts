// The static web client: the GUI with normal routes and the client backend running in
// the browser (service worker), built into ../distribution/web for any static host.
// Routes live in the query string; the generated 404.html is an optional fallback for
// hosts configured to serve it as an error page. Run: npm run build:web (repository root).
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// `VIBESHARE_WEB_OUT` lets scripts/build-web.ts (or a shell) choose another destination.
// The repository default stays distribution/web for CI and the checked-in publishable site.
const configuredOut = process.env.VIBESHARE_WEB_OUT?.trim();
export const WEB_OUT = configuredOut ? resolve(configuredOut) : resolve(__dirname, '../distribution/web');

/** Swaps the Node implementation of the shared crypto module for the browser one. */
export function webModules(): Plugin {
  // (Vite ids use forward slashes on every OS.)
  const nodeCrypto = normalizePath(resolve(__dirname, '../src/shared/crypto.ts'));
  const webCrypto = normalizePath(resolve(__dirname, 'src/web/crypto.ts'));
  return {
    name: 'vibeshare-web-modules',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || !/(^|\/)crypto(\.js|\.ts)?$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved && normalizePath(resolved.id) === nodeCrypto ? webCrypto : null;
    },
  };
}

// The static client lives under /WebPages/pages/vibeShare/, next to the Pages
// repository's `favicons/` folder. It uses those shared icons when they exist and
// falls back to the favicon bundled with this project. A node serving the GUI directly
// at `/` has no such parent folder, so the inline script goes straight to
// `./favicon.svg`. For a deployed subfolder the script probes the fixed list with HEAD
// requests and moves to the next candidate on a non-OK response; it never retries the
// same URL, so a missing icon cannot cause a request loop.
export const FAVICON_CANDIDATES = [
  '../../favicons/vibeShare/favicon.ico',
  '../../favicons/Mabz/favicon.ico',
  './favicon.svg',
] as const;

const FAVICON_SCRIPT = `    <script>
      (function () {
        var link = document.querySelector('link[rel~="icon"]');
        if (!link) return;
        var candidates = ${JSON.stringify(FAVICON_CANDIDATES)};
        // A node serves the GUI at the origin root; use the bundled icon directly.
        if (location.pathname === '/' || location.pathname === '/index.html') {
          link.href = './favicon.svg';
          return;
        }
        // The initial link is candidates[0]. Walk the fixed list once with HEAD; a
        // non-OK or failed probe moves on, and every candidate is probed at most once.
        function probe(index) {
          if (index >= candidates.length) {
            link.href = candidates[candidates.length - 1];
            return;
          }
          fetch(candidates[index], { method: 'HEAD', cache: 'no-store' })
            .then(function (response) {
              if (response.ok) link.href = candidates[index];
              else probe(index + 1);
            })
            .catch(function () { probe(index + 1); });
        }
        probe(0);
      })();
    </script>`;

/**
 * Rewrites only the client index.html favicon to the shared favicon chain. The admin
 * page keeps its own `/favicon.svg` unchanged. Order "post" runs after Vite has
 * rewritten asset URLs for the build base.
 */
export function clientFavicon(): Plugin {
  return {
    name: 'vibeshare-client-favicon',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!/(^|[\\/])index\.html$/.test(ctx.filename)) return html;
        if (html.includes('data-vibeshare-favicon')) return html;
        const link = /<link\b[^>]*\brel=["']icon["'][^>]*>/i;
        if (!link.test(html)) return html;
        return html.replace(
          link,
          `    <link rel="icon" href="${FAVICON_CANDIDATES[0]}" data-vibeshare-favicon />\n${FAVICON_SCRIPT}`
        );
      },
    },
  };
}

/** config.json (default nodes, share address) and .nojekyll (GitHub Pages) next to the site. */
function siteFiles(): Plugin {
  return {
    name: 'vibeshare-site-files',
    closeBundle() {
      const config = resolve(__dirname, '../distribution/config.json');
      if (existsSync(config)) copyFileSync(config, resolve(WEB_OUT, 'config.json'));
      writeFileSync(resolve(WEB_OUT, '.nojekyll'), '');
      // Deep links (`/watch/<id>`) arrive as unknown paths on a static host. If the host
      // is configured to serve this page as its error page, it finds the folder the
      // client is served from, loads that index.html with the folder as its base for
      // every relative URL, and keeps the deep link in the address bar — the app then
      // routes it normally. GitHub project sites do not use this folder-level page for
      // their 404s (they need 404.html at the repository root).
      writeFileSync(
        resolve(WEB_OUT, '404.html'),
        `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>VibeShare</title>
  </head>
  <body>
    <div class="boot">Starting VibeShare…</div>
    <script>
      (function () {
        async function boot(dir) {
          try {
            const answer = await fetch(dir + 'index.html');
            if (!answer.ok) throw new Error(String(answer.status));
            const html = await answer.text();
            document.open();
            document.write(html.replace(/<head[^>]*>/i, (tag) => tag + '<base href="' + dir + '">'));
            document.close();
          } catch (error) {
            location.replace(dir);
          }
        }
        // The client's own folder is the deepest one that holds the service worker.
        (function find(dir) {
          fetch(dir + 'sw.js', { method: 'HEAD' })
            .then((answer) => {
              if (!answer.ok) throw new Error('not here');
              return boot(dir);
            })
            .catch(() => {
              const shorter = dir.replace(/[^/]+\\/$/, '');
              if (shorter === dir) return boot('/');
              find(shorter);
            });
        })(location.pathname.replace(/[^/]*$/, ''));
      })();
    </script>
  </body>
</html>
`
      );
    },
  };
}

// The artifact is checked in, and its hashed file names include the "page built" stamp.
// A normal build stamps the current minute; CI rebuilds with the stamp already in the
// committed artifact so that the same sources produce byte-for-byte the same files.
const buildStamp =
  process.env.VIBESHARE_BUILD_STAMP?.trim() ||
  new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

export default defineConfig({
  plugins: [react(), webModules(), clientFavicon(), siteFiles()],
  base: './',
  define: {
    __VIBESHARE_WEB__: 'true',
    __VS_BUILD__: JSON.stringify(buildStamp),
  },
  build: {
    outDir: WEB_OUT,
    emptyOutDir: true,
    chunkSizeWarningLimit: 900,
    rollupOptions: { input: { main: resolve(__dirname, 'index.html') } },
  },
});
