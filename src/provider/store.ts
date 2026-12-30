import { chunkIdOf, contentIdOf, validateManifest, type Manifest } from '../shared/content.js';
import { log } from '../shared/node/log.js';
import { JsonFile } from '../shared/node/store.js';
import type { TraceStore } from '../shared/node/tracing-node.js';
import { parseVvshNode, type VvshFile } from '../shared/vvsh.js';
import { compressesChunks, encodeStoredBlob, openStoredBlob, type CompressionMode } from './compression.js';
import type { BlobBackend } from './storage/backends.js';

export interface ChunkRecord {
  size: number;
  /** When the chunk was first stored (ms), for cleaning up abandoned uploads. */
  addedAt?: number;
  /** How many stored contents use this chunk. */
  refs: number;
  /** How many of those contents are still pending review (see ContentRecord.review). */
  pendingRefs?: number;
  /** Backend id → locator ('' when the backend uses the chunk id as the key). */
  locations: Record<string, string>;
  /**
   * What was actually written to each backend: the physical byte count and whether it
   * is a gzip container. Absent for blobs stored before compression was tracked (they
   * are assumed raw and sized with `size`). This is the honest storage picture for the
   * dashboard: gzip is only kept when it makes the blob smaller.
   */
  stored?: Record<string, { bytes: number; compressed: boolean }>;
}

export interface ContentRecord {
  cid: string;
  name: string;
  mime: string;
  size: number;
  chunks: number;
  title?: string;
  creator?: string;
  /** Account on this node that uploaded the content ('operator' for the admin). */
  uploader: string;
  createdAt: string;
  downloads: number;
  bytesServed: number;
  creditsEarned: number;
  /** Extra platform links clients suggested (`yt:…`, `url:…`); one cid can carry several. */
  sources?: string[];
  /** Content ids clients reported as duplicates of this one (helps dedupe/compression). */
  duplicates?: string[];
  /** The creator shown in the dashboard (the signed manifest's creator is immutable). */
  creatorEdit?: { id: string; name?: string };
  /**
   * Review state of content pushed here from outside (client uploads, peer pushes):
   * pending content is stored but invisible and unserved until the operator accepts
   * it. Absent means accepted — what every record saved before reviews existed is.
   */
  review?: 'pending' | 'accepted' | 'rejected';
  /**
   * At-rest compression chosen for this content's stored chunks: `gzip` compresses
   * every owned chunk (only when gzip actually shrinks it), `none` stores raw, and
   * `vvsh` compresses only VVSH stream objects. New content gets the node's current
   * `storage.compression` default; absent means the content was stored before this
   * was recorded and has not been rewritten yet.
   */
  compression?: CompressionMode;
  /**
   * True after `releaseContentBytes` freed local copies and dropped this content's
   * object claims; a later successful file commit re-acquires them. Internal bookkeeping.
   */
  refsReleased?: boolean;
}

interface IndexData {
  chunks: Record<string, ChunkRecord>;
  contents: Record<string, ContentRecord>;
  manifests: Record<string, string>;
  order: string[];
}

/** Small LRU of hot chunks in memory, so popular streams do not hit the backends for every viewer. */
class ChunkCache {
  private map = new Map<string, Buffer>();
  private size = 0;
  constructor(private readonly limit: number) {}
  get(id: string): Buffer | undefined {
    const data = this.map.get(id);
    if (data) {
      this.map.delete(id);
      this.map.set(id, data);
    }
    return data;
  }
  set(id: string, data: Buffer): void {
    if (this.limit <= 0 || data.length > this.limit / 4 || this.map.has(id)) return;
    this.map.set(id, data);
    this.size += data.length;
    for (const [key, value] of this.map) {
      if (this.size <= this.limit) break;
      this.map.delete(key);
      this.size -= value.length;
    }
  }
  delete(id: string): void {
    const data = this.map.get(id);
    if (data) {
      this.size -= data.length;
      this.map.delete(id);
    }
  }
}

export interface StoreOptions {
  indexPath: string | null;
  backends: () => BlobBackend[];
  priorities: () => Record<string, number>;
  replication: () => number;
  cacheBytes: number;
  /** Last resort for chunks no backend has: ask client nodes that store them as a service. */
  peerFallback?: (chunkId: string) => Promise<Buffer | null>;
  /** Other content providers to ask for chunks no backend (or client) has. */
  chunkPeers?: (chunkId: string) => Promise<Buffer | null>;
  /** Write chunks fetched from peers or read-only backends back into writable backends. */
  cacheFetched?: () => boolean;
  /** The node's at-rest compression default for new content and newly written chunks. */
  compression?: () => CompressionMode;
  /** The node's trace log (off by default; absent keeps every hook a no-op). */
  traces?: TraceStore;
}

/** What is actually stored for one content right now (from per-copy encoding metadata). */
export interface ContentCompressionStatus {
  /** Unique stored objects this content addresses, including the whole VVSH tree. */
  objects: number;
  /** False when part of a VVSH tree could not be read, so `objects` may be incomplete. */
  complete: boolean;
  missing: number;
  /** Physical copies by encoding (`unknown` = stored before it was tracked). */
  copies: { compressed: number; raw: number; unknown: number };
}

