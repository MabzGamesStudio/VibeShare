import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * At-rest compression for provider chunks.
 *
 * Chunks keep their content-addressed id (`chunkIdOf` over the original bytes); the
 * backend blob is only wrapped. A stored blob is either the original bytes, or:
 *
 *   magic (8 bytes) | original length (uint32 BE) | gzip(original bytes)
 *
 * The magic lets a read tell the two apart without trusting the local index, so a
 * bucket shared with another node (or a node rebuilt from its files) can still be
 * read. Decoding always happens before the hash check, so chunk ids, manifests and
 * ranged/streaming responses stay exactly what they were.
 */
export type CompressionMode = 'gzip' | 'none' | 'vvsh';

/** Prefix bytes of a compressed blob: 0x1f "VSGZ1" CRLF. */
export const COMPRESSED_BLOB_MAGIC = Buffer.from('\x1fVSGZ1\r\n', 'latin1');
const HEADER_BYTES = COMPRESSED_BLOB_MAGIC.length + 4;

export const COMPRESSION_MODES: readonly CompressionMode[] = ['gzip', 'none', 'vvsh'];
export const DEFAULT_COMPRESSION_MODE: CompressionMode = 'gzip';

export function isCompressionMode(value: unknown): value is CompressionMode {
  return typeof value === 'string' && (COMPRESSION_MODES as readonly string[]).includes(value);
}

/**
 * Whether chunks of one content should be compressed at rest. `vvsh` only covers
 * VVSH streams; raw files and plain audio/video stay raw under that operator default.
 * Every chunk is wrapped on its own either way: a stream is never concatenated and
 * recompressed as one logical file, so random chunk access and hashing are untouched.
 */
export function compressesChunks(mode: CompressionMode, vvsh: boolean): boolean {
  return mode === 'gzip' || (mode === 'vvsh' && vvsh);
}

/** Wraps original chunk bytes in the compression container. */
function encodeContainer(data: Buffer): Buffer {
  const body = gzipSync(data);
  const header = Buffer.alloc(HEADER_BYTES);
  COMPRESSED_BLOB_MAGIC.copy(header, 0);
  header.writeUInt32BE(data.length, COMPRESSED_BLOB_MAGIC.length);
  return Buffer.concat([header, body]);
}

/** What is actually stored and whether it is a compression container. */
export interface StoredBlobEncoding {
  data: Buffer;
  compressed: boolean;
}

/**
 * The bytes to hand a backend for one chunk under a resolved at-rest policy. Gzip is
 * only kept when it makes the blob smaller; already-compressed video/audio payloads
 * (MP4, WebM, VP9, …) therefore stay raw rather than growing by a container header.
 * A raw blob that happens to begin with the magic must still be wrapped, because a
 * reader would otherwise mistake it for a container.
 */
export function encodeStoredBlob(data: Buffer, compress: boolean): StoredBlobEncoding {
  if (!compress) {
    return startsWithMagic(data) ? { data: encodeContainer(data), compressed: true } : { data, compressed: false };
  }
  const packed = encodeContainer(data);
  if (packed.length < data.length) return { data: packed, compressed: true };
  return startsWithMagic(data) ? { data: packed, compressed: true } : { data, compressed: false };
}

/** True for a valid compression container. Validates the trailer by decoding it. */
export function isCompressedBlob(stored: Buffer): boolean {
  return openStoredBlob(stored).compressed;
}

/**
 * Removes the container, returning the original bytes. Raw blobs (including the raw
 * chunks written before compression existed) pass through byte-for-byte. A blob with
 * the magic that is not a valid container is treated as raw so an arbitrary upload
 * starting with those bytes is not corrupted.
 */
export function decodeStoredBlob(stored: Buffer): Buffer {
  return openStoredBlob(stored).data;
}

/** Decodes a stored blob once, reporting whether it was a compression container. */
export function openStoredBlob(stored: Buffer): StoredBlobEncoding {
  const data = decodeContainer(stored);
  return data ? { data, compressed: true } : { data: stored, compressed: false };
}

function startsWithMagic(data: Buffer): boolean {
  return data.length >= COMPRESSED_BLOB_MAGIC.length && data.subarray(0, COMPRESSED_BLOB_MAGIC.length).equals(COMPRESSED_BLOB_MAGIC);
}

function decodeContainer(stored: Buffer): Buffer | null {
  if (!startsWithMagic(stored) || stored.length < HEADER_BYTES) return null;
  const expectedLength = stored.readUInt32BE(COMPRESSED_BLOB_MAGIC.length);
  try {
    const body = gunzipSync(stored.subarray(HEADER_BYTES));
    return body.length === expectedLength ? body : null;
  } catch {
    return null;
  }
}
