import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { chunkIdOf, contentIdOf, MiB, validateManifest, type Manifest } from '../../src/shared/content.js';
import { buildVvsh, type VvshBuildConfig } from '../../src/shared/vvsh-encode.js';
import { VvshStaging, vvshStagingRoot, VVSH_STAGING_TTL_MS } from '../../src/provider/vvsh-staging.js';
import type { ProviderNode } from '../../src/provider/node.js';
import { ADMIN, clientFor, randomBytesOf, startProvider, tempDir } from '../helpers.js';

const VVSH_CONFIG: VvshBuildConfig = {
  chunkSeconds: 1,
  previewSplits: 0,
  gop: 2,
  bitrates: [{ id: 'low', label: 'Low', kbps: 100 }],
};

const FREE = {
  signup: { grant: 50, powBits: 0 },
  pricing: { perMiB: 0, freeMiBPerDay: 0, creatorShare: 0, upload: { mode: 'open' as const, perMiB: 0, maxBytes: 8 * MiB } },
  review: { enabled: false },
  vvsh: { convert: { perMiB: 0, perChunk: 0, perRendition: 0, perPreview: 0 } },
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for the VVSH operation');
    await sleep(10);
  }
}

interface Fixture {
  manifest: Manifest;
  objects: Map<string, Uint8Array>;
  source: Buffer;
}

async function fixture(name = 'fixture.vvsh', seed = 17): Promise<Fixture> {
  const source = randomBytesOf(3_000, seed);
  const objects = new Map<string, Uint8Array>();
  const { file } = await buildVvsh(source, { totalSeconds: 2, config: VVSH_CONFIG }, (hash, data) => {
    objects.set(hash, data);
  });
  const manifest: Manifest = {
    v: 1,
    name,
    mime: 'video/x-vvsh',
    size: 0,
    chunkSize: MiB,
    chunks: [],
    createdAt: new Date().toISOString(),
    vvsh: file,
  };
  validateManifest(manifest);
  return { manifest, objects, source };
}

/** All files under a directory, relative to it (an absent directory is empty). */
function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(root, '');
  return out;
}

async function uploadObjects(client: ReturnType<typeof clientFor>, objects: Map<string, Uint8Array>, skip?: string): Promise<void> {
  for (const [hash, data] of objects) {
    if (hash === skip) continue;
    const answer = await client.json<{ ok: boolean; hash: string }>(`/v1/vvsh/objects/${encodeURIComponent(hash)}`, { method: 'PUT', raw: data });
    assert.equal(answer.ok, true);
    assert.equal(answer.hash, hash);
  }
}

async function adminObject(provider: ProviderNode, hash: string): Promise<Response> {
  return fetch(`${provider.url()}/v1/admin/vvsh/objects/${encodeURIComponent(hash)}`, { headers: { 'x-admin-token': ADMIN } });
}

