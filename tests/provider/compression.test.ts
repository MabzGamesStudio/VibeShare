import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { chunkIdOf, contentIdOf, MiB, validateManifest, type Manifest } from '../../src/shared/content.js';
import { buildVvsh, type VvshBuildConfig } from '../../src/shared/vvsh-encode.js';
import { isCompressedBlob, openStoredBlob } from '../../src/provider/compression.js';
import { admin, clientFor, randomBytesOf, startProvider, tempDir } from '../helpers.js';

interface BackendStatus {
  id: string;
  type: string;
  location: string;
  items: number;
  bytes: number;
  storedBytes: number;
  compressed: number;
  raw: number;
  unknown: number;
}

interface StorageStatus {
  backends: BackendStatus[];
  compression: 'gzip' | 'vvsh' | 'none';
}

interface ContentDetails {
  record: { compression?: 'gzip' | 'vvsh' | 'none' };
  compression?: {
    mode: 'gzip' | 'vvsh' | 'none' | null;
    default: 'gzip' | 'vvsh' | 'none';
    effective: 'gzip' | 'none';
    objects?: number;
    complete?: boolean;
    missing?: number;
    copies?: { compressed: number; raw: number; unknown: number };
  };
}

interface ApplyAnswer {
  record: { compression?: 'gzip' | 'vvsh' | 'none' };
  result: {
    mode: 'gzip' | 'vvsh' | 'none';
    effective: 'gzip' | 'none';
    objects: number;
    rewritten: number;
    unchanged: number;
    shared: number;
    unknown: number;
    missing: number;
    failed: number;
    errors: string[];
  };
}

/** The local backend stores chunks as <dir>/<chunkId[3..5]>/<chunkId>. */
function localFile(location: string, chunkId: string): string {
  return join(location, chunkId.slice(3, 5), chunkId);
}

const VVSH_CONFIG: VvshBuildConfig = {
  chunkSeconds: 1,
  previewSplits: 2,
  gop: 2,
  bitrates: [{ id: 'low', label: 'Low', kbps: 100 }],
};

