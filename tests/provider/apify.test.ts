import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { after, describe, it } from 'node:test';
import { MiB } from '../../src/shared/content.js';
import type { ProviderDownloadQueueAddResponse, ProviderDownloadQueueView } from '../../src/shared/protocol/downloads.js';
import { formatSource, sourceFromUrl } from '../../src/shared/sources.js';
import {
  APIFY_DEFAULTS,
  findApifyResultUrl,
  renderApifyInput,
  resolveApifySettings,
} from '../../src/provider/apify.js';
import { admin, clientFor, startProvider, tempDir } from '../helpers.js';

const TOKEN = 'apify-test-secret-token';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type FakeMode = 'success' | 'fail' | 'timeout';

interface FakeApifyRequest {
  method: string;
  path: string;
  search: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface FakeApify {
  origin: string;
  base: string;
  requests: FakeApifyRequest[];
  originalHits: number;
  resultHits: number;
  mode: FakeMode;
  pollsBeforeTerminal: number;
  postDelayMs: number;
  statusMessage: string;
  items: unknown[];
  close: () => Promise<void>;
}

/** A local stand-in for Apify plus the original page URL and the result media URL. */
async function startFakeApify(): Promise<FakeApify> {
  const state: FakeApify = {
    origin: '',
    base: '',
    requests: [],
    originalHits: 0,
    resultHits: 0,
    mode: 'success',
    pollsBeforeTerminal: 1,
    postDelayMs: 0,
    statusMessage: '',
    items: [],
    close: async () => undefined,
  };
  const runs = new Map<string, { actor: string; polls: number; datasetId: string }>();
  let runCount = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const sendJson = (status: number, value: unknown) => {
      const text = JSON.stringify(value);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
      res.end(text);
    };

    if (path.startsWith('/original') || path.startsWith('/custom-source') || path.startsWith('/direct-page')) {
      state.originalHits++;
      const bytes = Buffer.from('ORIGINAL PAGE BYTES');
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(bytes.length) });
      res.end(bytes);
      return;
    }
    if (path.startsWith('/media/')) {
      state.resultHits++;
      const bytes = Buffer.from(`APIFY RESULT BYTES ${path}`);
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(bytes.length) });
      res.end(bytes);
      return;
    }
    if (path === '/apify' || path.startsWith('/apify/')) {
      state.requests.push({ method: req.method ?? 'GET', path, search: url.search, headers: req.headers, body });
      const actorMatch = path.match(/^\/apify\/acts\/([^/]+)\/runs$/);
      if (actorMatch && req.method === 'POST') {
        if (state.postDelayMs) await sleep(state.postDelayMs);
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        const inputUrl = Array.isArray(parsed.startUrls) ? (parsed.startUrls[0] as { url?: string } | undefined)?.url : undefined;
        // A fail/timeout actor is selected by the original page URL so several rows can
        // coexist in one provider test.
        const runMode: FakeMode = typeof inputUrl === 'string' && inputUrl.includes('fail-page') ? 'fail' : typeof inputUrl === 'string' && inputUrl.includes('timeout-page') ? 'timeout' : state.mode;
        const id = `run-${++runCount}`;
        const datasetId = `ds-${runCount}`;
        runs.set(id, { actor: actorMatch[1]!, polls: 0, datasetId });
        (runs.get(id) as { mode?: FakeMode }).mode = runMode;
        sendJson(201, { data: { id, defaultDatasetId: datasetId, status: 'RUNNING' } });
        return;
      }
      const runMatch = path.match(/^\/apify\/actor-runs\/([^/]+)$/);
      if (runMatch && req.method === 'GET') {
        const run = runs.get(runMatch[1]!);
        if (!run) {
          sendJson(404, { error: { message: 'No such run' } });
          return;
        }
        run.polls++;
        const runMode = (run as { mode?: FakeMode }).mode ?? state.mode;
        let status = 'RUNNING';
        if (runMode === 'success' && run.polls >= state.pollsBeforeTerminal) status = 'SUCCEEDED';
        else if (runMode === 'fail' && run.polls >= state.pollsBeforeTerminal) status = 'FAILED';
        sendJson(200, {
          data: {
            id: runMatch[1],
            defaultDatasetId: run.datasetId,
            status,
            ...(status === 'FAILED' ? { statusMessage: state.statusMessage } : {}),
          },
        });
        return;
      }
      const datasetMatch = path.match(/^\/apify\/datasets\/([^/]+)\/items$/);
      if (datasetMatch && req.method === 'GET') {
        if (url.searchParams.get('clean') !== 'true') {
          sendJson(400, { error: { message: 'clean=true is required' } });
          return;
        }
        sendJson(200, state.items);
        return;
      }
      sendJson(404, { error: { message: 'Unknown Apify route' } });
      return;
    }
    const bytes = Buffer.from('unknown route');
    res.writeHead(404, { 'content-type': 'text/plain', 'content-length': String(bytes.length) });
    res.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.origin = `http://127.0.0.1:${port}`;
  state.base = `${state.origin}/apify`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return state;
}

