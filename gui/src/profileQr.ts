// The protocol and pure decisions behind the dynamic QR transfer.
//
// A transfer is ONE payload split into `n` data frames. Frames are grouped into `k`
// contiguous chunks (balanced: chunk j is [floor(j*n/k), floor((j+1)*n/k))). Frames and
// chunks are different things: 80 frames with 10 frames/chunk is 8 chunks. Each frame
// header carries both numbers so the receiver can derive grouping:
//   { i, n, k, id, d }  — frame index, total frames, chunk count, transfer id, base64url data.
// Frames from older builds that only had { i, n, id, d } are read as k = 1 so existing QR
// exports can still be collected and reassembled.
//
// Pure and free of React/DOM so the protocol and the size derivations are unit-testable.
import { base64url, fromBase64url } from '../../src/shared/encoding.js';

export interface QrTransferFrame {
  /** 0-based frame index; 0 <= i < n. */
  i: number;
  /** Total number of data frames in the transfer. */
  n: number;
  /** Number of contiguous chunks the frames are grouped into; 1 <= k <= min(n, QR_MAX_CHUNKS). */
  k: number;
  /** Transfer id: frames with different ids belong to different transfers. */
  id: string;
  /** Base64url of this frame's slice of the payload's UTF-8 bytes. */
  d: string;
}

/** Input shape accepted on the wire, where the older format omitted `k` (meaning 1). */
export type QrFrameInput = Omit<QrTransferFrame, 'k'> & { k?: number };

/** Error-correction level used for every transfer frame (current behaviour). */
export const QR_ECC = 'M' as const;

/** Smallest and largest square resolution the sender accepts, in CSS pixels. */
export const QR_MIN_SIDE = 180;
export const QR_MAX_SIDE = 900;
export const QR_DEFAULT_SIDE = 320;

/**
 * At least this many pixels per QR module (quiet zone included) keeps a frame readable
 * by a phone camera. Resolution → frames caps the QR version with this; Frames → resolution
 * derives the smallest resolution that still gives every module this many pixels.
 */
export const QR_MIN_MODULE_PX = 3;

/** Largest QR version supported: 177 modules, or 185 including the 4-module quiet zone. */
export const QR_MAX_VERSION = 40;

/** Hard limits on transfer size; they keep a rogue QR collector from allocating forever. */
export const QR_MAX_FRAMES = 9999;
export const QR_MAX_CHUNKS = 200;
export const QR_DEFAULT_CHUNKS = 8;

/** QR version 1 is 21 modules; the quiet zone is 4 modules on each side. */
const QR_MODULES_OVERHEAD = 25;

/**
 * Byte-mode capacity of QR versions 1–40 at ECC M. Frames are ASCII (base64url data and
 * numeric headers), so a frame's UTF-8 byte length equals its string length. A lookup
 * keeps planning free of QR-generation work.
 */
const QR_BYTE_CAPACITY_M = [
  14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666, 711, 779, 857, 911, 997, 1059,
  1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331,
];

/** The largest complete frame (JSON bytes) that fits an ECC M version-40 QR code. */
export const QR_MAX_FRAME_BYTES = QR_BYTE_CAPACITY_M[QR_MAX_VERSION - 1];

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DATA_PATTERN = /^[A-Za-z0-9_-]*$/;

export type QrDeriveMode = 'frames' | 'resolution';

/** A QR side clamped to the usable range; unusable values fall back to the default. */
export function clampQrSide(value: number): number {
  if (!Number.isFinite(value)) return QR_DEFAULT_SIDE;
  return Math.min(QR_MAX_SIDE, Math.max(QR_MIN_SIDE, Math.round(value)));
}

/** Total modules across one side of a QR version, including the 4-module quiet zones. */
export function qrModulesForVersion(version: number): number {
  return 25 + 4 * Math.max(1, Math.min(QR_MAX_VERSION, Math.floor(Number(version) || 1)));
}

/**
 * The largest QR version that still leaves QR_MIN_MODULE_PX per module at this square
 * side (quiet zone included). Returns 0 when even version 1 would be too dense.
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

/** The frame budget in bytes for a chosen square resolution. */
export function qrFrameCapacityForResolution(resolution: number): number {
  return qrByteCapacity(qrMaxVersionForSide(clampQrSide(resolution)));
}