/** What one "apply compression" operation changed, per content object. */
export interface CompressionReport {
  mode: CompressionMode;
  /** What the mode resolves to for this content (`vvsh` is `none` for non-VVSH content). */
  effective: 'gzip' | 'none';
  /** Unique stored objects addressed by this content (manifest chunks + the whole VVSH tree). */
  objects: number;
  /** Owned objects whose at-rest bytes were rewritten in at least one backend. */
  rewritten: number;
  /** Owned objects already stored in the desired representation. */
  unchanged: number;
  /** Objects also referenced by another content — left untouched so no one else changes. */
  shared: number;
  /** Objects whose ownership could not be established because another VVSH tree was unreadable. */
  unknown: number;
  /** Objects with no known stored copy. */
  missing: number;
  /** Owned objects with a backend read/write/hash failure (details in `errors`). */
  failed: number;
  errors: string[];
}

/**
 * The provider's content: an index of manifests and chunks, with the bytes kept in
 * whichever storage backends the operator configured.
 */
export class ContentStore {
  private index: JsonFile<IndexData>;
  private cache: ChunkCache;

  constructor(private readonly options: StoreOptions) {
    this.index = new JsonFile<IndexData>(options.indexPath, () => ({ chunks: {}, contents: {}, manifests: {}, order: [] }));
    this.cache = new ChunkCache(options.cacheBytes);
  }

  private compressionDefault(): CompressionMode {
    return this.options.compression?.() ?? 'gzip';
  }

  /**
   * Every stored object reachable from a VVSH manifest: its tree records, each encoded
   * payload leaf and segmented init parts. VVSH manifests carry `chunks: []`, so this
   * tree is the only way to find (and later recompress) those objects. Preview images
   * are data: URLs embedded in the manifest, not stored chunks, so they are not objects.
   * Returns the hashes even when some tree record is unreadable, with `complete: false`,
   * so callers can be conservative about ownership.
   */
  private async vvshObjects(vvsh: VvshFile): Promise<{ hashes: Set<string>; complete: boolean }> {
    const hashes = new Set<string>();
    let complete = true;
    for (const rendition of vvsh.meta.bitrates) if (rendition.initHash) hashes.add(rendition.initHash);
    const queue: { hash: string; leaf: boolean }[] = [{ hash: vvsh.root, leaf: false }];
    const seen = new Set<string>();
    while (queue.length) {
      const entry = queue.pop()!;
      if (seen.has(entry.hash)) continue;
      seen.add(entry.hash);
      hashes.add(entry.hash);
      if (entry.leaf) continue;
      let bytes: Buffer | null = null;
      try {
        bytes = await this.getChunk(entry.hash, { peers: false, remember: false });
      } catch {
        bytes = null;
      }
      const node = bytes ? parseVvshNode(bytes, entry.hash) : null;
      if (!node) {
        complete = false;
        continue;
      }
      if (node.kind === 'branch') {
        queue.push({ hash: node.left, leaf: false }, { hash: node.right, leaf: false });
      } else {
        for (const rendition of node.renditions) queue.push({ hash: rendition.hash, leaf: true });
      }
    }
    return { hashes, complete };
  }

  /** All objects one content addresses, following VVSH trees as well as manifest chunks. */
  private async contentObjects(manifest: Manifest): Promise<{ hashes: Set<string>; complete: boolean }> {
    const hashes = new Set<string>(manifest.chunks.map((chunk) => chunk.id));
    if (!manifest.vvsh) return { hashes, complete: true };
    const vvsh = await this.vvshObjects(manifest.vvsh);
    for (const hash of vvsh.hashes) hashes.add(hash);
    return { hashes, complete: vvsh.complete };
  }

  /**
   * Objects referenced by every content other than `cid`. Normal chunks come from the
   * manifest; VVSH objects need their tree walked because VVSH manifests list no
   * chunks. Incomplete tree reads make ownership unknown for the caller.
   */
  private async otherContentObjects(cid: string): Promise<{ hashes: Set<string>; complete: boolean }> {
    const hashes = new Set<string>();
    let complete = true;
    for (const record of Object.values(this.index.data.contents)) {
      if (record.cid === cid) continue;
      const manifest = this.getManifest(record.cid);
      if (!manifest) {
        complete = false;
        continue;
      }
      const objects = await this.contentObjects(manifest);
      for (const hash of objects.hashes) hashes.add(hash);
      if (!objects.complete) complete = false;
    }
    return { hashes, complete };
  }

  private sortedBackends(): BlobBackend[] {
    const priorities = this.options.priorities();
    return [...this.options.backends()].sort((a, b) => (priorities[a.id] ?? 10) - (priorities[b.id] ?? 10));
  }

  hasChunk(id: string): boolean {
    const record = this.index.data.chunks[id];
    return Boolean(record && Object.keys(record.locations).length);
  }

  chunkRecord(id: string): ChunkRecord | undefined {
    return this.index.data.chunks[id];
  }