const freeConfig = {
  pricing: { perMiB: 0, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'open' as const, perMiB: 0, maxBytes: 8 * MiB } },
  contentFetch: { allowPrivateAddresses: true, timeoutMs: 5_000, maxRedirects: 3, maxBytes: 8 * MiB },
  review: { enabled: false },
};

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for Apify/download queue');
    await sleep(10);
  }
}

function queueView(url: string): Promise<ProviderDownloadQueueView> {
  return admin<ProviderDownloadQueueView>(url, '/v1/admin/content/queue');
}

function sourceOf(url: string): string {
  const source = sourceFromUrl(new URL(url).href);
  assert.ok(source);
  return formatSource(source);
}

function manifestSources(provider: { store: { getManifest: (cid: string) => { sources?: string[] } | undefined } }, cid?: string): string[] {
  assert.ok(cid);
  return provider.store.getManifest(cid)?.sources ?? [];
}

describe('provider Apify video-downloader hook', () => {
  it('auto-configured mode resolves the original URL through Apify and ingests the result, never fetching the original', async () => {
    const fake = await startFakeApify();
    const dir = tempDir();
    const provider = await startProvider(
      {
        ...freeConfig,
        apify: {
          enabled: true,
          autoConfigure: true,
          apiToken: TOKEN,
          // These custom values must be ignored by autoConfigure.
          actorId: 'custom/should-not-be-used',
          input: '{"startUrls":[{"url":"{{url}}"}],"custom":true}',
          resultField: 'notTheField',
          apiBaseUrl: fake.base,
          pollMs: 10,
          maxWaitSeconds: 5,
        },
      },
      dir.dir
    );
    try {
      const original = `${fake.origin}/original-page?clip=1`;
      const resultUrl = `${fake.origin}/media/result`;
      fake.items = [{ videoFileUrl: resultUrl }];
      fake.postDelayMs = 80;
      const added = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', { body: { urls: [original] } });
      assert.equal(added.added.length, 1);
      assert.equal(added.added[0], new URL(original).href);

      // While Apify runs the queue row is downloading (not yet direct-download progress).
      const during = await waitFor(() => queueView(provider.url()), (view) => view.items.some((item) => item.id === added.items[0]!.id && item.status === 'downloading'));
      assert.equal(during.items.find((item) => item.id === added.items[0]!.id)?.status, 'downloading');

      const view = await waitFor(() => queueView(provider.url()), (value) => value.items[0]?.status === 'completed');
      const item = view.items[0]!;
      assert.equal(item.status, 'completed');
      assert.equal(item.progress, 100);
      assert.ok(item.cid);
      assert.deepEqual(manifestSources(provider, item.rawCid ?? item.cid), [sourceOf(original)], 'the source/content id stays the original URL');
      assert.equal(fake.originalHits, 0, 'the original page URL was never fetched directly');
      assert.equal(fake.resultHits, 1, 'the Apify result URL was fetched');

      // Exactly one auto-configured actor run, with the token only in the header.
      const actorPosts = fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/runs'));
      assert.equal(actorPosts.length, 1);
      assert.equal(actorPosts[0]!.path, '/apify/acts/hgservices~video-downloader-converter/runs');
      assert.equal(String(actorPosts[0]!.headers.authorization), `Bearer ${TOKEN}`);
      const input = JSON.parse(actorPosts[0]!.body) as { startUrls: { url: string }[]; format: string; videoQuality: string; custom?: unknown };
      assert.equal(input.startUrls[0]!.url, new URL(original).href);
      assert.equal(input.format, 'mp4');
      assert.equal(input.videoQuality, 'best');
      assert.equal(input.custom, undefined, 'autoConfigure ignores the custom input');
      for (const request of fake.requests) {
        assert.equal(String(request.headers.authorization), `Bearer ${TOKEN}`, 'every Apify request carries the bearer token');
        assert.equal(request.search.includes(TOKEN), false, 'the token is never put in the query string');
        assert.equal(request.path.includes(TOKEN), false);
      }
      assert.equal(fake.requests.some((request) => request.path.includes('custom')), false);
      assert.ok(fake.requests.some((request) => request.method === 'GET' && /^\/apify\/actor-runs\/run-\d+$/.test(request.path)));
      const dataset = fake.requests.find((request) => request.path.startsWith('/apify/datasets/'));
      assert.ok(dataset);
      assert.equal(dataset!.search, '?clean=true');
      assert.equal(JSON.stringify(view).includes(TOKEN), false, 'the queue view never exposes the token');

      // The synchronous fetch path uses the same hook: original URL stays its source.
      const direct = `${fake.origin}/direct-page`;
      const beforePosts = actorPosts.length;
      const viewer = clientFor(provider.url(), 'pseudonym');
      const fetched = await viewer.json<{ url: string; source: string; cid: string; id: string }>('/v1/content/fetch', { body: { url: direct } });
      assert.equal(fetched.url, direct);
      assert.equal(fetched.source, sourceOf(direct));
      assert.ok(fetched.id.startsWith(fetched.cid));
      assert.equal(fake.originalHits, 0, 'the direct fetch still never touches the original page URL');
      assert.equal(fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/runs')).length, beforePosts + 1);
    } finally {
      await provider.stop();
      await fake.close();
      dir.cleanup();
    }
  });

  it('custom mode uses the operator actor/input/result field with dotted paths and escaped placeholders', async () => {
    // Placeholder values are JSON-escaped before the template is parsed.
    const original = 'https://video.example/watch?v="a"&x=\\';
    const name = 'A "quoted" name\nline';
    const rendered = renderApifyInput('{"startUrls":[{"url":"{{url}}"}],"label":"{{name}}","same":"{{url}}"}', { url: original, name });
    assert.deepEqual(rendered, { startUrls: [{ url: original }], label: name, same: original });
    assert.throws(() => renderApifyInput('{"broken":', { url: original }), /not valid JSON/);
    assert.throws(() => renderApifyInput('[]', { url: original }), /JSON object/);

    const source = 'https://video.example/watch?v=1';
    const matched = findApifyResultUrl(
      [
        { url: 'https://other.example/post', data: { media: { url: 'https://cdn.example/other.mp4' } } },
        { url: source, data: { media: { url: 'https://cdn.example/wanted.mp4' } } },
      ],
      'data.media.url',
      source
    );
    assert.equal(matched, 'https://cdn.example/wanted.mp4', 'a matching item wins over earlier items');
    assert.equal(findApifyResultUrl([{ data: { media: {} } }, { data: { media: { url: 'https://cdn.example/first.mp4' } } }], 'data.media.url'), 'https://cdn.example/first.mp4');
    assert.throws(() => findApifyResultUrl([{ data: { media: {} } }], 'data.media.url'), /no downloadable/);

    const auto = resolveApifySettings({ ...APIFY_DEFAULTS, autoConfigure: true, actorId: 'x/y', input: '{}', resultField: 'z' });
    assert.equal(auto.actorId, APIFY_DEFAULTS.actorId);
    assert.equal(auto.input, APIFY_DEFAULTS.input);
    assert.equal(auto.resultField, APIFY_DEFAULTS.resultField);
    const custom = resolveApifySettings({ ...APIFY_DEFAULTS, autoConfigure: false, actorId: 'me/custom-actor', input: '{"x":1}', resultField: 'data.url' });
    assert.equal(custom.actorId, 'me/custom-actor');
    assert.equal(custom.input, '{"x":1}');
    assert.equal(custom.resultField, 'data.url');

    const fake = await startFakeApify();
    const dir = tempDir();
    const provider = await startProvider(
      {
        ...freeConfig,
        apify: {
          enabled: true,
          autoConfigure: false,
          apiToken: TOKEN,
          actorId: 'me/custom-actor',
          input: '{"startUrls":[{"url":"{{url}}"}],"label":"{{name}}"}',
          resultField: 'data.media.url',
          apiBaseUrl: fake.base,
          pollMs: 5,
          maxWaitSeconds: 5,
        },
      },
      dir.dir
    );
    try {
      const page = `${fake.origin}/custom-source`;
      const resultUrl = `${fake.origin}/media/custom-result`;
      fake.items = [
        { url: 'https://other.example/item', data: { media: { url: `${fake.origin}/media/wrong` } } },
        { url: page, data: { media: { url: resultUrl } } },
      ];
      const added = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', { body: { urls: [page] } });
      assert.equal(added.added.length, 1);
      const view = await waitFor(() => queueView(provider.url()), (value) => value.items[0]?.status === 'completed');
      const item = view.items[0]!;
      assert.equal(item.status, 'completed');
      assert.deepEqual(manifestSources(provider, item.rawCid ?? item.cid), [sourceOf(page)]);
      assert.equal(fake.originalHits, 0);
      assert.equal(fake.resultHits, 1, 'only the matching result URL is fetched');
      const post = fake.requests.find((request) => request.method === 'POST' && request.path.endsWith('/runs'));
      assert.ok(post);
      assert.equal(post!.path, '/apify/acts/me~custom-actor/runs');
      const input = JSON.parse(post!.body) as { startUrls: { url: string }[]; label: string };
      assert.equal(input.startUrls[0]!.url, page);
      assert.equal(input.label, 'custom-source');
    } finally {
      await provider.stop();
      await fake.close();
      dir.cleanup();
    }
  });

  it('records actor failures and timeouts as queue errors, without fetching original or result URLs or leaking the token', async () => {
    const fake = await startFakeApify();
    const dir = tempDir();
    const provider = await startProvider(
      {
        ...freeConfig,
        apify: {
          enabled: true,
          autoConfigure: true,
          apiToken: TOKEN,
          apiBaseUrl: fake.base,
          pollMs: 10,
          maxWaitSeconds: 5,
        },
      },
      dir.dir
    );
    try {
      fake.mode = 'fail';
      fake.pollsBeforeTerminal = 1;
      fake.statusMessage = `actor crashed with token ${TOKEN}`;
      fake.items = [{ videoFileUrl: `${fake.origin}/media/should-not-be-used` }];
      const failed = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', {
        body: { urls: [`${fake.origin}/fail-page`] },
      });
      assert.equal(failed.added.length, 1);
      const failedView = await waitFor(() => queueView(provider.url()), (value) => value.items[0]?.status === 'error');
      const failedItem = failedView.items[0]!;
      assert.equal(failedItem.status, 'error');
      assert.match(failedItem.error ?? '', /FAILED/);
      assert.equal((failedItem.error ?? '').includes(TOKEN), false, 'the token is redacted from errors');
      assert.equal(fake.originalHits, 0);
      assert.equal(fake.resultHits, 0, 'a failed actor never leads to a result fetch');
      assert.equal(fake.requests.some((request) => request.path.startsWith('/apify/datasets/')), false);

      // A new provider with a short max wait demonstrates the timeout path cleanly.
      await provider.stop();
      const timedDir = tempDir();
      const timed = await startProvider(
        {
          ...freeConfig,
          apify: {
            enabled: true,
            autoConfigure: true,
            apiToken: TOKEN,
            apiBaseUrl: fake.base,
            pollMs: 10,
            maxWaitSeconds: 0.2,
          },
        },
        timedDir.dir
      );
      try {
        const added = await admin<ProviderDownloadQueueAddResponse>(timed.url(), '/v1/admin/content/queue', {
          body: { urls: [`${fake.origin}/timeout-page`] },
        });
        assert.equal(added.added.length, 1);
        const view = await waitFor(() => queueView(timed.url()), (value) => value.items[0]?.status === 'error', 10_000);
        const item = view.items[0]!;
        assert.equal(item.status, 'error');
        assert.match(item.error ?? '', /did not finish within 0\.2 seconds/);
        assert.equal((item.error ?? '').includes(TOKEN), false);
        assert.equal(fake.originalHits, 0);
        assert.equal(fake.resultHits, 0);
      } finally {
        await timed.stop();
        timedDir.cleanup();
      }
    } finally {
      await provider.stop().catch(() => undefined);
      await fake.close();
      dir.cleanup();
    }
  });

  it('disabled Apify uses the direct fetch path and leaves the original URL untouched by the hook', async () => {
    const fake = await startFakeApify();
    const dir = tempDir();
    // Disabled config is permissive: even nonsense hook fields must not block startup.
    const provider = await startProvider(
      {
        ...freeConfig,
        apify: {
          enabled: false,
          autoConfigure: true,
          apiToken: '',
          actorId: '',
          input: 'not json',
          resultField: '',
          apiBaseUrl: 'not a url',
          pollMs: 0,
          maxWaitSeconds: 0,
        },
      },
      dir.dir
    );
    try {
      const original = `${fake.origin}/original-page`;
      const added = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', { body: { urls: [original] } });
      assert.equal(added.added.length, 1);
      const view = await waitFor(() => queueView(provider.url()), (value) => value.items[0]?.status === 'completed');
      const item = view.items[0]!;
      assert.equal(item.status, 'completed');
      assert.deepEqual(manifestSources(provider, item.rawCid ?? item.cid), [sourceOf(original)]);
      assert.equal(fake.originalHits, 1, 'the original URL is fetched directly when Apify is disabled');
      assert.equal(fake.resultHits, 0);
      assert.equal(fake.requests.length, 0, 'no Apify API request is made when disabled');
    } finally {
      await provider.stop();
      await fake.close();
      dir.cleanup();
    }
  });

  it('validates Apify settings only when enabled (autoConfigure ignores custom fields; disabled is permissive)', async () => {
    const dir = tempDir();
    const provider = await startProvider({ ...freeConfig }, dir.dir);
    try {
      // Missing token is rejected when enabled.
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { apify: { enabled: true, apiToken: '' } } }),
        /apiToken/
      );
      // autoConfigure=true ignores broken custom fields, but common API settings are checked.
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', {
          method: 'PUT',
          body: { apify: { enabled: true, apiToken: TOKEN, autoConfigure: true, actorId: '', input: 'not json', resultField: '' } },
        }).then(() =>
          admin(provider.url(), '/v1/admin/config', {
            method: 'PUT',
            body: { apify: { apiToken: TOKEN, autoConfigure: true, maxWaitSeconds: 0 } },
          })
        ),
        /maxWaitSeconds/
      );
      // Custom mode validates actor, input JSON, result field, wait/poll and API base URL.
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { apify: { enabled: true, apiToken: TOKEN, autoConfigure: false, actorId: '' } } }),
        /actorId/
      );
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { apify: { enabled: true, apiToken: TOKEN, autoConfigure: false, actorId: 'a/b', input: 'not json' } } }),
        /apify\.input/
      );
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { apify: { enabled: true, apiToken: TOKEN, autoConfigure: false, actorId: 'a/b', input: '{}', resultField: 'a..b' } } }),
        /resultField/
      );
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { apify: { enabled: true, apiToken: TOKEN, autoConfigure: false, actorId: 'a/b', input: '{}', resultField: 'videoFileUrl', pollMs: 0 } } }),
        /pollMs/
      );
      await assert.rejects(
        admin(provider.url(), '/v1/admin/config', {
          method: 'PUT',
          body: { apify: { enabled: true, apiToken: TOKEN, autoConfigure: false, actorId: 'a/b', input: '{}', resultField: 'videoFileUrl', apiBaseUrl: 'not-a-url' } },
        }),
        /apiBaseUrl/
      );
      // A valid custom config is accepted.
      await admin(provider.url(), '/v1/admin/config', {
        method: 'PUT',
        body: {
          apify: {
            enabled: true,
            apiToken: TOKEN,
            autoConfigure: false,
            actorId: 'a/b',
            input: '{"startUrls":[{"url":"{{url}}"}]}',
            resultField: 'data.media.url',
            apiBaseUrl: 'https://api.apify.com/v2',
            pollMs: 100,
            maxWaitSeconds: 5,
          },
        },
      });
      // Disabling is permissive even with invalid values.
      await admin(provider.url(), '/v1/admin/config', {
        method: 'PUT',
        body: { apify: { enabled: false, apiToken: '', actorId: '', input: 'bad', resultField: '', pollMs: 0, maxWaitSeconds: 0, apiBaseUrl: 'bad' } },
      });
    } finally {
      await provider.stop();
      dir.cleanup();
    }
  });
});