/** Legacy name kept for callers that still have a width/height pair; the code is square. */
export function qrFrameCapacityForSize(width: number, height: number): number {
  return qrFrameCapacityForResolution(Math.min(clampQrSide(width), clampQrSide(height)));
}

/**
 * The smallest square resolution that renders a version with QR_MIN_MODULE_PX per module.
 * Values below QR_MIN_SIDE are raised to the minimum; this is the resolution derived in
 * Frames → resolution mode. (It may not be a multiple of 10; the editable resolution
 * control rounds up when switching modes.)
 */
export function qrResolutionForVersion(version: number): number {
  const v = Math.max(1, Math.min(QR_MAX_VERSION, Math.floor(Number(version) || 1)));
  return clampQrSide(qrModulesForVersion(v) * QR_MIN_MODULE_PX);
}

/** Random, URL-safe transfer id; unique enough to tell two transfers apart. */
export function newQrTransferId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return base64url(bytes);
}

/** The exact compact JSON frame. New frames always include k; older inputs default to k=1. */
export function encodeQrFrame(frame: QrFrameInput): string {
  const k = frame.k ?? 1;
  return JSON.stringify({ i: frame.i, n: frame.n, k, id: frame.id, d: frame.d });
}

/** The newest frame format is {i,n,k,id,d}; the first format (without k) is still read. */
export function parseQrFrame(text: string): QrTransferFrame | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  if (text.length > QR_MAX_FRAME_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { i, n, k: rawK, id, d } = record;
  if (typeof i !== 'number' || !Number.isInteger(i) || typeof n !== 'number' || !Number.isInteger(n)) return null;
  if (n < 1 || n > QR_MAX_FRAMES || i < 0 || i >= n) return null;
  // Older frames had no k; they were a single chunk. A present k must be a real count.
  let k = 1;
  if (rawK !== undefined) {
    if (typeof rawK !== 'number' || !Number.isInteger(rawK) || rawK < 1 || rawK > Math.min(n, QR_MAX_CHUNKS)) return null;
    k = rawK;
  }
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  if (typeof d !== 'string' || !DATA_PATTERN.test(d) || d.length % 4 === 1) return null;
  return { i, n, k, id, d };
}

/** The number of frames on each side of a chunk split, with the last chunk possibly smaller. */
export interface QrChunkRange {
  /** 0-based chunk index. */
  index: number;
  /** 1-based chunk number for display. */
  chunk: number;
  /** First frame index (inclusive). */
  start: number;
  /** Last frame index (exclusive). */
  end: number;
  /** Frames in this chunk. */
  frames: number;
}

/** Clamp a requested chunk count to 1..min(totalFrames, QR_MAX_CHUNKS); 0 total gives 0. */
export function clampChunkCount(totalFrames: number, want: number): number {
  const frames = Math.max(0, Math.floor(Number(totalFrames) || 0));
  if (frames === 0) return 0;
  const requested = Math.floor(Number(want) || 0);
  return Math.max(1, Math.min(frames, QR_MAX_CHUNKS, requested || 1));
}

/**
 * Balanced contiguous chunk ranges: chunk j is [floor(j*n/k), floor((j+1)*n/k)).
 * The count is clamped to the total frames and QR_MAX_CHUNKS, so every chunk has >=1 frame.
 */
export function chunkBounds(totalFrames: number, want: number): [number, number][] {
  const frames = Math.max(0, Math.floor(Number(totalFrames) || 0));
  const k = clampChunkCount(frames, want);
  const out: [number, number][] = [];
  for (let j = 0; j < k; j++) out.push([Math.floor((j * frames) / k), Math.floor(((j + 1) * frames) / k)]);
  return out;
}

/** Chunk indexes with frame counts for display; same split as chunkBounds, 1-based numbers. */
export function chunkRanges(totalFrames: number, want: number): QrChunkRange[] {
  return chunkBounds(totalFrames, want).map(([start, end], index) => ({
    index,
    chunk: index + 1,
    start,
    end,
    frames: end - start,
  }));
}

