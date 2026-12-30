// The static web client's favicon chain: shared Pages icons first, then the bundled SVG.
// The admin console keeps its own /favicon.svg. These are source/artifact checks so they
// run before the GUI is built in CI; the generated distribution/web/index.html is
// checked in and is the artifact CI's web-client job verifies against a rebuild.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const read = (relative: string): string => readFileSync(resolve(root, relative), 'utf8');

describe('static web client favicon', () => {
  it('uses the shared Pages icons relatively and falls back to the bundled SVG', () => {
    const html = read('distribution/web/index.html');
    assert.match(html, /href="\.\.\/\.\.\/favicons\/vibeShare\/favicon\.ico"/, 'first candidate is relative to the Pages folder');
    assert.ok(html.includes('../../favicons/Mabz/favicon.ico'), 'second candidate is the shared Mabz icon');
    assert.ok(html.includes('./favicon.svg'), 'final candidate is the bundled fallback');
    assert.match(html, /data-vibeshare-favicon/, 'the client link is marked as rewritten by the favicon plugin');
    assert.doesNotMatch(html, /href=["']\/favicon\.svg["']/, 'the static client must not request an origin-root favicon');
    assert.ok(existsSync(resolve(root, 'distribution/web/favicon.svg')), 'the bundled fallback is in the published site');
  });

  it('probes the fixed candidate list with HEAD and cannot loop', () => {
    const html = read('distribution/web/index.html');
    assert.match(html, /fetch\(candidates\[index\], \{ method: 'HEAD', cache: 'no-store' \}\)/);
    assert.match(html, /function probe\(index\)/);
    assert.match(html, /probe\(index \+ 1\)/);
    assert.match(html, /location\.pathname === '\/' \|\| location\.pathname === '\/index\.html'/);
    assert.match(html, /link\.href = '\.\/favicon\.svg'/);
    // The inline script is a classic script in <head>, before the title.
    assert.ok(html.indexOf('data-vibeshare-favicon') < html.indexOf('<title>VibeShare</title>'));
  });

  it('rewrites only client index.html in both builds and leaves the admin page alone', () => {
    const source = read('gui/index.html');
    assert.doesNotMatch(source, /href=["']\/favicon\.svg["']/, 'the client source itself has no origin-root favicon URL');
    assert.match(source, /href="\.\/favicon\.svg"/);
    const web = read('gui/vite.web.config.ts');
    const gui = read('gui/vite.config.ts');
    assert.match(web, /export function clientFavicon\(\): Plugin/);
    assert.match(web, /order: 'post'/);
    assert.ok(web.includes('index\\.html$'), 'the plugin is limited to index.html');
    assert.match(web, /plugins: \[react\(\), webModules\(\), clientFavicon\(\), siteFiles\(\)\]/);
    assert.match(gui, /import \{ clientFavicon, webModules \} from '\.\/vite\.web\.config'/);
    assert.match(gui, /plugins: \[react\(\), webModules\(\), clientFavicon\(\)\]/);
    const admin = read('gui/admin.html');
    assert.match(admin, /href="\/favicon\.svg"/, 'admin keeps its own origin-root favicon');
    assert.doesNotMatch(admin, /data-vibeshare-favicon/);
    assert.doesNotMatch(admin, /\.\.\/\.\.\/favicons/);
    if (existsSync(resolve(root, 'gui/dist/admin.html'))) {
      const builtAdmin = read('gui/dist/admin.html');
      assert.match(builtAdmin, /href="\/favicon\.svg"/, 'built admin keeps /favicon.svg');
      assert.doesNotMatch(builtAdmin, /data-vibeshare-favicon/);
    }
  });
});
