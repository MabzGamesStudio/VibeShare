import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { generateIdentity, signData } from '../../src/shared/crypto.js';
import { canonicalJson } from '../../src/shared/encoding.js';
import { infoSigningPayload, type SignedInfo } from '../../src/shared/protocol.js';
import { RemoteError, type Transport } from '../../src/shared/remote.js';
import {
  fetchNodeThumbnail,
  parseNodeThumbnailUrl,
  resetThumbnailCache,
  startNodeThumbnailLoad,
  type ThumbnailLoadedState,
} from '../../gui/src/thumbnails.js';
import { admin, startAlgorithm } from '../helpers.js';

const THUMB_ID = 'yt:thumbnail-loader-test';
const THUMB_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const THUMB = `data:image/png;base64,${Buffer.from(THUMB_BYTES).toString('base64')}`;

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('node thumbnail URLs', () => {
  it('classifies node thumbnail URLs and leaves every other image source alone', () => {
    assert.deepEqual(parseNodeThumbnailUrl('https://feed.example.test/v1/thumbnails/abc123?w=320'), {
      href: 'https://feed.example.test/v1/thumbnails/abc123?w=320',
      root: 'https://feed.example.test',
      path: '/v1/thumbnails/abc123',
      key: 'abc123',
      relative: false,
    });

    assert.deepEqual(parseNodeThumbnailUrl('https://feed.example.test/node/v1/thumbnails/abc123'), {
      href: 'https://feed.example.test/node/v1/thumbnails/abc123',
      root: 'https://feed.example.test/node',
      path: '/v1/thumbnails/abc123',
      key: 'abc123',
      relative: false,
    });

    assert.deepEqual(parseNodeThumbnailUrl('/v1/thumbnails/abc123?v=2', 'http://127.0.0.1:3080/admin'), {
      href: 'http://127.0.0.1:3080/v1/thumbnails/abc123?v=2',
      root: 'http://127.0.0.1:3080',
      path: '/v1/thumbnails/abc123',
      key: 'abc123',
      relative: true,
    });

    // Outside a browser there is no origin to resolve a relative path against.
    assert.equal(parseNodeThumbnailUrl('/v1/thumbnails/abc123'), undefined);
    // Protocol-relative URLs resolve to a full node origin.
    assert.deepEqual(parseNodeThumbnailUrl('//node.example.test/v1/thumbnails/abc123', 'https://gui.example.test'), {
      href: 'https://node.example.test/v1/thumbnails/abc123',
      root: 'https://node.example.test',
      path: '/v1/thumbnails/abc123',
      key: 'abc123',
      relative: false,
    });

    for (const src of [
      '',
      undefined,
      null,
      'data:image/png;base64,AAAA',
      'blob:http://127.0.0.1:3080/00000000-0000-0000-0000-000000000000',
      'https://cdn.example.test/pictures/cat.jpg',
      'http://127.0.0.1:9/api/thumb/node/key?t=token',
      'http://127.0.0.1:9/v1/thumbnails/abc123/extra',
      'http://127.0.0.1:9/v1/thumbnails/',
      'http://127.0.0.1:9/v1/content/abc123',
      'http://127.0.0.1:9/v1/streams/abc123',
    ]) {
      assert.equal(parseNodeThumbnailUrl(src), undefined, `must not intercept ${String(src)}`);
    }
  });
});

