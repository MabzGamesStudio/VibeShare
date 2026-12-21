import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  QR_DEFAULT_SIDE,
  QR_MAX_CHUNKS,
  QR_MAX_FRAME_BYTES,
  QR_MAX_SIDE,
  QR_MIN_SIDE,
  clampQrSide,
  collectQrFrame,
  decodeQrPayload,
  encodeQrFrame,
  newQrTransferId,
  parseQrFrame,
  planQrFrames,
  planQrTransfer,
  qrByteCapacity,
  qrCollectorProgress,
  qrFrameCapacityForSize,
  qrMaxVersionForSide,
  reassembleQrFrames,
  type QrCollector,
  type QrTransferFrame,
} from '../../gui/src/profileQr.js';

describe('QR transfer frame sizing', () => {
  it('keeps sides in the usable range and falls back for unusable values', () => {
    assert.equal(clampQrSide(50), QR_MIN_SIDE);
    assert.equal(clampQrSide(240), 240);
    assert.equal(clampQrSide(5000), QR_MAX_SIDE);
    assert.equal(clampQrSide(Number.NaN), QR_DEFAULT_SIDE);
  });

  it('caps the QR version so every module has at least 3 pixels, including the quiet zone', () => {
    assert.equal(qrMaxVersionForSide(86), 0);
    assert.equal(qrMaxVersionForSide(87), 1);
    assert.equal(qrMaxVersionForSide(320), 20);
    assert.equal(qrMaxVersionForSide(360), 23);
    assert.equal(qrMaxVersionForSide(555), 40);
    assert.equal(qrMaxVersionForSide(900), 40, 'version 40 is the largest QR code');
    assert.equal(qrByteCapacity(20), 666);
    assert.equal(qrByteCapacity(40), QR_MAX_FRAME_BYTES);
    assert.equal(qrByteCapacity(0), 0);
    assert.equal(qrByteCapacity(41), 0);
  });

  it('uses the smaller of width and height for a square code inside the chosen box', () => {
    assert.equal(qrFrameCapacityForSize(320, 320), 666);
    assert.equal(qrFrameCapacityForSize(900, 320), 666);
    assert.equal(qrFrameCapacityForSize(320, 900), 666);
    assert.equal(qrFrameCapacityForSize(900, 900), 2331);
    assert.equal(qrFrameCapacityForSize(100, 100), 152, 'sides are clamped to the minimum');
    assert.ok(qrFrameCapacityForSize(360, 360) > qrFrameCapacityForSize(320, 320));
    assert.ok(qrFrameCapacityForSize(480, 480) > qrFrameCapacityForSize(360, 360));
  });
});

