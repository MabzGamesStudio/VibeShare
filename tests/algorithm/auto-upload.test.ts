// Auto-upload job CRUD, ownership, transformer validation, fees and config validation.
// These tests never start a provider node: jobs are disabled (or rejected) so nothing
// is submitted, and the delegation is signed locally with a provider account key.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateIdentity, randomId, signData } from '../../src/shared/crypto.js';
import { autoUploadDelegationPayload } from '../../src/shared/delegation.js';
import { formatNodeRef } from '../../src/shared/noderef.js';
import { RemoteError } from '../../src/shared/remote.js';
import type {
  AutoUploadCreateResponse,
  AutoUploadDelegation,
  AutoUploadDelegationUnsigned,
  AutoUploadDeleteResponse,
  AutoUploadJob,
  AutoUploadJobInput,
  AutoUploadJobPatch,
  AutoUploadJobResponse,
  AutoUploadJobsResponse,
  AutoUploadTransformResult,
} from '../../src/shared/protocol.js';
import { ADMIN, admin, clientFor, nodeFetch, startAlgorithm } from '../helpers.js';

const PROVIDER_URL = 'http://127.0.0.1:1';

interface JobFixture {
  algorithmId: string;
  userId: string;
  providerId: string;
  providerRef: string;
  providerAccountKey: ReturnType<typeof generateIdentity>;
}

function makeJob(
  fixture: JobFixture,
  overrides: Partial<AutoUploadJobInput> = {},
  delegationOverrides: Partial<AutoUploadDelegationUnsigned> = {},
  signer = fixture.providerAccountKey
): AutoUploadJobInput {
  const id = overrides.id ?? randomId('job-', 8);
  const unsigned: AutoUploadDelegationUnsigned = {
    v: 1,
    purpose: 'auto-upload',
    provider: fixture.providerId,
    account: fixture.providerAccountKey.id,
    algorithm: fixture.algorithmId,
    user: fixture.userId,
    jobId: id,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60 * 60 * 1000,
    ...delegationOverrides,
  };
  const delegation: AutoUploadDelegation = { ...unsigned, sig: signData(signer, autoUploadDelegationPayload(unsigned)) };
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

async function expectRejected(promise: Promise<unknown>, status: number, pattern?: RegExp): Promise<RemoteError> {
  let captured: RemoteError | undefined;
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof RemoteError, `expected a RemoteError, got ${String(error)}`);
    captured = error;
    return true;
  });
  assert.ok(captured);
  assert.equal(captured.status, status, captured.message);
  if (pattern) assert.match(captured.message, pattern);
  return captured;
}

async function withAlgorithm(
  overrides: Parameters<typeof startAlgorithm>[0],
  run: (node: Awaited<ReturnType<typeof startAlgorithm>>) => Promise<void>
): Promise<void> {
  const node = await startAlgorithm(overrides);
  try {
    await run(node);
  } finally {
    await node.stop();
  }
}

