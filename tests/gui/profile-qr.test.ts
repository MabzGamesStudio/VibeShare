import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { base64url } from '../../src/shared/encoding.js';
import {
  QR_DEFAULT_CHUNKS,
  QR_DEFAULT_SIDE,
  QR_MAX_CHUNKS,
  QR_MAX_FRAME_BYTES,
  QR_MAX_FRAMES,
  QR_MAX_SIDE,
  QR_MAX_VERSION,
  QR_MIN_MODULE_PX,
  QR_MIN_SIDE,
  chunkBounds,
  chunkOf,
  chunkProgress,
  chunkRanges,
  clampQrSide,
  collectQrFrame,
  decodeQrPayload,
  encodeQrFrame,
  newQrTransferId,
  parseQrFrame,
  planQrTransfer,
  qrByteCapacity,
  qrCollectorProgress,
  qrFrameCapacityForResolution,
  qrFrameCapacityForSize,
  qrLargestFrameLength,
  qrMaxVersionForSide,
  qrModulesForVersion,
  qrResolutionForVersion,
  reassembleQrFrames,
  selectedChunkFrames,
  type QrCollector,
  type QrTransferFrame,
} from '../../gui/src/profileQr.js';

const requireFromGui = createRequire(new URL('../../gui/package.json', import.meta.url));
const { encode: encodeQr } = requireFromGui('uqr') as {
  encode: (text: string, options?: { ecc?: 'L' | 'M' | 'Q' | 'H'; border?: number }) => {
    size: number;
    version: number;
    data: boolean[][];
  };
};
const jsQR = requireFromGui('jsqr') as (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: string }
) => { data: string } | null;

/** JSON-scans a frame exactly as a camera would after rendering it at the chosen resolution. */
function renderAndScan(text: string, resolution: number): { decoded: string | null; version: number; size: number } {
  const qr = encodeQr(text, { ecc: 'M', border: 4 });
  const pixels = new Uint8ClampedArray(resolution * resolution * 4);
  const scale = resolution / qr.size;
  for (let y = 0; y < resolution; y++) {
    for (let x = 0; x < resolution; x++) {
      const dark = qr.data[Math.min(qr.size - 1, Math.floor(y / scale))]?.[Math.min(qr.size - 1, Math.floor(x / scale))];
      const value = dark ? 0 : 255;
      const offset = (y * resolution + x) * 4;
      pixels[offset] = value;
      pixels[offset + 1] = value;
      pixels[offset + 2] = value;
      pixels[offset + 3] = 255;
    }
  }
  return { decoded: jsQR(pixels, resolution, resolution, { inversionAttempts: 'attemptBoth' })?.data ?? null, version: qr.version, size: qr.size };
}

function legacyFrames(payload: string, id: string, totalFrames: number): string[] {
  const bytes = new TextEncoder().encode(payload);
  const base = Math.floor(bytes.length / totalFrames);
  const extra = bytes.length % totalFrames;
  let offset = 0;
  const frames: string[] = [];
  for (let index = 0; index < totalFrames; index++) {
    const size = base + (index < extra ? 1 : 0);
    frames.push(JSON.stringify({ i: index, n: totalFrames, id, d: base64url(bytes.subarray(offset, offset + size)) }));
    offset += size;
  }
  return frames;
}

const parseAll = (plan: { frames: string[] }): QrTransferFrame[] => plan.frames.map((text) => {
  const frame = parseQrFrame(text);
  assert.ok(frame, `frame should parse: ${text.slice(0, 60)}`);
  return frame;
});