describe('QR transfer frames', () => {
  const payload = '{"format":"vibeshare-profile","note":"héllo 🌍 — a UTF-8 payload"}';
  const id = 'Transfer_1';

  it('writes compact frames in the fixed i/n/id/d shape', () => {
    assert.equal(encodeQrFrame({ i: 0, n: 3, id: 'abc', d: 'aGVsbG8' }), '{"i":0,"n":3,"id":"abc","d":"aGVsbG8"}');
  });

  it('splits any UTF-8 payload and reassembles it from frames in any order', () => {
    for (const requestedChunks of [0, 5, 12]) {
      const plan = planQrTransfer(payload, { id, requestedChunks, width: 320, height: 320 });
      assert.equal(plan.tooFew, false);
      assert.equal(plan.frames.length, plan.chunks);
      assert.ok(plan.chunks >= plan.minimumChunks);
      for (const [index, text] of plan.frames.entries()) {
        assert.ok(text.length <= plan.capacity, 'every frame fits the QR capacity');
        const frame = parseQrFrame(text);
        assert.ok(frame);
        assert.equal(frame.i, index);
        assert.equal(frame.n, plan.chunks);
        assert.equal(frame.id, id);
      }
      const parsed = plan.frames.map((text) => parseQrFrame(text)!);
      assert.equal(reassembleQrFrames(parsed), payload);
      assert.equal(reassembleQrFrames([...parsed].reverse()), payload, 'out-of-order frames reassemble in index order');
      assert.equal(reassembleQrFrames([...parsed, ...parsed]), payload, 'identical duplicate frames are harmless');
      assert.equal(reassembleQrFrames(parsed, plan.chunks), payload, 'a manual expected count that matches passes');
    }
  });

  it('uses the fewest frames automatically and never exceeds the frame budget', () => {
    const plan = planQrTransfer(payload, { id, requestedChunks: 0, width: 320, height: 320 });
    assert.equal(plan.chunks, plan.minimumChunks);
    assert.ok(plan.frames.every((frame) => frame.length <= plan.capacity));
    // Larger QR codes hold more per frame, so they need no more frames than smaller ones.
    const small = planQrTransfer(payload.repeat(20), { id, width: 180, height: 180 });
    const medium = planQrTransfer(payload.repeat(20), { id, width: 320, height: 320 });
    const large = planQrTransfer(payload.repeat(20), { id, width: 900, height: 900 });
    assert.ok(small.minimumChunks > medium.minimumChunks);
    assert.ok(medium.minimumChunks > large.minimumChunks);
    for (const candidate of [small, medium, large]) assert.ok(candidate.frames.every((frame) => frame.length <= candidate.capacity));
  });

  it('explains a too-low manual count and uses the minimum instead of truncating the payload', () => {
    const big = 'x'.repeat(4000);
    const auto = planQrTransfer(big, { id, width: 320, height: 320 });
    assert.ok(auto.minimumChunks > 1);
    const tooLow = planQrTransfer(big, { id, requestedChunks: 1, width: 320, height: 320 });
    assert.equal(tooLow.tooFew, true);
    assert.equal(tooLow.minimumChunks, auto.minimumChunks);
    assert.equal(tooLow.chunks, auto.minimumChunks, 'the plan raises the count to the minimum');
    assert.equal(reassembleQrFrames(tooLow.frames.map((text) => parseQrFrame(text)!)), big, 'nothing is truncated');
    const more = planQrTransfer(big, { id, requestedChunks: auto.minimumChunks + 3, width: 320, height: 320 });
    assert.equal(more.tooFew, false);
    assert.equal(more.chunks, auto.minimumChunks + 3);
    assert.equal(reassembleQrFrames(more.frames.map((text) => parseQrFrame(text)!)), big);
  });

  it('caps chunks at the payload bytes and reports an impossible budget', () => {
    const plan = planQrFrames('abc', { id, requestedChunks: 100, capacity: 200 });
    assert.equal(plan.chunks, 3);
    assert.equal(plan.frames.length, 3);
    assert.equal(reassembleQrFrames(plan.frames.map((text) => parseQrFrame(text)!)), 'abc');

    const impossible = planQrTransfer('x'.repeat(5000), { id, width: 180, height: 180 });
    assert.ok(impossible.chunks > 0, '5,000 bytes still fit the smallest QR size with more frames');
    const tooMany = planQrFrames('x'.repeat(5000), { id, capacity: 20 });
    assert.equal(tooMany.minimumChunks, Number.POSITIVE_INFINITY);
    assert.equal(tooMany.chunks, 0);
    assert.equal(tooMany.frames.length, 0);
    // Even at the smallest QR size, a payload needing more than QR_MAX_CHUNKS is refused.
    const enormous = planQrTransfer('x'.repeat(1_000_000), { id, width: 180, height: 180 });
    assert.ok(enormous.minimumChunks > QR_MAX_CHUNKS);
    assert.equal(enormous.chunks, 0);
    assert.equal(enormous.frames.length, 0);
    const zero = planQrFrames('x', { id, capacity: 10 });
    assert.equal(zero.chunks, 0);
    assert.equal(zero.minimumChunks, Number.POSITIVE_INFINITY);
  });

  it('round-trips an empty payload as one frame', () => {
    const plan = planQrTransfer('', { id, width: 320, height: 320 });
    assert.equal(plan.chunks, 1);
    assert.equal(reassembleQrFrames(plan.frames.map((text) => parseQrFrame(text)!)), '');
  });

  it('rejects everything that is not one of its own frames, including malformed fields', () => {
    const good = { i: 0, n: 2, id: 'abc', d: 'aGVsbG8' };
    assert.deepEqual(parseQrFrame(encodeQrFrame(good)), good);
    assert.equal(parseQrFrame('not json'), null);
    assert.equal(parseQrFrame('[]'), null);
    assert.equal(parseQrFrame('null'), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 0, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 2, n: 2, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 1.5, n: 2, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, id: 'bad id', d: '' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, id: 'abc', d: 'not base64!' })), null);
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: 2, id: 'abc', d: 'A' })), null, 'a one-character base64url cannot be a byte string');
    assert.equal(parseQrFrame(JSON.stringify({ i: 0, n: QR_MAX_CHUNKS + 1, id: 'abc', d: '' })), null);
    assert.equal(parseQrFrame('x'.repeat(QR_MAX_FRAME_BYTES + 100)), null);
    assert.ok(newQrTransferId().length > 0);
  });
});

