// Auto-upload runs: subscription expansion, platform/native filtering, sorting and
// count, URL transformation, deduplication, provider submission (body delegation) and
// scheduling/persistence across a restart.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { generateIdentity, randomId, signData } from '../../src/shared/crypto.js';
import { autoUploadDelegationPayload } from '../../src/shared/delegation.js';
import type {
  AutoUploadCreateResponse,
  AutoUploadDelegation,
  AutoUploadDelegationUnsigned,
  AutoUploadJob,
  AutoUploadJobInput,
  AutoUploadJobResponse,
  AutoUploadJobsResponse,
  ProviderDownloadItem,
  ProviderDownloadQueueView,
} from '../../src/shared/protocol.js';
import { ADMIN, admin, clientFor, startAlgorithm, startProvider, tempDir, waitFor } from '../helpers.js';
import { ProviderNode } from '../../src/provider/node.js';
import { paymentRequired } from '../../src/shared/node/http.js';

/** A provider whose queue answers with a payment error before doing any work. */
class PaymentRequiredProvider extends ProviderNode {
  protected registerRoutes(): void {
    this.router.post('/v1/content/queue', () => {
      throw paymentRequired('Not enough provider credits for this download');
    });
  }
}

interface Fixture {
  provider: Awaited<ReturnType<typeof startProvider>>;
  algorithm: Awaited<ReturnType<typeof startAlgorithm>>;
  providerAccountKey: ReturnType<typeof generateIdentity>;
  providerId: string;
  providerRef: string;
  user: ReturnType<typeof generateIdentity>;
  client: ReturnType<typeof clientFor>;
  cleanup: () => Promise<void>;
}

async function startFixture(options: { algorithm?: Parameters<typeof startAlgorithm>[0]; providerAccount?: boolean } = {}): Promise<Fixture> {
  const provider = await startProvider();
  const providerAccountKey = generateIdentity();
  if (options.providerAccount !== false) {
    // A provider account must exist as a key account for the delegated queue call.
    const providerClient = clientFor(provider.url(), 'identity', providerAccountKey);
    await providerClient.json('/v1/account', { auth: true });
  }
  const algorithm = await startAlgorithm(options.algorithm ?? {});
  const user = generateIdentity();
  const fixture: Fixture = {
    provider,
    algorithm,
    providerAccountKey,
    providerId: provider.identity.id,
    providerRef: provider.reference(),
    user,
    client: clientFor(algorithm.url(), 'identity', user),
    cleanup: async () => {
      await algorithm.stop();
      await provider.stop();
    },
  };
  return fixture;
}

