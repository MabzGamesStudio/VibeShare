// Catalog listing lifetimes: YouTube API data may be kept at most 30 days
// (YouTube API Services Developer Policies III.E.4); everything else is
// indefinite unless the operator sets an expiry. Editing a listing can also
// change its content id.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { API_DATA_LIFETIME_DAYS } from '../../src/algorithm/registry.js';
import { admin, startAlgorithm, tempDir } from '../helpers.js';

describe('catalog listing lifetime', () => {
  it('gives YouTube API listings 30 days and other listings no expiry', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      node.registry.upsertDiscovered(
        { id: 'yt:api-video', title: 'API video', format: 'video', adapter: 'youtube', apiData: true },
        { autoList: true, defaultRating: 'all' }
      );
      node.registry.upsertDiscovered(
        { id: 'yt:rss-video', title: 'RSS video', format: 'video', adapter: 'youtube' },
        { autoList: true, defaultRating: 'all' }
      );
      const api = node.registry.get('yt:api-video')!;
      const rss = node.registry.get('yt:rss-video')!;
      assert.ok(api.expiresAt, 'API data has a lifetime');
      const days = (Date.parse(api.expiresAt!) - Date.now()) / 86_400_000;
      assert.ok(days > API_DATA_LIFETIME_DAYS - 1 && days <= API_DATA_LIFETIME_DAYS, `about ${API_DATA_LIFETIME_DAYS} days`);
      assert.equal(rss.expiresAt, undefined, 'a public feed is not API data and is indefinite');
    } finally {
      await node.stop();
      cleanup();
    }
  });

  it('refreshes the lifetime when the API sees the item again, and deletes expired listings', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      const policy = { autoList: true, defaultRating: 'all' as const };
      node.registry.upsertDiscovered(
        { id: 'yt:refresh', title: 'Refresh me', format: 'video', adapter: 'youtube', apiData: true },
        policy
      );
      const first = node.registry.get('yt:refresh')!;
      first.expiresAt = new Date(Date.now() + 1000).toISOString();
      node.registry.upsertDiscovered(
        { id: 'yt:refresh', title: 'Refresh me', format: 'video', adapter: 'youtube', apiData: true },
        policy
      );
      const refreshed = node.registry.get('yt:refresh')!;
      assert.ok(Date.parse(refreshed.expiresAt!) > Date.now() + 29 * 86_400_000, 'the refresh moved the lifetime out');

      refreshed.expiresAt = new Date(Date.now() - 1000).toISOString();
      assert.equal(node.registry.sweepExpired(), 1);
      assert.equal(node.registry.allIncludingExpired().some((entry) => entry.id === 'yt:refresh'), false, 'expired listings are deleted');
      assert.equal(node.registry.all().some((entry) => entry.id === 'yt:refresh'), false, 'and never served');
    } finally {
      await node.stop();
      cleanup();
    }
  });

  it('lets the operator set/clear a lifetime and change the content id', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      await admin(node.url(), '/v1/admin/content', {
        method: 'PUT',
        body: { id: 'yt:old', title: 'Movable', format: 'video', rating: 'all', status: 'listed' },
      });
      const until = new Date(Date.now() + 10 * 86_400_000).toISOString();
      const saved = await admin<{ id: string; expiresAt?: string }>(node.url(), '/v1/admin/content', {
        method: 'PUT',
        body: { id: 'yt:old', title: 'Movable', expiresAt: until },
      });
      assert.equal(saved.expiresAt, until);

      const moved = await admin<{ id: string; title: string; expiresAt?: string }>(node.url(), '/v1/admin/content', {
        method: 'PUT',
        body: { previousId: 'yt:old', id: 'yt:new', title: 'Movable', expiresAt: until },
      });
      assert.equal(moved.id, 'yt:new');
      assert.equal(moved.expiresAt, until, 'the lifetime moves with the listing');
      assert.equal(node.registry.get('yt:old'), undefined);
      assert.equal(node.registry.get('yt:new')?.title, 'Movable');

      const cleared = await admin<{ expiresAt?: string }>(node.url(), '/v1/admin/content', {
        method: 'PUT',
        body: { id: 'yt:new', title: 'Movable', expiresAt: '' },
      });
      assert.equal(cleared.expiresAt, undefined, 'empty means indefinite');
    } finally {
      await node.stop();
      cleanup();
    }
  });
});