// The Curator's Subscriptions queue: add creators and expand groups to members,
// reorder the persisted queue, remove rows, and expose per-platform fetch status.
// These names never reach the network: the run budget is zeroed so the queue is inspected
// in place, while the normal job's retention rules are covered in subscriptions-job.test.ts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startFakeWeb } from '../fakeweb.js';
import { admin, startAlgorithm, tempDir } from '../helpers.js';

const yt = (site: string) => ({ youtube: { siteUrl: site, channels: ['UC1', 'UC2', 'UC3'] } });

describe('Curator subscriptions queue', () => {
  it('adds, reorders and deletes creators, and expands a group into its members', async () => {
    const fw = await startFakeWeb();
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({
      crawler: {
        enabled: true,
        allowPrivateAddresses: true,
        hostDelayMs: 0,
        adapters: yt(`${fw.url}/yt`),
        subscriptionsJob: { maxCreatorsPerRun: 0, maxCallsPerRun: 100, maxRunSeconds: 60 },
      },
    }, dir);
    node.crawler.stop();
    node.registry.upsertCreator({ id: 'group:test', name: 'Test Group', kind: 'group', members: ['yt:UC03'] });
    try {
      const added = await admin<{
        order: string[];
        items: { id: string; status: string; total: number }[];
        added: string[];
      }>(node.url(), '/v1/admin/subscriptions', { method: 'POST', body: { ids: ['yt:UC02', 'yt:UC01'] } });
      assert.deepEqual(added.added, ['yt:UC02', 'yt:UC01']);
      assert.deepEqual(added.order, ['yt:UC02', 'yt:UC01']);
      assert.equal(added.items[0]?.status, 'pending');
      assert.equal(added.items[0]?.total, 1);

      const reordered = await admin<{ order: string[] }>(node.url(), '/v1/admin/subscriptions/order', {
        method: 'PUT',
        body: { ids: ['yt:UC01', 'yt:UC02'] },
      });
      assert.deepEqual(reordered.order, ['yt:UC01', 'yt:UC02']);

      const expanded = await admin<{ order: string[]; groups: { id: string; members: string[] }[] }>(node.url(), '/v1/admin/subscriptions', {
        method: 'POST',
        body: { ids: ['group:test'] },
      });
      assert.deepEqual(expanded.groups, [{ id: 'group:test', members: ['yt:UC03'] }]);
      assert.deepEqual(expanded.order, ['yt:UC01', 'yt:UC02', 'yt:UC03']);

      const removed = await admin<{ order: string[]; removed: boolean }>(node.url(), '/v1/admin/subscriptions/yt:UC02', { method: 'DELETE' });
      assert.equal(removed.removed, true);
      assert.deepEqual(removed.order, ['yt:UC01', 'yt:UC03']);
    } finally {
      await node.stop();
      cleanup();
      fw.close();
    }
  });
});
