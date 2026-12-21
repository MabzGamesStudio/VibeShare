// The Subscriptions tab must ask the feed afresh on every visit: its request is what
// starts/continues the creator refresh job, and a session snapshot would hide what
// arrived since the last visit. The hook itself needs React, so this pins the pure
// freshness rule and the small wiring that applies it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

interface Snapshot {
  items: { id: string }[];
  cursor?: string;
  done: boolean;
  empty: number;
  finished: boolean;
}

const { snapshotForVisit } = (await import(
  pathToFileURL(resolve(import.meta.dirname, '../../gui/src/components/feed/feedLoad.ts')).href
)) as { snapshotForVisit: (saved: Snapshot | undefined, fresh: boolean) => Snapshot | undefined };

describe('subscriptions feed visits', () => {
  it('never restores the session snapshot for a fresh visit', () => {
    const kept: Snapshot = { items: [{ id: 'yt:found-before' }], cursor: 'next', done: false, empty: 0, finished: false };
    assert.equal(snapshotForVisit(kept, true), undefined);
    assert.equal(snapshotForVisit(kept, false), kept);
    assert.equal(snapshotForVisit({ ...kept, items: [] }, false), undefined);
  });

  it('wires Subscriptions through Feed fresh -> usePaged(snapshot bypass)', () => {
    const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), 'utf8');
    const subscriptions = read('../../gui/src/pages/Subscriptions.tsx');
    assert.match(subscriptions, /<Feed\s+fresh\b/, 'the Subscriptions tab marks its Feed as fresh');
    assert.match(subscriptions, /useLocation\(\)\.key/, 'the location visit key is part of the feed deps');
    assert.match(subscriptions, /deps=\{\[[^\]]*visit[^\]]*\]\}/, 'opening the tab again (even without a remount) starts a new key');
    assert.match(subscriptions, /\/api\/subscriptions\/feed/, 'its load is still the subscriptions feed endpoint');
    const feed = read('../../gui/src/components/Feed.tsx');
    assert.match(feed, /\{ cache: !fresh \}/, 'Feed turns the fresh prop into cache:false for the pager');
    const paged = read('../../gui/src/components/feed/usePaged.ts');
    assert.match(paged, /snapshotForVisit\(snapshots\.get\(key\), !cache\)/, 'usePaged asks the freshness rule before restoring');
    assert.ok(paged.includes('options: PagedOptions = {}'), 'the opt-out is per call, not a global cache change');
  });
});