function makeJob(fixture: Fixture, overrides: Partial<AutoUploadJobInput> = {}): AutoUploadJobInput {
  const id = overrides.id ?? randomId('job-', 8);
  const unsigned: AutoUploadDelegationUnsigned = {
    v: 1,
    purpose: 'auto-upload',
    provider: fixture.providerId,
    account: fixture.providerAccountKey.id,
    algorithm: fixture.algorithm.identity.id,
    user: fixture.user.id,
    jobId: id,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  const delegation: AutoUploadDelegation = { ...unsigned, sig: signData(fixture.providerAccountKey, autoUploadDelegationPayload(unsigned)) };
  return {
    id,
    providerRef: fixture.providerRef,
    creators: ['yt:UC1'],
    authorized: true,
    enabled: false,
    intervalHours: 1,
    count: 10,
    skipNativeCid: true,
    ...overrides,
    delegation,
  };
}

function seed(
  node: Fixture['algorithm'],
  id: string,
  input: {
    creatorId?: string;
    title?: string;
    pageUrl?: string;
    publishedAt?: string;
    topics?: string[];
    contentId?: string;
  }
): void {
  node.registry.upsert({
    id,
    creatorId: input.creatorId,
    title: input.title ?? id,
    format: 'video',
    rating: 'all',
    status: 'listed',
    pageUrl: input.pageUrl,
    publishedAt: input.publishedAt,
    topics: input.topics,
    contentId: input.contentId,
  });
}

async function providerAutoItems(fixture: Fixture): Promise<ProviderDownloadItem[]> {
  const queue = await admin<ProviderDownloadQueueView>(fixture.provider.url(), '/v1/admin/content/queue');
  return queue.items.filter((item) => item.initiator.via === 'auto-upload');
}

async function runNow(client: Fixture['client'], id: string): Promise<AutoUploadJob> {
  const answer = await client.json<AutoUploadJobResponse>(`/v1/auto-upload/jobs/${id}/run`, { method: 'POST', body: {} });
  return answer.job;
}

describe('auto-upload runs: collecting and submitting URLs', () => {
  it('expands groups and topics, filters platform/native content, then takes the newest count', async () => {
    const fixture = await startFixture();
    try {
      const { algorithm, user, client } = fixture;
      algorithm.registry.upsertCreator({ id: 'yt:UC1', name: 'Member Creator', kind: 'person' });
      algorithm.registry.upsertCreator({ id: 'yt:UC2', name: 'Topic Creator', kind: 'person' });
      algorithm.registry.upsertCreator({ id: 'yt:UC3', name: 'Unsubscribed', kind: 'person' });
      algorithm.registry.upsertCreator({ id: 'group:test', name: 'Test Group', kind: 'group', members: ['yt:UC1'] });
      seed(algorithm, 'vimeo:newest', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/vimeo-newest',
        publishedAt: '2026-06-01T10:00:00.000Z',
      });
      seed(algorithm, 'yt:native-tagged', {
        creatorId: 'yt:UC1',
        contentId: 'vs1' + 'a'.repeat(52),
        pageUrl: 'https://videos.example.test/native-tagged',
        publishedAt: '2026-06-01T09:50:00.000Z',
      });
      seed(algorithm, 'yt:member-new', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/member-new',
        publishedAt: '2026-06-01T09:40:00.000Z',
      });
      seed(algorithm, 'yt:member-old', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/member-old',
        publishedAt: '2026-06-01T09:30:00.000Z',
      });
      seed(algorithm, 'yt:topic', {
        creatorId: 'yt:UC2',
        topics: ['Tech'],
        pageUrl: 'https://videos.example.test/topic',
        publishedAt: '2026-06-01T09:20:00.000Z',
      });
      seed(algorithm, 'yt:member-older', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/member-older',
        publishedAt: '2026-06-01T09:10:00.000Z',
      });
      seed(algorithm, 'yt:not-subscribed', {
        creatorId: 'yt:UC3',
        pageUrl: 'https://videos.example.test/not-subscribed',
        publishedAt: '2026-06-01T11:00:00.000Z',
      });
      const topicId = algorithm.registry.get('yt:topic')?.topicIds?.[0];
      assert.ok(topicId, 'the topic entry has a topic id');

      const input = makeJob(fixture, {
        creators: ['group:test', topicId],
        platforms: ['youtube'],
        skipNativeCid: true,
        count: 3,
      });
      const created = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      assert.equal(created.charged, 10);
      const ran = await runNow(client, input.id);
      assert.equal(ran.lastError, undefined);
      assert.equal(ran.runs, 1);
      assert.ok(ran.lastRunAt);
      assert.equal(ran.lastSubmitted, 3);
      assert.deepEqual(ran.lastUrls, [
        'https://videos.example.test/member-new',
        'https://videos.example.test/member-old',
        'https://videos.example.test/topic',
      ]);
      assert.equal(algorithm.ledger.get(user.id)?.balance, 90, 'run-now does not charge the algorithm account');

      const items = await providerAutoItems(fixture);
      assert.deepEqual(
        items.map((item) => item.url),
        [
          'https://videos.example.test/member-new',
          'https://videos.example.test/member-old',
          'https://videos.example.test/topic',
        ]
      );
      for (const item of items) {
        assert.deepEqual(item.initiator, {
          via: 'auto-upload',
          account: fixture.providerAccountKey.id,
          algorithm: algorithm.identity.id,
          user: user.id,
        });
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('passes content fields to the transformer, dedupes outputs and drops non-http results', async () => {
    const fixture = await startFixture();
    try {
      const { algorithm, client } = fixture;
      algorithm.registry.upsertCreator({ id: 'yt:UC1', name: 'Creator One', kind: 'person' });
      seed(algorithm, 'yt:one', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/one',
        publishedAt: '2026-06-01T10:00:00.000Z',
      });
      seed(algorithm, 'yt:two', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/two',
        publishedAt: '2026-06-01T09:00:00.000Z',
      });
      seed(algorithm, 'yt:three', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/three',
        publishedAt: '2026-06-01T08:00:00.000Z',
      });
      const transformer = `function transform(input) {
  if (input.contentKey === 'yt:three') return 'ftp://downloads.example.test/not-allowed';
  return 'https://downloads.example.test/one?creator=' + encodeURIComponent(input.creatorName || '') + '&platform=' + input.platform;
}`;
      const input = makeJob(fixture, {
        creators: ['yt:UC1'],
        count: 5,
        skipNativeCid: true,
        transformer,
      });
      await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      const ran = await runNow(client, input.id);
      assert.equal(ran.lastSubmitted, 1, 'only the one deduped http(s) URL is submitted');
      assert.deepEqual(ran.lastUrls, ['https://downloads.example.test/one?creator=Creator%20One&platform=youtube']);
      assert.match(ran.lastError ?? '', /Some links were skipped|http\(s\) URL/i);
      assert.equal(ran.runs, 1);
      const items = await providerAutoItems(fixture);
      assert.deepEqual(
        items.map((item) => item.url),
        ['https://downloads.example.test/one?creator=Creator%20One&platform=youtube']
      );

      // A transformer whose every result is unusable submits nothing at all.
      const rejected = makeJob(fixture, {
        creators: ['yt:UC1'],
        count: 1,
        transformer: `function transform(input) { return 'javascript:alert(1)'; }`,
      });
      await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: rejected });
      const none = await runNow(client, rejected.id);
      assert.equal(none.lastSubmitted, 0);
      assert.deepEqual(none.lastUrls, []);
      assert.match(none.lastError ?? '', /http\(s\) URL/i);
      assert.equal((await providerAutoItems(fixture)).length, 1, 'no provider request was made for unusable URLs');
    } finally {
      await fixture.cleanup();
    }
  });

  it('records provider errors on the job instead of crashing the run', async () => {
    const fixture = await startFixture({ providerAccount: false });
    try {
      const { algorithm, provider, client } = fixture;
      algorithm.registry.upsertCreator({ id: 'yt:UC1', name: 'Creator One', kind: 'person' });
      seed(algorithm, 'yt:one', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/one',
        publishedAt: '2026-06-01T10:00:00.000Z',
      });
      const input = makeJob(fixture, { creators: ['yt:UC1'], count: 1 });
      await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      const ran = await runNow(client, input.id);
      assert.equal(ran.lastSubmitted, 0);
      assert.deepEqual(ran.lastUrls, ['https://videos.example.test/one'], 'the attempted URL is still recorded for diagnosis');
      assert.match(ran.lastError ?? '', /Provider error \(403\)/i);
      assert.match(ran.lastError ?? '', /key account/i);
      assert.equal(ran.runs, 1);
      assert.ok(ran.lastRunAt);
      assert.equal((await providerAutoItems(fixture)).length, 0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('shows a provider payment error (402) and leaves the job ready for another run', async () => {
    const provider = new PaymentRequiredProvider({ dataDir: null, adminToken: ADMIN, overrides: { host: '127.0.0.1', port: 0 } });
    await provider.start();
    const algorithm = await startAlgorithm({});
    const providerAccountKey = generateIdentity();
    const user = generateIdentity();
    const fixture: Fixture = {
      provider,
      algorithm,
      providerAccountKey,
      providerId: provider.identity.id,
      providerRef: provider.reference(),
      user,
      client: clientFor(algorithm.url(), 'identity', user),
      cleanup: async () => {},
    };
    try {
      algorithm.registry.upsertCreator({ id: 'yt:UC1', name: 'Creator One', kind: 'person' });
      seed(algorithm, 'yt:one', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/one',
        publishedAt: '2026-06-01T10:00:00.000Z',
      });
      const input = makeJob(fixture, { creators: ['yt:UC1'], count: 1 });
      await fixture.client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      const ran = await runNow(fixture.client, input.id);
      assert.equal(ran.lastSubmitted, 0);
      assert.deepEqual(ran.lastUrls, ['https://videos.example.test/one']);
      assert.match(ran.lastError ?? '', /Provider error \(402\)/i);
      assert.match(ran.lastError ?? '', /credits/i);
      assert.equal(ran.runs, 1);
      assert.ok(ran.lastRunAt);
      // The failed run is not fatal: the same job can be run again.
      const again = await runNow(fixture.client, input.id);
      assert.equal(again.runs, 2);
      assert.match(again.lastError ?? '', /Provider error \(402\)/i);
    } finally {
      await algorithm.stop();
      await provider.stop();
    }
  });
});

