import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { NodeEntry } from '../../src/shared/clientapi.js';
import { startAlgorithm, startClient, startProvider, tempDir } from '../helpers.js';
import { nodeFetch } from '../helpers.js';

interface DiscoveryResult {
  refs: string[];
  errors: { node: string; name: string; error: string }[];
}

describe('finding peers of peers', async () => {
  const { dir, cleanup } = tempDir();
  const provider = await startProvider({ name: 'Discovered CDN' });
  const algorithm = await startAlgorithm({ name: 'Discovered curator' });
  const providerSeed = await startProvider({
    name: 'Connected CDN',
    peers: [provider.reference(), algorithm.reference()],
  });
  const algorithmSeed = await startAlgorithm({
    name: 'Connected curator',
    peers: [provider.reference(), algorithm.reference()],
  });
  const { client, api } = await startClient(dir);

  after(async () => {
    await client.stop();
    await providerSeed.stop();
    await algorithmSeed.stop();
    await provider.stop();
    await algorithm.stop();
    cleanup();
  });

  it('publishes a small mixed peer directory on either node kind', async () => {
    for (const seed of [providerSeed, algorithmSeed]) {
      const response = await nodeFetch(seed.url(), `/v1/peers/peers`);
      assert.equal(response.status, 200);
      const directory = (await response.json()) as { self: string; peers: string[] };
      assert.equal(directory.self, seed.reference());
      assert.ok(directory.peers.includes(provider.reference()), 'the content provider is discoverable');
      assert.ok(directory.peers.includes(algorithm.reference()), 'the algorithm search node is discoverable');
      assert.ok(directory.peers.length <= 16);
    }
  });

  it('returns new provider and algorithm refs for review, without auto-adding them', async () => {
    const added = await api<{ added: NodeEntry[] }>('/api/nodes', {
      body: { text: `${providerSeed.reference()}\n${algorithmSeed.reference()}` },
    });
    assert.equal(added.added.length, 2);

    const found = await api<DiscoveryResult>('/api/nodes/discover');
    assert.deepEqual(found.errors, []);
    assert.ok(found.refs.includes(provider.reference()));
    assert.ok(found.refs.includes(algorithm.reference()));
    assert.ok(!found.refs.includes(providerSeed.reference()), 'a directory does not return the connected node itself');
    assert.ok(!found.refs.includes(algorithmSeed.reference()), 'a directory does not return the connected node itself');
    assert.equal(new Set(found.refs).size, found.refs.length, 'recommendations from both seeds are deduplicated');
    assert.ok(found.refs.filter((ref) => ref.startsWith('vs:provider:')).length <= 5);
    assert.ok(found.refs.filter((ref) => ref.startsWith('vs:algorithm:')).length <= 5);

    const beforeReview = await api<{ nodes: NodeEntry[] }>('/api/state');
    assert.equal(beforeReview.nodes.length, 2, 'discovery alone does not change the node list');

    // Discovery follows the Nodes UI's enabled/connected semantics: disabled entries
    // are not contacted, even if their recommendations are still cached locally.
    await api(`/api/nodes/${encodeURIComponent(providerSeed.identity.id)}`, { method: 'PATCH', body: { enabled: false } });
    await api(`/api/nodes/${encodeURIComponent(algorithmSeed.identity.id)}`, { method: 'PATCH', body: { enabled: false } });
    const disabled = await api<DiscoveryResult>('/api/nodes/discover');
    assert.deepEqual(disabled, { refs: [], errors: [] });

    await api(`/api/nodes/${encodeURIComponent(providerSeed.identity.id)}`, { method: 'PATCH', body: { enabled: true } });
    await api(`/api/nodes/${encodeURIComponent(algorithmSeed.identity.id)}`, { method: 'PATCH', body: { enabled: true } });
    const reviewed = await api<{ added: NodeEntry[]; errors: unknown[] }>('/api/nodes', { body: { text: found.refs.join('\n') } });
    assert.equal(reviewed.added.length, 2);
    assert.deepEqual(reviewed.errors, []);

    const again = await api<DiscoveryResult>('/api/nodes/discover');
    assert.deepEqual(again.refs, [], 'nodes already in the client list are not suggested again');
  });
});