describe('provider VVSH staging and GC', () => {
  it('stages uploads without content-store bytes, expires stale staging on restart, and is idempotent', async () => {
    const dir = tempDir();
    const root = vvshStagingRoot(dir.dir);
    let provider = await startProvider(FREE, dir.dir);
    try {
      const { objects } = await fixture('abandoned.vvsh', 11);
      const owner = clientFor(provider.url(), 'pseudonym');
      await uploadObjects(owner, objects);
      // A repeated upload of one object is accepted without creating extra bytes.
      const [hash, data] = [...objects.entries()][0]!;
      await owner.json(`/v1/vvsh/objects/${encodeURIComponent(hash)}`, { method: 'PUT', raw: data });

      assert.equal(provider.store.stats().chunks, 0, 'staged objects are not content-store chunks');
      assert.equal(provider.store.stats().contents, 0);
      assert.deepEqual(provider.store.backendStats(), {});
      assert.equal(filesUnder(root).length, objects.size, 'the staged area holds exactly one file per object');
      for (const objectHash of objects.keys()) {
        assert.equal(provider.store.chunkRecord(objectHash), undefined);
        assert.equal((await adminObject(provider, objectHash)).status, 404, 'staged objects are not served as content');
      }

      // Abandoned uploads expire after the TTL; the startup cleanup removes old files.
      await provider.stop();
      const old = new Date(Date.now() - VVSH_STAGING_TTL_MS - 60_000);
      for (const file of filesUnder(root)) utimesSync(join(root, file), old, old);
      provider = await startProvider(FREE, dir.dir);
      assert.deepEqual(filesUnder(root), [], 'expired staged objects are removed on startup');
      assert.equal(provider.store.stats().chunks, 0);
      assert.equal(provider.store.stats().contents, 0);
    } finally {
      await provider.stop().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
      dir.cleanup();
    }
  });

  it('promotes only the authenticated account’s staged objects and leaves content untouched when objects are missing', async () => {
    const dir = tempDir();
    const root = vvshStagingRoot(dir.dir);
    const provider = await startProvider(FREE, dir.dir);
    try {
      const { manifest, objects } = await fixture('committed.vvsh', 23);
      const owner = clientFor(provider.url(), 'pseudonym');
      const other = clientFor(provider.url(), 'pseudonym');
      const rootHash = manifest.vvsh!.root;

      // Upload every object except the root. The manifest commit must fail without
      // writing anything, leaving the staged objects available for the retry.
      await uploadObjects(owner, objects, rootHash);
      await assert.rejects(owner.json('/v1/vvsh/manifest', { method: 'PUT', body: { manifest } }), /VVSH object.*missing/i);
      assert.equal(provider.store.stats().chunks, 0, 'a rejected manifest writes no objects');
      assert.equal(provider.store.stats().contents, 0, 'a rejected manifest adds no content');
      assert.equal(filesUnder(root).length, objects.size - 1, 'staged objects are kept for the retry');

      // The root is staged for the owner only: another account cannot commit it.
      await uploadObjects(owner, new Map([[rootHash, objects.get(rootHash)!]]));
      await assert.rejects(other.json('/v1/vvsh/manifest', { method: 'PUT', body: { manifest } }), /VVSH object.*missing/i);
      assert.equal(provider.store.stats().contents, 0);
      assert.equal(filesUnder(root).length, objects.size, 'the other account did not consume the owner’s staging');

      // Owner commit promotes every object and adds the content.
      const committed = await owner.json<{ cid: string; status: string }>('/v1/vvsh/manifest', { method: 'PUT', body: { manifest } });
      assert.equal(committed.cid, contentIdOf(manifest));
      assert.equal(committed.status, 'ready');
      assert.equal(provider.store.stats().contents, 1);
      assert.equal(provider.store.stats().chunks, objects.size);
      assert.deepEqual(filesUnder(root), [], 'the committed objects leave staging');
      for (const [hash, data] of objects) {
        const record = provider.store.chunkRecord(hash);
        assert.equal(record?.refs, 1, `object ${hash.slice(0, 12)} is now reference-counted`);
        const served = await adminObject(provider, hash);
        assert.equal(served.status, 200, `object ${hash.slice(0, 12)} is servable after commit`);
        assert.deepEqual(Buffer.from(await served.arrayBuffer()), Buffer.from(data));
      }

      // Re-committing the same manifest is idempotent (no extra refs, no extra content).
      const again = await owner.json<{ cid: string; status: string }>('/v1/vvsh/manifest', { method: 'PUT', body: { manifest } });
      assert.equal(again.cid, committed.cid);
      assert.equal(provider.store.stats().contents, 1);
      await uploadObjects(owner, objects);
      const repeated = await owner.json<{ cid: string }>('/v1/vvsh/manifest', { method: 'PUT', body: { manifest } });
      assert.equal(repeated.cid, committed.cid);
      assert.equal(provider.store.stats().contents, 1);
      assert.equal(provider.store.chunkRecord(rootHash)?.refs, 1, 'repeated uploads/commits do not double-count objects');
      assert.deepEqual(filesUnder(root), []);
    } finally {
      await provider.stop();
      rmSync(root, { recursive: true, force: true });
      dir.cleanup();
    }
  });

  it('stages conversion output and removes partial objects immediately when conversion fails', async () => {
    const dir = tempDir();
    const root = vvshStagingRoot(dir.dir);
    const provider = await startProvider(FREE, dir.dir);
    try {
      const source = randomBytesOf(3_000, 31);
      const owner = clientFor(provider.url(), 'pseudonym');
      const startJob = async (bytes: Buffer): Promise<string> => {
        const started = await owner.json<{ jobId: string }>('/v1/vvsh/convert', {
          body: { name: 'converted.vvsh', bytes: bytes.length, totalSeconds: 2, config: VVSH_CONFIG },
        });
        await owner.json(`/v1/vvsh/convert/${started.jobId}/piece?index=0`, { method: 'PUT', raw: bytes });
        await owner.json(`/v1/vvsh/convert/${started.jobId}/finish`, { method: 'POST', body: {} });
        return started.jobId;
      };

      // Failure after emitting an object: no store bytes and no staged leftovers.
      const partial = Buffer.from('partial-vvsh-object-before-failure');
      const partialHash = chunkIdOf(partial);
      (provider as unknown as { vvshConverter: unknown }).vvshConverter = async (
        _source: Uint8Array,
        _options: unknown,
        onObject: (hash: string, data: Uint8Array) => void | Promise<void>
      ) => {
        await onObject(partialHash, partial);
        throw new Error('encoder exploded halfway');
      };
      const failedJob = await startJob(source);
      const failed = await waitFor(async () => {
        const state = await owner.json<{ status: string; error?: string }>(`/v1/vvsh/convert/${failedJob}`);
        return state.status === 'error' ? state : undefined;
      });
      assert.match(failed.error ?? '', /encoder exploded halfway/);
      assert.equal(provider.store.chunkRecord(partialHash), undefined, 'failed conversion output never reaches the content store');
      assert.equal(provider.store.stats().chunks, 0);
      assert.deepEqual(filesUnder(root), [], 'partial conversion output is removed from staging immediately');

      // Success: conversion output stays staged until the client commits its manifest.
      (provider as unknown as { vvshConverter: unknown }).vvshConverter = async (
        bytes: Uint8Array,
        options: { name: string; totalSeconds: number; config: VvshBuildConfig; meta?: Manifest['meta']; createdAt?: string },
        onObject: (hash: string, data: Uint8Array) => void | Promise<void>
      ) => {
        const built = await buildVvsh(bytes, { totalSeconds: options.totalSeconds, config: options.config }, async (hash, data) => {
          await onObject(hash, data);
        });
        const manifest: Manifest = {
          v: 1,
          name: options.name,
          mime: 'video/x-vvsh',
          size: 0,
          chunkSize: MiB,
          chunks: [],
          createdAt: options.createdAt ?? new Date().toISOString(),
          ...(options.meta ? { meta: options.meta } : {}),
          vvsh: built.file,
        };
        return { manifest, vvsh: built.file };
      };
      const goodJob = await startJob(source);
      const done = await waitFor(async () => {
        const state = await owner.json<{ status: string; manifest?: Manifest }>(`/v1/vvsh/convert/${goodJob}`);
        return state.status === 'done' ? state : undefined;
      });
      assert.ok(done.manifest?.vvsh);
      assert.equal(provider.store.stats().chunks, 0, 'conversion output is staged, not content yet');
      assert.equal(provider.store.stats().contents, 0);
      assert.ok(filesUnder(root).length > 0, 'conversion output is in the staging area');
      const committed = await owner.json<{ cid: string; status: string }>('/v1/vvsh/manifest', {
        method: 'PUT',
        body: { manifest: done.manifest },
      });
      assert.equal(committed.status, 'ready');
      assert.equal(provider.store.stats().contents, 1);
      assert.ok(provider.store.chunkRecord(done.manifest.vvsh.root)?.refs === 1);
      assert.deepEqual(filesUnder(root), [], 'committing the converted manifest consumes its staging');
    } finally {
      await provider.stop();
      rmSync(root, { recursive: true, force: true });
      dir.cleanup();
    }
  });

  it('retains VVSH objects across GC and migrates legacy zero-ref indexes', async () => {
    const provider = await startProvider(FREE);
    try {
      const { manifest, objects } = await fixture('gc.vvsh', 41);
      for (const [hash, data] of objects) await provider.store.putChunk(hash, Buffer.from(data));
      const record = await provider.store.addContent(manifest, 'operator');
      assert.equal(provider.store.chunkRecord(manifest.vvsh!.root)?.refs, 1, 'addContent references the VVSH tree');
      // Pretend this is an old index: objects have refs 0 and are older than the GC grace.
      for (const hash of objects.keys()) {
        const chunk = provider.store.chunkRecord(hash)!;
        chunk.refs = 0;
        chunk.addedAt = 0;
      }
      const removed = await provider.store.collectGarbage(new Set(), 24 * 3600_000);
      assert.equal(removed, 0, 'GC keeps VVSH objects referenced by a valid manifest');
      for (const hash of objects.keys()) {
        assert.equal(provider.store.chunkRecord(hash)?.refs, 1, `legacy ref for ${hash.slice(0, 12)} was migrated`);
        assert.ok(provider.store.hasChunk(hash), 'the object is still stored');
      }
      assert.ok(provider.store.getContent(record.cid));
      // A plain GC with the migrated refs still retains them.
      assert.equal(await provider.store.collectGarbage(new Set(), 24 * 3600_000), 0);
      assert.ok(provider.store.hasChunk(manifest.vvsh!.root));
    } finally {
      await provider.stop();
    }
  });

  it('counts shared VVSH objects, hides pending objects until acceptance, and releases refs on delete/release', async () => {
    const provider = await startProvider(FREE);
    try {
      const first = await fixture('shared-a.vvsh', 53);
      for (const [hash, data] of first.objects) await provider.store.putChunk(hash, Buffer.from(data));
      const contentA = await provider.store.addContent(first.manifest, 'operator');
      const contentB = await provider.store.addContent({ ...first.manifest, name: 'shared-b.vvsh' }, 'operator');
      assert.notEqual(contentA.cid, contentB.cid);
      const rootHash = first.manifest.vvsh!.root;
      assert.equal(provider.store.chunkRecord(rootHash)?.refs, 2, 'shared VVSH objects count both contents');
      await provider.store.deleteContent(contentA.cid);
      assert.equal(provider.store.chunkRecord(rootHash)?.refs, 1, 'deleting one content releases only its claim');
      assert.ok(provider.store.hasChunk(rootHash), 'the shared object stays for the other content');
      await provider.store.deleteContent(contentB.cid);
      assert.equal(provider.store.chunkRecord(rootHash), undefined, 'the last delete removes the VVSH objects');

      // Pending-review VVSH objects are counted but hidden until accepted.
      const pendingFixture = await fixture('pending.vvsh', 61);
      for (const [hash, data] of pendingFixture.objects) await provider.store.putChunk(hash, Buffer.from(data));
      const pending = await provider.store.addContent(pendingFixture.manifest, 'client', 'pending');
      const pendingRoot = pendingFixture.manifest.vvsh!.root;
      assert.equal(provider.store.chunkRecord(pendingRoot)?.refs, 1);
      assert.equal(provider.store.chunkRecord(pendingRoot)?.pendingRefs, 1);
      assert.equal(provider.store.servesChunk(pendingRoot), false, 'a pending VVSH object is hidden before acceptance');
      const accepted = await provider.store.acceptContent(pending.cid);
      assert.equal(accepted?.review, 'accepted');
      assert.equal(provider.store.chunkRecord(pendingRoot)?.pendingRefs, 0);
      assert.equal(provider.store.servesChunk(pendingRoot), true, 'accepting exposes the whole VVSH tree');
      for (const hash of pendingFixture.objects.keys()) provider.store.chunkRecord(hash)!.addedAt = 0;
      assert.equal(await provider.store.collectGarbage(new Set(), 24 * 3600_000), 0, 'accepted VVSH objects survive GC');

      // Releasing local bytes drops the claims exactly once; GC then removes the empty records.
      const releasedFixture = await fixture('released.vvsh', 71);
      for (const [hash, data] of releasedFixture.objects) await provider.store.putChunk(hash, Buffer.from(data));
      const released = await provider.store.addContent(releasedFixture.manifest, 'operator');
      const releasedRoot = releasedFixture.manifest.vvsh!.root;
      await provider.store.releaseContentBytes(released.cid);
      assert.equal(provider.store.getContent(released.cid)?.refsReleased, true);
      assert.equal(provider.store.chunkRecord(releasedRoot)?.refs, 0, 'release drops the VVSH object claim');
      await provider.store.releaseContentBytes(released.cid);
      assert.equal(provider.store.chunkRecord(releasedRoot)?.refs, 0, 'release is idempotent');
      for (const hash of releasedFixture.objects.keys()) provider.store.chunkRecord(hash)!.addedAt = 0;
      await provider.store.collectGarbage(new Set(), 24 * 3600_000);
      assert.equal(provider.store.chunkRecord(releasedRoot), undefined, 'released empty objects are pruned by GC');
      assert.ok(provider.store.getContent(released.cid), 'the content record itself stays after releasing bytes');
    } finally {
      await provider.stop();
    }
  });

  it('expires staged objects by TTL and isolates accounts in the staging API', async () => {
    const dir = tempDir();
    try {
      const root = join(dir.dir, 'stage');
      let now = Date.now();
      const staging = new VvshStaging({ rootDir: root, ttlMs: 1_000, now: () => now });
      const data = Buffer.from('ttl staged object');
      const hash = chunkIdOf(data);
      await staging.put('account-a', hash, data);
      assert.deepEqual(await staging.read('account-a', hash), data);
      assert.equal(await staging.has('account-a', hash), true);
      assert.equal(await staging.read('account-b', hash), null, 'another account cannot read staged bytes');
      assert.equal(await staging.has('account-b', hash), false);
      now += 5_000;
      assert.equal(await staging.cleanup(), 1, 'a stale staged file is removed by TTL');
      assert.equal(await staging.has('account-a', hash), false);
      // A fresh object is not expired by a later cleanup within the TTL.
      now = Date.now();
      await staging.put('account-a', hash, data);
      now += 500;
      assert.equal(await staging.cleanup(), 0);
      assert.equal(await staging.has('account-a', hash), true);
      // Corrupt bytes are not returned as an object.
      await staging.put('account-a', chunkIdOf(Buffer.from('other')), Buffer.from('other'));
      assert.equal(await staging.read('account-b', hash), null);
    } finally {
      dir.cleanup();
    }
  });
});
