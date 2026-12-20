// Static builds live in a folder (/WebPages/pages/vibeShare/ on GitHub Pages) and every
// in-app route is a query string, so the document can be a slash-less URL outside the
// service worker's scope. Requests must therefore resolve against the *script's* folder,
// never the document. These tests pin that target without a browser or DOM.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const githubPages = new URL('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/');
const customDomain = new URL('https://mabz.site/pages/vibeShare/');
const contentId = 'vs12thryuvl3ed3zrbmr2eu6jpm4ykeqb3arczxajt57qnrgkjkiwha';

describe('static client URLs under /WebPages/pages/vibeShare/', async () => {
  const stubs: Record<string, unknown> = {
    __VIBESHARE_WEB__: true,
    document: { querySelector: () => null },
    location: { search: '' },
    sessionStorage: { getItem: () => null, setItem: () => undefined },
  };
  const originals = new Map<string, unknown>();
  for (const [key, value] of Object.entries(stubs)) {
    originals.set(key, (globalThis as Record<string, unknown>)[key]);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const api = (await import(pathToFileURL(resolve(import.meta.dirname, '../../gui/src/api.ts')).href)) as {
    requestUrl: (path: string, base?: URL) => string;
    resolveAppUrl: (path: string, base?: URL) => string;
    resolveStreamSource: (src: string, base?: URL) => string;
    needsResolving: (src: string, base?: URL) => boolean;
    resolveStream: (src: string, base?: URL) => Promise<string>;
    isAppStreamUrl: (src: string, base?: URL) => boolean;
    setStreamResolver: (resolver: ((src: string) => Promise<string>) | null) => void;
    streamUrl: (base: string, download?: boolean) => string;
    uploadFile: (file: Blob, onProgress: (fraction: number) => void) => Promise<{ fileId: string; size: number }>;
    getSaved: () => Promise<unknown>;
  };
  const { workerScriptUrl, workerScope } = (await import(
    pathToFileURL(resolve(import.meta.dirname, '../../gui/src/web/start.ts')).href
  )) as {
    workerScriptUrl: (base?: URL) => string;
    workerScope: (base?: URL) => string;
  };
  after(() => {
    api.setStreamResolver(null);
    for (const [key, value] of originals) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
      else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
  });

  it('resolves the content client API inside the app folder, not the parent pages folder', () => {
    const expected = `https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/api/content/${contentId}`;
    assert.equal(api.requestUrl(`/api/content/${contentId}`, githubPages), expected);
    assert.equal(api.resolveAppUrl(`/api/content/${contentId}`, githubPages), expected);
    // The slash-less document is the case that used to resolve to /WebPages/pages/api/….
    const folder = new URL('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare');
    assert.equal(api.requestUrl(`/api/content/${contentId}`, folder), expected);
    // The custom-domain deployment keeps the same folder shape on another origin.
    assert.equal(api.requestUrl(`/api/content/${contentId}`, customDomain), `https://mabz.site/pages/vibeShare/api/content/${contentId}`);
    assert.equal(api.requestUrl(`/api/content/${contentId}`, new URL('https://mabz.site/pages/vibeShare')), `https://mabz.site/pages/vibeShare/api/content/${contentId}`);
    assert.equal(api.requestUrl('/api/search-history', new URL('https://mabz.site/pages/vibeShare')), 'https://mabz.site/pages/vibeShare/api/search-history');
    assert.equal(api.requestUrl('/api/tracing/events', new URL('https://mabz.site/pages/vibeShare')), 'https://mabz.site/pages/vibeShare/api/tracing/events');
    // A root-hosted copy stays at the origin root.
    assert.equal(api.requestUrl(`/api/content/${contentId}`, new URL('https://example.org/')), `https://example.org/api/content/${contentId}`);
    // Query strings and URL-escaped ids survive unchanged.
    assert.equal(
      api.resolveAppUrl('/api/content/vs%2Fabc?source=feed&x=1', githubPages),
      'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/api/content/vs%2Fabc?source=feed&x=1'
    );
    // The static backend owns this route (clientRoutes: GET /api/content/:id) and its
    // Content lookup calls the configured algorithm node's /v1/content/:id over the
    // existing encrypted node client; only the browser-side URL was wrong.
  });

  it('registers the service worker beside the app assets with the app folder as its scope', () => {
    assert.equal(workerScriptUrl(githubPages), 'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/sw.js');
    assert.equal(workerScope(githubPages), '/WebPages/pages/vibeShare/');
    assert.equal(workerScriptUrl(new URL('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare')), 'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/sw.js');
    assert.equal(workerScope(new URL('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare')), '/WebPages/pages/vibeShare/');
    assert.equal(workerScriptUrl(customDomain), 'https://mabz.site/pages/vibeShare/sw.js');
    assert.equal(workerScope(customDomain), '/pages/vibeShare/');
    assert.equal(workerScriptUrl(new URL('https://mabz.site/pages/vibeShare')), 'https://mabz.site/pages/vibeShare/sw.js');
    assert.equal(workerScope(new URL('https://mabz.site/pages/vibeShare')), '/pages/vibeShare/');
    assert.equal(workerScriptUrl(new URL('https://example.org/')), 'https://example.org/sw.js');
    assert.equal(workerScope(new URL('https://example.org/')), '/');
  });

  it('sends static API and upload requests to the app folder, resolving them from APP_BASE', async () => {
    assert.equal(api.requestUrl('/api/saved'), api.resolveAppUrl('/api/saved'));
    assert.equal(api.requestUrl('/api/upload'), api.resolveAppUrl('/api/upload'));
    assert.equal(api.isAppStreamUrl('stream/vvsh.abc', githubPages), true);

    // api(): fetch receives an absolute URL under the script's folder, never `api/saved`.
    const seen: string[] = [];
    const originalFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = async (input: unknown) => {
      seen.push(String(input));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      await api.getSaved();
    } finally {
      (globalThis as Record<string, unknown>).fetch = originalFetch;
    }
    assert.deepEqual(seen, [api.resolveAppUrl('/api/saved')]);
    assert.ok(seen[0].startsWith('file:'));
    assert.ok(new URL(seen[0]).pathname.endsWith('/gui/api/saved'));

    // uploadFile(): XMLHttpRequest is opened against the same APP_BASE URL.
    const opened: { method: string; url: string }[] = [];
    class FakeXHR {
      upload = {};
      status = 200;
      responseText = JSON.stringify({ fileId: 'file-1', size: 1 });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      open(method: string, url: string) {
        opened.push({ method, url });
      }
      setRequestHeader() {}
      send() {
        this.onload?.();
      }
    }
    const originalXHR = (globalThis as Record<string, unknown>).XMLHttpRequest;
    (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
    try {
      const uploaded = await api.uploadFile(new Blob([new Uint8Array([1])]), () => undefined);
      assert.deepEqual(uploaded, { fileId: 'file-1', size: 1 });
    } finally {
      (globalThis as Record<string, unknown>).XMLHttpRequest = originalXHR;
    }
    assert.deepEqual(opened, [{ method: 'POST', url: api.resolveAppUrl('/api/upload') }]);
  });

  it('normalizes relative and absolute stream URLs while leaving every other source alone', () => {
    assert.equal(api.resolveStreamSource('stream/vvsh.abc', githubPages), 'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc');
    assert.equal(
      api.resolveStreamSource('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc', githubPages),
      'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc'
    );
    assert.equal(api.resolveStreamSource('stream/vvsh.abc?download=1', githubPages), 'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc?download=1');
    assert.equal(api.resolveStreamSource('blob:https://mabzgamesstudio.github.io/1', githubPages), 'blob:https://mabzgamesstudio.github.io/1');
    assert.equal(api.resolveStreamSource('data:image/png;base64,AA==', githubPages), 'data:image/png;base64,AA==');
    assert.equal(api.resolveStreamSource('https://cdn.mabz.site/v1/object/abc', githubPages), 'https://cdn.mabz.site/v1/object/abc');
    assert.equal(api.resolveStreamSource('api/content/abc', githubPages), 'api/content/abc');

    assert.equal(api.isAppStreamUrl('stream/vvsh.abc', githubPages), true);
    assert.equal(api.isAppStreamUrl('../stream/vvsh.abc', githubPages), false);
    assert.equal(api.isAppStreamUrl('api/content/abc', githubPages), false);
    assert.equal(api.isAppStreamUrl('https://cdn.mabz.site/stream/vvsh.abc', githubPages), false);
    assert.equal(api.isAppStreamUrl('blob:https://mabzgamesstudio.github.io/1', githubPages), false);
    assert.equal(api.isAppStreamUrl('https://example.org/stream/vvsh.abc'), false);
  });

  it('blob-resolves only app stream URLs when a stream resolver is installed', async () => {
    const resolved: string[] = [];
    api.setStreamResolver(async (src) => {
      resolved.push(src);
      return `blob:${src}`;
    });
    try {
      assert.equal(api.needsResolving('stream/vvsh.abc', githubPages), true);
      assert.equal(api.needsResolving('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc', githubPages), true);
      assert.equal(api.needsResolving('https://cdn.mabz.site/v1/object/abc', githubPages), false);
      assert.equal(api.needsResolving('blob:https://mabzgamesstudio.github.io/1', githubPages), false);

      assert.equal(
        await api.resolveStream('stream/vvsh.abc', githubPages),
        'blob:https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc'
      );
      assert.equal(
        await api.resolveStream('https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc', githubPages),
        'blob:https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc'
      );
      assert.equal(await api.resolveStream('https://cdn.mabz.site/v1/object/abc', githubPages), 'https://cdn.mabz.site/v1/object/abc');
      assert.deepEqual(resolved, [
        'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc',
        'https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/stream/vvsh.abc',
      ]);
    } finally {
      api.setStreamResolver(null);
    }
  });

  it('returns absolute static stream URLs without the daemon token', () => {
    const url = api.requestUrl('/stream/vvsh.abc?download=1');
    assert.equal(api.streamUrl('vvsh.abc', true), url);
    const parsed = new URL(url);
    assert.equal(parsed.protocol, 'file:');
    assert.ok(parsed.pathname.endsWith('/gui/stream/vvsh.abc'));
    assert.equal(parsed.search, '?download=1');
    assert.equal(parsed.searchParams.has('t'), false);
  });
});