describe('encrypted node thumbnail loader', () => {
  let node!: Awaited<ReturnType<typeof startAlgorithm>>;
  let thumbPath!: string;

  before(async () => {
    node = await startAlgorithm();
    await admin(node.url(), '/v1/admin/content', {
      method: 'PUT',
      body: {
        id: THUMB_ID,
        title: 'Thumbnail loader test',
        format: 'image',
        rating: 'all',
        status: 'listed',
        topics: [],
        data: {},
        thumbnail: THUMB,
      },
    });
    thumbPath = `/v1/thumbnails/${node.registry.thumbKey(THUMB_ID)}`;
  });

  after(() => node.stop());

  it('fetches and decrypts the thumbnail with the node protocol and never sends auth', async () => {
    resetThumbnailCache();
    const requests: Array<{ url: string; headers: Headers }> = [];
    const transport: Transport = {
      fetch: (input, init) => {
        requests.push({ url: urlOf(input), headers: new Headers(init?.headers) });
        return fetch(input, init);
      },
    };
    const transportFactory = () => transport;

    // The admin views receive relative /v1/thumbnails/<key> paths; the static web
    // client receives absolute node URLs. Both must resolve to the same node route.
    const listing = await admin<{ items: Array<{ thumbnail?: string }> }>(node.url(), '/v1/admin/content');
    assert.ok(listing.items.some((entry) => entry.thumbnail === thumbPath), 'admin listing exposes relative node thumbnail paths');

    const blob = await fetchNodeThumbnail(`${node.url()}${thumbPath}`, { transport: transportFactory });
    assert.ok(blob, 'encrypted node thumbnail must load as a Blob');
    assert.equal(blob.type, 'image/png');
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), THUMB_BYTES);

    const infoRequests = requests.filter((request) => new URL(request.url).pathname === '/v1/info');
    assert.equal(infoRequests.length, 1);
    const thumbnailRequests = requests.filter((request) => new URL(request.url).pathname === thumbPath);
    assert.equal(thumbnailRequests.length, 1);
    for (const request of requests) {
      assert.equal(request.headers.has('authorization'), false, `no auth token may be sent to ${request.url}`);
    }

    // A GET has no request body, so only the key-exchange headers make it encrypted.
    const encrypted = thumbnailRequests[0].headers;
    assert.ok(encrypted.get('x-vs-encryption'), 'thumbnail request must name its encryption scheme');

    // A browser cross-origin encrypted fetch triggers a preflight for every custom
    // x-vs-* header the request actually carries.
    const preflightHeaders = [...new Set(encrypted.keys())].filter(
      (name) => !['accept', 'accept-language', 'content-language', 'range'].includes(name)
    );
    assert.ok(preflightHeaders.includes('x-vs-encryption'));
    const preflight = await fetch(`${node.url()}${thumbPath}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://127.0.0.1:3080',
        'access-control-request-method': 'GET',
        'access-control-request-headers': preflightHeaders.join(', '),
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    const allowed = new Set(
      (preflight.headers.get('access-control-allow-headers') ?? '')
        .split(',')
        .map((name) => name.trim().toLowerCase())
    );
    for (const name of preflightHeaders) {
      assert.ok(allowed.has(name), `CORS preflight must allow ${name}`);
    }
  });

  it('reproduces the reported failure when the raw encrypted URL is requested in plaintext, and exposes CORS headers', async () => {
    const response = await fetch(`${node.url()}${thumbPath}`, {
      headers: { origin: 'http://127.0.0.1:3080' },
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'encryption_required');
  });

  it('caches a loaded thumbnail per node path and retries after a failed load', async () => {
    resetThumbnailCache();
    const requests: string[] = [];
    const transportFactory = (): Transport => ({
      fetch: (input, init) => {
        requests.push(urlOf(input));
        return fetch(input, init);
      },
    });
    const count = (path: string) => requests.filter((url) => new URL(url).pathname === path).length;

    const first = await fetchNodeThumbnail(`${node.url()}${thumbPath}`, { transport: transportFactory });
    const second = await fetchNodeThumbnail(`${node.url()}${thumbPath}`, { transport: transportFactory });
    assert.ok(first);
    assert.equal(second, first);
    assert.equal(count(thumbPath), 1);
    assert.equal(count('/v1/info'), 1);

    const missingPath = `/v1/thumbnails/${'d'.repeat(40)}`;
    const attempt = () => fetchNodeThumbnail(`${node.url()}${missingPath}`, { transport: transportFactory });
    await assert.rejects(attempt(), (error) => error instanceof RemoteError && error.code === 'not_found');
    await assert.rejects(attempt(), (error) => error instanceof RemoteError && error.code === 'not_found');
    assert.equal(count(missingPath), 2, 'a failed load must not stay cached');
  });

  it('returns undefined for a validly signed legacy node that advertises no encryption, without requesting its thumbnail', async () => {
    const rawInfo = await fetch(`${node.url()}/v1/info`);
    assert.equal(rawInfo.status, 200);
    const signed = (await rawInfo.json()) as SignedInfo;
    assert.ok(signed.info.encryption, 'the test node must encrypt traffic');

    const legacy = generateIdentity();
    const legacyInfo: Record<string, unknown> = {
      ...(signed.info as unknown as Record<string, unknown>),
      id: legacy.id,
    };
    delete legacyInfo.encryption;
    const legacyPayload = infoSigningPayload(canonicalJson(legacyInfo));
    const legacyRoot = 'http://legacy-node.test';
    const requests: string[] = [];
    const transport: Transport = {
      fetch: (input) => {
        const url = urlOf(input);
        requests.push(url);
        if (new URL(url).pathname === '/v1/info') {
          return Promise.resolve(jsonResponse({ info: legacyInfo, sig: signData(legacy, legacyPayload) }));
        }
        return Promise.reject(new Error(`unexpected request ${url}`));
      },
    };

    resetThumbnailCache();
    const loaded = await fetchNodeThumbnail(`${legacyRoot}/v1/thumbnails/${'a'.repeat(40)}`, {
      transport: () => transport,
    });
    assert.equal(loaded, undefined);
    assert.deepEqual(requests, [`${legacyRoot}/v1/info`]);
  });

  it('never falls back to the raw URL when the node signature is invalid or an encrypted node cannot serve the thumbnail', async () => {
    const rawInfo = await fetch(`${node.url()}/v1/info`);
    const signed = (await rawInfo.json()) as SignedInfo;
    const forged = generateIdentity();
    const claimedInfo: Record<string, unknown> = {
      ...(signed.info as unknown as Record<string, unknown>),
      id: forged.id,
    };
    delete claimedInfo.encryption;

    const badRoot = 'http://unverified-node.test';
    const badInfo: Transport = {
      fetch: () =>
        Promise.resolve(jsonResponse({ info: claimedInfo, sig: signData(forged, infoSigningPayload(canonicalJson(claimedInfo))) + 'x' })),
    };

    resetThumbnailCache();
    await assert.rejects(
      fetchNodeThumbnail(`${badRoot}/v1/thumbnails/${'b'.repeat(40)}`, { transport: () => badInfo }),
      (error) => error instanceof RemoteError && error.code === 'bad_signature'
    );

    resetThumbnailCache();
    const error = await fetchNodeThumbnail(`${node.url()}/v1/thumbnails/${'c'.repeat(40)}`).catch((caught: unknown) => caught);
    assert.ok(error instanceof RemoteError);
    assert.equal(error.status, 404);
    assert.equal(error.code, 'not_found');
  });
});

describe('thumbnail object URL lifetime', () => {
  const src = 'https://feed.example.test/v1/thumbnails/abc123';
  const target = parseNodeThumbnailUrl(src);

  it('shows the decrypted blob through an object URL and revokes it exactly once', async () => {
    assert.ok(target);
    const blob = new Blob([THUMB_BYTES], { type: 'image/png' });
    const states: ThumbnailLoadedState[] = [];
    const created: Blob[] = [];
    const revoked: string[] = [];
    const cleanup = startNodeThumbnailLoad(src, target, {}, (state) => states.push(state), {
      load: () => Promise.resolve(blob),
      objectUrls: {
        create: (value) => {
          created.push(value);
          return 'blob:thumbnail-1';
        },
        revoke: (url) => revoked.push(url),
      },
    });

    await tick();
    assert.equal(created.length, 1);
    assert.equal(created[0], blob);
    assert.deepEqual(states, [{ src, resolved: 'blob:thumbnail-1', failed: false }]);

    cleanup();
    cleanup();
    assert.deepEqual(revoked, ['blob:thumbnail-1']);
  });

  it('drops a late answer after cleanup without creating an object URL', async () => {
    assert.ok(target);
    let settle!: (blob: Blob | undefined) => void;
    const pending = new Promise<Blob | undefined>((resolve) => {
      settle = resolve;
    });
    const states: ThumbnailLoadedState[] = [];
    const created: Blob[] = [];
    const revoked: string[] = [];
    const cleanup = startNodeThumbnailLoad(src, target, {}, (state) => states.push(state), {
      load: () => pending,
      objectUrls: {
        create: (value) => {
          created.push(value);
          return 'blob:too-late';
        },
        revoke: (url) => revoked.push(url),
      },
    });

    cleanup();
    settle(new Blob([THUMB_BYTES], { type: 'image/png' }));
    await tick();
    assert.deepEqual(states, []);
    assert.equal(created.length, 0);
    assert.deepEqual(revoked, []);
  });

  it('reports a failed load and leaves no object URL behind', async () => {
    assert.ok(target);
    const states: ThumbnailLoadedState[] = [];
    const created: Blob[] = [];
    const revoked: string[] = [];
    const cleanup = startNodeThumbnailLoad(src, target, {}, (state) => states.push(state), {
      load: () => Promise.reject(new Error('unreachable')),
      objectUrls: {
        create: (value) => {
          created.push(value);
          return 'blob:never';
        },
        revoke: (url) => revoked.push(url),
      },
    });

    await tick();
    assert.deepEqual(states, [{ src, resolved: undefined, failed: true }]);
    assert.equal(created.length, 0);
    cleanup();
    assert.deepEqual(revoked, []);
  });

  it('keeps the signed legacy node URL when no encrypted thumbnail is needed', async () => {
    assert.ok(target);
    const states: ThumbnailLoadedState[] = [];
    const created: Blob[] = [];
    const revoked: string[] = [];
    const cleanup = startNodeThumbnailLoad(src, target, {}, (state) => states.push(state), {
      load: () => Promise.resolve(undefined),
      objectUrls: {
        create: (value) => {
          created.push(value);
          return 'blob:unused';
        },
        revoke: (url) => revoked.push(url),
      },
    });

    await tick();
    assert.deepEqual(states, [{ src, resolved: src, failed: false }]);
    assert.equal(created.length, 0);
    cleanup();
    assert.deepEqual(revoked, []);
  });
});
