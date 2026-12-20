import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import type { ContentView } from '../../src/shared/clientapi.js';
import { bytesCid, chunkIdOf, contentIdOf, type Manifest, MiB } from '../../src/shared/content.js';
import { RemoteError } from '../../src/shared/node/http.js';
import { clip } from '../../src/demo/clips.js';
import type { ProviderNode } from '../../src/provider/node.js';
import { safeFetch, fetchTarget } from '../../src/provider/ingest.js';
import { defaultVvshConfig, quoteVvsh } from '../../src/provider/vvsh.js';
import type { VvshBuildConfig } from '../../src/shared/vvsh-encode.js';
import { admin, clientFor, nodeFetch, randomBytesOf, startAlgorithm, startClient, startProvider, tempDir } from '../helpers.js';

interface CapturedVvsh {
  name: string;
  totalSeconds: number;
  config: VvshBuildConfig;
  meta?: Manifest['meta'];
  sourceMime?: string;
  createdAt?: string;
}

async function localServer(handler: (req: IncomingMessage, res: ServerResponse, hit: number) => void): Promise<{ origin: string; hits: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = createServer((req, res) => handler(req, res, ++count));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    hits: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function send(res: ServerResponse, bytes: Buffer | Uint8Array, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), ...headers });
  res.end(Buffer.from(bytes));
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function sourceOf(url: string): string {
  return `url:${encodeURIComponent(new URL(url).toString()).replace(/~/g, '%7E')}`;
}

function stubVvsh(provider: ProviderNode, captured: CapturedVvsh[]): void {
  const stub = async (
    _source: Uint8Array,
    options: CapturedVvsh & { onProgress?: unknown },
    onObject: (hash: string, data: Uint8Array) => void | Promise<void>
  ) => {
    captured.push(options);
    const rootData = Buffer.from(`stub-vvsh-root:${captured.length}:${options.createdAt ?? ''}`);
    const root = chunkIdOf(rootData);
    await onObject(root, rootData);
    const manifest: Manifest = {
      v: 1,
      name: options.name,
      mime: 'video/x-vvsh',
      size: 0,
      chunkSize: MiB,
      chunks: [],
      createdAt: options.createdAt ?? new Date().toISOString(),
      ...(options.meta ? { meta: options.meta } : {}),
      vvsh: {
        root,
        meta: {
          v: 1,
          codec: 'vvsh-frames/1',
          chunkSeconds: options.config.chunkSeconds,
          chunkCount: 1,
          totalSeconds: options.totalSeconds,
          bitrates: options.config.bitrates.map((rendition) => ({ ...rendition, bytes: 1 })),
          frames: { gop: options.config.gop ?? 8, pattern: 'I' },
        },
      },
    };
    return { manifest, vvsh: manifest.vvsh! };
  };
  (provider as unknown as { vvshConverter: typeof stub }).vvshConverter = stub;
}

async function balanceOf(client: ReturnType<typeof clientFor>): Promise<number> {
  return (await client.json<{ account: { balance: number } }>('/v1/account')).account.balance;
}