describe('provider storage location and compression', async () => {
  const tmp = tempDir();
  const provider = await startProvider(
    {
      storage: {
        cacheMiB: 0,
        replication: 1,
        backends: [{ id: 'local', type: 'local', path: 'blobs' }],
      },
    },
    tmp.dir
  );
  after(async () => {
    await provider.stop();
    tmp.cleanup();
  });

  const storage = () => admin<StorageStatus>(provider.url(), '/v1/admin/storage/backends');
  const localLocation = async () => {
    const status = await storage();
    const backend = status.backends.find((entry) => entry.id === 'local');
    assert.ok(backend, 'the local backend is listed');
    return backend.location;
  };
  const applyCompression = (cid: string, compression: 'gzip' | 'vvsh' | 'none') =>
    admin<ApplyAnswer>(provider.url(), `/v1/admin/content/${encodeURIComponent(cid)}/compression`, { body: { compression } });
  const readChunk = async (id: string, cid: string) => {
    const viewer = clientFor(provider.url());
    const response = await viewer.fetch(`/v1/chunks/${id}?cid=${cid}`);
    return Buffer.from(await response.arrayBuffer());
  };

  it('reports an absolute resolved local path, plus explicit memory and remote locations', async () => {
    const status = await storage();
    const local = status.backends.find((entry) => entry.id === 'local')!;
    assert.equal(local.location, resolve(tmp.dir, 'blobs'));
    assert.ok(isAbsolute(local.location), 'the local location is an absolute path');
    assert.equal(status.compression, 'gzip');

    const second = await startProvider(
      {
        storage: {
          backends: [
            { id: 'memory', type: 'memory' },
            { id: 'mirror', type: 'http', baseUrl: 'https://mirror.example/files' },
          ],
        },
      },
      null
    );
    try {
      const listed = await admin<StorageStatus>(second.url(), '/v1/admin/storage/backends');
      const memory = listed.backends.find((entry) => entry.id === 'memory')!;
      const mirror = listed.backends.find((entry) => entry.id === 'mirror')!;
      assert.match(memory.location, /memory/i);
      assert.match(memory.location, /not persisted|process-local|cleared/i);
      assert.equal(mirror.location, 'https://mirror.example/files');
    } finally {
      await second.stop();
    }
  });

  it('compresses only when smaller, keeps chunk ids, and serves byte-exact reads', async () => {
    const location = await localLocation();
    const compressible = Buffer.alloc(128 * 1024, 0x61);
    const { cid, manifest } = await provider.importBuffer(compressible, { name: 'letters.bin' });
    const chunk = manifest.chunks[0];
    const encoded = await readFile(localFile(location, chunk.id));
    assert.ok(isCompressedBlob(encoded), 'compressible data is wrapped in a gzip container');
    assert.ok(encoded.length < compressible.length, 'the stored blob is smaller');
    assert.equal(chunkIdOf(openStoredBlob(encoded).data), chunk.id, 'the decoded bytes still hash to the chunk id');
    assert.deepEqual(openStoredBlob(encoded).data, compressible);
    assert.deepEqual(await readChunk(chunk.id, cid), compressible, 'HTTP reads return the original bytes');

    const record = provider.store.chunkRecord(chunk.id)!;
    assert.deepEqual(record.stored?.local, { bytes: encoded.length, compressed: true });
    const details = await admin<ContentDetails>(provider.url(), `/v1/admin/content/${cid}`);
    assert.equal(details.record.compression, 'gzip');
    assert.equal(details.compression?.effective, 'gzip');
    assert.equal(details.compression?.objects, 1);
    assert.deepEqual(details.compression?.copies, { compressed: 1, raw: 0, unknown: 0 });

    // Incompressible random bytes stay raw: gzip is skipped when it would grow the blob.
    const random = randomBytes(192 * 1024);
    const { cid: randomCid, manifest: randomManifest } = await provider.importBuffer(random, { name: 'random.bin' });
    const randomChunk = randomManifest.chunks[0];
    const randomStored = await readFile(localFile(location, randomChunk.id));
    assert.equal(isCompressedBlob(randomStored), false, 'no-op gzip is not stored');
    assert.deepEqual(randomStored, random, 'the raw stored bytes are exact');
    assert.deepEqual(await readChunk(randomChunk.id, randomCid), random);
    assert.equal(provider.store.chunkRecord(randomChunk.id)?.stored?.local.compressed, false);
    const randomDetails = await admin<ContentDetails>(provider.url(), `/v1/admin/content/${randomCid}`);
    assert.deepEqual(randomDetails.compression?.copies, { compressed: 0, raw: 1, unknown: 0 });
  });

  it('stores compressed content as raw when the operator default is none, keeps old raw blobs readable, and uses the new default for new content', async () => {
    const location = await localLocation();
    const first = Buffer.alloc(96 * 1024, 0x62);
    const second = Buffer.alloc(96 * 1024, 0x63);
    await assert.rejects(
      admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { storage: { compression: 'brotli' } } }),
      /storage\.compression/
    );
    await admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { storage: { compression: 'none' } } });
    try {
      assert.equal((await storage()).compression, 'none');
      const raw = await provider.importBuffer(first, { name: 'before-default-change.bin' });
      const rawFile = await readFile(localFile(location, raw.manifest.chunks[0].id));
      assert.equal(isCompressedBlob(rawFile), false);
      assert.deepEqual(rawFile, first);
      assert.equal(provider.store.getContent(raw.cid)?.compression, 'none');

      await admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { storage: { compression: 'gzip' } } });
      assert.equal((await storage()).compression, 'gzip');
      const compressed = await provider.importBuffer(second, { name: 'after-default-change.bin' });
      const compressedFile = await readFile(localFile(location, compressed.manifest.chunks[0].id));
      assert.equal(isCompressedBlob(compressedFile), true);
      assert.equal(provider.store.getContent(compressed.cid)?.compression, 'gzip');
      // The old raw blob was not rewritten by a config change, and is still served exactly.
      assert.deepEqual(await readChunk(raw.manifest.chunks[0].id, raw.cid), first);
      assert.deepEqual(rawFile, await readFile(localFile(location, raw.manifest.chunks[0].id)));
    } finally {
      await admin(provider.url(), '/v1/admin/config', { method: 'PUT', body: { storage: { compression: 'gzip' } } });
    }
  });

  it('rewrites owned content when its mode changes, without double-compressing', async () => {
    const location = await localLocation();
    const payload = Buffer.from('at rest compression '.repeat(8 * 1024));
    const { cid, manifest } = await provider.importBuffer(payload, { name: 'pattern.bin' });
    const chunk = manifest.chunks[0];
    const file = localFile(location, chunk.id);

    assert.equal(isCompressedBlob(await readFile(file)), true);

    const raw = await applyCompression(cid, 'none');
    assert.equal(raw.record.compression, 'none');
    assert.equal(raw.result.effective, 'none');
    assert.equal(raw.result.objects, 1);
    assert.equal(raw.result.rewritten, 1);
    assert.equal(raw.result.failed, 0);
    const rawFile = await readFile(file);
    assert.equal(isCompressedBlob(rawFile), false);
    assert.deepEqual(rawFile, payload);
    assert.deepEqual(await readChunk(chunk.id, cid), payload);

    const gzip = await applyCompression(cid, 'gzip');
    assert.equal(gzip.record.compression, 'gzip');
    assert.equal(gzip.result.effective, 'gzip');
    assert.equal(gzip.result.rewritten, 1);
    const gzipFile = await readFile(file);
    assert.equal(isCompressedBlob(gzipFile), true);
    assert.deepEqual(openStoredBlob(gzipFile).data, payload);
    assert.deepEqual(await readChunk(chunk.id, cid), payload);

    // Applying the same mode again reads and decodes first, sees the desired encoding,
    // and does not wrap an already-compressed blob a second time.
    const again = await applyCompression(cid, 'gzip');
    assert.equal(again.result.rewritten, 0);
    assert.equal(again.result.unchanged, 1);
    assert.equal(isCompressedBlob(await readFile(file)), true);
    assert.deepEqual(openStoredBlob(await readFile(file)).data, payload);
  });

  it('leaves a shared chunk alone for either content and reports it', async () => {
    const location = await localLocation();
    const payload = Buffer.from('shared at rest compression '.repeat(4 * 1024));
    const first = await provider.importBuffer(payload, { name: 'shared-one.bin' });
    const second = await provider.importBuffer(payload, { name: 'shared-two.bin' });
    const chunk = first.manifest.chunks[0];
    const file = localFile(location, chunk.id);
    assert.notEqual(first.cid, second.cid);
    assert.equal(provider.store.chunkRecord(chunk.id)?.refs, 2);
    const before = await readFile(file);
    assert.equal(isCompressedBlob(before), true);

    const raw = await applyCompression(first.cid, 'none');
    assert.equal(raw.result.objects, 1);
    assert.equal(raw.result.shared, 1);
    assert.equal(raw.result.rewritten, 0);
    assert.deepEqual(await readFile(file), before, 'the shared blob is not rewritten');
    assert.equal(provider.store.getContent(first.cid)?.compression, 'none');

    const rawOther = await applyCompression(second.cid, 'none');
    assert.equal(rawOther.result.shared, 1);
    assert.equal(rawOther.result.rewritten, 0);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(await readChunk(chunk.id, first.cid), payload);
    assert.deepEqual(await readChunk(chunk.id, second.cid), payload);
  });

  it('follows the whole VVSH tree (not manifest.chunks), ignores embedded previews, and recompresses safely', async () => {
    const location = await localLocation();
    const source = randomBytesOf(3_000, 17);
    const objects = new Map<string, Uint8Array>();
    const { file } = await buildVvsh(source, { totalSeconds: 2, config: VVSH_CONFIG }, (hash, data) => {
      objects.set(hash, data);
    });
    assert.ok(file.meta.previews?.images.length, 'the synthetic stream has embedded preview images');
    assert.ok(file.meta.previews.images.every((image) => image.startsWith('data:')), 'previews are data: URLs, not stored chunk hashes');
    const manifest: Manifest = {
      v: 1,
      name: 'synthetic.vvsh',
      mime: 'video/x-vvsh',
      size: 0,
      chunkSize: MiB,
      chunks: [],
      createdAt: new Date().toISOString(),
      vvsh: file,
    };
    validateManifest(manifest);
    for (const [hash, bytes] of objects) await provider.store.putChunk(hash, Buffer.from(bytes));
    const record = await provider.store.addContent(manifest, 'operator');
    assert.equal(record.compression, 'gzip');

    const details = await admin<ContentDetails>(provider.url(), `/v1/admin/content/${record.cid}`);
    assert.equal(details.record.compression, 'gzip');
    assert.equal(details.compression?.objects, objects.size, 'all VVSH tree/payload objects are counted, not previews and not zero manifest chunks');

    const raw = await applyCompression(record.cid, 'none');
    assert.equal(raw.result.effective, 'none');
    assert.equal(raw.result.objects, objects.size);
    assert.equal(raw.result.shared, 0);
    assert.equal(raw.result.unknown, 0);
    assert.equal(raw.result.missing, 0);
    assert.equal(raw.result.failed, 0, raw.result.errors.join('; '));
    for (const [hash, bytes] of objects) {
      const stored = await readFile(localFile(location, hash));
      assert.equal(isCompressedBlob(stored), false, `object ${hash.slice(0, 12)} is raw after applying no compression`);
      assert.deepEqual(stored, Buffer.from(bytes), `object ${hash.slice(0, 12)} keeps its exact bytes`);
      assert.deepEqual(await provider.store.getChunk(hash), Buffer.from(bytes));
    }

    const gzip = await applyCompression(record.cid, 'gzip');
    assert.equal(gzip.result.objects, objects.size);
    assert.equal(gzip.result.missing, 0);
    assert.equal(gzip.result.failed, 0, gzip.result.errors.join('; '));
    for (const [hash, bytes] of objects) {
      const stored = await readFile(localFile(location, hash));
      assert.equal(chunkIdOf(openStoredBlob(stored).data), hash);
      assert.deepEqual(openStoredBlob(stored).data, Buffer.from(bytes));
      assert.equal(
        isCompressedBlob(stored),
        provider.store.chunkRecord(hash)?.stored?.local.compressed,
        `stored metadata matches the physical encoding of ${hash.slice(0, 12)}`
      );
    }
    const again = await applyCompression(record.cid, 'gzip');
    assert.equal(again.result.objects, objects.size);
    assert.equal(again.result.rewritten, 0);
    assert.equal(again.result.unchanged, objects.size);
    assert.equal(again.result.failed, 0);
  });

  it('leaves VVSH objects shared by another content untouched', async () => {
    const location = await localLocation();
    const source = randomBytesOf(3_000, 23);
    const objects = new Map<string, Uint8Array>();
    const { file } = await buildVvsh(source, { totalSeconds: 2, config: VVSH_CONFIG }, (hash, data) => {
      objects.set(hash, data);
    });
    for (const [hash, bytes] of objects) await provider.store.putChunk(hash, Buffer.from(bytes));
    const base: Manifest = {
      v: 1,
      name: 'shared-a.vvsh',
      mime: 'video/x-vvsh',
      size: 0,
      chunkSize: MiB,
      chunks: [],
      createdAt: new Date().toISOString(),
      vvsh: file,
    };
    const first = await provider.store.addContent(base, 'operator');
    const second = await provider.store.addContent({ ...base, name: 'shared-b.vvsh' }, 'operator');
    assert.notEqual(first.cid, second.cid);
    assert.equal(provider.store.chunkRecord([...objects.keys()][0])?.refs, 2, 'VVSH objects are reference-counted from the manifest tree for both contents');

    const before = new Map<string, Buffer>();
    for (const hash of objects.keys()) before.set(hash, await readFile(localFile(location, hash)));
    for (const cid of [first.cid, second.cid]) {
      const answer = await applyCompression(cid, 'none');
      assert.equal(answer.result.objects, objects.size);
      assert.equal(answer.result.shared, objects.size, 'every VVSH object is shared with the other content');
      assert.equal(answer.result.rewritten, 0);
    }
    for (const [hash, bytes] of before) assert.deepEqual(await readFile(localFile(location, hash)), bytes);
    assert.deepEqual(await provider.store.getChunk([...objects.keys()][0]), Buffer.from(objects.get([...objects.keys()][0])!));
  });

  it('applies the VVSH-only default to VVSH trees while leaving raw content raw', async () => {
    const dir = tempDir();
    const vvshOnly = await startProvider(
      {
        storage: {
          compression: 'vvsh',
          cacheMiB: 0,
          replication: 1,
          backends: [{ id: 'local', type: 'local', path: 'blobs' }],
        },
      },
      dir.dir
    );
    try {
      const listed = await admin<StorageStatus>(vvshOnly.url(), '/v1/admin/storage/backends');
      const location = listed.backends.find((entry) => entry.id === 'local')!.location;
      assert.equal(listed.compression, 'vvsh');

      const raw = await vvshOnly.importBuffer(Buffer.alloc(96 * 1024, 0x65), { name: 'plain.bin' });
      assert.equal(vvshOnly.store.getContent(raw.cid)?.compression, 'vvsh');
      assert.equal(isCompressedBlob(await readFile(localFile(location, raw.manifest.chunks[0].id))), false, 'a raw file stays raw under VVSH-only');

      // Chunks were written raw (the node cannot know they are VVSH yet); addContent
      // walks the tree and compresses the objects that gzip shrinks.
      const objects = new Map<string, Uint8Array>();
      const { file } = await buildVvsh(Buffer.alloc(3_000), { totalSeconds: 2, config: VVSH_CONFIG }, (hash, data) => {
        objects.set(hash, data);
      });
      for (const [hash, bytes] of objects) await vvshOnly.store.putChunk(hash, Buffer.from(bytes));
      const manifest: Manifest = {
        v: 1,
        name: 'vvsh-only.vvsh',
        mime: 'video/x-vvsh',
        size: 0,
        chunkSize: MiB,
        chunks: [],
        createdAt: new Date().toISOString(),
        vvsh: file,
      };
      validateManifest(manifest);
      const record = await vvshOnly.store.addContent(manifest, 'operator');
      assert.equal(record.compression, 'vvsh');

      const details = await admin<ContentDetails>(vvshOnly.url(), `/v1/admin/content/${record.cid}`);
      assert.equal(details.compression?.effective, 'gzip');
      const physical = [...objects.keys()].filter((hash) => vvshOnly.store.chunkRecord(hash)?.stored?.local.compressed);
      assert.ok(physical.length > 0, 'the VVSH-only default compressed at least one VVSH object');
      const applied = await admin<ApplyAnswer>(vvshOnly.url(), `/v1/admin/content/${record.cid}/compression`, {
        body: { compression: 'vvsh' },
      });
      assert.equal(applied.result.objects, objects.size);
      assert.equal(applied.result.rewritten, 0, 'addContent already applied the VVSH-only default');
      assert.equal(applied.result.unchanged, objects.size);
      assert.equal(applied.result.failed, 0, applied.result.errors.join('; '));
    } finally {
      await vvshOnly.stop();
      dir.cleanup();
    }
  });

  it('does not rewrite a blob it cannot prove is exclusively owned', async () => {
    const location = await localLocation();
    const payload = Buffer.alloc(64 * 1024, 0x64);
    const { cid, manifest } = await provider.importBuffer(payload, { name: 'unproven.bin' });
    const chunk = manifest.chunks[0];
    const before = await readFile(localFile(location, chunk.id));
    // Simulate an index whose other VVSH content has a missing tree record: ownership
    // cannot be established, so this content's blob is left alone and reported.
    const broken = {
      v: 1 as const,
      name: 'broken-other.vvsh',
      mime: 'video/x-vvsh',
      size: 0,
      chunkSize: MiB,
      chunks: [],
      createdAt: new Date().toISOString(),
      vvsh: { meta: { v: 1 as const, codec: 'vvsh-frames/1', chunkSeconds: 1, chunkCount: 1, totalSeconds: 1, bitrates: [], frames: { gop: 1, pattern: 'I' } }, root: 'vc1missingroot' },
    };
    // addContent only uses manifests.chunks (empty here), so this is a valid broken record.
    await provider.store.addContent(broken, 'operator');
    const answer = await applyCompression(cid, 'none');
    assert.equal(answer.result.unknown, 1);
    assert.equal(answer.result.rewritten, 0);
    assert.deepEqual(await readFile(localFile(location, chunk.id)), before);
    // Clean up so this intentionally broken record does not affect later test ordering.
    await provider.store.deleteContent(contentIdOf(broken));
  });
});