  /** Writes a chunk to `replication` writable backends (in priority order). */
  async putChunk(id: string, data: Buffer): Promise<void> {
    if (chunkIdOf(data) !== id) throw new Error('Chunk bytes do not match the chunk id');
    const record = (this.index.data.chunks[id] ??= { size: data.length, refs: 0, locations: {}, addedAt: Date.now() });
    const wanted = Math.max(1, this.options.replication());
    // The content is not known yet when chunks arrive, so chunk writes use the node
    // default. VVSH-only mode leaves them raw here and `addContent` compresses the
    // VVSH tree once the manifest names it.
    const encoded = encodeStoredBlob(data, this.compressionDefault() === 'gzip');
    let stored = Object.keys(record.locations).filter((backend) => this.options.backends().some((b) => b.id === backend)).length;
    for (const backend of this.sortedBackends()) {
      if (stored >= wanted) break;
      if (!backend.writable || backend.id in record.locations) continue;
      try {
        record.locations[backend.id] = (await backend.put(id, encoded.data)) ?? '';
        (record.stored ??= {})[backend.id] = { bytes: encoded.data.length, compressed: encoded.compressed };
        stored++;
      } catch (error) {
        log.warn(`Backend ${backend.id} failed to store ${id.slice(0, 12)}: ${(error as Error).message}`);
        this.options.traces?.trace('error', 'provider.store', 'chunk store failed', {
          error: (error as Error).message,
          data: { backend: backend.id, chunk: id.slice(0, 12) },
        });
      }
    }
    if (stored === 0) {
      this.options.traces?.trace('error', 'provider.store', 'chunk store failed', { message: 'no storage backend accepted the chunk', data: { chunk: id.slice(0, 12) } });
      throw new Error('No storage backend accepted the chunk');
    }
    this.index.changed();
    // One summary line per write; the guard keeps the hot per-chunk loops allocation-free
    // while tracing is off.
    const traces = this.options.traces;
    if (traces?.recorder.shouldLog('basic')) {
      traces.trace('basic', 'provider.store', 'chunk stored', { data: { chunk: id.slice(0, 12), bytes: data.length, backends: stored } });
    }
  }

  /** One summary line per read outcome; guarded so hot reads stay allocation-free when off. */
  private readTrace(id: string, bytes: number, from: string): void {
    const traces = this.options.traces;
    if (traces?.recorder.shouldLog('basic')) {
      traces.trace('basic', 'provider.store', 'chunk read', { data: { chunk: id.slice(0, 12), bytes, from } });
    }
  }

  /**
   * Reads and checks a chunk: memory cache, known locations, every other backend, then
   * (unless `peers` is false) client nodes holding it for the storage service.
   * `remember: false` reads without copying the blob into writable backends; object
   * discovery/ownership inspection uses it so admin reads do not create new copies.
   */
  async getChunk(id: string, options: { peers?: boolean; remember?: boolean } = {}): Promise<Buffer | null> {
    const cached = this.cache.get(id);
    if (cached) {
      this.readTrace(id, cached.length, 'cache');
      return cached;
    }
    const record = this.index.data.chunks[id];
    const backends = this.sortedBackends();
    const known = backends.filter((backend) => record && backend.id in record.locations);
    const others = backends.filter((backend) => !known.includes(backend));
    for (const backend of [...known, ...others]) {
      try {
        const encoded = await backend.get(id, record?.locations[backend.id] || undefined);
        if (!encoded) continue;
        const { data, compressed } = openStoredBlob(encoded);
        if (chunkIdOf(data) !== id) {
          log.warn(`Backend ${backend.id} returned wrong bytes for ${id.slice(0, 12)}`);
          this.options.traces?.trace('error', 'provider.store', 'chunk read failed', {
            message: 'a backend returned bytes that do not match the chunk id',
            data: { backend: backend.id, chunk: id.slice(0, 12) },
          });
          continue;
        }
        this.cache.set(id, data);
        if (record && known.includes(backend) && !record.stored?.[backend.id]) {
          // Backfill the physical picture for a copy stored before it was tracked.
          (record.stored ??= {})[backend.id] = { bytes: encoded.length, compressed };
          this.index.changed();
        }
        if (!known.includes(backend) && record && options.remember !== false) await this.remember(id, data, backend, { bytes: encoded.length, compressed });
        this.readTrace(id, data.length, backend.id);
        return data;
      } catch (error) {
        log.debug(`Backend ${backend.id} could not read ${id.slice(0, 12)}: ${(error as Error).message}`);
        this.options.traces?.trace('error', 'provider.store', 'chunk read failed', {
          error: (error as Error).message,
          data: { backend: backend.id, chunk: id.slice(0, 12) },
        });
      }
    }
    if (this.options.peerFallback && options.peers !== false) {
      const started = Date.now();
      const data = await this.options.peerFallback(id);
      if (data && chunkIdOf(data) === id) {
        this.cache.set(id, data);
        if (record && options.remember !== false) await this.remember(id, data);
        // Client holders of the storage service handed the bytes over (a paid retrieval).
        this.options.traces?.trace('dependency', 'provider.store', 'chunk fetched from holders', {
          data: this.options.traces.summarize({ chunk: id.slice(0, 12), url: `holder:${id.slice(0, 12)}`, method: 'GET', ms: Date.now() - started, status: 200, bytes: data.length }),
        });
        return data;
      }
    }
    // Peer content providers: chunks addressed by their hash, fetched from a peer.
    if (this.options.chunkPeers && options.peers !== false) {
      const started = Date.now();
      const data = await this.options.chunkPeers(id);
      if (data && chunkIdOf(data) === id) {
        this.cache.set(id, data);
        if (record && options.remember !== false) await this.remember(id, data);
        this.options.traces?.trace('dependency', 'provider.store', 'chunk fetched from peers', {
          data: this.options.traces.summarize({ chunk: id.slice(0, 12), url: `peer:/v1/peers/chunks/${id.slice(0, 12)}`, method: 'GET', ms: Date.now() - started, status: 200, bytes: data.length }),
        });
        return data;
      }
    }
    if (record) {
      // The index says this chunk is stored, yet nothing could read it: a real read
      // failure, not just a miss.
      this.options.traces?.trace('error', 'provider.store', 'chunk read failed', {
        message: 'stored chunk could not be read from any source',
        data: { chunk: id.slice(0, 12) },
      });
    } else {
      this.readTrace(id, 0, 'none');
    }
    return null;
  }