/**
 * Which chunk a frame belongs to, 0-based, for the balanced split above. Equivalent to
 * floor(((i+1)*k - 1) / n); membership always matches chunkBounds(n, k). Out-of-range
 * indexes are clamped so this never returns a negative chunk or one past the end.
 */
export function chunkOf(frameIndex: number, totalFrames: number, want: number): number {
  const frames = Math.max(0, Math.floor(Number(totalFrames) || 0));
  if (frames === 0) return 0;
  const k = clampChunkCount(frames, want);
  const i = Math.max(0, Math.min(frames - 1, Math.floor(Number(frameIndex) || 0)));
  return Math.floor(((i + 1) * k - 1) / frames);
}

/** Frame indexes that take part in the loop: selected chunks only, in ascending order. */
export function selectedChunkFrames(totalFrames: number, chunkCount: number, selected: readonly boolean[]): number[] {
  const active: number[] = [];
  chunkBounds(totalFrames, chunkCount).forEach(([start, end], chunk) => {
    if (!selected[chunk]) return;
    for (let index = start; index < end; index++) active.push(index);
  });
  return active;
}

/** One transfer being collected: id, total frames, chunk count and the slices received so far. */
export interface QrCollector {
  id: string;
  n: number;
  k: number;
  parts: (string | undefined)[];
}

export interface QrCollectResult {
  collector: QrCollector;
  /** True when this frame added new data; duplicates and conflicts leave it false. */
  changed: boolean;
  /** Why a frame was ignored, when it was: wrong transfer, wrong framing, conflicting data. */
  issue?: string;
}

function normalizeFrame(frame: QrFrameInput): QrTransferFrame {
  return { i: frame.i, n: frame.n, k: frame.k ?? 1, id: frame.id, d: frame.d };
}

export function newQrCollector(frame: QrFrameInput): QrCollector {
  const normalized = normalizeFrame(frame);
  const parts = new Array<string | undefined>(normalized.n).fill(undefined);
  parts[normalized.i] = normalized.d;
  return { id: normalized.id, n: normalized.n, k: normalized.k, parts };
}

/**
 * Adds one frame to a transfer. Frames may arrive in any order; an identical duplicate
 * is ignored, while a frame that arrives twice with different data is refused and the
 * first copy kept. A frame from another transfer or one that disagrees about n or k is
 * ignored with an issue so a corrupted scan cannot mix transfers.
 */
