// Persistent publish jobs: retry payloads survive a restart, automatic and manual retries
// preserve the uploaded file until success, and the public /api/jobs views never leak them.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ClientState, Job, ProfileSummary } from '../../src/shared/clientapi.js';
import { randomBytesOf, startAlgorithm, startClient, startProvider, tempDir, waitFor } from '../helpers.js';

/** A pass-through HTTP proxy in front of the provider, able to fail, hold or count uploads. */
class UploadProxy {
  url = '';
  uploadsSeen = 0;
  /** Fail this many upcoming POST /v1/uploads requests, then pass through. */
  failUploads = 0;
  private server: Server | null = null;
  private hold: { promise: Promise<void>; release: () => void } | null = null;

  constructor(private readonly target: string) {}

  async start(): Promise<void> {
    const upstream = new URL(this.target);
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        void (async () => {
          const isUpload = req.method === 'POST' && (req.url ?? '').split('?')[0] === '/v1/uploads';
          if (isUpload) {
            this.uploadsSeen++;
            if (this.hold) await this.hold.promise;
            if (this.failUploads > 0) {
              this.failUploads--;
              res.writeHead(503, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: { code: 'unavailable', message: 'The proxy refused the upload' } }));
              return;
            }
          }
          const forward = httpRequest(
            {
              hostname: upstream.hostname,
              port: upstream.port,
              path: req.url,
              method: req.method,
              headers: { ...req.headers, host: upstream.host },
            },
            (answer) => {
              res.writeHead(answer.statusCode ?? 502, answer.headers);
              answer.pipe(res);
            }
          );
          forward.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
          forward.end(Buffer.concat(chunks));
        })();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Holds the next upload in the proxy until the returned release function is called. */
  holdUploads(): () => void {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = () => {
        this.hold = null;
        resolve();
      };
    });
    this.hold = { promise, release };
    return release;
  }

  async stop(): Promise<void> {
    this.hold?.release();
    this.server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

interface Harness {
  root: { dir: string; cleanup: () => void };
  dir: string;
  provider: Awaited<ReturnType<typeof startProvider>>;
  proxy: UploadProxy;
  client: Awaited<ReturnType<typeof startClient>>['client'];
  api: Awaited<ReturnType<typeof startClient>>['api'];
  providerId: string;
  close: () => Promise<void>;
}

async function setup(): Promise<Harness> {
  const root = tempDir();
  const provider = await startProvider({ review: { enabled: false } }, join(root.dir, 'provider'));
  const proxy = new UploadProxy(provider.url());
  await proxy.start();
  const dir = join(root.dir, 'client');
  const started = await startClient(dir);
  // The client reaches the same provider through the proxy; its signed id still pins it.
  await started.api('/api/nodes', { body: { text: `vs:provider:${provider.identity.id}@${proxy.url}` } });
  return {
    root,
    dir,
    provider,
    proxy,
    client: started.client,
    api: started.api,
    providerId: provider.identity.id,
    close: async () => {
      await started.client.stop().catch(() => undefined);
      await proxy.stop();
      await provider.stop();
      root.cleanup();
    },
  };
}

function publishBody(fileId: string, providerId: string, title: string) {
  return {
    fileId,
    name: 'clip.bin',
    mime: 'application/octet-stream',
    title,
    providers: [providerId],
    algorithms: [],
    sign: false,
  };
}

async function upload(api: Harness['api']): Promise<string> {
  const bytes = randomBytesOf(1800, 3);
  const uploaded = await api<{ fileId: string }>('/api/upload', { method: 'POST', raw: bytes });
  return uploaded.fileId;
}

async function waitJob(api: Harness['api'], id: string, timeoutMs = 20_000): Promise<Job> {
  return waitFor(async () => {
    const current = await api<Job>(`/api/jobs/${id}`);
    return current.status !== 'running' ? current : false;
  }, timeoutMs);
}

describe('persistent publish jobs', async () => {
  it('retries a failed attempt automatically and removes the file only after success', async () => {
    const h = await setup();
    try {
      const fileId = await upload(h.api);
      h.proxy.failUploads = 1;
      const job = await h.api<Job>('/api/publish', { body: publishBody(fileId, h.providerId, 'Automatic retry') });
      assert.equal(job.status, 'running');
      assert.equal(job.retries, 1, 'a new job starts with one automatic retry');
      assert.equal(job.attempts, 1);
      assert.ok(job.updatedAt);
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), true, 'the upload is kept while the job runs');

      const done = await waitJob(h.api, job.id);
      assert.equal(done.status, 'done', done.error);
      assert.equal(done.attempts, 2, 'the first failure plus one automatic retry');
      assert.equal(done.retries, 1);
      assert.equal(done.error, undefined);
      assert.equal(done.progress, 1);
      assert.ok(done.result?.id);
      assert.ok(done.finishedAt);
      assert.ok(Date.parse(done.updatedAt) >= Date.parse(done.startedAt));
      assert.ok(done.steps.every((step) => step.status === 'done'), 'the failed attempt’s steps were reset');
      assert.ok(h.proxy.uploadsSeen >= 2);
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), false, 'the upload is removed after success');

      const view = (await h.api<Job>(`/api/jobs/${job.id}`)) as Job & Record<string, unknown>;
      assert.equal('payload' in view, false, 'the private payload is not part of the job view');
      assert.equal(JSON.stringify(view).includes(fileId), false, 'the stored file id is not exposed');
      const listed = await h.api<{ jobs: Job[] }>('/api/jobs');
      assert.deepEqual(listed.jobs.map((entry) => entry.id), [job.id]);
    } finally {
      await h.close();
    }
  });

  it('keeps a failed job’s payload, clamps retries, and retries manually', async () => {
    const h = await setup();
    try {
      const fileId = await upload(h.api);
      h.proxy.failUploads = 10;
      const job = await h.api<Job>('/api/publish', { body: publishBody(fileId, h.providerId, 'Manual retry') });
      const failed = await waitJob(h.api, job.id);
      assert.equal(failed.status, 'error');
      assert.equal(failed.attempts, 2);
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), true, 'a failed job leaves the upload for a retry');
      assert.match(failed.error ?? '', /No provider node accepted the upload/);

      const high = await h.api<Job>(`/api/jobs/${job.id}`, { method: 'PATCH', body: { retries: 99 } });
      assert.equal(high.retries, 10);
      assert.equal(high.status, 'error');
      const low = await h.api<Job>(`/api/jobs/${job.id}`, { method: 'PATCH', body: { retries: -5 } });
      assert.equal(low.retries, 0);
      await assert.rejects(
        h.api(`/api/jobs/${job.id}`, { method: 'PATCH', body: { retries: 'not a number' } }),
        /retries must be a number/
      );

      // With retries=0, a manual retry makes exactly one attempt even when it fails again.
      h.proxy.failUploads = 1;
      const retried = await h.api<Job>(`/api/jobs/${job.id}/retry`, { method: 'POST' });
      assert.equal(retried.status, 'running');
      assert.equal(retried.retries, 0);
      assert.equal(retried.attempts, 3, 'a manual retry increments attempts immediately');
      const failedAgain = await waitJob(h.api, job.id);
      assert.equal(failedAgain.status, 'error');
      assert.equal(failedAgain.attempts, 3, 'no automatic retry after retries=0');
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), true);

      h.proxy.failUploads = 0;
      const again = await h.api<Job>(`/api/jobs/${job.id}/retry`, { method: 'POST' });
      assert.equal(again.attempts, 4);
      const done = await waitJob(h.api, job.id);
      assert.equal(done.status, 'done', done.error);
      assert.equal(done.attempts, 4);
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), false);
    } finally {
      await h.close();
    }
  });

  it('rejects edits, retries and deletion while running, and deleting a failed job removes its file', async () => {
    const h = await setup();
    try {
      const fileId = await upload(h.api);
      const release = h.proxy.holdUploads();
      const job = await h.api<Job>('/api/publish', { body: publishBody(fileId, h.providerId, 'Running job') });
      try {
        await waitFor(() => (h.proxy.uploadsSeen >= 1 ? true : false), 5_000);
        await assert.rejects(h.api(`/api/jobs/${job.id}`, { method: 'PATCH', body: { retries: 3 } }), /running/);
        await assert.rejects(h.api(`/api/jobs/${job.id}/retry`, { method: 'POST' }), /running/);
        await assert.rejects(h.api(`/api/jobs/${job.id}`, { method: 'DELETE' }), /running/);
      } finally {
        release();
      }
      const done = await waitJob(h.api, job.id);
      assert.equal(done.status, 'done', done.error);

      const failedFile = await upload(h.api);
      h.proxy.failUploads = 10;
      const failedJob = await h.api<Job>('/api/publish', { body: publishBody(failedFile, h.providerId, 'Delete me') });
      const failed = await waitJob(h.api, failedJob.id);
      assert.equal(failed.status, 'error');
      assert.equal(existsSync(join(h.dir, 'uploads', failedFile)), true);

      const removed = await h.api<{ ok: boolean }>(`/api/jobs/${failedJob.id}`, { method: 'DELETE' });
      assert.deepEqual(removed, { ok: true });
      await assert.rejects(h.api<Job>(`/api/jobs/${failedJob.id}`), /No such job/);
      assert.equal(existsSync(join(h.dir, 'uploads', failedFile)), false, 'deleting the job forgets its upload too');
      const listed = await h.api<{ jobs: Job[] }>('/api/jobs');
      assert.equal(listed.jobs.some((entry) => entry.id === failedJob.id), false);
    } finally {
      await h.close();
    }
  });

  it('persists jobs across a restart and shows a job left running as interrupted and retryable', async () => {
    const h = await setup();
    let second: Awaited<ReturnType<typeof startClient>> | null = null;
    let third: Awaited<ReturnType<typeof startClient>> | null = null;
    try {
      const fileId = await upload(h.api);
      h.proxy.failUploads = 10;
      const job = await h.api<Job>('/api/publish', { body: publishBody(fileId, h.providerId, 'Across a restart') });
      const failed = await waitJob(h.api, job.id);
      assert.equal(failed.status, 'error');
      assert.equal(failed.attempts, 2);
      await h.client.stop();

      second = await startClient(h.dir);
      const persisted = await second.api<Job>(`/api/jobs/${job.id}`);
      assert.equal(persisted.status, 'error');
      assert.equal(persisted.attempts, 2);
      assert.equal(persisted.retries, 1);
      assert.ok(persisted.updatedAt && persisted.finishedAt);
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), true, 'the retry payload and file survived the restart');
      const listed = await second.api<{ jobs: Job[] }>('/api/jobs');
      assert.deepEqual(listed.jobs.map((entry) => entry.id), [job.id]);
      await second.client.stop();

      // An older saved job (no retry fields) that was running when the daemon stopped.
      const saved = JSON.parse(readFileSync(join(h.dir, 'client.json'), 'utf8')) as { jobs: Array<Record<string, unknown>> };
      const stored = saved.jobs.find((entry) => entry.id === job.id)!;
      stored.status = 'running';
      stored.progress = 0.25;
      delete stored.retries;
      delete stored.attempts;
      delete stored.updatedAt;
      delete stored.finishedAt;
      writeFileSync(join(h.dir, 'client.json'), JSON.stringify(saved));

      third = await startClient(h.dir);
      const interrupted = await third.api<Job>(`/api/jobs/${job.id}`);
      assert.equal(interrupted.status, 'error');
      assert.match(interrupted.error ?? '', /Interrupted when the client stopped/);
      assert.equal(interrupted.retries, 1, 'an old job gets the default retries');
      assert.equal(interrupted.attempts, 1, 'an old running job counts its one attempt');
      assert.ok(interrupted.updatedAt);
      assert.ok(interrupted.finishedAt);
      assert.equal('payload' in interrupted, false);

      h.proxy.failUploads = 0;
      const retried = await third.api<Job>(`/api/jobs/${job.id}/retry`, { method: 'POST' });
      assert.equal(retried.status, 'running');
      assert.equal(retried.attempts, 2);
      const done = await waitJob(third.api, job.id);
      assert.equal(done.status, 'done', done.error);
      assert.equal(done.attempts, 2);
      assert.equal(existsSync(join(h.dir, 'uploads', fileId)), false);
    } finally {
      await third?.client.stop().catch(() => undefined);
      await second?.client.stop().catch(() => undefined);
      await h.close();
    }
  });


  it('keeps external-link jobs with their payload across a restart', async () => {
    const root = tempDir();
    const algorithm = await startAlgorithm({}, join(root.dir, 'algorithm'));
    let started = await startClient(join(root.dir, 'client'));
    let again: Awaited<ReturnType<typeof startClient>> | null = null;
    try {
      await started.api('/api/nodes', { body: { text: algorithm.reference() } });
      const job = await started.api<Job>('/api/publish/external', {
        body: { url: 'https://example.org/a-video', title: 'External clip', algorithms: [algorithm.identity.id] },
      });
      assert.equal(job.kind, 'external');
      assert.equal(job.retries, 1);
      const done = await waitJob(started.api, job.id);
      assert.equal(done.status, 'done', done.error);
      assert.equal(done.attempts, 1);
      assert.ok(done.result?.id);
      const view = (await started.api<Job>(`/api/jobs/${job.id}`)) as Job & Record<string, unknown>;
      assert.equal('payload' in view, false);
      await started.client.stop();

      again = await startClient(join(root.dir, 'client'));
      const persisted = await again.api<Job>(`/api/jobs/${job.id}`);
      assert.equal(persisted.kind, 'external');
      assert.equal(persisted.status, 'done');
      assert.equal(persisted.attempts, 1);
      assert.equal('payload' in persisted, false);
      const listed = await again.api<{ jobs: Job[] }>('/api/jobs');
      assert.deepEqual(listed.jobs.map((entry) => entry.id), [job.id]);
    } finally {
      await again?.client.stop().catch(() => undefined);
      await started.client.stop().catch(() => undefined);
      await algorithm.stop();
      root.cleanup();
    }
  });


  it('seals job payloads in a hidden profile and restores the jobs after unlock', async () => {
    const root = tempDir();
    const provider = await startProvider({ review: { enabled: false } }, join(root.dir, 'provider'));
    let started = await startClient(join(root.dir, 'client'));
    let again: Awaited<ReturnType<typeof startClient>> | null = null;
    try {
      await started.api('/api/profiles', { body: { name: 'Secret', username: 'kim', password: 'pw123', hidden: true } });
      await started.api<ClientState>('/api/profiles/unlock', { body: { username: 'kim', password: 'pw123' } });
      await started.api('/api/nodes', { body: { text: provider.reference() } });
      const fileId = await upload(started.api);
      const job = await started.api<Job>('/api/publish', {
        body: { ...publishBody(fileId, provider.identity.id, 'Secret job title'), algorithms: [] },
      });
      const done = await waitJob(started.api, job.id);
      assert.equal(done.status, 'done', done.error);
      await started.client.stop();

      const saved = readFileSync(join(root.dir, 'client', 'client.json'), 'utf8');
      assert.ok(!saved.includes('Secret job title'), 'the hidden job title is encrypted at rest');
      assert.ok(!saved.includes(fileId), 'the private upload id is encrypted at rest');
      assert.ok(saved.includes('"hidden":true'));

      again = await startClient(join(root.dir, 'client'));
      const locked = await again.api<ClientState>('/api/state');
      assert.equal(locked.locked, true);
      await again.api<ClientState>('/api/profiles/unlock', { body: { username: 'kim', password: 'pw123' } });
      const persisted = await again.api<Job>(`/api/jobs/${job.id}`);
      assert.equal(persisted.status, 'done');
      assert.equal(persisted.title, 'Secret job title');
      assert.equal('payload' in persisted, false);
    } finally {
      await again?.client.stop().catch(() => undefined);
      await started.client.stop().catch(() => undefined);
      await provider.stop();
      root.cleanup();
    }
  });

  it('keeps jobs with their profile', async () => {
    const h = await setup();
    try {
      const fileId = await upload(h.api);
      h.proxy.failUploads = 0;
      const job = await h.api<Job>('/api/publish', { body: publishBody(fileId, h.providerId, 'Main profile job') });
      const done = await waitJob(h.api, job.id);
      assert.equal(done.status, 'done', done.error);

      await h.api('/api/profiles', { body: { name: 'Work' } });
      const listed = await h.api<{ profiles: ProfileSummary[] }>('/api/profiles');
      const work = listed.profiles.find((profile) => profile.name === 'Work')!;
      const main = listed.profiles.find((profile) => profile.active)!;
      await h.api<ClientState>(`/api/profiles/${work.id}/switch`, { method: 'POST', body: {} });
      const atWork = await h.api<{ jobs: Job[] }>('/api/jobs');
      assert.deepEqual(atWork.jobs, [], 'another profile does not see the job');

      await h.api<ClientState>(`/api/profiles/${main.id}/switch`, { method: 'POST', body: {} });
      const atMain = await h.api<{ jobs: Job[] }>('/api/jobs');
      assert.deepEqual(atMain.jobs.map((entry) => entry.id), [job.id], 'the job comes back with its profile');
    } finally {
      await h.close();
    }
  });
});