  /** After a read from a read-only backend or a peer, optionally keep a copy in writable backends. */
  private async remember(
    id: string,
    data: Buffer,
    from?: BlobBackend,
    stored?: { bytes: number; compressed: boolean }
  ): Promise<void> {
    const record = this.index.data.chunks[id];
    if (!record) return;
    if (from?.writable) {
      record.locations[from.id] = '';
      if (stored) (record.stored ??= {})[from.id] = stored;
      this.index.changed();
      return;
    }
    if (this.options.cacheFetched?.()) {
      try {
        await this.putChunk(id, data);
      } catch {
        // keep serving even if no backend accepts it
      }
    }
  }

  async addContent(manifest: Manifest, uploader: string, review?: ContentRecord['review']): Promise<ContentRecord> {
    const cid = contentIdOf(manifest);
    const existing = this.index.data.contents[cid];
    if (existing) {
      // A content whose local bytes were released can be re-committed (for example after
      // its VVSH objects are uploaded again). Re-acquire its claims once the files are back.
      if (existing.refsReleased) {
        const objects = await this.contentObjects(manifest);
        let restored = false;
        for (const id of objects.hashes) {
          const chunk = this.index.data.chunks[id];
          if (!chunk || Object.keys(chunk.locations).length === 0) continue;
          chunk.refs++;
          if (existing.review === 'pending') chunk.pendingRefs = (chunk.pendingRefs ?? 0) + 1;
          restored = true;
        }
        if (restored) {
          existing.refsReleased = false;
          this.index.changed();
        }
      }
      return existing;
    }
    for (const chunk of manifest.chunks) {
      if (!this.hasChunk(chunk.id)) throw new Error(`Chunk ${chunk.id} is missing`);
    }
    // Ordinary chunks plus every object reachable from a VVSH tree. VVSH manifests carry
    // `chunks: []`, so the tree walk is what gives those objects their reference counts.
    const objects = await this.contentObjects(manifest);
    for (const id of objects.hashes) {
      const chunk = this.index.data.chunks[id];
      // A deliberately incomplete legacy VVSH tree is still allowed in (the manifest
      // route rejects missing objects before this point); only existing records get claims.
      if (!chunk) continue;
      chunk.refs++;
      // Pending content's own chunks stay hidden until acceptance; the counter keeps a
      // chunk shared with accepted content servable (refs covers every claim).
      if (review === 'pending') chunk.pendingRefs = (chunk.pendingRefs ?? 0) + 1;
    }
    const text = JSON.stringify(manifest);
    this.index.data.manifests[cid] = text;
    // Manifests are tiny; keeping copies next to the chunks lets another node (or a
    // reinstall) pointed at the same storage recover the content.
    const writable = this.sortedBackends().filter((b) => b.writable).slice(0, Math.max(1, this.options.replication()));
    await Promise.all(
      writable.map((backend) =>
        backend.put(`m-${cid}`, Buffer.from(text)).catch((error) => {
          // Tolerated: these copies are a recovery aid, the index already holds the
          // manifest, so a failing one must not fail the content.
          this.options.traces?.trace('error', 'provider.store', 'manifest copy failed', {
            error: (error as Error).message,
            data: { backend: backend.id, cid: cid.slice(0, 16) },
          });
        })
      )
    );
    const record: ContentRecord = {
      cid,
      name: manifest.name,
      mime: manifest.mime,
      size: manifest.size,
      chunks: manifest.chunks.length,
      title: manifest.meta?.title,
      creator: manifest.creator?.id,
      uploader,
      createdAt: new Date().toISOString(),
      downloads: 0,
      bytesServed: 0,
      creditsEarned: 0,
      compression: this.compressionDefault(),
      ...(review === 'pending' ? { review } : {}),
    };
    this.index.data.contents[cid] = record;
    this.index.data.order.push(cid);
    this.index.changed();
    // VVSH-only mode cannot know what is VVSH at chunk-write time, so chunks arrive raw
    // and the tree is compressed here, once its manifest names it. Shared objects stay
    // untouched (see reconcileCompression).
    if (manifest.vvsh && record.compression === 'vvsh') await this.reconcileCompression(record, manifest);
    this.options.traces?.trace('basic', 'provider.store', 'content added', {
      data: { cid: cid.slice(0, 16), chunks: record.chunks, bytes: record.size, uploader: uploader.slice(0, 16), review: review ?? 'accepted' },
    });
    return record;
  }

