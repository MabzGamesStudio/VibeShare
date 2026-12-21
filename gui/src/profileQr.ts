// The protocol and pure decisions behind the dynamic QR transfer: splitting a UTF-8
// payload into compact QR frames, validating frames, collecting them (in any order and
// with duplicates), reassembling the payload, and choosing a frame size that stays
// scannable for the chosen QR pixel size. Free of React/DOM so it can be unit-tested.
import { base64url, fromBase64url } from '../../src/shared/encoding.js';

export interface QrTransferFrame {
  /** 0-based frame index. */
  i: number;
  /** Total number of frames in this transfer. */
  n: number;
  /** Transfer id: frames with different ids belong to different transfers. */
  id: string;
  /** Base64url of this frame's slice of the payload's UTF-8 bytes. */
  d: string;
}

/** The error-correction level used for every transfer frame. */
export const QR_ECC = 'M' as const;

/** Smallest and largest QR side the sender accepts, in CSS pixels. */
export const QR_MIN_SIDE = 180;
export const QR_MAX_SIDE = 900;
export const QR_DEFAULT_SIDE = 320;

/**
 * At least this many pixels per QR module (quiet zone included) keeps a frame readable
 * by a phone camera. The sender uses it to cap the QR version, and with it the number of
 * payload bytes each frame may carry at the chosen size.
 */
export const QR_MIN_MODULE_PX = 3;

/** The most frames one transfer may use; keeps a rogue QR from allocating forever. */
export const QR_MAX_CHUNKS = 9999;

/** QR version 1's module count (21), plus a 4-module quiet zone on each side. */
const QR_MODULES_OVERHEAD = 25;
const QR_MAX_VERSION = 40;

/**
 * Byte-mode capacity of QR versions 1–40 at ECC M. The frame JSON is ASCII (base64url
 * data), so a frame's UTF-8 byte length equals its string length; a lookup is faster
 * than probing the encoder and keeps this module free of QR-generation work.
 */
const QR_BYTE_CAPACITY_M = [
  14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666, 711, 779, 857, 911, 997, 1059,
  1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331,
];

/** The largest frame (JSON bytes) that fits a QR code at ECC M version 40. */
export const QR_MAX_FRAME_BYTES = QR_BYTE_CAPACITY_M[QR_MAX_VERSION - 1];

const FRAME_OVERHEAD_MAX = 64;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DATA_PATTERN = /^[A-Za-z0-9_-]*$/;

/** A QR side clamped to the usable range; unusable values fall back to the default. */
export function clampQrSide(value: number): number {
  if (!Number.isFinite(value)) return QR_DEFAULT_SIDE;
  return Math.min(QR_MAX_SIDE, Math.max(QR_MIN_SIDE, Math.round(value)));
}

/**
 * The largest QR version that still leaves QR_MIN_MODULE_PX per module at this side
 * (quiet zone included). Returns 0 when even version 1 would be too dense.
 */
export function qrMaxVersionForSide(side: number): number {
  if (!Number.isFinite(side) || side <= 0) return 0;
  const modules = Math.floor(side / QR_MIN_MODULE_PX);
  return Math.min(QR_MAX_VERSION, Math.max(0, Math.floor((modules - QR_MODULES_OVERHEAD) / 4)));
}

/** Byte-mode capacity of one QR version at ECC M (0 outside versions 1–40). */
export function qrByteCapacity(version: number): number {
  if (!Number.isInteger(version) || version < 1 || version > QR_MAX_VERSION) return 0;
  return QR_BYTE_CAPACITY_M[version - 1];
}

/**
 * The frame budget in bytes for a chosen QR box. The code is rendered square, so the
 * smaller of width and height is the side that decides its density.
 */
export function qrFrameCapacityForSize(width: number, height: number): number {
  const side = Math.min(clampQrSide(width), clampQrSide(height));
  return qrByteCapacity(qrMaxVersionForSide(side));
}

/** Random, URL-safe transfer id; unique enough to tell two transfers apart. */
export function newQrTransferId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return base64url(bytes);
}

/** The exact compact JSON frame, with i/n/id/d in that order. */
export function encodeQrFrame(frame: QrTransferFrame): string {
  return JSON.stringify({ i: frame.i, n: frame.n, id: frame.id, d: frame.d });
}

/**
 * Parses a frame from QR text. Anything that is not one of our frames (ordinary JSON,
 * a web link, malformed fields) is rejected with null rather than throwing.
 */