describe('auto-upload runs: scheduling and persistence', () => {
  it('does not create its store file for a node with no jobs', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      await node.stop();
      assert.equal(existsSync(join(dir, 'auto-upload.json')), false, 'the file is created lazily on the first saved job');
    } finally {
      cleanup();
    }
  });

  it('runs an enabled job automatically soon after creation and schedules the next interval', async () => {
    const fixture = await startFixture();
    try {
      const { algorithm, client } = fixture;
      algorithm.registry.upsertCreator({ id: 'yt:UC1', name: 'Creator One', kind: 'person' });
      seed(algorithm, 'yt:auto', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/auto',
        publishedAt: '2026-06-01T10:00:00.000Z',
      });
      const input = makeJob(fixture, { creators: ['yt:UC1'], count: 1, enabled: true });
      const created = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      assert.ok(created.job.nextRunAt, 'an enabled job is scheduled');
      assert.equal(created.job.enabled, true);
      const finished = await waitFor(async () => {
        const list = await client.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
        const job = list.jobs.find((entry) => entry.id === input.id);
        return job?.lastRunAt ? job : undefined;
      }, 10_000);
      assert.equal(finished.lastSubmitted, 1);
      assert.equal(finished.lastError, undefined);
      assert.equal(finished.runs, 1);
      assert.ok(finished.nextRunAt);
      assert.ok(Date.parse(finished.nextRunAt) > Date.now() + 30 * 60 * 1000, 'the next run is about an interval away');
      const items = await providerAutoItems(fixture);
      assert.deepEqual(
        items.map((item) => item.url),
        ['https://videos.example.test/auto']
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('persists jobs/delegations and re-arms a due job after restart', async () => {
    const { dir, cleanup } = tempDir();
    const provider = await startProvider();
    const providerAccountKey = generateIdentity();
    const providerClient = clientFor(provider.url(), 'identity', providerAccountKey);
    await providerClient.json('/v1/account', { auth: true });
    const user = generateIdentity();
    let algorithm: Awaited<ReturnType<typeof startAlgorithm>> | null = null;
    try {
      algorithm = await startAlgorithm({}, dir);
      algorithm.registry.upsertCreator({ id: 'yt:UC1', name: 'Creator One', kind: 'person' });
      seed(algorithm, 'yt:persisted', {
        creatorId: 'yt:UC1',
        pageUrl: 'https://videos.example.test/persisted',
        publishedAt: '2026-06-01T10:00:00.000Z',
      });
      const fixture: Fixture = {
        provider,
        algorithm,
        providerAccountKey,
        providerId: provider.identity.id,
        providerRef: provider.reference(),
        user,
        client: clientFor(algorithm.url(), 'identity', user),
        cleanup: async () => {},
      };
      const input = makeJob(fixture, { creators: ['yt:UC1'], count: 1, enabled: false });
      await fixture.client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      await algorithm.stop();
      algorithm = null;

      const file = join(dir, 'auto-upload.json');
      assert.ok(existsSync(file), 'the job store is written to the node data directory');
      const stored = JSON.parse(readFileSync(file, 'utf8')) as {
        jobs: Record<string, Omit<AutoUploadJob, 'running'> & { delegation: AutoUploadDelegation }>;
      };
      const saved = stored.jobs[input.id];
      assert.ok(saved, 'the job is persisted');
      assert.equal(saved.delegation.sig, input.delegation.sig, 'the private signed delegation is persisted');
      assert.equal(saved.enabled, false);
      assert.equal(saved.nextRunAt, undefined);

      // Simulate a due, interrupted job: make it enabled with nextRunAt in the past.
      saved.enabled = true;
      saved.nextRunAt = new Date(Date.now() - 60_000).toISOString();
      writeFileSync(file, JSON.stringify(stored, null, 2));

      algorithm = await startAlgorithm({}, dir);
      const client = clientFor(algorithm.url(), 'identity', user);
      const finished = await waitFor(async () => {
        const list = await client.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
        const job = list.jobs.find((entry) => entry.id === input.id);
        return job?.lastRunAt ? job : undefined;
      }, 10_000);
      assert.equal(finished.lastSubmitted, 1);
      assert.equal(finished.lastError, undefined);
      assert.equal(finished.enabled, true);
      assert.equal(finished.user, user.id);
      assert.equal('delegation' in finished, false, 'the safe API view still hides the delegation');
      const queue = await admin<ProviderDownloadQueueView>(provider.url(), '/v1/admin/content/queue');
      const items = queue.items.filter((item) => item.initiator.via === 'auto-upload');
      assert.deepEqual(
        items.map((item) => item.url),
        ['https://videos.example.test/persisted']
      );
    } finally {
      if (algorithm) await algorithm.stop();
      await provider.stop();
      cleanup();
    }
  });
});