describe('URL ingest into a content provider', async () => {
  const algorithm = await startAlgorithm({ name: 'URL ingest index', policy: { autoAccept: true, autoListSubmissions: true } });
  const provider = await startProvider({
    signup: { grant: 30, powBits: 0 },
    pricing: { perMiB: 2, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'paid', perMiB: 1, maxBytes: 8 * MiB } },
    contentFetch: { allowPrivateAddresses: true, timeoutMs: 5_000, maxRedirects: 3, maxBytes: 8 * MiB },
    review: { enabled: false },
  });
  after(async () => {
    await provider.stop();
    await algorithm.stop();
  });

  // Announcement peers are configured through the operator API, like a real operator would.
  await admin(provider.url(), '/v1/admin/algorithms', { method: 'PUT', body: { refs: [algorithm.reference()], autoAccept: true } });

  it('downloads a URL, includes the URL in its content id, announces it, and charges download + storage only once', async () => {
    const data = randomBytesOf(Math.floor(2.5 * MiB), 21);
    const server = await localServer((_req, res) => send(res, data));
    try {
      const url = `${server.origin}/files/clip.bin`;
      const viewer = clientFor(provider.url(), 'pseudonym');
      const before = await balanceOf(viewer);
      const fetched = await viewer.json<{
        id: string;
        cid: string;
        source: string;
        status: string;
        name: string;
        mime: string;
        dataHash: string;
        costs: { download: number; storage: number; vvsh: number; total: number; balance: number };
        vvsh: { status: string };
        announcements: { node: string; status: string }[];
      }>('/v1/content/fetch', { body: { url } });

      const source = sourceOf(url);
      assert.match(fetched.cid, /^vs1[a-z2-7]{52}$/);
      assert.equal(fetched.id, `${fetched.cid}~${source}`, 'the returned id carries the URL source alongside the data-derived cid');
      assert.equal(fetched.source, source);
      assert.equal(fetched.name, 'clip.bin');
      assert.equal(fetched.status, 'ready');
      assert.equal(fetched.vvsh.status, 'skipped');
      assert.equal(fetched.costs.download, 5, '2 MiB of download at 2 credits/MiB, rounded up');
      assert.equal(fetched.costs.storage, 3, '2.5 MiB stored at 1 credit/MiB, rounded up');
      assert.equal(fetched.costs.vvsh, 0);
      assert.equal(fetched.costs.balance, before - 8);
      assert.equal(await balanceOf(viewer), before - 8);
      assert.equal(fetched.announcements[0]?.node, algorithm.identity.id);
      assert.equal(fetched.announcements[0]?.status, 'listed');

      const manifest = await viewer.json<Manifest>(`/v1/content/${fetched.cid}`);
      assert.equal(contentIdOf(manifest), fetched.cid);
      assert.deepEqual(manifest.sources, [source], 'the manifest carries the URL source that is hashed into the cid');
      assert.equal(manifest.mime, 'application/octet-stream');
      assert.equal(fetched.dataHash, bytesCid(data));
      const reader = clientFor(provider.url(), 'pseudonym');
      const served = Buffer.from(await (await reader.fetch(`/v1/chunks/${manifest.chunks[0].id}?cid=${fetched.cid}`)).arrayBuffer());
      assert.equal(chunkIdOf(served), manifest.chunks[0].id);
      assert.equal(server.hits(), 1);

      // The static POST path is above /v1/content/:cid; a GET to it is still the manifest
      // route (unknown cid -> 404), proving the static route did not swallow parameter GETs.
      const probe = await nodeFetch(provider.url(), '/v1/content/fetch');
      assert.equal(probe.status, 404);

      // Repeating the same fetch reuses the same content id and charges nothing.
      const again = await viewer.json<typeof fetched>('/v1/content/fetch', { body: { url } });
      assert.equal(again.id, fetched.id);
      assert.equal(again.cid, fetched.cid);
      assert.equal(again.costs.total, 0);
      assert.equal(await balanceOf(viewer), before - 8);
      assert.equal(again.announcements[0]?.status, 'already_listed');
      assert.equal(server.hits(), 2, 'the URL is still read to verify the bytes, but the content is not ingested twice');
      assert.equal(provider.store.all().length, 1);
    } finally {
      await server.close();
    }
  });

  it('stores a video and automatically builds a .vvsh with the defaults matching the parsed video', async () => {
    const data = clip('neon');
    const captured: CapturedVvsh[] = [];
    stubVvsh(provider, captured);
    const server = await localServer((_req, res) => send(res, data, { 'content-type': 'video/webm' }));
    try {
      const url = `${server.origin}/videos/neon.webm`;
      const viewer = clientFor(provider.url(), 'pseudonym');
      const before = await balanceOf(viewer);
      const fetched = await viewer.json<{
        id: string;
        cid: string;
        source: string;
        costs: { download: number; storage: number; vvsh: number; total: number; balance: number };
        announcements: { status: string }[];
        vvsh: {
          status: string;
          id: string;
          cid: string;
          name: string;
          charged: number;
          quote: { credits: number };
          config: VvshBuildConfig;
          announcements: { status: string }[];
        };
      }>('/v1/content/fetch', { body: { url } });
      const source = sourceOf(url);
      assert.equal(fetched.vvsh.status, 'ready');
      assert.equal(fetched.vvsh.name, 'neon.vvsh');
      assert.match(fetched.vvsh.cid, /^vs1[a-z2-7]{52}$/);
      assert.equal(fetched.vvsh.id, `${fetched.vvsh.cid}~${source}`);
      assert.equal(fetched.vvsh.announcements[0]?.status, 'listed', 'the .vvsh stream is announced to the algorithm too');
      assert.equal(fetched.announcements[0]?.status, 'listed');

      const defaults = defaultVvshConfig();
      assert.equal(captured.length, 1);
      assert.equal(captured[0].name, 'neon.vvsh');
      assert.ok(Math.abs(captured[0].totalSeconds - 6) < 0.2, 'the parsed duration drives the conversion');
      assert.equal(captured[0].config.chunkSeconds, defaults.chunkSeconds, 'no request settings means node defaults');
      assert.equal(captured[0].config.previewSplits, defaults.previewSplits);
      assert.deepEqual(captured[0].config.bitrates, defaults.bitrates);
      assert.equal(captured[0].meta?.format, 'video');
      assert.ok((captured[0].meta?.durationSeconds ?? 0) > 5.5);
      assert.equal(captured[0].meta?.x?.sourceContentId, fetched.cid);
      assert.deepEqual(plain(fetched.vvsh.config), defaults);
      assert.deepEqual(plain(captured[0].config), defaults);

      const expectedDownload = Math.ceil((data.length * 2) / MiB);
      const expectedStorage = Math.ceil((data.length / MiB) * 1);
      assert.equal(fetched.costs.download, expectedDownload);
      assert.equal(fetched.costs.storage, expectedStorage);
      assert.equal(fetched.costs.vvsh, fetched.vvsh.quote.credits);
      assert.equal(fetched.costs.total, expectedDownload + expectedStorage + fetched.vvsh.quote.credits);
      assert.equal(await balanceOf(viewer), before - fetched.costs.total);
      assert.equal(fetched.vvsh.charged, fetched.vvsh.quote.credits);

      // Because the .vvsh is announced first and lookup prefers listed entries, a URL
      // source resolves to the chunked stream for a video (the raw file keeps its own id).
      const sourceLookup = algorithm.registry.lookup(source);
      assert.equal(sourceLookup.status, 'listed');
      assert.equal(sourceLookup.contentId, fetched.vvsh.cid, 'the URL points at the viewable .vvsh stream');

      const vvshManifest = await viewer.json<Manifest>(`/v1/content/${fetched.vvsh.cid}`);
      assert.equal(contentIdOf(vvshManifest), fetched.vvsh.cid);
      assert.deepEqual(vvshManifest.sources, [source]);
      assert.ok(vvshManifest.vvsh, 'the .vvsh manifest is served as a verifiable video');
      assert.equal(vvshManifest.meta?.x?.sourceContentId, fetched.cid);

      // Repeating the request reuses both streams and does not convert or charge again.
      const again = await viewer.json<typeof fetched>('/v1/content/fetch', { body: { url } });
      assert.equal(again.cid, fetched.cid);
      assert.equal(again.vvsh.cid, fetched.vvsh.cid);
      assert.equal(again.costs.total, 0);
      assert.equal(again.vvsh.charged, 0);
      assert.equal(captured.length, 1, 'the same config reuses the existing .vvsh');
      assert.equal(await balanceOf(viewer), before - fetched.costs.total);
    } finally {
      await server.close();
    }
  });

  it('passes optional VVSH settings through and charges the conversion quote', async () => {
    const data = clip('neon');
    const captured: CapturedVvsh[] = [];
    stubVvsh(provider, captured);
    const server = await localServer((_req, res) => send(res, data, { 'content-type': 'video/webm' }));
    try {
      const url = `${server.origin}/videos/override.webm`;
      const config: VvshBuildConfig = {
        chunkSeconds: 2,
        previewSplits: 0,
        bitrates: [{ id: '90p6', label: '90p6', height: 90, fps: 6, kbps: 200 }],
      };
      const viewer = clientFor(provider.url(), 'pseudonym');
      const before = await balanceOf(viewer);
      const fetched = await viewer.json<{
        cid: string;
        costs: { vvsh: number; total: number };
        vvsh: { status: string; charged: number; quote: { credits: number }; config: VvshBuildConfig };
      }>('/v1/content/fetch', { body: { url, name: 'override.webm', vvsh: { config } } });
      assert.equal(fetched.vvsh.status, 'ready');
      assert.deepEqual(plain(fetched.vvsh.config), config);
      assert.deepEqual(plain(captured[0].config), config);
      assert.equal(captured[0].name, 'override.vvsh');
      const exact = quoteVvsh(
        { perMiB: 1, perChunk: 1, perRendition: 2, perPreview: 1 },
        { bytes: data.length, totalSeconds: captured[0].totalSeconds, config }
      );
      assert.equal(fetched.vvsh.quote.credits, exact.credits);
      assert.equal(fetched.vvsh.charged, exact.credits);
      assert.equal(fetched.costs.vvsh, exact.credits);
      assert.equal(await balanceOf(viewer), before - fetched.costs.total);
    } finally {
      await server.close();
    }
  });

  it('keeps the raw video and charges no conversion when the .vvsh encoder fails', async () => {
    const data = clip('neon');
    (provider as unknown as { vvshConverter: () => Promise<never> }).vvshConverter = async () => {
      throw new Error('no video encoder on this host');
    };
    const server = await localServer((_req, res) => send(res, data, { 'content-type': 'video/webm' }));
    try {
      const url = `${server.origin}/videos/unencodable.webm`;
      const viewer = clientFor(provider.url(), 'pseudonym');
      const before = await balanceOf(viewer);
      const fetched = await viewer.json<{
        cid: string;
        status: string;
        costs: { download: number; storage: number; vvsh: number; total: number };
        vvsh: { status: string; error?: string; charged?: number; quote?: { credits: number } };
      }>('/v1/content/fetch', { body: { url } });
      assert.equal(fetched.status, 'ready', 'the downloaded raw video is still saved and viewable');
      assert.equal(fetched.vvsh.status, 'error');
      assert.match(fetched.vvsh.error ?? '', /encoder/);
      assert.equal(fetched.costs.vvsh, 0, 'the failed conversion is not charged');
      assert.equal(fetched.vvsh.charged ?? 0, 0);
      assert.equal(fetched.costs.total, fetched.costs.download + fetched.costs.storage);
      assert.equal(await balanceOf(viewer), before - fetched.costs.total);
      assert.ok(provider.store.getContent(fetched.cid));
    } finally {
      await server.close();
    }
  });

  it('lets a url: source id open the natively hosted content through the client', async () => {
    const data = randomBytesOf(2048, 5);
    const server = await localServer((_req, res) => send(res, data, { 'content-type': 'application/octet-stream' }));
    try {
      const url = `${server.origin}/notes/hello.bin`;
      const source = sourceOf(url);
      const fetchClient = clientFor(provider.url(), 'pseudonym');
      const fetched = await fetchClient.json<{ cid: string; id: string; status: string; announcements: { status: string }[] }>('/v1/content/fetch', { body: { url } });
      assert.equal(fetched.status, 'ready');
      assert.equal(fetched.announcements[0]?.status, 'listed');
      const { dir, cleanup } = tempDir();
      const { client, api } = await startClient(dir);
      try {
        await api('/api/nodes', { body: { text: `${provider.reference()}\n${algorithm.reference()}` } });
        const view = await api<ContentView>(`/api/content/${encodeURIComponent(source)}`);
        assert.equal(view.status, 'listed');
        assert.equal(view.native, true, 'a URL-source id resolves to native content when the algorithm lists one');
        assert.equal(view.base, fetched.cid);
        assert.equal(view.id, `${fetched.cid}~${source}`, 'the URL source the user opened stays in the view id');
        assert.equal(view.manifest?.name, 'hello.bin');
        assert.equal(view.provider?.id, provider.identity.id);
        assert.ok(view.streamUrl?.includes(fetched.cid), 'stream URL is built from the native cid');
        assert.ok(view.downloadUrl?.includes(fetched.cid));
      } finally {
        await client.stop();
        cleanup();
      }
    } finally {
      await server.close();
    }
  });
});

