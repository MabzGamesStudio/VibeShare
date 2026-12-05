import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { admin, startAlgorithm, startClient, startProvider, tempDir } from '../helpers.js';

interface ReportResult {
  nodes: { node: string; known?: boolean; credited?: number; error?: string }[];
}

describe('client content-report credits', async () => {
  const { dir, cleanup } = tempDir();
  const algorithm = await startAlgorithm({ rewards: { report: 3 } });
  const provider = await startProvider({ rewards: { report: 5 } });
  const { client } = await startClient(dir);
  const added = await client.nodes.add(`${algorithm.reference()}\n${provider.reference()}`);
  assert.deepEqual(added.errors, []);
  const algorithmEntry = client.nodes.get(algorithm.identity.id)!;
  const providerEntry = client.nodes.get(provider.identity.id)!;
  const algorithmAccount = (await client.nodes.client(algorithmEntry).accountId())!;
  const providerAccount = (await client.nodes.client(providerEntry).accountId())!;
  after(async () => {
    await client.stop();
    await provider.stop();
    await algorithm.stop();
    cleanup();
  });

  it('does not earn provider credit for content an algorithm just recommended', async () => {
    const id = 'yt:already-recommended';
    await admin(algorithm.url(), '/v1/admin/content', {
      method: 'PUT',
      body: { id, title: 'Already recommended', format: 'video' },
    });
    // Open an account at the provider so the balance can be checked without reporting
    // the recommended id there first.
    await client.nodes.client(providerEntry).json('/v1/account');
    const providerBalance = provider.ledger.require(providerAccount).balance;
    const algorithmBalance = algorithm.ledger.require(algorithmAccount).balance;

    const page = await client.core.collect('search', { query: 'Already recommended' });
    assert.ok(page.items.some((item) => item.id === id), 'the algorithm supplied the search result');

    const report: ReportResult = await client.core.report(id);
    const fromAlgorithm = report.nodes.find((result) => result.node === algorithm.identity.id);
    const fromProvider = report.nodes.find((result) => result.node === provider.identity.id);
    assert.deepEqual(fromAlgorithm, { node: algorithm.identity.id, name: algorithmEntry.name, known: true, credited: 0 });
    assert.equal(fromProvider?.credited, 0, 'a result the algorithm already knew is not new provider information');
    assert.equal(provider.ledger.require(providerAccount).balance, providerBalance, 'the provider ledger is unchanged');
    assert.equal(algorithm.ledger.require(algorithmAccount).balance, algorithmBalance, 'the algorithm does not pay either');
    assert.equal(
      provider.ledger.require(providerAccount).recent.some((entry) => entry.reason === 'report' && entry.ref === id),
      false,
      'no provider report reward is recorded'
    );
  });

  it('still earns provider credit for a genuinely new outside discovery', async () => {
    const id = 'yt:outside-discovery';
    await client.nodes.client(providerEntry).json('/v1/account');
    const providerBalance = provider.ledger.require(providerAccount).balance;
    const algorithmBalance = algorithm.ledger.require(algorithmAccount).balance;

    const report: ReportResult = await client.core.report(id);
    const fromAlgorithm = report.nodes.find((result) => result.node === algorithm.identity.id);
    const fromProvider = report.nodes.find((result) => result.node === provider.identity.id);
    assert.equal(fromAlgorithm?.known, false);
    assert.equal(fromAlgorithm?.credited, 3);
    assert.equal(fromProvider?.known, false);
    assert.equal(fromProvider?.credited, 5);
    assert.equal(algorithm.ledger.require(algorithmAccount).balance, algorithmBalance + 3);
    assert.equal(provider.ledger.require(providerAccount).balance, providerBalance + 5);
  });
});