  /**
   * Registers content whose bytes live in the backends (a shared bucket, a mirror,
   * another provider) without copying them first: chunks are fetched on demand.
   */
  adopt(manifest: Manifest, uploader: string, review?: ContentRecord['review']): ContentRecord {
    const cid = contentIdOf(manifest);
    const existing = this.index.data.contents[cid];
    if (existing) return existing;
    for (const chunk of manifest.chunks) {
      this.index.data.chunks[chunk.id] ??= { size: chunk.size, refs: 0, locations: {}, addedAt: Date.now() };
    }
    for (const id of new Set(manifest.chunks.map((chunk) => chunk.id))) {
      const chunk = this.index.data.chunks[id];
      chunk.refs++;
      if (review === 'pending') chunk.pendingRefs = (chunk.pendingRefs ?? 0) + 1;
    }
    this.index.data.manifests[cid] = JSON.stringify(manifest);
    const record: ContentRecord = {
      cid,
      name: manifest.name,
      mime: manifest.mime,
      size: manifest.size,
      chunks: manifest.chunks.length,
      title: manifest.meta?.title,
      creator: manifest.creator?.id,
      uploader,
      createdAt: new Date().toISOString(),
      downloads: 0,
      bytesServed: 0,
      creditsEarned: 0,
      compression: this.compressionDefault(),
      ...(review === 'pending' ? { review } : {}),
    };
    this.index.data.contents[cid] = record;
    this.index.data.order.push(cid);
    this.index.changed();
    this.options.traces?.trace('basic', 'provider.store', 'content adopted', {
      data: { cid: cid.slice(0, 16), chunks: record.chunks, bytes: record.size, review: review ?? 'accepted' },
    });
    return record;
  }