describe('chunk bounds and membership', () => {
  it('splits 80 frames into 8 chunks of 10 and derives membership deterministically', () => {
    const ranges = chunkBounds(80, 8);
    assert.equal(ranges.length, 8);
    assert.deepEqual(ranges, Array.from({ length: 8 }, (_, j) => [j * 10, j * 10 + 10]));
    const labelled = chunkRanges(80, 8);
    assert.deepEqual(labelled.map((range) => range.chunk), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(labelled.every((range) => range.frames === 10));
    for (let index = 0; index < 80; index++) {
      const expected = Math.floor(index / 10);
      assert.equal(chunkOf(index, 80, 8), expected, `frame ${index} belongs to chunk ${expected + 1}`);
      assert.ok(index >= ranges[expected][0] && index < ranges[expected][1]);
    }
    assert.equal(chunkOf(9, 80, 8), 0);
    assert.equal(chunkOf(10, 80, 8), 1);
    assert.equal(chunkOf(79, 80, 8), 7);
  });

  it('clamps chunk counts to the frames and the chunk limit, never producing empty chunks', () => {
    assert.deepEqual(chunkBounds(3, 8), [[0, 1], [1, 2], [2, 3]]);
    assert.deepEqual(chunkBounds(80, 0), [[0, 80]]);
    assert.equal(chunkBounds(80, 999).length, 80, 'one frame per chunk at most');
    const wide = chunkBounds(300, 999);
    assert.equal(wide.length, QR_MAX_CHUNKS);
    assert.equal(wide.reduce((sum, [start, end]) => sum + end - start, 0), 300);
    assert.ok(wide.every(([start, end]) => end > start));
    assert.equal(chunkBounds(5, 2).length, 2);
    assert.deepEqual(chunkBounds(5, 2), [[0, 2], [2, 5]], 'balanced: 2 and 3 frames');
    assert.deepEqual(chunkBounds(0, 8), []);
    assert.equal(chunkBounds(7, 3).length, 3);
  });

  it('clamps chunkOf for out-of-range indexes so it never points outside the split', () => {
    assert.equal(chunkOf(-5, 80, 8), 0);
    assert.equal(chunkOf(999, 80, 8), 7);
    assert.equal(chunkOf(0, 0, 8), 0);
    assert.equal(chunkOf(5, 5, 999), 4);
  });

  it('selects only frames in selected chunks for the loop, in ascending order', () => {
    const all = selectedChunkFrames(80, 8, new Array(8).fill(true));
    assert.equal(all.length, 80);
    assert.deepEqual(all, Array.from({ length: 80 }, (_, index) => index));
    // Deselect chunk 3 (frames 20..29): those frames must really leave the active loop.
    const selected = new Array(8).fill(true);
    selected[2] = false;
    const active = selectedChunkFrames(80, 8, selected);
    assert.equal(active.length, 70);
    assert.ok(!active.includes(20) && !active.includes(29));
    assert.deepEqual(active.slice(0, 25), [...Array.from({ length: 20 }, (_, i) => i), 30, 31, 32, 33, 34]);
    assert.deepEqual(selectedChunkFrames(80, 8, new Array(8).fill(false)), []);
    assert.deepEqual(selectedChunkFrames(3, 8, [true, false]), [0], 'chunks clamp to frames before selecting');
    assert.deepEqual(selectedChunkFrames(80, 8, [true]), Array.from({ length: 10 }, (_, i) => i));
  });
});

describe('frame shape and validation', () => {
  it('writes compact frames in the fixed i/n/k/id/d shape', () => {
    assert.equal(encodeQrFrame({ i: 0, n: 3, k: 2, id: 'abc', d: 'aGVsbG8' }), '{"i":0,"n":3,"k":2,"id":"abc","d":"aGVsbG8"}');
    assert.equal(
      encodeQrFrame({ i: 0, n: 3, id: 'abc', d: 'aGVsbG8' }),
      '{"i":0,"n":3,"k":1,"id":"abc","d":"aGVsbG8"}',
      'older inputs gain k=1 rather than silently dropping the field'
    );
  });

  it('reads the legacy frame format without k as one chunk, and new frames with k', () => {
    const legacy = parseQrFrame(JSON.stringify({ i: 0, n: 3, id: 'legacy-id', d: 'aGVsbG8' }));
    assert.deepEqual(legacy, { i: 0, n: 3, k: 1, id: 'legacy-id', d: 'aGVsbG8' });
    const modern = parseQrFrame(JSON.stringify({ i: 1, n: 3, k: 2, id: 'modern-id', d: 'd29ybGQ' }));
    assert.deepEqual(modern, { i: 1, n: 3, k: 2, id: 'modern-id', d: 'd29ybGQ' });
    assert.equal(parseQrFrame(encodeQrFrame(modern!))?.k, 2);
  });

  it('rejects malformed or inconsistent frames', () => {
    const good = { i: 0, n: 2, k: 2, id: 'abc', d: 'aGVsbG8' };
    assert.ok(parseQrFrame(encodeQrFrame(good)));
    assert.equal(parseQrFrame('not json'), null);
    assert.equal(parseQrFrame('[]'), null);
    assert.equal(parseQrFrame('null'), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 0, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 2, n: 2, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 1.5, n: 2, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: QR_MAX_FRAMES + 1, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, k: 0, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, k: 3, id: 'abc', d: '' })), null, 'k cannot exceed n');
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 300, k: QR_MAX_CHUNKS + 1, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, k: 1.5, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, k: 2, id: 'bad id', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, k: 2, id: 'abc', d: 'not base64!' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, k: 2, id: 'abc', d: 'A' })), null, 'a one-character base64url cannot be a byte string');
    assert.equal(parseQrFrame('x'.repeat(QR_MAX_FRAME_BYTES + 1)), null);
    assert.ok(newQrTransferId().length > 0);
  });
});