describe('collecting frames from the camera', () => {
  const payload = JSON.stringify({ format: 'vibeshare-profile', nested: 'a'.repeat(300) });
  const id = 'camera-id';
  const plan = planQrTransfer(payload, { id, requestedChunks: 4, width: 320, height: 320 });
  const frames = plan.frames.map((text) => parseQrFrame(text)!);

  it('shows progress, accepts out-of-order frames and ignores identical duplicates', () => {
    let collector: QrCollector | undefined;
    const order = [2, 0, 3, 1];
    for (const [step, index] of order.entries()) {
      const result = collectQrFrame(collector, frames[index]);
      assert.equal(result.changed, true);
      collector = result.collector;
      const progress = qrCollectorProgress(collector);
      assert.equal(progress.received, step + 1);
      assert.equal(progress.total, 4);
      assert.equal(progress.missing.length, 3 - step);
    }
    assert.equal(collector && qrCollectorProgress(collector).complete, true);
    assert.equal(collector && decodeQrPayload(collector), payload);
    const duplicate = collectQrFrame(collector, frames[2]);
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.collector, collector);
    assert.equal(duplicate.issue, undefined);
  });

  it('refuses a conflicting copy of already-received data and keeps the first', () => {
    let collector = collectQrFrame(undefined, frames[0]).collector;
    const corrupted = { ...frames[0], d: frames[0].d === 'A' ? 'B' : 'A' };
    const result = collectQrFrame(collector, corrupted);
    assert.equal(result.changed, false);
    assert.match(result.issue ?? '', /arrived twice/);
    assert.equal(result.collector.parts[0], frames[0].d);
    collector = result.collector;
    assert.equal(collector.parts[0], frames[0].d);
  });

  it('keeps different transfers (ids) separate and rejects a frame that does not belong', () => {
    const other = planQrFrames('another payload', { id: 'other-id', requestedChunks: 2, capacity: 500 });
    const otherFrames = other.frames.map((text) => parseQrFrame(text)!);
    let first = collectQrFrame(undefined, frames[0]).collector;
    let second = collectQrFrame(undefined, otherFrames[0]).collector;
    assert.equal(first.id, id);
    assert.equal(second.id, 'other-id');
    // Interleaving frames does not mix them.
    first = collectQrFrame(first, frames[1]).collector;
    second = collectQrFrame(second, otherFrames[1]).collector;
    assert.equal(decodeQrPayload(first), null, 'incomplete transfer is not decoded');
    const mixed = collectQrFrame(first, otherFrames[1]);
    assert.equal(mixed.changed, false);
    assert.match(mixed.issue ?? '', /another transfer/);
    assert.throws(() => reassembleQrFrames([frames[0], otherFrames[0]]), /different transfers/);
    assert.throws(() => reassembleQrFrames(frames, frames.length + 1), /chunks/);
    assert.throws(() => reassembleQrFrames(frames.slice(0, 2)), /complete UTF-8 payload|missing|reassemble/i);
  });

  it('rejects frames that disagree about the chunk count within one transfer', () => {
    const first = collectQrFrame(undefined, { ...frames[0], d: frames[0].d }).collector;
    const mismatch = { ...frames[0], n: frames[0].n + 1 };
    const result = collectQrFrame(first, mismatch);
    assert.equal(result.changed, false);
    assert.match(result.issue ?? '', /chunks/);
  });

  it('returns null when collected bytes cannot be UTF-8', () => {
    // 0xff alone, base64url "_w", is not valid UTF-8.
    const bad = { i: 0, n: 1, id: 'bad-utf8', d: '_w' };
    const collector = collectQrFrame(undefined, bad).collector;
    assert.equal(qrCollectorProgress(collector).complete, true);
    assert.equal(decodeQrPayload(collector), null);
    assert.throws(() => reassembleQrFrames([bad]), /UTF-8/);
  });
});
