import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import type { Manifest } from '../../src/shared/content.js';
import { chunkIdOf, MiB } from '../../src/shared/content.js';
import { signData, generateIdentity } from '../../src/shared/crypto.js';
import { autoUploadDelegationPayload } from '../../src/shared/delegation.js';
import type { AutoUploadDelegation, AutoUploadDelegationUnsigned } from '../../src/shared/protocol/automation.js';
import type { ProviderDownloadQueueAddResponse, ProviderDownloadQueueView, ProviderDownloadItem } from '../../src/shared/protocol/downloads.js';
import { clip } from '../../src/demo/clips.js';
import { probeVideo } from '../../src/provider/ingest.js';
import type { ProviderNode } from '../../src/provider/node.js';
import { defaultVvshConfig, defaultVvshConfigForHeight } from '../../src/provider/vvsh.js';
import type { VvshBuildConfig } from '../../src/shared/vvsh-encode.js';
import { admin, clientFor, nodeFetch, startAlgorithm, startProvider, tempDir } from '../helpers.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function localServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function send(res: ServerResponse, body: Buffer, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain', 'content-length': String(body.length), ...headers });
  res.end(body);
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for the download queue');
    await sleep(10);
  }
}

const fetchFree = {
  pricing: { perMiB: 0, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'open' as const, perMiB: 0, maxBytes: 8 * MiB } },
  contentFetch: { allowPrivateAddresses: true, timeoutMs: 5_000, maxRedirects: 3, maxBytes: 8 * MiB },
  review: { enabled: false },
};

const adminQueue = (url: string) => admin<ProviderDownloadQueueView>(url, '/v1/admin/content/queue');

interface CapturedVvsh {
  config: VvshBuildConfig;
  onProgress?: (percent: number) => void;
}

