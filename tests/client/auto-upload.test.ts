import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { clientRoutePaths } from '../../src/client/api.js';
import { AUTO_UPLOAD_DELEGATION_LIFETIME_MS, signedAutoUploadJob } from '../../src/client/autoUpload.js';
import { generateIdentity } from '../../src/shared/crypto.js';
import { verifyAutoUploadDelegation } from '../../src/shared/delegation.js';
import type { AutoUploadJob } from '../../src/shared/protocol.js';
import { startAlgorithm, startClient, startProvider, tempDir } from '../helpers.js';

describe('the client auto-upload bridge', () => {
  it('registers the provider queue and auto-upload routes', () => {
    const routes = clientRoutePaths();
    const expected: [string, string][] = [
      ['POST', '/api/nodes/:id/content-queue'],
      ['POST', '/api/auto-upload/validate'],
      ['GET', '/api/auto-upload/jobs'],
      ['POST', '/api/auto-upload/jobs'],
      ['PATCH', '/api/auto-upload/jobs/:id'],
      ['DELETE', '/api/auto-upload/jobs/:id'],
      ['POST', '/api/auto-upload/jobs/:id/run'],
    ];
    for (const [method, path] of expected) {
      assert.ok(
        routes.some((route) => route.method === method && route.path === path),
        `${method} ${path} is registered on the client`
      );
    }
  });

  it('signs a delegation for the provider account, with the algorithm account as the charged user', () => {
    const identity = generateIdentity();
    const now = 1_700_000_000_000;
    const job = signedAutoUploadJob(
      {
        id: 'job-test',
        providerId: 'pv1provider',
        providerRef: 'vs:provider:pv1provider@http://127.0.0.1:9',
        providerAccount: identity.id,
        algorithmId: 'al1algorithm',
        algorithmAccount: 'algorithm-account',
        creators: ['creator-one'],
        platforms: ['youtube'],
        intervalHours: 2,
        count: 5,
        skipNativeCid: false,
        transformer: 'function transform(input) { return input.url; }',
        authorized: true,
        enabled: true,
      },
      identity,
      now
    );
    assert.equal(job.id, 'job-test');
    assert.equal(job.providerRef, 'vs:provider:pv1provider@http://127.0.0.1:9');
    assert.equal(job.authorized, true);
    assert.deepEqual(job.creators, ['creator-one']);
    assert.deepEqual(job.delegation, {
      v: 1,
      purpose: 'auto-upload',
      provider: 'pv1provider',
      account: identity.id,
      algorithm: 'al1algorithm',
      user: 'algorithm-account',
      jobId: 'job-test',
      issuedAt: now,
      expiresAt: now + AUTO_UPLOAD_DELEGATION_LIFETIME_MS,
      sig: job.delegation.sig,
    });
    assert.equal(verifyAutoUploadDelegation(job.delegation, { provider: 'pv1provider', algorithm: 'al1algorithm' }, now), null);
    assert.match(
      verifyAutoUploadDelegation(job.delegation, { provider: 'pv1provider', algorithm: 'al1algorithm' }, job.delegation.expiresAt) ?? '',
      /expired/
    );
    assert.match(verifyAutoUploadDelegation(job.delegation, { provider: 'another-provider' }, now) ?? '', /another provider/);
    const tampered = { ...job.delegation, user: 'someone-else' };
    assert.match(verifyAutoUploadDelegation(tampered, { provider: 'pv1provider', algorithm: 'al1algorithm' }, now) ?? '', /signature/);
  });

  it('generates a job id when none is given and leaves optional job fields out', () => {
    const identity = generateIdentity();
    const job = signedAutoUploadJob(
      {
        providerId: 'pv1provider',
        providerRef: 'vs:provider:pv1provider@http://127.0.0.1:9',
        providerAccount: identity.id,
        algorithmId: 'al1algorithm',
        algorithmAccount: 'algorithm-account',
        creators: ['creator-one'],
        authorized: true,
      },
      identity,
      1_700_000_000_000
    );
    assert.match(job.id, /^job-/);
    assert.equal(job.delegation.jobId, job.id);
    assert.equal('platforms' in job, false);
    assert.equal('intervalHours' in job, false);
    assert.equal('transformer' in job, false);
    assert.equal('enabled' in job, false);
  });
});