export function collectQrFrame(collector: QrCollector | undefined, input: QrFrameInput): QrCollectResult {
  const frame = normalizeFrame(input);
  if (!collector) return { collector: newQrCollector(frame), changed: true };
  if (collector.id !== frame.id) {
    return { collector, changed: false, issue: `A frame from another transfer (${frame.id}) was ignored.` };
  }
  if (collector.n !== frame.n) {
    return {
      collector,
      changed: false,
      issue: `A frame claiming ${frame.n} total frames was ignored; this transfer has ${collector.n}.`,
    };
  }
  if (collector.k !== frame.k) {
    return {
      collector,
      changed: false,
      issue: `A frame claiming ${frame.k} chunks was ignored; this transfer has ${collector.k}.`,
    };
  }
  const existing = collector.parts[frame.i];
  if (existing !== undefined) {
    if (existing === frame.d) return { collector, changed: false };
    return { collector, changed: false, issue: `Frame ${frame.i + 1} arrived twice with different data; the first was kept.` };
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

export type QrChunkState = 'none' | 'partial' | 'complete';

export interface QrChunkProgress {
  /** 0-based chunk index. */
  index: number;
  /** 1-based chunk number for display. */
  chunk: number;
  start: number;
  end: number;
  /** Total frames in this chunk. */
  total: number;
  /** Frames of this chunk received so far. */
  received: number;
  /** Whole-number percentage, 0..100. */
  percent: number;
  complete: boolean;
  /** none = gray, partial = yellow, complete = green. */
  state: QrChunkState;
}

/**
 * One progress card per chunk, in chunk order, based on the frames received in that chunk.
 * All-frame completion is the same as every card being complete.
 */
export function chunkProgress(collector: QrCollector): QrChunkProgress[] {
  return chunkBounds(collector.n, collector.k).map(([start, end], index) => {
    let received = 0;
    for (let i = start; i < end; i++) if (collector.parts[i] !== undefined) received++;
    const total = end - start;
    const complete = total > 0 && received === total;
    return {
      index,
      chunk: index + 1,
      start,
      end,
      total,
      received,
      percent: total > 0 ? Math.round((received / total) * 100) : 0,
      complete,
      state: complete ? 'complete' : received > 0 ? 'partial' : 'none',
    };
  });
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

export interface QrReassembleExpectation {
  frames?: number;
  chunks?: number;
}

/**
 * Reassembles frames (any order, identical duplicates allowed) into the payload.
 * The second argument may be a legacy number (expected total frames) or an object that
 * checks total frames and/or chunk count. Throws on mixed ids, disagreeing n/k, conflicts,
 * missing frames or invalid UTF-8.
 */
export function reassembleQrFrames(
  inputs: QrFrameInput[],
  expected?: number | QrReassembleExpectation
): string {
  if (!inputs.length) throw new Error('There are no frames to reassemble');
  const frames = inputs.map(normalizeFrame);
  const first = frames[0];
  const expectedFrames = typeof expected === 'number' ? expected : expected?.frames;
  const expectedChunks = typeof expected === 'number' ? undefined : expected?.chunks;
  if (expectedFrames !== undefined && first.n !== expectedFrames) {
    throw new Error(`The frames claim ${first.n} total frames, but ${expectedFrames} were expected`);
  }
  if (expectedChunks !== undefined && first.k !== expectedChunks) {
    throw new Error(`The frames claim ${first.k} chunks, but ${expectedChunks} were expected`);
  }
  let collector: QrCollector | undefined;
  for (const frame of frames) {
    if (frame.id !== first.id) throw new Error('The frames belong to different transfers');
    if (frame.n !== first.n) throw new Error(`The frames disagree about the total frame count (${frame.n} versus ${first.n})`);
    if (frame.k !== first.k) throw new Error(`The frames disagree about the chunk count (${frame.k} versus ${first.k})`);
    const result = collectQrFrame(collector, frame);
    if (result.issue) throw new Error(result.issue);
    collector = result.collector;
  }
  if (!collector) throw new Error('There are no frames to reassemble');
  const payload = decodeQrPayload(collector);
  if (payload === null) throw new Error('The collected frames are incomplete or not valid UTF-8');
  return payload;
}

/** Digits in a positive integer; header overhead depends on these. */
function digits(value: number): number {
  return String(Math.max(0, Math.floor(value))).length;
}

/**
 * Exact JSON length of a frame header with empty data: {i,n,k,id,d:""}. Fixed bytes:
 * {"i": / ,"n": / ,"k": / ,"id":" / ","d":" / "}  = 31 characters.
 */
function frameHeaderLength(i: number, n: number, k: number, id: string): number {
  return 31 + digits(i) + digits(n) + digits(k) + id.length;
}

function encodedDataLength(bytes: number): number {
  return Math.ceil((bytes * 4) / 3);
}

/**
 * The largest complete frame for a balanced split of payloadBytes into totalFrames at
 * chunkCount. Header overhead (i/n/k digits + id) is included; this is the value a
 * planner must compare with the QR byte capacity. Frames may be empty when n > bytes.
 */
export function qrLargestFrameLength(payloadBytes: number, id: string, totalFrames: number, wantChunks: number): number {
  const n = Math.floor(Number(totalFrames) || 0);
  if (n < 1) return 0;
  const bytes = Math.max(0, Math.floor(Number(payloadBytes) || 0));
  const k = clampChunkCount(n, wantChunks);
  const base = Math.floor(bytes / n);
  const extra = bytes % n;
  // Larger-data frames are indexes 0..extra-1; the largest header among them is at extra-1.
  // Smaller-data frames are indexes extra..n-1; the largest header among them is at n-1.
  const withExtra = extra > 0 ? frameHeaderLength(extra - 1, n, k, id) + encodedDataLength(base + 1) : 0;
  const withoutExtra = frameHeaderLength(n - 1, n, k, id) + encodedDataLength(base);
  return Math.max(withExtra, withoutExtra);
}

/**
 * Smallest frame count that fits a byte capacity, including frame headers. Search starts
 * at the optimistic lower bound (every frame using only the smallest possible header)
 * and walks up because header digit jumps can make a larger count occasionally need more
 * room than a smaller one. Infinity when no count up to QR_MAX_FRAMES fits.
 */
function minimumFrameCount(payloadBytes: number, id: string, wantChunks: number, capacity: number): number {
  const cap = Math.max(0, Math.floor(Number(capacity) || 0));
  const bytes = Math.max(0, Math.floor(Number(payloadBytes) || 0));
  const smallestHeader = frameHeaderLength(0, 1, 1, id);
  if (cap < smallestHeader) return Number.POSITIVE_INFINITY;
  const bytesPerFrame = Math.floor((3 * (cap - smallestHeader)) / 4);
  if (bytes > 0 && bytesPerFrame < 1) return Number.POSITIVE_INFINITY;
  const start = bytes === 0 ? 1 : Math.max(1, Math.ceil(bytes / bytesPerFrame));
  for (let n = start; n <= QR_MAX_FRAMES; n++) {
    if (qrLargestFrameLength(bytes, id, n, wantChunks) <= cap) return n;
  }
  return Number.POSITIVE_INFINITY;
}

/** Smallest QR version whose capacity can hold the largest frame at this frame count. 0 if none. */
function smallestVersionForFrames(payloadBytes: number, id: string, totalFrames: number, wantChunks: number): number {
  const largest = qrLargestFrameLength(payloadBytes, id, totalFrames, wantChunks);
  for (let version = 1; version <= QR_MAX_VERSION; version++) {
    if (largest <= qrByteCapacity(version)) return version;
  }
  return 0;
}

/** Encoded frames for a balanced split of the payload's UTF-8 bytes across n frames. */
function buildFrames(bytes: Uint8Array, id: string, totalFrames: number, chunks: number): string[] {
  const base = Math.floor(bytes.length / totalFrames);
  const extra = bytes.length % totalFrames;
  const frames: string[] = [];
  let offset = 0;
  for (let index = 0; index < totalFrames; index++) {
    const size = base + (index < extra ? 1 : 0);
    const slice = bytes.subarray(offset, offset + size);
    offset += size;
    frames.push(encodeQrFrame({ i: index, n: totalFrames, k: chunks, id, d: base64url(slice) }));
  }
  return frames;
}

export interface QrTransferPlanOptions {
  id: string;
  /** Which value is chosen by the sender; the other is derived. Defaults to 'resolution'. */
  derive?: QrDeriveMode;
  /** Chosen total frame count; used when derive is 'frames'. */
  frames?: number;
  /** Chosen square resolution in px; used when derive is 'resolution'. */
  resolution?: number;
  /** Chunks to split frames into; clamped to min(frames, QR_MAX_CHUNKS). Defaults to 8. */
  chunks?: number;
}

export interface QrFramePlan {
  id: string;
  derive: QrDeriveMode;
  payloadBytes: number;
  /** Square resolution in px. In frames mode this is derived; in resolution mode it is chosen (clamped). */
  resolution: number;
  /** In frames mode: smallest version that fits. In resolution mode: largest version allowed by the square. */
  qrVersion: number;
  /** Byte budget per frame for qrVersion (ECC M). */
  capacity: number;
  /** Total data frames n (0 when the plan is impossible). */
  totalFrames: number;
  /** Effective number of chunks k; 0 when the plan is impossible. */
  chunks: number;
  /** Normalized chunk count requested by the sender (may exceed chunks when frames < chunks). */
  requestedChunks: number;
  /** Balanced chunk ranges (empty when impossible). */
  chunkRanges: [number, number][];
  /** Encoded frame JSON strings, in frame order; empty when impossible. */
  frames: string[];
  /** Clear reason when the chosen combination cannot fit; null when ready to send. */
  error: string | null;
}

function frameWord(count: number): string {
  return count === 1 ? 'frame' : 'frames';
}

/**
 * Plans a dynamic QR transfer. Resolution → frames uses the largest ECC M version that
 * fits the square and derives the minimum number of frames for that capacity. Frames →
 * resolution uses the chosen frame count and derives the smallest version that fits,
 * then the square resolution needed for at least QR_MIN_MODULE_PX per module. Chunk
 * count is clamped to the frame count; the returned frames carry n and k in every header.
 */
export function planQrTransfer(payload: string, options: QrTransferPlanOptions): QrFramePlan {
  const bytes = new TextEncoder().encode(payload);
  const id = options.id;
  const derive: QrDeriveMode = options.derive === 'frames' ? 'frames' : 'resolution';
  const requestedChunks =
    options.chunks === undefined ? QR_DEFAULT_CHUNKS : Math.max(1, Math.min(QR_MAX_CHUNKS, Math.floor(Number(options.chunks)) || 1));
  const chosenResolution = clampQrSide(Number(options.resolution ?? QR_DEFAULT_SIDE));
  const chosenFrames = Math.max(1, Math.min(QR_MAX_FRAMES, Math.floor(Number(options.frames) || 1)));
  const base: QrFramePlan = {
    id,
    derive,
    payloadBytes: bytes.length,
    resolution: 0,
    qrVersion: 0,
    capacity: 0,
    totalFrames: 0,
    chunks: 0,
    requestedChunks,
    chunkRanges: [],
    frames: [],
    error: null,
  };

  if (derive === 'frames') {
    const version = smallestVersionForFrames(bytes.length, id, chosenFrames, requestedChunks);
    if (version === 0) {
      const minimumAtVersion40 = minimumFrameCount(bytes.length, id, requestedChunks, qrByteCapacity(QR_MAX_VERSION));
      const error =
        Number.isFinite(minimumAtVersion40) && minimumAtVersion40 <= QR_MAX_FRAMES
          ? `${chosenFrames} ${frameWord(chosenFrames)} is not enough for this payload at ECC M. It needs at least ${minimumAtVersion40} frames at QR version 40. Increase the frame count or switch to Resolution → frames.`
          : `This payload is too large for QR transfer at ECC M${Number.isFinite(minimumAtVersion40) ? `: it needs at least ${minimumAtVersion40} frames at QR version 40, more than the ${QR_MAX_FRAMES}-frame limit` : ''}. Export fewer data groups.`;
      return { ...base, error };
    }
    const resolution = qrResolutionForVersion(version);
    const capacity = qrByteCapacity(version);
    const chunks = clampChunkCount(chosenFrames, requestedChunks);
    return {
      ...base,
      resolution,
      qrVersion: version,
      capacity,
      totalFrames: chosenFrames,
      chunks,
      chunkRanges: chunkBounds(chosenFrames, chunks),
      frames: buildFrames(bytes, id, chosenFrames, chunks),
      error: null,
    };
  }

  const resolution = chosenResolution;
  const version = qrMaxVersionForSide(resolution);
  if (version < 1) {
    return { ...base, resolution, error: `At ${resolution}px this QR would have fewer than ${QR_MIN_MODULE_PX} pixels per module. Increase the resolution.` };
  }
  const capacity = qrByteCapacity(version);
  const minimum = minimumFrameCount(bytes.length, id, requestedChunks, capacity);
  if (!Number.isFinite(minimum)) {
    const minimumAtVersion40 = minimumFrameCount(bytes.length, id, requestedChunks, qrByteCapacity(QR_MAX_VERSION));
    const detail = Number.isFinite(minimumAtVersion40) ? ` Even at QR version 40 it needs at least ${minimumAtVersion40} frames.` : '';
    return {
      ...base,
      resolution,
      qrVersion: version,
      capacity,
      error: `At ${resolution}px this payload needs more than ${QR_MAX_FRAMES} frames.${detail} Increase the resolution or export fewer data groups.`,
    };
  }
  const chunks = clampChunkCount(minimum, requestedChunks);
  return {
    ...base,
    resolution,
    qrVersion: version,
    capacity,
    totalFrames: minimum,
    chunks,
    chunkRanges: chunkBounds(minimum, chunks),
    frames: buildFrames(bytes, id, minimum, chunks),
    error: null,
  };
}