export function parseQrFrame(text: string): QrTransferFrame | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  if (text.length > QR_MAX_FRAME_BYTES + FRAME_OVERHEAD_MAX) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { i, n, id, d } = record;
  if (typeof i !== 'number' || !Number.isInteger(i) || typeof n !== 'number' || !Number.isInteger(n)) return null;
  if (n < 1 || n > QR_MAX_CHUNKS || i < 0 || i >= n) return null;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  if (typeof d !== 'string' || !DATA_PATTERN.test(d) || d.length % 4 === 1) return null;
  return { i, n, id, d };
}

/** One transfer being collected: its id, expected count and the slices received so far. */
export interface QrCollector {
  id: string;
  n: number;
  parts: (string | undefined)[];
}

export interface QrCollectResult {
  collector: QrCollector;
  /** True when this frame added new data; duplicates and conflicts leave it false. */
  changed: boolean;
  /** Why a frame was ignored, when it was: wrong transfer, wrong count, conflicting data. */
  issue?: string;
}

export function newQrCollector(frame: QrTransferFrame): QrCollector {
  const parts = new Array<string | undefined>(frame.n).fill(undefined);
  parts[frame.i] = frame.d;
  return { id: frame.id, n: frame.n, parts };
}

/**
 * Adds one frame to a transfer. Frames may arrive in any order; an identical duplicate
 * is ignored, while a chunk that arrives twice with different data is refused and the
 * first copy kept (a corrupted scan must not silently rewrite a later part of the file).
 */
export function collectQrFrame(collector: QrCollector | undefined, frame: QrTransferFrame): QrCollectResult {
  if (!collector) return { collector: newQrCollector(frame), changed: true };
  if (collector.id !== frame.id) {
    return { collector, changed: false, issue: `A frame from another transfer (${frame.id}) was ignored.` };
  }
  if (collector.n !== frame.n) {
    return { collector, changed: false, issue: `A frame claiming ${frame.n} chunks was ignored; this transfer has ${collector.n}.` };
  }
  const existing = collector.parts[frame.i];
  if (existing !== undefined) {
    if (existing === frame.d) return { collector, changed: false };
    return { collector, changed: false, issue: `Chunk ${frame.i + 1} arrived twice with different data; the first was kept.` };
  }
  const parts = collector.parts.slice();
  parts[frame.i] = frame.d;
  return { collector: { ...collector, parts }, changed: true };
}

export interface QrCollectorProgress {
  received: number;
  total: number;
  missing: number[];
  complete: boolean;
}

export function qrCollectorProgress(collector: QrCollector): QrCollectorProgress {
  const missing: number[] = [];
  for (let index = 0; index < collector.n; index++) if (collector.parts[index] === undefined) missing.push(index);
  return { received: collector.n - missing.length, total: collector.n, missing, complete: missing.length === 0 };
}

/**
 * The payload of a completed transfer, or null when frames are still missing or the
 * assembled bytes are not valid UTF-8. (Base64url slices are decoded separately and
 * their bytes joined — joining the text first would break at slice boundaries.)
 */
export function decodeQrPayload(collector: QrCollector): string | null {
  if (!qrCollectorProgress(collector).complete) return null;
  const pieces: Uint8Array[] = [];
  let total = 0;
  for (const part of collector.parts) {
    const bytes = fromBase64url(part ?? '');
    pieces.push(bytes);
    total += bytes.length;
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    all.set(piece, at);
    at += piece.length;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(all);
  } catch {
    return null;
  }
}

/** Frames of one transfer in index order. A missing or conflicting frame throws. */
export function reassembleQrFrames(frames: QrTransferFrame[], expectedChunks?: number): string {
  if (!frames.length) throw new Error('There are no frames to reassemble');
  const id = frames[0].id;
  const n = expectedChunks ?? frames[0].n;
  if (expectedChunks !== undefined && frames[0].n !== expectedChunks) {
    throw new Error(`The frames claim ${frames[0].n} chunks, but ${expectedChunks} were expected`);
  }
  let collector: QrCollector | undefined;
  for (const frame of frames) {
    if (frame.id !== id) throw new Error('The frames belong to different transfers');
    if (frame.n !== n) throw new Error(`The frames disagree about the chunk count (${frame.n} versus ${n})`);
    const result = collectQrFrame(collector, frame);
    if (result.issue) throw new Error(result.issue);
    collector = result.collector;
  }
  if (!collector) throw new Error('There are no frames to reassemble');
  const payload = decodeQrPayload(collector);
  if (payload === null) throw new Error('The collected frames are not a complete UTF-8 payload');
  return payload;
}

export interface QrFramePlan {
  id: string;
  payloadBytes: number;
  capacity: number;
  requestedChunks: number;
  /** Smallest frame count that fits the capacity; Infinity when nothing can fit. */
  minimumChunks: number;
  /** The number of frames actually produced (0 when infeasible). */
  chunks: number;
  /** True when a manual count was below minimumChunks; the plan then uses the minimum. */
  tooFew: boolean;
  frames: string[];
}

