import assert from 'node:assert/strict';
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
