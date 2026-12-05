import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { bytesCid, MiB } from '../../src/shared/content.js';
import { admin, clientFor, randomBytesOf, startClient, startProvider, tempDir, waitFor } from '../helpers.js';

describe('client CDN privacy and byte-based delivery pricing', async () => {
  const files = new Map<string, Buffer>();
  let cdnRequests = 0;
  const server = createServer((req, res) => {
    cdnRequests++;
    const key = decodeURIComponent((req.url ?? '').split('?')[0].slice(1));
    const data = files.get(key);
    if (!data) return res.writeHead(404).end();
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), data.length - 1);
      const piece = data.subarray(start, end + 1);
      return res
        .writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-length': piece.length,
          'content-range': `bytes ${start}-${end}/${data.length}`,
        })
        .end(piece);
    }
    return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length }).end(data);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  after(() => server.close());

  it('defaults to node-only, sends small priced CDN URLs only in any mode, and verifies direct chunks', async () => {
    const provider = await startProvider({
      signup: { grant: 1000 },
      pricing: { perMiB: 10, freeMiBPerDay: 0 },
      contentUrls: { autoAccept: true, creditPerDownload: 0 },
    });
    const { dir, cleanup } = tempDir();
    let client: Awaited<ReturnType<typeof startClient>> | undefined;
    try {
      const data = randomBytesOf(2 * MiB + 512, 101);
      const { cid, manifest } = await provider.importBuffer(data, { name: 'cdn.bin' });
      files.set(cid, data);
      const owner = clientFor(provider.url());
      await owner.json('/v1/content-urls', { body: { cid, url: `${origin}/${cid}` } });
      await waitFor(async () => {
        const view = await admin<{ items: { lastOkAt?: number }[] }>(provider.url(), '/v1/admin/content-urls');
        return view.items.some((item) => item.lastOkAt);
      });

      const before = (await owner.json<{ account: { balance: number } }>('/v1/account')).account.balance;
      const delegated = await owner.fetch(`/v1/chunks/${manifest.chunks[0].id}?cid=${cid}&cdn=any`);
      assert.match(delegated.headers.get('content-type') ?? '', /application\/json/);
      assert.equal(delegated.headers.get('x-vs-charged'), '1', 'a few KB cost less than a full MiB at 10 credits/MiB');
      const link = (await delegated.json()) as { cdn: boolean; url: string };
      assert.equal(link.cdn, true);
      assert.equal(link.url, `${origin}/${cid}`);
      assert.ok(JSON.stringify(link).length < 1024);
      assert.equal((await owner.json<{ account: { balance: number } }>('/v1/account')).account.balance, before - 1);

      const relayed = await owner.fetch(`/v1/chunks/${manifest.chunks[1].id}?cid=${cid}&cdn=node`);
      assert.match(relayed.headers.get('content-type') ?? '', /application\/octet-stream/);
      assert.equal(relayed.headers.get('x-vs-charged'), '10', 'the provider charge is based on the full bytes it sends');
      const bytes = Buffer.from(await relayed.arrayBuffer());
      assert.ok(bytes.equals(data.subarray(MiB, 2 * MiB)));
      assert.equal((await owner.json<{ account: { balance: number } }>('/v1/account')).account.balance, before - 11);

      client = await startClient(dir);
      await client.api('/api/nodes', { body: { text: provider.reference() } });
      const initial = await client.api<{ settings: { cdnMode: string }; nodes: { type: string; balance?: number }[] }>('/api/state');
      assert.equal(initial.settings.cdnMode, 'node');
      const clientBalance = initial.nodes.find((node) => node.type === 'provider')?.balance;
      assert.equal(clientBalance, 1000);
      await client.api('/api/settings', { method: 'PATCH', body: { cdnMode: 'any' } });
      const beforeCdn = cdnRequests;
      const response = await fetch(`${client.client.url()}/stream/${cid}?download=1`, { headers: { 'x-vs-token': client.client.token } });
      assert.equal(response.status, 200);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(data), 'every direct CDN range matches the manifest');
      assert.ok(cdnRequests > beforeCdn, 'the client retrieved public CDN bytes directly');
      const afterDownload = await client.api<{ nodes: { type: string; balance?: number }[] }>('/api/state');
      assert.equal(afterDownload.nodes.find((node) => node.type === 'provider')?.balance, 999, 'one URL response is paid once, not once per chunk');

      // A changed CDN object is never played or cached as the requested chunk.
      const { cid: tamperedCid } = await provider.importBuffer(randomBytesOf(16, 9), { name: 'other.bin' });
      files.set(tamperedCid, randomBytesOf(16, 9));
      await owner.json('/v1/content-urls', { body: { cid: tamperedCid, url: `${origin}/${tamperedCid}` } });
      await waitFor(async () => {
        const view = await admin<{ items: { cid?: string; lastOkAt?: number }[] }>(provider.url(), '/v1/admin/content-urls');
        return view.items.some((item) => item.cid === tamperedCid && item.lastOkAt);
      });
      files.get(tamperedCid)![0] ^= 0xff;
      const bad = await fetch(`${client.client.url()}/stream/${tamperedCid}`, { headers: { 'x-vs-token': client.client.token } });
      assert.equal(bad.status, 502);
    } finally {
      if (client) await client.client.stop();
      cleanup();
      await provider.stop();
    }
  });

  it('node-only mode retrieves a downloadable URL at the provider and relays bytes without a link', async () => {
    const provider = await startProvider({ contentUrls: { autoAccept: true, creditPerDownload: 0 } });
    const { dir, cleanup } = tempDir();
    let client: Awaited<ReturnType<typeof startClient>> | undefined;
    try {
      const data = randomBytesOf(4096, 202);
      const cid = bytesCid(data);
      files.set(cid, data);
      const owner = clientFor(provider.url());
      await owner.json('/v1/content-urls', { body: { cid, url: `${origin}/${cid}` } });

      const relayed = await owner.fetch(`/v1/content/${cid}?cdn=node`);
      assert.equal(relayed.headers.get('x-vs-downloadable'), cid);
      assert.match(relayed.headers.get('content-type') ?? '', /application\/octet-stream/);
      assert.ok(Buffer.from(await relayed.arrayBuffer()).equals(data));
      await waitFor(async () => {
        const view = await admin<{ items: { lastOkAt?: number }[] }>(provider.url(), '/v1/admin/content-urls');
        return view.items.some((item) => item.lastOkAt);
      });
      const delegated = await owner.fetch(`/v1/content/${cid}?cdn=any`);
      const answer = (await delegated.json()) as { links: { url: string }[] };
      assert.equal(answer.links[0].url, `${origin}/${cid}`, 'any mode delegates the active external source, not the provider’s local copy');

      client = await startClient(dir);
      await client.api('/api/nodes', { body: { text: provider.reference() } });
      const response = await fetch(`${client.client.url()}/stream/${cid}?download=1`, { headers: { 'x-vs-token': client.client.token } });
      assert.equal(response.status, 200);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(data), 'the default node-only client accepts the provider relay');
    } finally {
      if (client) await client.client.stop();
      cleanup();
      await provider.stop();
    }
  });
});