describe('resolution → frames planning', () => {
  const payload = JSON.stringify({ format: 'vibeshare-profile', note: 'héllo 🌍', body: 'x'.repeat(1200) });
  const id = 'Plan_1';

  it('uses the largest version allowed by the square and derives the smallest frame count', () => {
    const plan = planQrTransfer(payload, { id, derive: 'resolution', resolution: 320, chunks: 8 });
    assert.equal(plan.error, null);
    assert.equal(plan.derive, 'resolution');
    assert.equal(plan.resolution, 320);
    assert.equal(plan.qrVersion, qrMaxVersionForSide(320));
    assert.equal(plan.qrVersion, 20);
    assert.equal(plan.capacity, qrByteCapacity(20));
    assert.equal(plan.capacity, 666);
    assert.equal(plan.requestedChunks, 8);
    assert.ok(plan.totalFrames > 1);
    assert.equal(plan.chunks, Math.min(8, plan.totalFrames));
    assert.deepEqual(plan.chunkRanges, chunkBounds(plan.totalFrames, plan.chunks));
    assert.equal(plan.frames.length, plan.totalFrames);
    const parsed = parseAll(plan);
    for (const frame of parsed) {
      assert.equal(frame.n, plan.totalFrames);
      assert.equal(frame.k, plan.chunks);
      assert.equal(frame.id, id);
    }
    assert.ok(plan.frames.every((frame) => frame.length <= plan.capacity));
    assert.equal(Math.max(...plan.frames.map((frame) => frame.length)), qrLargestFrameLength(plan.payloadBytes, id, plan.totalFrames, plan.requestedChunks));
    // The derived count is the minimum: one fewer frame does not fit this capacity.
    assert.ok(
      qrLargestFrameLength(plan.payloadBytes, id, plan.totalFrames - 1, plan.requestedChunks) > plan.capacity,
      'one fewer frame would exceed the QR capacity'
    );
    assert.equal(reassembleQrFrames(parsed), payload);
    assert.equal(reassembleQrFrames(parsed, { frames: plan.totalFrames, chunks: plan.chunks }), payload);
  });

  it('defaults to resolution 320 and 8 chunks, clamped when there are fewer frames', () => {
    const plan = planQrTransfer(payload, { id });
    assert.equal(plan.derive, 'resolution');
    assert.equal(plan.resolution, QR_DEFAULT_SIDE);
    assert.equal(plan.requestedChunks, QR_DEFAULT_CHUNKS);
    assert.equal(plan.error, null);
    assert.ok(plan.totalFrames >= 1);

    const tiny = planQrTransfer('hi', { id });
    assert.equal(tiny.error, null);
    assert.equal(tiny.requestedChunks, 8);
    assert.equal(tiny.chunks, tiny.totalFrames);
    assert.ok(tiny.chunks <= 8);
    const parsed = parseAll(tiny);
    assert.ok(parsed.every((frame) => frame.k === tiny.chunks));
    assert.equal(reassembleQrFrames(parsed), 'hi');
  });

  it('needs fewer frames as the resolution grows', () => {
    const big = payload.repeat(3);
    const low = planQrTransfer(big, { id, derive: 'resolution', resolution: 180, chunks: 8 });
    const medium = planQrTransfer(big, { id, derive: 'resolution', resolution: 320, chunks: 8 });
    const high = planQrTransfer(big, { id, derive: 'resolution', resolution: 900, chunks: 8 });
    assert.equal(low.error, null);
    assert.equal(medium.error, null);
    assert.equal(high.error, null);
    assert.equal(low.qrVersion, 8);
    assert.equal(medium.qrVersion, 20);
    assert.equal(high.qrVersion, 40);
    assert.ok(low.totalFrames > medium.totalFrames);
    assert.ok(medium.totalFrames >= high.totalFrames);
    for (const plan of [low, medium, high]) {
      assert.ok(plan.frames.every((frame) => frame.length <= plan.capacity));
      assert.equal(reassembleQrFrames(parseAll(plan)), big);
    }
  });

  it('clamps a chosen resolution into the usable range', () => {
    assert.equal(clampQrSide(50), QR_MIN_SIDE);
    const low = planQrTransfer('x', { id, derive: 'resolution', resolution: 50, chunks: 1 });
    assert.equal(low.resolution, QR_MIN_SIDE);
    assert.equal(low.error, null);
    const high = planQrTransfer('x', { id, derive: 'resolution', resolution: 5000, chunks: 1 });
    assert.equal(high.resolution, QR_MAX_SIDE);
    assert.equal(high.qrVersion, QR_MAX_VERSION);
    assert.equal(qrFrameCapacityForResolution(320), 666);
    assert.equal(qrFrameCapacityForResolution(180), 152);
    assert.equal(qrFrameCapacityForResolution(900), 2331);
    assert.equal(qrFrameCapacityForSize(900, 320), 666);
  });

  it('reports a clear error when the payload cannot fit in the frame limit at a resolution', () => {
    const enormous = planQrTransfer('x'.repeat(1_000_000), { id, derive: 'resolution', resolution: 180, chunks: 8 });
    assert.equal(enormous.frames.length, 0);
    assert.equal(enormous.totalFrames, 0);
    assert.equal(enormous.chunks, 0);
    assert.match(enormous.error ?? '', /more than 9999 frames/);
  });
});