  /** Content pushed from outside that the operator has not accepted yet, newest first. */
  pendingContent(): ContentRecord[] {
    return Object.values(this.index.data.contents)
      .filter((record) => record.review === 'pending')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Publishes content that was waiting for review: visible, servable and job-able. */
  async acceptContent(cid: string): Promise<ContentRecord | undefined> {
    const record = this.index.data.contents[cid];
    if (!record) return undefined;
    if (record.review === 'pending') {
      record.review = 'accepted';
      // Pending claims cover the whole manifest, including VVSH tree/payload objects.
      // If the content was released while pending, release already dropped those claims.
      if (!record.refsReleased) {
        const manifest = this.getManifest(cid);
        if (manifest) {
          const objects = await this.contentObjects(manifest);
          for (const id of objects.hashes) {
            const entry = this.index.data.chunks[id];
            if (entry) entry.pendingRefs = Math.max(0, (entry.pendingRefs ?? 0) - 1);
          }
        }
      }
      this.index.changed();
      this.options.traces?.trace('basic', 'provider.store', 'content accepted', {
        data: { cid: cid.slice(0, 16), chunks: record.chunks, bytes: record.size },
      });
    }
    return record;
  }

  /** True while content pushed from outside waits for the operator's review. */
  isPending(cid: string): boolean {
    return this.index.data.contents[cid]?.review === 'pending';
  }

  /**
   * Whether a chunk may be served or advertised: bytes that only pending-review
   * content claims stay hidden, as if the node had never heard of them.
   */
  servesChunk(id: string): boolean {
    const record = this.index.data.chunks[id];
    if (!record) return false;
    const pending = record.pendingRefs ?? 0;
    return pending <= 0 || record.refs > pending;
  }

  getContent(cid: string): ContentRecord | undefined {
    return this.index.data.contents[cid];
  }

  getManifest(cid: string): Manifest | undefined {
    const text = this.index.data.manifests[cid];
    return text ? (JSON.parse(text) as Manifest) : undefined;
  }

  /** Reads a manifest straight from the backends (e.g. a bucket shared with another node). */
  async recoverManifest(cid: string): Promise<Manifest | undefined> {
    for (const backend of this.sortedBackends()) {
      try {
        const data = await backend.get(`m-${cid}`);
        if (!data) continue;
        const manifest = validateManifest(JSON.parse(data.toString('utf8')));
        if (contentIdOf(manifest) === cid) return manifest;
      } catch {
        // try the next backend
      }
    }
    return undefined;
  }

  recordServed(cid: string, bytes: number, credits: number, firstChunk: boolean): void {
    const record = this.index.data.contents[cid];
    if (!record) return;
    record.bytesServed += bytes;
    record.creditsEarned += credits;
    if (firstChunk) record.downloads++;
    this.index.changed();
  }

  /** Merges suggested sources and duplicate ids into a content record. */
  annotate(cid: string, patch: { sources?: string[]; duplicates?: string[] }): ContentRecord | undefined {
    const record = this.index.data.contents[cid];
    if (!record) return undefined;
    if (patch.sources?.length) {
      record.sources = [...new Set([...(record.sources ?? []), ...patch.sources])].slice(0, 16);
    }
    if (patch.duplicates?.length) {
      record.duplicates = [...new Set([...(record.duplicates ?? []), ...patch.duplicates])].slice(0, 64);
    }
    this.index.changed();
    return record;
  }

  /**
   * Rewrites the content's owned stored objects to match its compression mode. Every
   * blob is decoded before re-encoding, so nothing is ever compressed twice; a blob
   * already in the desired representation is left alone. Objects also referenced by
   * another content are shared: this content's setting must not silently change that
   * other content's bytes, so they stay as stored. VVSH objects are found by walking
   * `manifest.vvsh` (its manifests carry `chunks: []`), not just `manifest.chunks`.
   */
  private async reconcileCompression(record: ContentRecord, manifest: Manifest): Promise<CompressionReport> {
    const mode = record.compression ?? this.compressionDefault();
    const effective = compressesChunks(mode, Boolean(manifest.vvsh)) ? 'gzip' : 'none';
    const compress = effective === 'gzip';
    const report: CompressionReport = {
      mode,
      effective,
      objects: 0,
      rewritten: 0,
      unchanged: 0,
      shared: 0,
      unknown: 0,
      missing: 0,
      failed: 0,
      errors: [],
    };
    const note = (message: string) => {
      if (report.errors.length < 20) report.errors.push(message);
    };
    const target = await this.contentObjects(manifest);
    if (!target.complete) note('Some VVSH tree records were unreadable; only objects reachable from the root were considered');
    const others = await this.otherContentObjects(record.cid);
    if (!others.complete) note('Could not prove ownership for every object because another content’s VVSH tree was unreadable; unproven objects were left untouched');
    const backends = this.options.backends();
    let dirty = false;
    for (const id of target.hashes) {
      report.objects++;
      if (others.hashes.has(id)) {
        report.shared++;
        continue;
      }
      if (!others.complete) {
        report.unknown++;
        continue;
      }
      const chunk = this.index.data.chunks[id];
      if (!chunk || Object.keys(chunk.locations).length === 0) {
        report.missing++;
        continue;
      }
      let wrote = false;
      let failed = false;
      for (const [backendId, locator] of Object.entries(chunk.locations)) {
        const backend = backends.find((candidate) => candidate.id === backendId);
        if (!backend) {
          failed = true;
          note(`${id.slice(0, 12)}: backend ${backendId} is not configured`);
          continue;
        }
        try {
          const stored = await backend.get(id, locator || undefined);
          if (!stored) {
            failed = true;
            note(`${id.slice(0, 12)}: no bytes in ${backendId}`);
            continue;
          }
          const opened = openStoredBlob(stored);
          if (chunkIdOf(opened.data) !== id) {
            failed = true;
            note(`${id.slice(0, 12)}: ${backendId} returned bytes that do not hash to the chunk id`);
            continue;
          }
          const desired = encodeStoredBlob(opened.data, compress);
          const prior = chunk.stored?.[backendId];
          if (!prior || prior.bytes !== stored.length || prior.compressed !== opened.compressed) {
            (chunk.stored ??= {})[backendId] = { bytes: stored.length, compressed: opened.compressed };
            dirty = true;
          }
          if (opened.compressed === desired.compressed) continue;
          if (!backend.replace) {
            failed = true;
            note(`${id.slice(0, 12)}: ${backendId} cannot replace an existing blob`);
            continue;
          }
          const nextLocator = await backend.replace(id, desired.data, locator || undefined);
          if (nextLocator !== undefined) chunk.locations[backendId] = nextLocator;
          (chunk.stored ??= {})[backendId] = { bytes: desired.data.length, compressed: desired.compressed };
          dirty = true;
          wrote = true;
        } catch (error) {
          failed = true;
          note(`${id.slice(0, 12)}: ${backendId}: ${(error as Error).message}`);
        }
      }
      if (failed) report.failed++;
      else if (wrote) report.rewritten++;
      else report.unchanged++;
    }
    if (dirty) this.index.changed();
    return report;
  }

  /**
   * Persists one content's compression choice, then applies it to the objects this
   * content exclusively owns. Shared, unreadable-ownership and missing objects are
   * reported and left untouched; the chunk ids, manifests and served bytes never change.
   */
  async setContentCompression(
    cid: string,
    mode: CompressionMode
  ): Promise<{ record: ContentRecord; result: CompressionReport } | undefined> {
    const record = this.index.data.contents[cid];
    const manifest = this.getManifest(cid);
    if (!record || !manifest) return undefined;
    record.compression = mode;
    this.index.changed();
    const result = await this.reconcileCompression(record, manifest);
    this.options.traces?.trace('basic', 'provider.store', 'content compression', {
      data: {
        cid: cid.slice(0, 16),
        mode,
        effective: result.effective,
        objects: result.objects,
        rewritten: result.rewritten,
        shared: result.shared,
        unknown: result.unknown,
        missing: result.missing,
        failed: result.failed,
      },
    });
    return { record, result };
  }

  /** The current on-disk encoding picture of one content (no rewrites, only metadata). */
  async contentCompressionStatus(cid: string): Promise<ContentCompressionStatus | undefined> {
    const manifest = this.getManifest(cid);
    if (!manifest) return undefined;
    const target = await this.contentObjects(manifest);
    const copies = { compressed: 0, raw: 0, unknown: 0 };
    let missing = 0;
    for (const id of target.hashes) {
      const chunk = this.index.data.chunks[id];
      if (!chunk || Object.keys(chunk.locations).length === 0) {
        missing++;
        continue;
      }
      for (const backendId of Object.keys(chunk.locations)) {
        const physical = chunk.stored?.[backendId];
        if (!physical) copies.unknown++;
        else if (physical.compressed) copies.compressed++;
        else copies.raw++;
      }
    }
    return { objects: target.hashes.size, complete: target.complete, missing, copies };
  }

  async deleteContent(cid: string): Promise<boolean> {
    const manifest = this.getManifest(cid);
    if (!manifest) return false;
    // Reconcile legacy VVSH reference counts first: without it, deleting one content
    // could drop a shared object that an older VVSH manifest still references.
    await this.reconcileVvshReferences();
    const record = this.index.data.contents[cid];
    const pending = record?.review === 'pending';
    const released = record?.refsReleased === true;
    const objects = await this.contentObjects(manifest);
    delete this.index.data.contents[cid];
    delete this.index.data.manifests[cid];
    this.index.data.order = this.index.data.order.filter((id) => id !== cid);
    const backends = this.options.backends();
    for (const id of objects.hashes) {
      const chunk = this.index.data.chunks[id];
      if (!chunk) continue;
      if (!released) {
        chunk.refs = Math.max(0, chunk.refs - 1);
        if (pending) chunk.pendingRefs = Math.max(0, (chunk.pendingRefs ?? 0) - 1);
      }
      if (chunk.refs > 0 || (chunk.pendingRefs ?? 0) > 0) continue;
      // A released content already deleted its local copies; only prune its now-empty
      // records. Never delete bytes another (non-released) claim still keeps.
      if (released && Object.keys(chunk.locations).length > 0) continue;
      for (const [backendId, locator] of Object.entries(chunk.locations)) {
        const backend = backends.find((b) => b.id === backendId);
        await backend?.delete(id, locator || undefined).catch(() => undefined);
      }
      delete this.index.data.chunks[id];
      this.cache.delete(id);
    }
    for (const backend of backends.filter((b) => b.writable)) await backend.delete(`m-${cid}`).catch(() => undefined);
    this.index.changed();
    this.options.traces?.trace('basic', 'provider.store', 'content deleted', { data: { cid: cid.slice(0, 16), chunks: objects.hashes.size } });
    return true;
  }

  /**
   * Frees the local bytes of one content while keeping its manifest and index — the
   * storage tiers call this when backups elsewhere hold the data. Downloads then come
   * from external URL backups, client holders or peers. Its object claims are dropped
   * once (including the whole VVSH tree), so GC can later prune empty records; a later
   * re-commit re-acquires them.
   */
  async releaseContentBytes(cid: string): Promise<boolean> {
    const manifest = this.getManifest(cid);
    if (!manifest) return false;
    const record = this.index.data.contents[cid];
    const alreadyReleased = record?.refsReleased === true;
    if (!alreadyReleased) await this.reconcileVvshReferences();
    const pending = record?.review === 'pending';
    const objects = await this.contentObjects(manifest);
    const backends = this.options.backends();
    for (const id of objects.hashes) {
      const chunk = this.index.data.chunks[id];
      if (!chunk) continue;
      for (const [backendId, locator] of Object.entries(chunk.locations)) {
        await backends.find((b) => b.id === backendId)?.delete(id, locator || undefined).catch(() => undefined);
      }
      chunk.locations = {};
      this.cache.delete(id);
      if (!alreadyReleased) {
        chunk.refs = Math.max(0, chunk.refs - 1);
        if (pending) chunk.pendingRefs = Math.max(0, (chunk.pendingRefs ?? 0) - 1);
      }
    }
    if (record) record.refsReleased = true;
    this.index.changed();
    this.options.traces?.trace('basic', 'provider.store', 'content bytes released', { data: { cid: cid.slice(0, 16), chunks: objects.hashes.size } });
    return true;
  }

  /**
   * Recomputes VVSH object reference counts from the manifests that actually claim
   * them. Older indexes stored VVSH objects with refs 0 (because VVSH manifests list no
   * `chunks`), so GC would have deleted valid stream objects after the grace period.
   * Runs lazily before GC/delete/release; only VVSH object records are adjusted, and
   * their counts include claims from ordinary chunks sharing the same hash.
   */
  private async reconcileVvshReferences(): Promise<boolean> {
    const perContent = new Map<string, Set<string>>();
    const vvshHashes = new Set<string>();
    for (const record of Object.values(this.index.data.contents)) {
      const manifest = this.getManifest(record.cid);
      if (!manifest) continue;
      const objects = await this.contentObjects(manifest);
      perContent.set(record.cid, objects.hashes);
      if (manifest.vvsh) for (const hash of objects.hashes) vvshHashes.add(hash);
    }
    if (!vvshHashes.size) return false;
    const claims = new Map<string, { refs: number; pending: number }>();
    for (const record of Object.values(this.index.data.contents)) {
      if (record.refsReleased) continue;
      const hashes = perContent.get(record.cid);
      if (!hashes) continue;
      for (const hash of hashes) {
        if (!vvshHashes.has(hash)) continue;
        const claim = claims.get(hash) ?? { refs: 0, pending: 0 };
        claim.refs++;
        if (record.review === 'pending') claim.pending++;
        claims.set(hash, claim);
      }
    }
    let changed = false;
    for (const hash of vvshHashes) {
      const chunk = this.index.data.chunks[hash];
      if (!chunk) continue;
      const target = claims.get(hash) ?? { refs: 0, pending: 0 };
      if (chunk.refs !== target.refs) {
        chunk.refs = target.refs;
        changed = true;
      }
      if ((chunk.pendingRefs ?? 0) !== target.pending) {
        chunk.pendingRefs = target.pending;
        changed = true;
      }
    }
    if (changed) this.index.changed();
    return changed;
  }

  /**
   * Drops newly promoted objects after a failed manifest commit. Only objects that no
   * content claim survived for (refs 0) are removed; a shared/pre-existing object is
   * always left alone.
   */
  async discardUnreferencedChunks(ids: Iterable<string>): Promise<number> {
    const backends = this.options.backends();
    let removed = 0;
    for (const id of new Set(ids)) {
      const chunk = this.index.data.chunks[id];
      if (!chunk || chunk.refs > 0 || (chunk.pendingRefs ?? 0) > 0) continue;
      for (const [backendId, locator] of Object.entries(chunk.locations)) {
        await backends.find((b) => b.id === backendId)?.delete(id, locator || undefined).catch(() => undefined);
      }
      delete this.index.data.chunks[id];
      this.cache.delete(id);
      removed++;
    }
    if (removed) this.index.changed();
    return removed;
  }

  /** Every record including pending-review ones, for internal dedupe/linkage scans. */
  all(): ContentRecord[] {
    return Object.values(this.index.data.contents);
  }

  /** Newest first. Pending-review content is invisible here until it is accepted. */
  list(offset: number, limit: number): ContentRecord[] {
    const order = this.index.data.order;
    const out: ContentRecord[] = [];
    let skipped = 0;
    for (let i = order.length - 1; i >= 0 && out.length < limit; i--) {
      const record = this.index.data.contents[order[i]];
      if (!record || record.review === 'pending') continue;
      if (skipped++ < offset) continue;
      out.push(record);
    }
    return out;
  }

  /** Deletes chunks no content uses (abandoned uploads) that are older than `minAgeMs`, except `keep`. */
  async collectGarbage(keep: Set<string>, minAgeMs: number): Promise<number> {
    // Migrate legacy VVSH objects (refs 0) before deciding what is unused, and protect
    // pending-review claims even if an index predates the refs accounting.
    await this.reconcileVvshReferences();
    const backends = this.options.backends();
    let removed = 0;
    for (const [id, record] of Object.entries(this.index.data.chunks)) {
      if (record.refs > 0 || (record.pendingRefs ?? 0) > 0 || keep.has(id) || Date.now() - (record.addedAt ?? 0) < minAgeMs) continue;
      for (const [backendId, locator] of Object.entries(record.locations)) {
        await backends.find((b) => b.id === backendId)?.delete(id, locator || undefined).catch(() => undefined);
      }
      delete this.index.data.chunks[id];
      this.cache.delete(id);
      removed++;
    }
    if (removed) this.index.changed();
    this.options.traces?.trace('basic', 'provider.store', 'garbage collected', { data: { removed } });
    return removed;
  }

  stats(): { contents: number; bytes: number; chunks: number } {
    // Pending-review content is not catalog content yet — it counts once accepted.
    const contents = Object.values(this.index.data.contents).filter((record) => record.review !== 'pending');
    return {
      contents: contents.length,
      bytes: contents.reduce((sum, record) => sum + record.size, 0),
      chunks: Object.keys(this.index.data.chunks).length,
    };
  }

  /**
   * Chunks kept on each configured backend. `bytes` is the logical (pre-compression)
   * size; `storedBytes` is what is actually written where tracked, with `compressed`
   * and `raw` copy counts. Untracked legacy blobs are assumed raw (sized with `size`).
   */
  backendStats(): Record<
    string,
    { items: number; bytes: number; storedBytes: number; compressed: number; raw: number; unknown: number }
  > {
    const stats: Record<string, { items: number; bytes: number; storedBytes: number; compressed: number; raw: number; unknown: number }> = {};
    for (const record of Object.values(this.index.data.chunks)) {
      for (const backend of Object.keys(record.locations)) {
        const entry = (stats[backend] ??= { items: 0, bytes: 0, storedBytes: 0, compressed: 0, raw: 0, unknown: 0 });
        entry.items++;
        entry.bytes += record.size;
        const physical = record.stored?.[backend];
        if (physical) {
          entry.storedBytes += physical.bytes;
          if (physical.compressed) entry.compressed++;
          else entry.raw++;
        } else {
          entry.storedBytes += record.size;
          entry.unknown++;
        }
      }
    }
    return stats;
  }

  /** Updates the editable display details of one content: creator, sources, duplicates. */
  updateDetails(
    cid: string,
    patch: { creatorEdit?: { id: string; name?: string }; sources?: string[]; duplicates?: string[] }
  ): void {
    const record = this.index.data.contents[cid];
    if (!record) return;
    if (patch.creatorEdit !== undefined) record.creatorEdit = patch.creatorEdit;
    if (patch.sources !== undefined) record.sources = patch.sources;
    if (patch.duplicates !== undefined) record.duplicates = patch.duplicates;
    this.index.changed();
  }

  flush(): void {
    this.index.flush();
  }
}