function stubVvsh(provider: ProviderNode, captured: CapturedVvsh[]): void {
  const stub = async (
    _source: Uint8Array,
    options: CapturedVvsh & { name: string; totalSeconds: number; meta?: Manifest['meta']; createdAt?: string },
    onObject: (hash: string, data: Uint8Array) => void | Promise<void>
  ) => {
    captured.push(options);
    options.onProgress?.(30);
    await sleep(90);
    options.onProgress?.(80);
    const rootData = Buffer.from(`queue-vvsh-root:${captured.length}:${options.createdAt ?? ''}`);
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

describe('provider download queue', () => {
  it('operator adds rows, builds content, prunes to the latest completed row and announces it', async () => {
    const algorithm = await startAlgorithm({ name: 'Queue operator index', policy: { autoAccept: true, autoListSubmissions: true } });
    const dir = tempDir();
    const provider = await startProvider(fetchFree, dir.dir);
    const server = await localServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/a.txt') return send(res, Buffer.from('operator file A '.repeat(40)), 200, { 'content-type': 'text/plain' });
      if (path === '/b.txt') return send(res, Buffer.from('operator file B '.repeat(40)), 200, { 'content-type': 'text/plain' });
      send(res, Buffer.from('missing'), 404);
    });
    try {
      await admin(provider.url(), '/v1/admin/algorithms', { method: 'PUT', body: { refs: [algorithm.reference()], autoAccept: true } });
      const a = `${server.origin}/a.txt`;
      const b = `${server.origin}/b.txt`;
      const added = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', { body: { urls: [a, b] } });
      assert.deepEqual(added.added, [a, b]);
      assert.equal(added.total, 2);
      assert.equal(added.items[0]?.initiator.via, 'operator');
      assert.equal(added.items[0]?.order, 1);
      assert.equal(added.items[1]?.order, 2);

      const view = await waitFor(() => adminQueue(provider.url()), (value) => {
        const latest = value.items.find((item) => item.url === b);
        return value.items.length === 1 && latest?.status === 'completed';
      });
      const item = view.items[0]!;
      assert.equal(item.url, b, 'only the newest completed row survives');
      assert.equal(view.latestCompletedId, item.id);
      assert.equal(view.total, 1);
      assert.equal(item.order, 1);
      assert.equal(item.initiator.via, 'operator');
      assert.equal(item.initiator.account, undefined);
      assert.equal(item.type, 'file');
      assert.equal(item.status, 'completed');
      assert.equal(item.progress, 100);
      assert.equal(item.downloadProgress, 100);
      assert.match(item.cid ?? '', /^vs1[a-z2-7]{52}$/);
      assert.equal(item.cid, item.rawCid, 'non-video rows use the raw cid');
      assert.equal(item.vvsh?.status, 'skipped');
      assert.equal(item.name, 'b.txt');
      assert.ok(item.completedAt);

      // Operator queue rows announce like fetches, so the trusted algorithm lists the content.
      const entry = algorithm.registry.get(item.cid!);
      assert.ok(entry, 'the algorithm peer received the operator queue download');
      assert.equal(entry?.status, 'listed');
      assert.equal(entry?.id, item.cid);

      // Invalid/unsupported URLs are reported, and admin APIs need the operator token.
      const skipped = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', {
        body: { urls: ['not a url'] },
      });
      assert.equal(skipped.added.length, 0);
      assert.match(skipped.skipped[0]?.reason ?? '', /URL|url/i);
      const noToken = await (await fetch(`${provider.url()}/v1/admin/content/queue`)).status;
      assert.equal(noToken, 403);
    } finally {
      await provider.stop();
      await algorithm.stop();
      await server.close();
      dir.cleanup();
    }
  });

  it('persists order and error rows across reload, and resets/resumes an in-flight row', async () => {
    const dir = tempDir();
    const server = await localServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path.startsWith('/fail')) return send(res, Buffer.from('nope'), 500);
      send(res, Buffer.from('resumed body'), 200, { 'content-type': 'text/plain' });
    });
    let provider = await startProvider(fetchFree, dir.dir);
    try {
      const first = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', {
        body: { urls: [`${server.origin}/fail-1`, `${server.origin}/fail-2`] },
      });
      assert.equal(first.added.length, 2);
      const failed = await waitFor(() => adminQueue(provider.url()), (value) => value.items.length === 2 && value.items.every((item) => item.status === 'error'));
      const ids = failed.items.map((item) => item.id);
      const reordered = await admin<ProviderDownloadQueueView>(provider.url(), '/v1/admin/content/queue/order', {
        method: 'PUT',
        body: { ids: [ids[1], ids[0], 'not-a-row'] },
      });
      assert.deepEqual(
        reordered.items.map((item) => item.id),
        [ids[1], ids[0]],
        'unknown ids are ignored and unmentioned rows stay'
      );
      assert.deepEqual(
        reordered.items.map((item) => item.order),
        [1, 2]
      );
      // Error rows remain; nothing is marked completed.
      assert.ok(reordered.items.every((item) => item.status === 'error'));

      await provider.stop();
      provider = await startProvider(fetchFree, dir.dir);
      const reloaded = await adminQueue(provider.url());
      assert.deepEqual(
        reloaded.items.map((item) => item.id),
        [ids[1], ids[0]],
        'queue order survives a node restart'
      );
      assert.ok(reloaded.items.every((item) => item.status === 'error'), 'errors stay queued');
      await provider.stop();

      // Seed an in-flight persisted row: a new node resets it to queued and fetches it.
      const resumeUrl = `${server.origin}/resume.txt`;
      const seeded: ProviderDownloadItem[] = [
        {
          id: 'dq-resume',
          url: resumeUrl,
          type: 'auto',
          status: 'downloading',
          progress: 35,
          downloadProgress: 60,
          order: 1,
          initiator: { via: 'operator' },
          name: 'resume.txt',
          createdAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
        },
      ];
      writeFileSync(join(dir.dir, 'download-queue.json'), JSON.stringify({ items: seeded }));
      provider = await startProvider(fetchFree, dir.dir);
      const resumed = await waitFor(() => adminQueue(provider.url()), (value) => value.items[0]?.status === 'completed');
      assert.equal(resumed.items[0]?.id, 'dq-resume');
      assert.equal(resumed.items[0]?.progress, 100);
      assert.equal(resumed.items[0]?.status, 'completed');
      assert.ok(resumed.items[0]?.cid, 'the resumed download produced content');
    } finally {
      await provider.stop().catch(() => undefined);
      await server.close();
      dir.cleanup();
    }
  });

  it('authenticates clients and auto-upload delegations, records initiators and charges those accounts', async () => {
    const dir = tempDir();
    const provider = await startProvider(
      {
        signup: { grant: 30, powBits: 0 },
        pricing: { perMiB: 1, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'paid', perMiB: 1, maxBytes: 8 * MiB } },
        contentFetch: { allowPrivateAddresses: true, timeoutMs: 5_000, maxRedirects: 3, maxBytes: 8 * MiB },
        review: { enabled: false },
        vvsh: { convert: { perMiB: 0, perChunk: 0, perRendition: 0, perPreview: 0 } },
      },
      dir.dir
    );
    const server = await localServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/client.txt') return send(res, Buffer.from('client queue bytes '.repeat(20)), 200, { 'content-type': 'text/plain' });
      if (path === '/auto.txt') return send(res, Buffer.from('auto queue bytes '.repeat(20)), 200, { 'content-type': 'text/plain' });
      send(res, Buffer.from('missing'), 404);
    });
    try {
      // No account and no delegation: the public queue route requires one of them.
      const anonymous = await nodeFetch(provider.url(), '/v1/content/queue', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ urls: [`${server.origin}/client.txt`] }),
      });
      assert.equal(anonymous.status, 401);

      // Standard client account: charged, initiator {via:'client', account}.
      const viewer = clientFor(provider.url(), 'pseudonym');
      const viewerAccount = await viewer.json<{ account: { id: string; balance: number } }>('/v1/account');
      const beforeClient = viewerAccount.account.balance;
      const clientAdded = await viewer.json<ProviderDownloadQueueAddResponse>('/v1/content/queue', {
        body: { urls: [`${server.origin}/client.txt`] },
      });
      assert.equal(clientAdded.added.length, 1);
      const clientItem = await waitFor(async () => {
        const view = await adminQueue(provider.url());
        return view.items.find((item) => item.url === `${server.origin}/client.txt`);
      }, (item) => item?.status === 'completed');
      assert.ok(clientItem);
      assert.equal(clientItem.initiator.via, 'client');
      assert.equal(clientItem.initiator.account, viewerAccount.account.id);
      assert.equal(clientItem.type, 'file');
      const afterClient = (await viewer.json<{ account: { balance: number } }>('/v1/account')).account.balance;
      assert.ok(afterClient < beforeClient, 'the client account paid fetch credits');
      // Remove the completed row so the auto-upload row is the one inspected next.
      await admin(provider.url(), `/v1/admin/content/queue/${clientItem.id}`, { method: 'DELETE' });

      // Signed auto-upload delegation: a key account exists, charges it, records algorithm/user.
      // The default post-quantum identity makes a ~14 KB delegation, which is why it
      // must travel in the JSON body rather than a header.
      const key = generateIdentity();
      provider.ledger.create('key', { id: key.id, grant: 20 });
      const unsigned: AutoUploadDelegationUnsigned = {
        v: 1,
        purpose: 'auto-upload',
        provider: provider.identity.id,
        account: key.id,
        algorithm: 'algorithm-test',
        user: 'user-test',
        jobId: 'job-test',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 10 * 60_000,
      };
      const delegation: AutoUploadDelegation = { ...unsigned, sig: signData(key, autoUploadDelegationPayload(unsigned)) };
      const autoAdded = await nodeFetch(provider.url(), '/v1/content/queue', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ urls: [`${server.origin}/auto.txt`], delegation }),
      });
      const autoBody = await autoAdded.text();
      assert.equal(autoAdded.status, 200, autoBody);
      const autoItem = await waitFor(async () => {
        const view = await adminQueue(provider.url());
        return view.items.find((item) => item.url === `${server.origin}/auto.txt`);
      }, (item) => item?.status === 'completed');
      assert.ok(autoItem);
      assert.equal(autoItem.initiator.via, 'auto-upload');
      assert.equal(autoItem.initiator.account, key.id);
      assert.equal(autoItem.initiator.algorithm, 'algorithm-test');
      assert.equal(autoItem.initiator.user, 'user-test');
      assert.ok((provider.ledger.get(key.id)?.balance ?? 0) < 20, 'the delegated key account paid fetch credits');

      // A delegation for another provider, and a malformed one, are refused.
      const wrongProvider = { ...delegation, provider: 'another-provider' };
      const wrongSigned = { ...wrongProvider, sig: signData(key, autoUploadDelegationPayload(wrongProvider)) };
      for (const value of [wrongSigned, { v: 1, purpose: 'wrong' }, 'not-a-delegation']) {
        const refused = await nodeFetch(provider.url(), '/v1/content/queue', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ urls: [`${server.origin}/auto.txt`], delegation: value }),
        });
        assert.equal(refused.status, 403);
      }
    } finally {
      await provider.stop();
      await server.close();
      dir.cleanup();
    }
  });

  it('builds one source-matched VVSH rendition and reports download/process/storing progress', async () => {
    const dir = tempDir();
    const provider = await startProvider(fetchFree, dir.dir);
    const data = clip('neon');
    const server = await localServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'video/webm', 'content-length': String(data.length) });
      const chunks = 8;
      const size = Math.ceil(data.length / chunks);
      let offset = 0;
      const pump = () => {
        if (offset >= data.length) {
          res.end();
          return;
        }
        res.write(data.subarray(offset, offset + size));
        offset += size;
        setTimeout(pump, 30);
      };
      pump();
    });
    const captured: CapturedVvsh[] = [];
    stubVvsh(provider, captured);
    // Hold the storing/announce phase long enough to observe it, without a real peer.
    (provider as unknown as { announceFetched: () => Promise<unknown[]> }).announceFetched = async () => {
      await sleep(70);
      return [];
    };
    try {
      const url = `${server.origin}/neon.webm`;
      const added = await admin<ProviderDownloadQueueAddResponse>(provider.url(), '/v1/admin/content/queue', { body: { urls: [url] } });
      assert.equal(added.added.length, 1);
      const seen = new Map<string, ProviderDownloadItem>();
      const progress: number[] = [];
      const view = await waitFor(
        () => adminQueue(provider.url()),
        (value) => {
          const item = value.items.find((row) => row.url === url);
          if (item) {
            seen.set(item.status, item);
            progress.push(item.progress);
            if (item.status === 'completed') return true;
          }
          return false;
        },
        20_000
      );
      const item = view.items.find((row) => row.url === url)!;
      assert.equal(item.type, 'video', 'a video served as video/webm is a video row');
      assert.equal(item.status, 'completed');
      assert.equal(item.progress, 100);
      assert.equal(item.downloadProgress, 100);
      assert.equal(item.processProgress, 100);
      assert.equal(item.vvsh?.status, 'ready');
      assert.equal(item.cid, item.vvsh?.cid, 'the preferred cid is the .vvsh cid');
      assert.notEqual(item.cid, item.rawCid);
      assert.ok(item.rawCid);
      assert.ok(seen.has('downloading'), 'the row was observed downloading');
      assert.ok(seen.has('processing'), 'the row was observed processing');
      assert.ok(seen.has('storing'), 'the row was observed storing');
      assert.ok(progress.every((value) => value >= 0 && value <= 100));
      assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]), 'overall progress never goes backwards');

      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.config.bitrates.length, 1, 'queue videos get one rendition');
      const probe = await probeVideo(new Uint8Array(data));
      assert.ok(probe);
      const expected = defaultVvshConfigForHeight(probe.height);
      assert.equal(captured[0]!.config.bitrates[0]!.height, expected.bitrates[0]!.height);
      const defaults = defaultVvshConfig();
      assert.equal(captured[0]!.config.chunkSeconds, defaults.chunkSeconds, 'default chunkSeconds are kept');
      assert.equal(captured[0]!.config.previewSplits, defaults.previewSplits, 'default previewSplits are kept');

      // Height matching is explicit for the standard ladder (768 -> 720, 4K -> 2160).
      for (const [source, target] of [
        [2160, 2160],
        [1080, 1080],
        [768, 720],
        [720, 720],
        [480, 480],
        [144, 144],
      ] as const) {
        assert.equal(defaultVvshConfigForHeight(source).bitrates[0]!.height, target, `${source} should encode at ${target}`);
      }
    } finally {
      await provider.stop();
      await server.close();
      dir.cleanup();
    }
  });
});