describe('auto-upload jobs: create, charge and safe views', () => {
  it('creates a job, charges the default fee once, and hides the private delegation', async () => {
    await withAlgorithm({}, async (node) => {
      const providerNode = generateIdentity();
      const providerAccountKey = generateIdentity();
      const providerRef = formatNodeRef({ type: 'provider', id: providerNode.id, url: PROVIDER_URL });
      const user = generateIdentity();
      const client = clientFor(node.url(), 'identity', user);
      const fixture: JobFixture = {
        algorithmId: node.identity.id,
        userId: user.id,
        providerId: providerNode.id,
        providerRef,
        providerAccountKey,
      };

      assert.equal((node.info().pricing as { autoUpload?: number }).autoUpload, 10, 'algorithmDefaults sets pricing.autoUpload to 10');
      const input = makeJob(fixture);
      const answer = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      assert.equal(answer.charged, 10);
      assert.equal(answer.job.id, input.id);
      assert.equal(answer.job.account, user.id);
      assert.equal(answer.job.algorithm, node.identity.id);
      assert.equal(answer.job.providerId, providerNode.id);
      assert.equal(answer.job.providerRef, providerRef);
      assert.equal(answer.job.providerAccount, providerAccountKey.id);
      assert.equal(answer.job.user, user.id);
      assert.deepEqual(answer.job.creators, ['yt:UC1']);
      assert.deepEqual(answer.job.platforms, []);
      assert.equal(answer.job.intervalHours, 1);
      assert.equal(answer.job.count, 10);
      assert.equal(answer.job.skipNativeCid, true);
      assert.equal(answer.job.authorized, true);
      assert.equal(answer.job.enabled, false);
      assert.equal(answer.job.nextRunAt, undefined);
      assert.equal(answer.job.running, undefined);
      assert.equal('delegation' in answer.job, false, 'the signed delegation is private');
      assert.equal(node.ledger.get(user.id)?.balance, 90, 'the account was created with 100 credits and charged 10');

      const list = await client.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
      assert.equal(list.jobs.length, 1);
      assert.equal(list.jobs[0]?.id, input.id);
      assert.equal('delegation' in (list.jobs[0] as object), false);

      const other = clientFor(node.url(), 'identity', generateIdentity());
      const empty = await other.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
      assert.deepEqual(empty.jobs, [], 'jobs are scoped to the authenticated account');
    });
  });

  it('uses a configured fee, accepts admin config validation, and rejects bad prices', async () => {
    await withAlgorithm({}, async (node) => {
      const providerNode = generateIdentity();
      const providerAccountKey = generateIdentity();
      const providerRef = formatNodeRef({ type: 'provider', id: providerNode.id, url: PROVIDER_URL });
      const user = generateIdentity();
      const client = clientFor(node.url(), 'identity', user);
      const fixture: JobFixture = {
        algorithmId: node.identity.id,
        userId: user.id,
        providerId: providerNode.id,
        providerRef,
        providerAccountKey,
      };
      assert.equal((node.info().pricing as { autoUpload?: number }).autoUpload, 10);

      // The operator's config API validates and persists pricing.autoUpload.
      const raised = await admin<{ pricing: { autoUpload?: number } }>(node.url(), '/v1/admin/config', {
        method: 'PUT',
        body: { pricing: { autoUpload: 25 } },
      });
      assert.equal(raised.pricing.autoUpload, 25);
      assert.equal((node.info().pricing as { autoUpload?: number }).autoUpload, 25);
      const first = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture) });
      assert.equal(first.charged, 25);
      assert.equal(node.ledger.get(user.id)?.balance, 75);

      const lowered = await admin<{ pricing: { autoUpload?: number } }>(node.url(), '/v1/admin/config', {
        method: 'PUT',
        body: { pricing: { autoUpload: 7 } },
      });
      assert.equal(lowered.pricing.autoUpload, 7);
      assert.equal((node.info().pricing as { autoUpload?: number }).autoUpload, 7);
      const second = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture) });
      assert.equal(second.charged, 7);
      assert.equal(node.ledger.get(user.id)?.balance, 68);

      const response = await fetch(node.url() + '/v1/admin/config', {
        method: 'PUT',
        headers: { 'x-admin-token': ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ pricing: { autoUpload: -1 } }),
      });
      assert.equal(response.status, 400);
      const text = await response.text();
      assert.match(text, /pricing\.autoUpload/);
      assert.equal((node.info().pricing as { autoUpload?: number }).autoUpload, 7, 'a rejected update does not change the price');

      // Zero is a valid price and makes job creation free.
      await admin(node.url(), '/v1/admin/config', { method: 'PUT', body: { pricing: { autoUpload: 0 } } });
      const free = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture) });
      assert.equal(free.charged, 0);
      assert.equal(node.ledger.get(user.id)?.balance, 68);
    });
  });

  it('rejects a create the account cannot afford and stores nothing', async () => {
    await withAlgorithm({ signup: { grant: 5 } }, async (node) => {
      const providerNode = generateIdentity();
      const providerAccountKey = generateIdentity();
      const providerRef = formatNodeRef({ type: 'provider', id: providerNode.id, url: PROVIDER_URL });
      const user = generateIdentity();
      const client = clientFor(node.url(), 'identity', user);
      const fixture: JobFixture = {
        algorithmId: node.identity.id,
        userId: user.id,
        providerId: providerNode.id,
        providerRef,
        providerAccountKey,
      };
      await expectRejected(client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture) }), 402, /costs 10/i);
      assert.equal(node.ledger.get(user.id)?.balance, 5);
      const list = await client.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
      assert.deepEqual(list.jobs, []);
    });
  });

  it('validates transformer syntax/tests through the authenticated endpoint without charging', async () => {
    await withAlgorithm({}, async (node) => {
      const user = generateIdentity();
      const client = clientFor(node.url(), 'identity', user);
      const syntax = await client.json<AutoUploadTransformResult>('/v1/auto-upload/validate', {
        method: 'POST',
        body: { code: 'function transform(input) { return input.url; }' },
      });
      assert.deepEqual(syntax, { ok: true });
      assert.equal(node.ledger.get(user.id)?.balance, 100, 'validation is free');

      const tested = await client.json<AutoUploadTransformResult>('/v1/auto-upload/validate', {
        method: 'POST',
        body: {
          code: `function transform(input) { return input.url.replace('/watch/', '/download/'); }`,
          input: { url: 'https://videos.example.test/watch/abc', platform: 'youtube' },
        },
      });
      assert.equal(tested.ok, true);
      assert.equal(tested.output, 'https://videos.example.test/download/abc');
      assert.equal(node.ledger.get(user.id)?.balance, 100);

      const broken = await client.json<AutoUploadTransformResult>('/v1/auto-upload/validate', {
        method: 'POST',
        body: { code: 'function transform(input) { return process.env.HOME; }', input: { url: 'https://videos.example.test/watch/abc' } },
      });
      assert.equal(broken.ok, false);
      assert.match(broken.error ?? '', /process is not defined/);

      const sync = await client.json<AutoUploadTransformResult>('/v1/auto-upload/validate', {
        method: 'POST',
        body: { code: 'function transform(input) { return "ftp://downloads.example.test/a"; }', input: { url: 'https://videos.example.test/a' } },
      });
      assert.equal(sync.ok, false);
      assert.match(sync.error ?? '', /http\(s\) URL/);
      assert.equal(node.ledger.get(user.id)?.balance, 100);
    });
  });
});

