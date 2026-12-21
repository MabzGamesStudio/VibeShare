// The content feed's load rules: an empty answer is never a kept mix, a refresh is always
// a new mix, and "Nothing here yet" only describes a finished request. These are the
// paths behind the empty feed after navigation and the refresh button that did nothing.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Snapshot {
  items: { id: string }[];
  cursor?: string;
  done: boolean;
  empty: number;
  finished: boolean;
}

interface FeedLoad {
  mixToken(seed: string, refresh: number): string;
  reusableSnapshot(saved: Snapshot | undefined): Snapshot | undefined;
  snapshotForVisit(saved: Snapshot | undefined, fresh: boolean): Snapshot | undefined;
  emptyStateVisible(load: { loaded: boolean; loading: boolean; items: number; failure: string | null }): boolean;
}

// gui/src is client code (it imports React elsewhere), so the Node test program does not
// typecheck it through a static import; load the pure helper the way the routing test
// loads gui/src/util.ts.
const { emptyStateVisible, mixToken, reusableSnapshot, snapshotForVisit } = (await import(
  pathToFileURL(resolve(import.meta.dirname, '../../gui/src/components/feed/feedLoad.ts')).href
)) as FeedLoad;

describe('feed mixes', () => {
  const snapshot = (items: string[], extra: Partial<Snapshot> = {}): Snapshot => ({
    items: items.map((id) => ({ id })),
    cursor: 'next',
    done: false,
    empty: 0,
    finished: false,
    ...extra,
  });

  it('gives every refresh a new identity, even when the seed repeats', () => {
    const before = mixToken('abc123', 0);
    assert.notEqual(mixToken('abc123', 1), before, 'the same seed after a refresh is a new mix');
    assert.notEqual(mixToken('other', 0), before, 'a new seed is a new mix');
    assert.equal(mixToken('abc123', 0), before, 'an unchanged mix keeps its identity');
  });

  it('keeps a feed with items so going back shows it at once', () => {
    const kept = snapshot(['a', 'b']);
    assert.equal(reusableSnapshot(kept), kept);
  });

  it('never keeps or restores an empty answer', () => {
    // Pages that returned HTTP 200 with no items (nodes not ready yet, node errors) were
    // cached and restored on every visit, so the page kept saying "Nothing here yet"
    // until a full reload. An empty list must be a cache miss, so the next visit asks again.
    assert.equal(reusableSnapshot(snapshot([])), undefined);
    assert.equal(reusableSnapshot(undefined), undefined);
  });

  it('does not restore a kept snapshot for a fresh visit', () => {
    const kept = snapshot(['a', 'b']);
    assert.equal(snapshotForVisit(kept, true), undefined, 'a fresh page asks the nodes again instead of reusing the session copy');
    assert.equal(snapshotForVisit(kept, false), kept, 'normal pages keep their session copy');
    assert.equal(snapshotForVisit(snapshot([]), false), undefined, 'an empty answer is never restored either way');
  });

  it('shows the empty state only after the first request for the current mix has settled', () => {
    const base = { loaded: false, loading: false, items: 0, failure: null };
    assert.equal(emptyStateVisible(base), false, 'first paint before the request starts is not "empty"');
    assert.equal(emptyStateVisible({ ...base, loaded: false, loading: true }), false, 'a load under way is not "empty"');
    assert.equal(emptyStateVisible({ ...base, loaded: true }), true, 'a finished request that found nothing is empty');
    assert.equal(emptyStateVisible({ ...base, loaded: true, items: 3 }), false, 'items are shown instead');
    assert.equal(emptyStateVisible({ ...base, loaded: true, failure: 'nodes unreachable' }), false, 'an error is shown instead');
  });
});