describe('frames → resolution planning', () => {
  const id = 'Plan_2';

  it('picks the smallest QR version that fits the chosen frames and derives the resolution from it', () => {
    const payload = JSON.stringify({ format: 'vibeshare-profile', chunks: 'note', body: 'x'.repeat(500) });
    const plan = planQrTransfer(payload, { id, derive: 'frames', frames: 12, chunks: 8 });
    assert.equal(plan.error, null);
    assert.equal(plan.derive, 'frames');
    assert.equal(plan.totalFrames, 12);
    assert.equal(plan.chunks, 8);
    assert.equal(plan.resolution, qrResolutionForVersion(plan.qrVersion));
    assert.equal(plan.qrVersion, Math.max(1, Math.min(QR_MAX_VERSION, plan.qrVersion)));
    assert.ok(qrByteCapacity(plan.qrVersion) >= qrLargestFrameLength(plan.payloadBytes, id, 12, 8));
    if (plan.qrVersion > 1) {
      assert.ok(
        qrByteCapacity(plan.qrVersion - 1) < qrLargestFrameLength(plan.payloadBytes, id, 12, 8),
        'a smaller QR version must not fit, otherwise the smallest version was not chosen'
      );
    }
    assert.ok(qrMaxVersionForSide(plan.resolution) >= plan.qrVersion, 'the derived resolution supports the chosen version');
    assert.ok(plan.resolution / qrModulesForVersion(plan.qrVersion) >= QR_MIN_MODULE_PX - 1e-9);
    assert.equal(plan.frames.length, 12);
    const parsed = parseAll(plan);
    assert.ok(parsed.every((frame) => frame.n === 12 && frame.k === 8));
    assert.ok(plan.frames.every((frame) => frame.length <= plan.capacity));
    assert.equal(reassembleQrFrames(parsed), payload);
  });

  it('plans the 80 frames / 8 chunks example with 10 frames per chunk', () => {
    const payload = JSON.stringify({ format: 'vibeshare-profile', note: 'eighty frames', body: 'y'.repeat(2500) });
    const plan = planQrTransfer(payload, { id, derive: 'frames', frames: 80, chunks: 8 });
    assert.equal(plan.error, null);
    assert.equal(plan.totalFrames, 80);
    assert.equal(plan.chunks, 8);
    assert.equal(plan.chunkRanges.length, 8);
    assert.ok(plan.chunkRanges.every(([start, end]) => end - start === 10));
    assert.equal(plan.chunkRanges[0][0], 0);
    assert.equal(plan.chunkRanges[7][1], 80);
    const parsed = parseAll(plan);
    assert.ok(parsed.every((frame, index) => frame.i === index && frame.n === 80 && frame.k === 8));
    assert.ok(plan.frames.every((frame) => frame.length <= plan.capacity));
    assert.equal(Math.max(...plan.frames.map((frame) => frame.length)), qrLargestFrameLength(plan.payloadBytes, id, 80, 8));
    assert.equal(reassembleQrFrames(parsed), payload);
    assert.equal(reassembleQrFrames([...parsed].reverse(), { frames: 80, chunks: 8 }), payload);
  });

  it('clamps chunks to frames and lets extra frames carry empty data', () => {
    const payload = 'abc';
    const plan = planQrTransfer(payload, { id, derive: 'frames', frames: 100, chunks: 8 });
    assert.equal(plan.error, null);
    assert.equal(plan.totalFrames, 100);
    assert.equal(plan.chunks, 8);
    assert.equal(plan.frames.length, 100);
    const parsed = parseAll(plan);
    assert.equal(reassembleQrFrames(parsed), payload);
    assert.ok(parsed.some((frame) => frame.d === ''), 'extra frames carry no bytes');
    assert.ok(parsed.slice(0, 3).every((frame) => frame.d !== ''));

    const short = planQrTransfer('some payload', { id, derive: 'frames', frames: 3, chunks: 8 });
    assert.equal(short.error, null);
    assert.equal(short.requestedChunks, 8);
    assert.equal(short.chunks, 3);
    assert.deepEqual(short.chunkRanges, [[0, 1], [1, 2], [2, 3]]);
    assert.ok(parseAll(short).every((frame) => frame.k === 3));
    assert.equal(reassembleQrFrames(parseAll(short)), 'some payload');
  });

  it('errors clearly when the chosen frame count cannot fit even version 40', () => {
    const plan = planQrTransfer('x'.repeat(5000), { id, derive: 'frames', frames: 1, chunks: 8 });
    assert.equal(plan.frames.length, 0);
    assert.equal(plan.totalFrames, 0);
    assert.equal(plan.chunks, 0);
    assert.match(plan.error ?? '', /needs at least \d+ frames at QR version 40/);
    assert.match(plan.error ?? '', /Increase the frame count/);
    const impossible = planQrTransfer('x'.repeat(1_000_000), { id, derive: 'frames', frames: 1, chunks: 8 });
    assert.equal(impossible.frames.length, 0);
    assert.match(impossible.error ?? '', /needs at least \d+ frames at QR version 40/);
  });

  it('clamps the requested chunk count to the supported maximum', () => {
    const plan = planQrTransfer('x'.repeat(5000), { id, derive: 'frames', frames: 5000, chunks: 999 });
    assert.equal(plan.error, null);
    assert.equal(plan.requestedChunks, QR_MAX_CHUNKS);
    assert.equal(plan.chunks, Math.min(5000, QR_MAX_CHUNKS));
    assert.equal(plan.chunkRanges.length, plan.chunks);
    assert.ok(plan.chunkRanges.every(([start, end]) => end > start));
    assert.equal(reassembleQrFrames(parseAll(plan)), 'x'.repeat(5000));
  });
});