describe('the client provider content-queue bridge', async () => {
  const { dir, cleanup } = tempDir();
  const provider = await startProvider({ pricing: { perMiB: 0 } });
  const { client, api } = await startClient(dir);
  after(async () => {
    await client.stop();
    await provider.stop();
    cleanup();
  });

  it('adds a provider node and forwards manual URLs with the client account', async () => {
    const added = await api<{ added: { id: string }[] }>('/api/nodes', { body: { text: provider.reference() } });
    assert.equal(added.added.length, 1);
    const providerId = added.added[0].id;
    // Unusable URLs are per-URL `skipped` entries from the provider, not a proxy error.
    const queued = await api<{ added: string[]; skipped: { url: string; reason: string }[]; total: number; running: boolean }>(
      `/api/nodes/${providerId}/content-queue`,
      { body: { urls: ['not a url', ''] } }
    );
    assert.deepEqual(queued.added, []);
    assert.deepEqual(
      queued.skipped.map((entry) => entry.url),
      ['not a url', ''],
      'the provider saw both URLs in order and reported them'
    );
    assert.match(queued.skipped[0].reason, /valid http\(s\) URL/);
    assert.equal(queued.skipped[1].reason, 'empty URL');
    assert.equal(queued.total, 0);
    assert.equal(queued.running, false);

    await assert.rejects(
      () => api(`/api/nodes/${providerId}/content-queue`, { body: {} }),
      /urls must be a list of http\(s\) URLs/
    );
    await assert.rejects(
      () => api('/api/nodes/missing/content-queue', { body: { urls: ['https://example.org/x'] } }),
      /Unknown node/
    );
  });
});