/** The largest frame JSON length for a balanced split into `chunks` slices. */
function largestFrameLength(payloadBytes: number, id: string, chunks: number): number {
  const base = Math.floor(payloadBytes / chunks);
  const extra = payloadBytes % chunks;
  const encoded = (bytes: number) => Math.ceil((bytes * 4) / 3);
  const larger = extra > 0 ? JSON.stringify({ i: extra - 1, n: chunks, id, d: '' }).length + encoded(base + 1) : 0;
  const smaller = JSON.stringify({ i: chunks - 1, n: chunks, id, d: '' }).length + encoded(base);
  return Math.max(larger, smaller);
}

function minimumChunkCount(payloadBytes: number, id: string, capacity: number): number {
  if (capacity <= 0) return Number.POSITIVE_INFINITY;
  const maximum = Math.max(1, Math.min(payloadBytes || 1, QR_MAX_CHUNKS));
  // The smallest possible frame overhead: one-digit index and count, empty data. Every
  // real frame costs at least this, so no split smaller than ceil(bytes / bytesPerFrame)
  // can work; start there and walk up until the exact overheads fit.
  const smallestFrame = JSON.stringify({ i: 0, n: 1, id, d: '' }).length;
  if (capacity < smallestFrame) return Number.POSITIVE_INFINITY;
  const bytesPerFrame = Math.floor((3 * (capacity - smallestFrame)) / 4);
  if (payloadBytes === 0) return largestFrameLength(0, id, 1) <= capacity ? 1 : Number.POSITIVE_INFINITY;
  if (bytesPerFrame < 1) return Number.POSITIVE_INFINITY;
  const start = Math.max(1, Math.ceil(payloadBytes / bytesPerFrame));
  for (let chunks = start; chunks <= maximum; chunks++) {
    if (largestFrameLength(payloadBytes, id, chunks) <= capacity) return chunks;
  }
  return Number.POSITIVE_INFINITY;
}

function buildFrames(bytes: Uint8Array, id: string, chunks: number): string[] {
  const base = Math.floor(bytes.length / chunks);
  const extra = bytes.length % chunks;
  const frames: string[] = [];
  let offset = 0;
  for (let index = 0; index < chunks; index++) {
    const size = base + (index < extra ? 1 : 0);
    const slice = bytes.subarray(offset, offset + size);
    offset += size;
    frames.push(encodeQrFrame({ i: index, n: chunks, id, d: base64url(slice) }));
  }
  return frames;
}

/**
 * Plans a transfer within a frame budget. 0 requested chunks means automatic: use the
 * fewest frames that fit. A manual count below the minimum is reported through tooFew
 * and the plan uses the minimum (never fewer frames than the data needs). A count larger
 * than the payload's byte length is capped, because extra frames would carry nothing.
 */
export function planQrFrames(payload: string, options: { id: string; requestedChunks?: number; capacity: number }): QrFramePlan {
  const bytes = new TextEncoder().encode(payload);
  const id = options.id;
  const capacity = Math.max(0, Math.floor(Number(options.capacity) || 0));
  const requestedRaw = Math.floor(Number(options.requestedChunks) || 0);
  const requestedChunks = Math.max(0, Math.min(QR_MAX_CHUNKS, requestedRaw));
  const maximum = Math.max(1, Math.min(bytes.length || 1, QR_MAX_CHUNKS));
  const minimumChunks = minimumChunkCount(bytes.length, id, capacity);
  let chunks = 0;
  let tooFew = false;
  if (Number.isFinite(minimumChunks)) {
    if (requestedChunks === 0) {
      chunks = minimumChunks;
    } else if (requestedChunks < minimumChunks) {
      tooFew = true;
      chunks = minimumChunks;
    } else {
      chunks = Math.min(requestedChunks, maximum);
    }
  } else if (requestedChunks > 0) {
    tooFew = true;
  }
  return {
    id,
    payloadBytes: bytes.length,
    capacity,
    requestedChunks,
    minimumChunks,
    chunks,
    tooFew,
    frames: chunks > 0 ? buildFrames(bytes, id, chunks) : [],
  };
}

/** Plans a transfer for the actual QR box; only the frame budget depends on its size. */
export function planQrTransfer(payload: string, options: { id: string; requestedChunks?: number; width: number; height: number }): QrFramePlan {
  return planQrFrames(payload, {
    id: options.id,
    requestedChunks: options.requestedChunks,
    capacity: qrFrameCapacityForSize(options.width, options.height),
  });
}