describe('collecting frames and chunk progress', () => {
  const id = 'Collect_1';
  const payload = JSON.stringify({ format: 'vibeshare-profile', note: 'collector', body: 'z'.repeat(2500) });
  const plan = planQrTransfer(payload, { id, derive: 'frames', frames: 80, chunks: 8 });
  const frames = parseAll(plan);

  it('shows per-chunk and overall progress, including the 80/8 split', () => {
    assert.equal(plan.error, null);
    let collector: QrCollector | undefined;
    // Chunk 1 complete (frames 0..9), chunk 2 half (10..14), chunk 8 one frame (79).
    for (const index of [...Array.from({ length: 15 }, (_, i) => i), 79]) {
      const result = collectQrFrame(collector, frames[index]);
      assert.equal(result.changed, true);
      collector = result.collector;
    }
    assert.ok(collector);
    const overall = qrCollectorProgress(collector);
    assert.equal(overall.total, 80);
    assert.equal(overall.received, 16);
    assert.equal(overall.missing.length, 64);
    assert.equal(overall.complete, false);
    const cards = chunkProgress(collector);
    assert.equal(cards.length, 8);
    assert.deepEqual(cards.map((card) => card.chunk), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(cards.map((card) => card.state), ['complete', 'partial', 'none', 'none', 'none', 'none', 'none', 'partial']);
    assert.deepEqual(cards.map((card) => card.received), [10, 5, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(cards.map((card) => card.total), [10, 10, 10, 10, 10, 10, 10, 10]);
    assert.deepEqual(cards.map((card) => card.percent), [100, 50, 0, 0, 0, 0, 0, 10]);
    assert.deepEqual(cards[0].start, 0);
    assert.deepEqual(cards[0].end, 10);
    assert.equal(cards[1].start, 10);
    assert.equal(cards[1].end, 20);
    assert.equal(cards[0].complete, true);
    assert.equal(cards[1].complete, false);
    assert.equal(decodeQrPayload(collector), null);
  });

  it('ignores duplicate frames, refuses conflicting duplicates and rejects mismatched k or n', () => {
    let collector = collectQrFrame(undefined, frames[0]).collector;
    const duplicate = collectQrFrame(collector, frames[0]);
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.issue, undefined);
    assert.equal(duplicate.collector, collector);

    const conflicting = collectQrFrame(collector, { ...frames[0], d: frames[0].d === 'A' ? 'B' : 'A' });
    assert.equal(conflicting.changed, false);
    assert.match(conflicting.issue ?? '', /arrived twice/);
    assert.equal(conflicting.collector.parts[0], frames[0].d);

    const wrongK = {...frames[0], k: 7};
    const kResult = collectQrFrame(collector, wrongK);
    assert.equal(kResult.changed, false);
    assert.match(kResult.issue ?? '', /chunks/);
    assert.equal(kResult.collector.k, 8);
    assert.throws(() => reassembleQrFrames([frames[0], wrongK], { chunks: 8 }), /chunk count|chunks/);

    const wrongN = { ...frames[0], n: 81 };
    const nResult = collectQrFrame(collector, wrongN);
    assert.equal(nResult.changed, false);
    assert.match(nResult.issue ?? '', /total frames/);
    assert.throws(() => reassembleQrFrames([frames[0], wrongN]), /total frame count|total frames/);

    const wrongId = { ...frames[0], id: 'Other_1' };
    const idResult = collectQrFrame(collector, wrongId);
    assert.equal(idResult.changed, false);
    assert.match(idResult.issue ?? '', /another transfer/);
    collector = kResult.collector;
    assert.equal(collector.k, 8);
  });

  it('reassembles only complete transfers, regardless of frame order, and validates expected n/k', () => {
    const shuffled = [...frames].sort((a, b) => ((a.i * 37 + 11) % 80) - ((b.i * 37 + 11) % 80));
    let collector: QrCollector | undefined;
    for (const frame of shuffled) {
      const result = collectQrFrame(collector, frame);
      assert.equal(result.changed, true);
      collector = result.collector;
    }
    assert.ok(collector);
    assert.equal(qrCollectorProgress(collector).complete, true);
    assert.equal(decodeQrPayload(collector), payload);
    assert.deepEqual(chunkProgress(collector).map((card) => card.state), new Array(8).fill('complete'));
    assert.ok(chunkProgress(collector).every((card) => card.percent === 100 && card.received === 10));
    assert.equal(reassembleQrFrames(parseAll(plan)), payload);
    assert.equal(reassembleQrFrames([...frames].reverse(), { frames: 80, chunks: 8 }), payload);
    assert.equal(reassembleQrFrames([...frames, ...frames]), payload, 'identical duplicate frames are harmless');
    assert.throws(() => reassembleQrFrames(frames.slice(0, 79)), /incomplete|not valid UTF-8/);
    assert.throws(() => reassembleQrFrames(frames, { chunks: 7 }), /chunks/);
    assert.throws(() => reassembleQrFrames(frames, { frames: 81 }), /total frames/);
    assert.throws(() => reassembleQrFrames(frames, 81), /total frames/, 'legacy numeric expectation means total frames');
    assert.equal(reassembleQrFrames(frames, 80), payload);
  });

  it('returns null for a completed transfer whose bytes are not UTF-8', () => {
    const frame = parseQrFrame(JSON.stringify({ i: 0, n: 1, k: 1, id: 'bad-utf8', d: '_w' }));
    assert.ok(frame);
    const collector = collectQrFrame(undefined, frame).collector;
    assert.equal(qrCollectorProgress(collector).complete, true);
    assert.equal(decodeQrPayload(collector), null);
    assert.throws(() => reassembleQrFrames([frame]), /UTF-8/);
  });
});

describe('legacy QR frames', () => {
  const id = 'Legacy_1';
  const payload = JSON.stringify({ format: 'vibeshare-profile', version: 1, data: { identity: { seed: 'legacy-seed' }, nodes: [] } });

  it('reassembles old {i,n,id,d} frames as a single chunk', () => {
    const texts = legacyFrames(payload, id, 3);
    assert.ok(texts.every((text) => !text.includes('"k"')));
    const parsed = texts.map((text) => parseQrFrame(text)!);
    assert.ok(parsed.every((frame) => frame.k === 1 && frame.n === 3 && frame.id === id));
    assert.equal(reassembleQrFrames(parsed), payload);
    assert.equal(reassembleQrFrames(parsed, 3), payload);
    assert.throws(() => reassembleQrFrames(parsed, { chunks: 2 }), /chunks/);
    let collector: QrCollector | undefined;
    for (const frame of [...parsed].reverse()) collector = collectQrFrame(collector, frame).collector;
    assert.ok(collector);
    assert.equal(collector.k, 1);
    assert.equal(decodeQrPayload(collector), payload);
    const cards = chunkProgress(collector);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].state, 'complete');
    assert.equal(cards[0].received, 3);
    assert.equal(cards[0].total, 3);
  });

  it('accepts legacy-shaped frame objects directly and defaults k to 1', () => {
    const frame = { i: 0, n: 2, id, d: base64url(new TextEncoder().encode('hi')) };
    const collector = collectQrFrame(undefined, frame).collector;
    assert.equal(collector.k, 1);
    assert.equal(decodeQrPayload(collector), null);
    assert.equal(collectQrFrame(collector, { ...frame, i: 1, d: '' }).collector.parts[1], '');
  });
});

