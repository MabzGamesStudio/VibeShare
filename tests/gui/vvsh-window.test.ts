import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createVvshWindowScheduler, requestVvshWindowOnWaiting } from '../../gui/src/components/vvshWindow.js';
import { chunkAt, type VvshMeta } from '../../src/shared/vvsh.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('VVSH MediaSource prefetch windows', () => {
  it('does not let a timeupdate window append later chunks before an earlier window', async () => {
    const responses = [deferred(), deferred(), deferred()];
    const requested = new Set([0]);
    const appended: number[] = [];
    const started: number[] = [];
    let active = 0;
    let mostActive = 0;

    // This is the player's ordered window loop with network responses under the test's
    // control. Chunk 2 is ready before chunk 1: without a single-flight window scheduler,
    // the second timeupdate call appends 2 first and playback stalls at chunk 0's border.
    const orderedWindow = async (at: number) => {
      active++;
      mostActive = Math.max(mostActive, active);
      const missing = [1, 2].filter((index) => !requested.has(index));
      for (const index of missing) {
        requested.add(index);
        started.push(index);
        await responses[index].promise;
        appended.push(index);
      }
      active--;
    };
    const schedule = createVvshWindowScheduler(orderedWindow);

    const initial = schedule(0, 'r');
    const duringPlayback = schedule(0.25, 'r');
    assert.equal(schedule.pending(), true, 'the stall fallback can tell a network request is still active');
    responses[2].resolve();
    await flush();
    assert.equal(schedule.pending(), true);
    assert.deepEqual(appended, [], 'the later window cannot start while chunk 1 is pending');
    assert.deepEqual(started, [1], 'chunk 2 is not requested by a concurrent window');

    responses[1].resolve();
    await initial;
    await duringPlayback;
    assert.equal(schedule.pending(), false, 'completion re-enables the genuine-stall fallback');
    assert.deepEqual(appended, [1, 2], 'SourceBuffer receives every chunk in timeline order');
    assert.deepEqual(started, [1, 2], 'each missing chunk is requested once');
    assert.equal(mostActive, 1, 'only one ordered window is ever active');
  });

  it('coalesces repeated timeupdates into only the newest pending window', async () => {
    const first = deferred();
    const calls: number[] = [];
    let releaseFirst = true;
    const schedule = createVvshWindowScheduler(async (at: number) => {
      calls.push(at);
      if (releaseFirst) {
        releaseFirst = false;
        await first.promise;
      }
    });

    const initial = schedule(0, 'r');
    const middle = schedule(0.25, 'r');
    const latest = schedule(0.5, 'r');
    assert.strictEqual(initial, middle, 'requests while active share the same ordered drain');
    assert.strictEqual(initial, latest);
    first.resolve();
    await initial;
    assert.deepEqual(calls, [0, 0.5], 'only the latest queued playhead needs another pass');
  });

  it('requests the next chunk when waiting at a short prefetch window boundary', async () => {
    const meta = { chunkSeconds: 2, chunkCount: 3 } as VvshMeta;
    const requested = new Set<number>();
    const schedule = createVvshWindowScheduler(async (at: number) => {
      // The player's normal window is at least one chunk ahead, so opening at zero gets
      // chunks 0–1. Waiting at exactly two seconds must issue a new request for chunk 2;
      // no further timeupdate is guaranteed to happen after waiting begins.
      const from = chunkAt(meta, at);
      const to = Math.min(meta.chunkCount - 1, chunkAt(meta, at + Math.max(1, meta.chunkSeconds)));
      for (let index = from; index <= to; index++) requested.add(index);
    });
    await schedule(0, 'r');
    assert.deepEqual([...requested], [0, 1]);

    const errors: unknown[] = [];
    requestVvshWindowOnWaiting(schedule, 2, 'r', (error) => errors.push(error));
    await flush();
    assert.deepEqual([...requested], [0, 1, 2], 'waiting itself schedules the missing boundary chunk');
    assert.deepEqual(errors, []);
  });
});

describe('invalidation when the viewer seeks', () => {
  it('drops the queued old window and lets a new one start while the old chunk walk is still finishing', async () => {
    const oldFetch = deferred();
    const newFetch = deferred();
    const calls: { at: number; currentAtStart: boolean; currentAtEnd?: boolean }[] = [];
    const schedule = createVvshWindowScheduler(async (at, _id, context) => {
      const call: { at: number; currentAtStart: boolean; currentAtEnd?: boolean } = { at, currentAtStart: context.isCurrent() };
      calls.push(call);
      if (at === 0) {
        await oldFetch.promise;
        call.currentAtEnd = context.isCurrent();
      } else if (at === 8) {
        await newFetch.promise;
        call.currentAtEnd = context.isCurrent();
      }
    });

    const initial = schedule(0, 'r');
    const staleQueued = schedule(2, 'r');
    schedule.invalidate();
    assert.equal(schedule.pending(), false, 'an invalidated window no longer counts as an active network wait');
    const afterSeek = schedule(8, 'r');
    assert.deepEqual(calls.map((call) => call.at), [0, 8], 'the seek window starts at once; queued 2 is dropped and never runs');
    assert.equal(calls[0].currentAtStart, true);
    assert.equal(calls[1].currentAtStart, true);
    assert.equal(schedule.pending(), true);

    oldFetch.resolve();
    await initial;
    await staleQueued;
    assert.equal(calls[0].currentAtEnd, false, 'the old drain is told it is no longer current');
    assert.equal(calls[1].at, 8);
    assert.equal(calls.some((call) => call.at === 2), false);

    newFetch.resolve();
    await afterSeek;
    assert.equal(calls[1].currentAtEnd, true);
    assert.equal(schedule.pending(), false);
  });
});

describe('player seek invalidation wiring', () => {
  it('invalidates the old window on a seek and requests each next chunk from the live playhead', () => {
    const player = readFileSync(new URL('../../gui/src/components/VvshPlayer.tsx', import.meta.url), 'utf8');
    assert.match(player, /windowScheduler\.current\?\.invalidate\(\)/, 'playFrom invalidates the active window');
    assert.match(player, /const seek = \+\+seekEpoch\.current;/, 'each seek gets its own epoch');
    assert.match(player, /mseWant\(chunkAt\(meta, at\), active\.current, still, true\)/, 'the seek target is a priority fetch that can join an old in-flight fetch');
    assert.match(player, /mseWindowRun\(st, at, id, context\.isCurrent\)/, 'window runs receive their generation validity');
    assert.match(player, /const playhead = v && Number\.isFinite\(v\.currentTime\) \? v\.currentTime : at;/, 'the window recomputes from the live playhead');
    assert.match(player, /prefetchSeconds \* playbackRate/, 'the ahead window grows proportionally with playback speed');
    assert.match(player, /missing\.slice\(0, 12\)/, 'the default window starts up to twelve chunk walks in parallel');
    assert.match(player, /Promise\.allSettled\(batch\.map/, 'the parallel batch is collected before deciding quality');
    assert.match(player, /mseWant\(index, id, isCurrent, false, controller\.signal\)/, 'each chosen chunk is checked against the current generation and its batch signal');
    assert.match(player, /batchAbort\.current\?\.abort\(\)/, 'a seek aborts the previous parallel batch');
    assert.match(player, /chooseLowerVvshQuality\(meta\.bitrates, active\.current/, 'auto quality uses the measured aggregate throughput');
    assert.match(player, /st\.nextAppend = chunkAt\(meta, at\);/, 'a seek positions the ordered append cursor');
  });
});