describe('URL ingest limits, auth and review', async () => {
  it('refuses local/private targets by default and requires authentication', async () => {
    const guarded = await startProvider({
      signup: { grant: 30, powBits: 0 },
      review: { enabled: false },
    });
    const server = await localServer((_req, res) => send(res, Buffer.from('private')));
    try {
      const url = `${server.origin}/private.bin`;
      // No account: the route is authenticated even before it validates/fetches the URL.
      const anonymous = await nodeFetch(guarded.url(), '/v1/content/fetch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      assert.equal(anonymous.status, 401);
      const viewer = clientFor(guarded.url(), 'pseudonym');
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url } }), (error: RemoteError) => {
        assert.equal(error.status, 403);
        assert.equal(error.code, 'forbidden');
        return true;
      });
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url: `http://localhost:${new URL(url).port}/private.bin` } }), (error: RemoteError) => {
        assert.equal(error.status, 403);
        return true;
      });
      assert.equal(server.hits(), 0, 'the guarded node never connects to a local target');
      assert.equal(await balanceOf(viewer), 30);
      assert.equal(guarded.store.all().length, 0);

      // The operator opt-in opens the fetch path; file: and malformed URLs remain refused.
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url: 'file:///etc/passwd' } }), (error: RemoteError) => {
        assert.equal(error.status, 400);
        return true;
      });
      assert.equal(server.hits(), 0);
    } finally {
      await guarded.stop();
      await server.close();
    }
  });

  it('refuses a redirect that lands on a private address (safeFetch unit)', async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/private' } });
    }) as typeof fetch;
    try {
      await assert.rejects(
        safeFetch(fetchTarget('http://93.184.216.34/start'), { allowPrivateAddresses: false, timeoutMs: 5_000, maxRedirects: 3 }),
        (error: RemoteError & { status: number }) => {
          assert.equal(error.status, 403);
          return true;
        }
      );
      assert.equal(calls, 1, 'the private redirect target is refused before a second request is made');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('enforces the size cap, timeout and redirect cap, and follows allowed redirects', async () => {
    const limited = await startProvider({
      signup: { grant: 30, powBits: 0 },
      pricing: { freeMiBPerDay: 0, perMiB: 1, upload: { mode: 'open', perMiB: 0, maxBytes: 8 * MiB } },
      contentFetch: { allowPrivateAddresses: true, timeoutMs: 500, maxRedirects: 2, maxBytes: 1024 },
      review: { enabled: false },
    });
    const small = randomBytesOf(100, 8);
    const server = await localServer((req, res, _hit) => {
      if (req.url === '/big') return send(res, randomBytesOf(2048, 9), { 'content-length': '2048' });
      if (req.url === '/slow') return void setTimeout(() => res.end(small), 900);
      if (req.url === '/ok') return void res.writeHead(302, { location: '/data' }).end();
      if (req.url === '/data') return send(res, small);
      if (req.url === '/r1') return void res.writeHead(302, { location: '/r2' }).end();
      if (req.url === '/r2') return void res.writeHead(302, { location: '/r3' }).end();
      if (req.url === '/r3') return void res.writeHead(302, { location: '/data' }).end();
      res.writeHead(404).end();
    });
    try {
      const viewer = clientFor(limited.url(), 'pseudonym');
      const before = await balanceOf(viewer);
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url: `${server.origin}/big` } }), (error: RemoteError) => {
        assert.equal(error.status, 413);
        return true;
      });
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url: `${server.origin}/slow` } }), (error: RemoteError) => {
        assert.equal(error.status, 504);
        return true;
      });
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url: `${server.origin}/r1` } }), (error: RemoteError) => {
        assert.equal(error.status, 502);
        assert.equal(error.code, 'too_many_redirects');
        return true;
      });
      assert.equal(await balanceOf(viewer), before, 'failed fetches cost nothing');
      assert.equal(limited.store.all().length, 0);

      // One redirect within the cap works; the content id still carries the URL the user
      // gave, while finalUrl reports where the bytes actually came from.
      const fetched = await viewer.json<{ status: string; finalUrl: string; source: string; name: string; costs: { total: number } }>(
        '/v1/content/fetch',
        { body: { url: `${server.origin}/ok` } }
      );
      assert.equal(fetched.status, 'ready');
      assert.equal(fetched.finalUrl, `${server.origin}/data`);
      assert.equal(fetched.source, sourceOf(`${server.origin}/ok`));
      assert.equal(fetched.name, 'ok');
      assert.equal(await balanceOf(viewer), before - fetched.costs.total);
    } finally {
      await limited.stop();
      await server.close();
    }
  });

  it('refuses when the requester cannot pay the download + storage + vvsh costs', async () => {
    const poor = await startProvider({
      signup: { grant: 5, powBits: 0 },
      pricing: { perMiB: 2, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'paid', perMiB: 1, maxBytes: 8 * MiB } },
      contentFetch: { allowPrivateAddresses: true, maxBytes: 8 * MiB },
      review: { enabled: false },
    });
    const server = await localServer((_req, res) => send(res, randomBytesOf(Math.floor(2.5 * MiB), 4)));
    try {
      const viewer = clientFor(poor.url(), 'pseudonym');
      await assert.rejects(viewer.json('/v1/content/fetch', { body: { url: `${server.origin}/too-expensive.bin` } }), (error: RemoteError) => {
        assert.equal(error.status, 402);
        assert.equal(error.code, 'payment_required');
        return true;
      });
      assert.equal(await balanceOf(viewer), 5);
      assert.equal(poor.store.all().length, 0, 'nothing is stored before the precheck passes');
    } finally {
      await poor.stop();
      await server.close();
    }
  });

  it('keeps fetched content and its .vvsh pending under review, and accepts both when the raw video is accepted', async () => {
    const reviewed = await startProvider({
      signup: { grant: 30, powBits: 0 },
      pricing: { perMiB: 1, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'open', perMiB: 0, maxBytes: 8 * MiB } },
      contentFetch: { allowPrivateAddresses: true, maxBytes: 8 * MiB },
      // review.enabled stays at its default (true) and no algorithm peer vouches for it.
    });
    const data = clip('neon');
    const captured: CapturedVvsh[] = [];
    stubVvsh(reviewed, captured);
    const server = await localServer((_req, res) => send(res, data, { 'content-type': 'video/webm' }));
    try {
      const viewer = clientFor(reviewed.url(), 'pseudonym');
      const fetched = await viewer.json<{
        cid: string;
        status: string;
        announcements: unknown[];
        costs: { total: number };
        vvsh: { status: string; cid: string; charged: number };
      }>('/v1/content/fetch', { body: { url: `${server.origin}/pending.webm` } });
      assert.equal(fetched.status, 'pending');
      assert.equal(fetched.vvsh.status, 'pending');
      assert.equal(fetched.announcements.length, 0);
      assert.ok(fetched.costs.total > 0, 'the requester still pays for the download/storage/conversion');
      assert.ok(fetched.vvsh.charged > 0);

      await assert.rejects(viewer.fetch(`/v1/content/${fetched.cid}`), (error: RemoteError) => error.status === 404);
      await assert.rejects(viewer.fetch(`/v1/content/${fetched.vvsh.cid}`), (error: RemoteError) => error.status === 404);

      await admin(reviewed.url(), `/v1/admin/content/${fetched.cid}/accept`, { method: 'POST', body: {} });
      const raw = await viewer.json<Manifest>(`/v1/content/${fetched.cid}`);
      assert.equal(contentIdOf(raw), fetched.cid);
      const vvsh = await viewer.json<Manifest>(`/v1/content/${fetched.vvsh.cid}`);
      assert.equal(contentIdOf(vvsh), fetched.vvsh.cid);
      assert.equal(vvsh.meta?.x?.sourceContentId, fetched.cid, 'accepting the raw video also accepts its derived .vvsh');
    } finally {
      await reviewed.stop();
      await server.close();
    }
  });
});