describe('QR rendering at the planned resolution', () => {
  const payload = JSON.stringify({ format: 'vibeshare-profile', note: 'scan me', body: 'q'.repeat(1200) });

  it('renders resolution-mode frames scannably and within the planned module size', () => {
    const plan = planQrTransfer(payload, { id: 'Render_1', derive: 'resolution', resolution: 320, chunks: 8 });
    assert.equal(plan.error, null);
    const sampleIndexes = [0, Math.floor(plan.frames.length / 2), plan.frames.length - 1];
    for (const index of new Set(sampleIndexes)) {
      const text = plan.frames[index];
      const scanned = renderAndScan(text, plan.resolution);
      assert.equal(scanned.decoded, text);
      assert.ok(scanned.size <= qrModulesForVersion(plan.qrVersion), 'actual QR version fits the planned version cap');
      assert.ok(scanned.version >= 1 && scanned.version <= plan.qrVersion);
      assert.ok(plan.resolution / scanned.size >= QR_MIN_MODULE_PX - 1e-9, 'at least 3 px per module at the chosen resolution');
    }
  });

  it('renders frames-mode frames at their derived resolution', () => {
    const plan = planQrTransfer(payload, { id: 'Render_2', derive: 'frames', frames: 12, chunks: 8 });
    assert.equal(plan.error, null);
    assert.equal(plan.resolution, qrResolutionForVersion(plan.qrVersion));
    for (const index of new Set([0, 5, plan.frames.length - 1])) {
      const text = plan.frames[index];
      const scanned = renderAndScan(text, plan.resolution);
      assert.equal(scanned.decoded, text);
      assert.ok(scanned.size <= qrModulesForVersion(plan.qrVersion), 'derived resolution fits the chosen version');
      assert.ok(plan.resolution / scanned.size >= QR_MIN_MODULE_PX - 1e-9, 'derived resolution leaves at least 3 px per module');
    }
  });
});