describe('the client auto-upload bridge end to end', async () => {
  const { dir, cleanup } = tempDir();
  const algorithm = await startAlgorithm();
  const provider = await startProvider();
  const { client, api } = await startClient(dir);
  after(async () => {
    await client.stop();
    await provider.stop();
    await algorithm.stop();
    cleanup();
  });

  it('validates, signs and forwards job CRUD and run-now to the algorithm node', async () => {
    const added = await api<{ added: { id: string }[]; errors: unknown[] }>('/api/nodes', {
      body: { text: `${algorithm.reference()}\n${provider.reference()}` },
    });
    assert.deepEqual(added.errors, []);
    const algorithmId = algorithm.identity.id;
    const providerId = provider.identity.id;
    const algorithmEntry = client.nodes.get(algorithmId)!;
    const providerEntry = client.nodes.get(providerId)!;
    const algorithmAccount = (await client.nodes.client(algorithmEntry).accountId())!;
    const providerAccount = (await client.nodes.client(providerEntry).accountId())!;

    const validated = await api<{ ok: boolean; output?: string; error?: string }>('/api/auto-upload/validate', {
      body: {
        algorithmNodeId: algorithmId,
        code: 'function transform(input) { return input.url + "?downloaded=1"; }',
        input: { url: 'https://example.org/v' },
      },
    });
    assert.equal(validated.ok, true);
    assert.equal(validated.output, 'https://example.org/v?downloaded=1');

    const invalid = await api<{ ok: boolean; error?: string }>('/api/auto-upload/validate', {
      body: { algorithmNodeId: algorithmId, code: 'function transform(input) {' },
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.error, 'a transformer that does not compile is a 200 {ok:false,error}');

    const before = await api<{ jobs: AutoUploadJob[] }>(`/api/auto-upload/jobs?algorithmNodeId=${encodeURIComponent(algorithmId)}`);
    assert.deepEqual(before.jobs, []);

    const created = await api<{ job: AutoUploadJob; charged: number }>('/api/auto-upload/jobs', {
      body: {
        algorithmNodeId: algorithmId,
        providerNodeId: providerId,
        creators: ['creator-one'],
        platforms: ['youtube'],
        intervalHours: 24,
        count: 2,
        skipNativeCid: false,
        transformer: 'function transform(input) { return input.url; }',
        authorized: true,
        enabled: false,
      },
    });
    assert.equal(created.charged, 10, 'the job fee is charged once on creation');
    const job = created.job;
    assert.match(job.id, /^job-/);
    assert.equal(job.providerId, providerId);
    assert.equal(job.providerRef, provider.reference());
    assert.equal(job.providerAccount, providerAccount);
    assert.equal(job.algorithm, algorithmId);
    assert.equal(job.user, algorithmAccount, 'the delegation names the authenticated algorithm account');
    assert.deepEqual(job.creators, ['creator-one']);
    assert.deepEqual(job.platforms, ['youtube']);
    assert.equal(job.intervalHours, 24);
    assert.equal(job.count, 2);
    assert.equal(job.skipNativeCid, false);
    assert.equal(job.enabled, false);
    assert.equal(job.authorized, true);
    assert.equal('delegation' in job, false, 'the signed delegation stays private');

    const listed = await api<{ jobs: AutoUploadJob[] }>(`/api/auto-upload/jobs?algorithmNodeId=${encodeURIComponent(algorithmId)}`);
    assert.deepEqual(
      listed.jobs.map((entry) => entry.id),
      [job.id]
    );

    // The bridge forwards only allowed patch fields; fixed identity/provider fields are ignored.
    const patched = await api<{ job: AutoUploadJob }>(`/api/auto-upload/jobs/${encodeURIComponent(job.id)}`, {
      method: 'PATCH',
      body: {
        algorithmNodeId: algorithmId,
        count: 3,
        transformer: 'function transform(input) { return input.url + "?patched=1"; }',
        providerRef: 'vs:provider:another@http://127.0.0.1:9',
        algorithm: 'another-algorithm',
      },
    });
    assert.equal(patched.job.count, 3);
    assert.equal(patched.job.transformer, 'function transform(input) { return input.url + "?patched=1"; }');
    assert.equal(patched.job.providerRef, provider.reference());
    assert.equal(patched.job.algorithm, algorithmId);

    // Run-now with no subscriber content still completes and returns the updated job.
    const ran = await api<{ job: AutoUploadJob }>(`/api/auto-upload/jobs/${encodeURIComponent(job.id)}/run`, {
      method: 'POST',
      body: { algorithmNodeId: algorithmId },
    });
    assert.equal(ran.job.id, job.id);
    assert.equal(ran.job.runs, 1);

    const removed = await api<{ ok: boolean }>(`/api/auto-upload/jobs/${encodeURIComponent(job.id)}?algorithmNodeId=${encodeURIComponent(algorithmId)}`, {
      method: 'DELETE',
    });
    assert.deepEqual(removed, { ok: true });
    const afterDelete = await api<{ jobs: AutoUploadJob[] }>(`/api/auto-upload/jobs?algorithmNodeId=${encodeURIComponent(algorithmId)}`);
    assert.deepEqual(afterDelete.jobs, []);
  });

  it('refuses to sign for a provider node on an anonymous account', async () => {
    const algorithmId = algorithm.identity.id;
    const providerId = provider.identity.id;
    await api(`/api/nodes/${providerId}`, { method: 'PATCH', body: { auth: 'anonymous' } });
    await assert.rejects(
      () =>
        api('/api/auto-upload/jobs', {
          body: {
            algorithmNodeId: algorithmId,
            providerNodeId: providerId,
            creators: ['creator-one'],
            authorized: true,
            enabled: false,
          },
        }),
      /key-based account on the provider node/
    );
  });

  it('learns an anonymous algorithm account id before signing the delegation', async () => {
    const algorithmId = algorithm.identity.id;
    const providerId = provider.identity.id;
    await api(`/api/nodes/${providerId}`, { method: 'PATCH', body: { auth: 'pseudonym' } });
    await api(`/api/nodes/${algorithmId}`, { method: 'PATCH', body: { auth: 'anonymous' } });
    const created = await api<{ job: AutoUploadJob; charged: number }>('/api/auto-upload/jobs', {
      body: {
        algorithmNodeId: algorithmId,
        providerNodeId: providerId,
        creators: ['creator-one'],
        authorized: true,
        enabled: false,
      },
    });
    const anonymous = await api<{ account: { id: string } }>(`/api/nodes/${algorithmId}/account`);
    assert.ok(anonymous.account.id);
    assert.equal(created.job.user, anonymous.account.id, 'delegation.user is the anonymous algorithm account id');
    assert.equal(created.job.account, anonymous.account.id);
    await api(`/api/auto-upload/jobs/${encodeURIComponent(created.job.id)}?algorithmNodeId=${encodeURIComponent(algorithmId)}`, {
      method: 'DELETE',
    });
  });
});
