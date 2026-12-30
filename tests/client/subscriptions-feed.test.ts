// The Subscriptions tab must ask the feed afresh on every visit: its request is what
// starts/continues the creator refresh job, and a session snapshot would hide what
// arrived since the last visit. The tab now renders the shared PageView (so it gets the
// layout/filter/Customize machinery), with `fresh` turning its pager's session cache off.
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

  it('wires Subscriptions through PageView fresh -> usePaged(snapshot bypass)', () => {
    const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), 'utf8');
    const subscriptions = read('../../gui/src/pages/Subscriptions.tsx');
    assert.match(subscriptions, /<PageView[\s\S]*?\bfresh\b/, 'the Subscriptions tab marks its PageView as fresh');
    assert.equal(subscriptions.includes('<Feed'), false, 'the raw Feed is not used');
    const pageView = read('../../gui/src/components/feed/PageView.tsx');
    assert.match(pageView, /fresh = false,/, 'PageView accepts the per-call fresh flag');
    assert.match(pageView, /\{ cache: !fresh \}/, 'the flag turns the session cache off for this listing');
    assert.match(pageView, /api<FeedResponse>\('\/api\/browse'/, 'it uses the shared browse source, including subscriptions');
    const feed = read('../../gui/src/components/Feed.tsx');
    assert.match(feed, /\{ cache: !fresh \}/, 'Feed still turns fresh into cache:false for the pager');
    const paged = read('../../gui/src/components/feed/usePaged.ts');
    assert.match(paged, /snapshotForVisit\(snapshots\.get\(key\), !cache\)/, 'usePaged asks the freshness rule before restoring');
    assert.ok(paged.includes('options: PagedOptions = {}'), 'the opt-out is per call, not a global cache change');
  });
});