describe('auto-upload jobs: validation, scoping and patches', () => {
  it('requires authentication on every auto-upload endpoint', async () => {
    await withAlgorithm({}, async (node) => {
      const jobs = await nodeFetch(node.url(), '/v1/auto-upload/jobs');
      assert.equal(jobs.status, 401);
      const validate = await nodeFetch(node.url(), '/v1/auto-upload/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: '' }),
      });
      assert.equal(validate.status, 401);
      const create = await nodeFetch(node.url(), '/v1/auto-upload/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(create.status, 401);
      const run = await nodeFetch(node.url(), '/v1/auto-upload/jobs/job-1/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(run.status, 401);
    });
  });

  it('rejects malformed inputs and bad delegations without charging or storing a job', async () => {
    await withAlgorithm({}, async (node) => {
      const providerNode = generateIdentity();
      const providerAccountKey = generateIdentity();
      const providerRef = formatNodeRef({ type: 'provider', id: providerNode.id, url: PROVIDER_URL });
      const user = generateIdentity();
      const client = clientFor(node.url(), 'identity', user);
      const fixture: JobFixture = {
        algorithmId: node.identity.id,
        userId: user.id,
        providerId: providerNode.id,
        providerRef,
        providerAccountKey,
      };
      await client.json('/v1/account');
      const before = node.ledger.get(user.id)?.balance;
      assert.equal(before, 100);

      // Basic input checks.
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { authorized: false }) }),
        400,
        /authorized/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { creators: [] }) }),
        400,
        /subscription/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { intervalHours: 0 }) }),
        400,
        /intervalHours/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { count: 101 }) }),
        400,
        /count/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { platforms: ['not-a-platform'] }) }),
        400,
        /platform/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { transformer: 'function transform(input) {' }) }),
        400,
        /transformer/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, { id: 'bad id' }) }),
        400,
        /id must be/i
      );
      const bareUrl = makeJob(fixture, { providerRef: PROVIDER_URL });
      await expectRejected(client.json('/v1/auto-upload/jobs', { method: 'POST', body: bareUrl }), 400, /providerRef/i);
      const noDelegation = { ...makeJob(fixture) } as Partial<AutoUploadJobInput>;
      delete noDelegation.delegation;
      await expectRejected(client.json('/v1/auto-upload/jobs', { method: 'POST', body: noDelegation }), 400, /delegation/i);

      // Delegation binding checks.
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, {}, { algorithm: generateIdentity().id }) }),
        403,
        /algorithm/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, {}, { jobId: 'job-other' }) }),
        403,
        /job/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, {}, { user: generateIdentity().id }) }),
        403,
        /account/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, {}, { provider: generateIdentity().id }) }),
        403,
        /provider/i
      );
      await expectRejected(
        client.json('/v1/auto-upload/jobs', { method: 'POST', body: makeJob(fixture, {}, {}, generateIdentity()) }),
        403,
        /signature/i
      );
      const expired = makeJob(fixture, {}, { issuedAt: Date.now() - 2 * 60 * 60 * 1000, expiresAt: Date.now() - 1000 });
      await expectRejected(client.json('/v1/auto-upload/jobs', { method: 'POST', body: expired }), 403, /expired/i);

      assert.equal(node.ledger.get(user.id)?.balance, 100, 'no rejected create charged the account');
      const list = await client.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
      assert.deepEqual(list.jobs, []);
    });
  });

  it('patches allowed fields, rejects forbidden/invalid changes, and scopes other accounts', async () => {
    await withAlgorithm({}, async (node) => {
      const providerNode = generateIdentity();
      const providerAccountKey = generateIdentity();
      const providerRef = formatNodeRef({ type: 'provider', id: providerNode.id, url: PROVIDER_URL });
      const user = generateIdentity();
      const client = clientFor(node.url(), 'identity', user);
      const fixture: JobFixture = {
        algorithmId: node.identity.id,
        userId: user.id,
        providerId: providerNode.id,
        providerRef,
        providerAccountKey,
      };
      const input = makeJob(fixture);
      const created = await client.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: input });
      assert.equal(node.ledger.get(user.id)?.balance, 90);

      const transformer = `function transform(input) { return input.url + '?direct=1'; }`;
      const patch: AutoUploadJobPatch = {
        creators: ['yt:UC1', 'tp1topic'],
        platforms: ['youtube', 'vimeo'],
        intervalHours: 6,
        count: 3,
        skipNativeCid: false,
        transformer,
        authorized: true,
      };
      const updated = await client.json<AutoUploadJobResponse>(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: patch });
      assert.equal(updated.job.id, input.id);
      assert.deepEqual(updated.job.creators, ['yt:UC1', 'tp1topic']);
      assert.deepEqual(updated.job.platforms, ['youtube', 'vimeo']);
      assert.equal(updated.job.intervalHours, 6);
      assert.equal(updated.job.count, 3);
      assert.equal(updated.job.skipNativeCid, false);
      assert.equal(updated.job.transformer, transformer);
      assert.equal(updated.job.providerRef, providerRef, 'the provider reference was not changed');
      assert.equal(updated.job.enabled, false);
      assert.equal('delegation' in updated.job, false);
      assert.equal(node.ledger.get(user.id)?.balance, 90, 'PATCH is free');

      // Clearing a transformer is allowed; invalid code is not.
      const cleared = await client.json<AutoUploadJobResponse>(`/v1/auto-upload/jobs/${input.id}`, {
        method: 'PATCH',
        body: { transformer: '' },
      });
      assert.equal(cleared.job.transformer, undefined);
      await expectRejected(
        client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { transformer: 'function transform(input) {' } }),
        400,
        /transformer/i
      );

      for (const forbidden of [
        { providerRef: providerRef },
        { providerId: providerNode.id },
        { providerAccount: providerAccountKey.id },
        { account: user.id },
        { user: user.id },
        { algorithm: node.identity.id },
        { delegation: input.delegation },
        { unknownField: true },
      ]) {
        await expectRejected(
          client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: forbidden }),
          400,
          /cannot be changed/i
        );
      }
      await expectRejected(client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { intervalHours: 0 } }), 400, /intervalHours/i);
      await expectRejected(client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { count: 0 } }), 400, /count/i);
      await expectRejected(client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { creators: [] } }), 400, /subscription/i);
      await expectRejected(client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { authorized: false } }), 400, /authorized/i);

      // A duplicate id is rejected before charging.
      const duplicate = makeJob(fixture, { id: input.id, creators: ['yt:UC2'] });
      await expectRejected(client.json('/v1/auto-upload/jobs', { method: 'POST', body: duplicate }), 409, /already exists/i);
      assert.equal(node.ledger.get(user.id)?.balance, 90);

      // Another account sees none of these jobs and cannot address them by id.
      const other = generateIdentity();
      const otherClient = clientFor(node.url(), 'identity', other);
      const otherList = await otherClient.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
      assert.deepEqual(otherList.jobs, []);
      await expectRejected(otherClient.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { count: 2 } }), 404);
      await expectRejected(otherClient.json(`/v1/auto-upload/jobs/${input.id}/run`, { method: 'POST', body: {} }), 404);
      await expectRejected(otherClient.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'DELETE' }), 404);

      const removed = await client.json<AutoUploadDeleteResponse>(`/v1/auto-upload/jobs/${input.id}`, { method: 'DELETE' });
      assert.deepEqual(removed, { ok: true });
      const after = await client.json<AutoUploadJobsResponse>('/v1/auto-upload/jobs');
      assert.deepEqual(after.jobs, []);
      await expectRejected(client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'PATCH', body: { count: 2 } }), 404);
      await expectRejected(client.json(`/v1/auto-upload/jobs/${input.id}`, { method: 'DELETE' }), 404);
    });
  });
});
