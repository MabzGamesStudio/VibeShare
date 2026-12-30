import { randomId, signData } from '../shared/crypto.js';
import { buildManifest, contentIdOf, DEFAULT_CHUNK_SIZE, signManifest, validateManifest, type Manifest } from '../shared/content.js';
import {
  JOB_DEFAULT_RETRIES,
  JOB_HISTORY_LIMIT,
  JOB_MAX_RETRIES,
  type ExternalPublishRequest,
  type Job,
  type JobStep,
  type LibraryItem,
  type NodeEntry,
  type PublishPreview,
  type PublishRequest,
} from '../shared/clientapi.js';
import { badRequest, notFound } from '../shared/errors.js';
import { claimSigningPayload, type SubmissionRequest } from '../shared/protocol.js';
import { formatSource, sourceFromUrl, withSources, parseSource } from '../shared/sources.js';
import { FORMATS, RATINGS, type Format, type Rating } from '../shared/taxonomy.js';
import type { ClientStoreLike, JobPayload, StoredJob, UploadedFile, UploadStore } from './model.js';
import { errorText, type NodeManager } from './nodes.js';
import { rememberPublished } from './published.js';
import { NO_TRACES, type TraceLog } from './trace.js';

/** What a job left running when the client stopped is shown as when it is loaded again. */
export const INTERRUPTED_JOB_MESSAGE = 'Interrupted when the client stopped before the job finished; retry to run it again.';

/** Reads a file a chunk at a time. */
async function* readChunks(file: UploadedFile, chunkSize: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < file.size; offset += chunkSize) yield file.read(offset, Math.min(chunkSize, file.size - offset));
}

function isoOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function clampRetries(value: unknown, fallback = JOB_DEFAULT_RETRIES): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(JOB_MAX_RETRIES, Math.max(0, Math.trunc(number)));
}

function normalizeSteps(value: unknown): JobStep[] {
  if (!Array.isArray(value)) return [];
  const statuses: JobStep['status'][] = ['waiting', 'running', 'done', 'error', 'skipped'];
  const steps: JobStep[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const step = raw as { label?: unknown; status?: unknown; detail?: unknown };
    steps.push({
      label: typeof step.label === 'string' ? step.label : '',
      status: statuses.includes(step.status as JobStep['status']) ? (step.status as JobStep['status']) : 'waiting',
      ...(typeof step.detail === 'string' ? { detail: step.detail } : {}),
    });
  }
  return steps;
}

function normalizePayload(value: unknown): JobPayload | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const payload = value as { kind?: unknown; request?: unknown };
  if (!payload.request || typeof payload.request !== 'object' || Array.isArray(payload.request)) return undefined;
  if (payload.kind === 'publish') return { kind: 'publish', request: payload.request as PublishRequest };
  if (payload.kind === 'external') return { kind: 'external', request: payload.request as ExternalPublishRequest };
  return undefined;
}

/**
 * Normalizes one saved job (older clients had no retry fields, and a job that was running
 * when the client stopped is shown as an interrupted error that can be retried). Active
 * jobs of this process are returned untouched so their running promise keeps the same object.
 */
function normalizeStoredJob(raw: unknown, active: Set<string>, nowIso: string): StoredJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Partial<StoredJob> & Record<string, unknown>;
  const id = typeof input.id === 'string' ? input.id : '';
  if (!id) return null;
  if (active.has(id)) return raw as StoredJob;

  const payload = normalizePayload(input.payload);
  const kind: StoredJob['kind'] =
    input.kind === 'external' ? 'external' : input.kind === 'publish' ? 'publish' : payload?.kind === 'external' ? 'external' : 'publish';
  const startedAt = isoOrUndefined(input.startedAt) ?? nowIso;
  let status: Job['status'] = input.status === 'done' || input.status === 'error' || input.status === 'running' ? input.status : 'error';
  let error = typeof input.error === 'string' && input.error ? input.error : undefined;
  let updatedAt = isoOrUndefined(input.updatedAt) ?? isoOrUndefined(input.finishedAt) ?? startedAt;
  let finishedAt = isoOrUndefined(input.finishedAt);
  const steps = normalizeSteps(input.steps);
  const attempts = Number.isFinite(Number(input.attempts)) ? Math.max(1, Math.floor(Number(input.attempts))) : 1;
  const progress = Number.isFinite(Number(input.progress)) ? Math.min(1, Math.max(0, Number(input.progress))) : status === 'done' ? 1 : 0;
  const retries = clampRetries(input.retries);
  const result =
    input.result && typeof input.result === 'object' && typeof (input.result as { id?: unknown }).id === 'string'
      ? { id: (input.result as { id: string }).id }
      : undefined;

  if (status === 'running') {
    status = 'error';
    error = INTERRUPTED_JOB_MESSAGE;
    updatedAt = nowIso;
    finishedAt = nowIso;
    for (const step of steps) {
      if (step.status === 'running') {
        step.status = 'error';
        step.detail = step.detail || INTERRUPTED_JOB_MESSAGE;
      }
    }
  } else if (!finishedAt) {
    finishedAt = updatedAt;
  }

  return {
    id,
    kind,
    title: typeof input.title === 'string' ? input.title : '',
    status,
    progress,
    steps,
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
    startedAt,
    retries,
    attempts,
    updatedAt,
    ...(finishedAt ? { finishedAt } : {}),
    ...(payload ? { payload } : {}),
  };
}

/** Publishing: upload content to providers and submit its metadata to algorithm nodes. */
export class Publisher {
  /** Tasks currently running in this process, by job id (service workers wait on these). */
  readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly store: ClientStoreLike,
    private readonly nodes: NodeManager,
    private readonly uploads: UploadStore,
    private readonly traces: TraceLog = NO_TRACES
  ) {
    this.normalizeActiveJobs();
  }

  /** The active profile's jobs (newest first), kept in client state with their private payloads. */
  private jobList(): StoredJob[] {
    const data = this.store.data.data;
    if (!Array.isArray(data.jobs)) data.jobs = [];
    return data.jobs;
  }

  /**
   * Normalizes the active profile's jobs (also called after switching profiles): older
   * jobs get the retry fields, and a job that was running when the client stopped becomes
   * an error that can be retried while its uploaded file is still there.
   */
  normalizeActiveJobs(): void {
    const data = this.store.data.data;
    const before = Array.isArray(data.jobs) ? data.jobs : [];
    const active = new Set(this.running.keys());
    const nowIso = new Date().toISOString();
    const jobs: StoredJob[] = [];
    for (const raw of before) {
      const job = normalizeStoredJob(raw, active, nowIso);
      if (job) jobs.push(job);
    }
    jobs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const kept = jobs.slice(0, JOB_HISTORY_LIMIT);
    data.jobs = kept;
    const activeProfile = data.profiles?.find((profile) => profile.id === data.activeProfile);
    if (activeProfile) activeProfile.jobs = kept;
    if (JSON.stringify(before) !== JSON.stringify(kept)) this.store.changed();
  }

  /** Current jobs plus history, newest first, capped; private payloads are never included. */
  listJobs(): Job[] {
    return this.jobList()
      .slice(0, JOB_HISTORY_LIMIT)
      .map((job) => this.view(job));
  }

  getJob(id: string): Job {
    return this.view(this.findJob(id));
  }

  /** Changes how many automatic retries future attempts of this job get (0–10). */
  patchJob(id: string, input: { retries?: unknown }): Job {
    const job = this.findJob(id);
    if (this.isRunning(job)) throw badRequest('This job is still running; wait for it to finish before changing it');
    if (input.retries === undefined || input.retries === null || input.retries === '') throw badRequest('retries is required');
    const retries = Number(input.retries);
    if (!Number.isFinite(retries)) throw badRequest('retries must be a number from 0 to 10');
    job.retries = Math.min(JOB_MAX_RETRIES, Math.max(0, Math.round(retries)));
    job.updatedAt = new Date().toISOString();
    this.store.changed();
    return this.view(job);
  }

  /** Re-runs the original payload of a failed job; starts a fresh automatic-retry cycle. */
  async retryJob(id: string): Promise<Job> {
    const job = this.findJob(id);
    if (this.isRunning(job)) throw badRequest('This job is still running');
    if (job.status !== 'error') throw badRequest('Only failed jobs can be retried');
    if (!job.payload) throw badRequest('The original publish payload is not available for this job');
    if (job.payload.kind === 'publish') {
      try {
        await this.uploads.get(job.payload.request.fileId);
      } catch (error) {
        throw badRequest(errorText(error));
      }
      // Another call, a delete or a profile switch may have happened while the file was checked.
      if (!this.jobList().includes(job)) throw notFound('No such job');
      if (this.isRunning(job)) throw badRequest('This job is still running');
    }
    this.track(job, this.runCycle(job));
    return this.view(job);
  }

  /** Forgets a finished job and its payload; its uploaded file (if any) is removed too. */
  async deleteJob(id: string): Promise<{ ok: true }> {
    const job = this.findJob(id);
    if (this.isRunning(job)) throw badRequest('This job is still running; wait for it to finish before deleting it');
    const list = this.jobList();
    const index = list.indexOf(job);
    if (index >= 0) list.splice(index, 1);
    if (job.payload?.kind === 'publish') {
      try {
        await this.uploads.remove(job.payload.request.fileId);
      } catch {
        // The upload may already be gone; deleting the history is what matters here.
      }
    }
    this.store.changed();
    return { ok: true };
  }

  private findJob(id: string): StoredJob {
    const job = this.jobList().find((entry) => entry.id === id);
    if (!job) throw notFound('No such job');
    return job;
  }

  /** The public job view: no payload, and cloned steps so callers cannot mutate state. */
  private view(job: StoredJob): Job {
    const { payload: _payload, ...view } = job;
    return { ...view, steps: view.steps.map((step) => ({ ...step })) };
  }

  private isRunning(job: StoredJob): boolean {
    return this.running.has(job.id) || job.status === 'running';
  }

  private newJob(kind: Job['kind'], title: string, steps: string[], payload: JobPayload): StoredJob {
    const now = new Date().toISOString();
    const job: StoredJob = {
      id: randomId('job', 8),
      kind,
      title,
      status: 'running',
      progress: 0,
      steps: steps.map((label) => ({ label, status: 'waiting' })),
      startedAt: now,
      retries: JOB_DEFAULT_RETRIES,
      attempts: 0,
      updatedAt: now,
      payload,
    };
    this.jobList().unshift(job);
    this.store.changed();
    return job;
  }

  private nodesOf(ids: string[], type: 'provider' | 'algorithm'): NodeEntry[] {
    return ids.map((id) => this.nodes.require(id)).filter((node) => node.type === type);
  }

  private parseSources(list: string[] | undefined): string[] {
    return (list ?? [])
      .map((text) => text.trim())
      .filter(Boolean)
      .map((text) => {
        const source = parseSource(text) && !/^https?:/.test(text) ? parseSource(text) : sourceFromUrl(text);
        if (!source) throw badRequest(`Not a link or source: ${text}`);
        return formatSource(source);
      });
  }

  async publish(request: PublishRequest): Promise<Job> {
    if (!/^f[a-z2-7]{16}$/.test(String(request.fileId))) throw badRequest('Bad file id');
    await this.uploads.get(request.fileId);
    if (!request.title?.trim()) throw badRequest('A title is required');
    const providers = this.nodesOf(request.providers ?? [], 'provider');
    const algorithms = this.nodesOf(request.algorithms ?? [], 'algorithm');
    if (!providers.length) throw badRequest('Pick at least one provider node to upload to');
    const sources = this.parseSources(request.sources);
    this.traces.trace('basic', 'publisher', 'publish', {
      message: request.title.trim().slice(0, 120),
      data: { providers: providers.length, algorithms: algorithms.length, sources: sources.length },
    });
    const steps = [
      'Split into chunks and hash',
      ...providers.map((node) => `Upload to ${node.name}`),
      ...algorithms.map((node) => `Submit to ${node.name}`),
    ];
    const payload: JobPayload = { kind: 'publish', request: clonePublishRequest(request) };
    const job = this.newJob('publish', request.title, steps, payload);
    this.track(job, this.runCycle(job));
    this.pruneJobs();
    return this.view(job);
  }

  /**
   * The manifest (and so the content id) an upload will have, computed here on the
   * client before anything is published. `publish` with the same request and this
   * manifest uploads exactly these chunks under exactly this id.
   */
  async preview(request: PublishRequest): Promise<PublishPreview> {
    if (!/^f[a-z2-7]{16}$/.test(String(request.fileId))) throw badRequest('Bad file id');
    const file = await this.uploads.get(request.fileId);
    if (!request.title?.trim()) throw badRequest('A title is required');
    const sources = this.parseSources(request.sources);
    const manifest = await this.buildManifest(file, request, sources);
    return {
      cid: contentIdOf(manifest),
      id: withSources(contentIdOf(manifest), sources.map((text) => parseSource(text)!)),
      manifest,
      size: manifest.size,
    };
  }

  /** Builds (and signs, when asked) the manifest of a file, exactly as publishing does. */
  private async buildManifest(file: UploadedFile, request: PublishRequest, sources: string[]): Promise<Manifest> {
    const format = FORMATS.includes(request.format as Format) ? (request.format as Format) : undefined;
    const rating = RATINGS.includes(request.rating as Rating) ? (request.rating as Rating) : undefined;
    let manifest: Manifest = await buildManifest(readChunks(file, DEFAULT_CHUNK_SIZE), {
      name: request.name || 'file',
      mime: request.mime || 'application/octet-stream',
      meta: {
        title: request.title.trim(),
        description: request.description?.trim() || undefined,
        format,
        rating,
        topics: [...new Set([...(request.topics ?? []), ...(request.tags ?? [])])].length
          ? [...new Set([...(request.topics ?? []), ...(request.tags ?? [])])]
          : undefined,
        language: request.language || undefined,
        durationSeconds: request.durationSeconds,
        gallery: request.gallery?.length ? request.gallery.slice(0, 64) : undefined,
      },
      sources,
      createdAt: request.createdAt,
    });
    const profile = this.store.data.data.settings.profile;
    if (request.sign) manifest = signManifest(manifest, this.store.identity, { name: profile.name || undefined, kind: profile.kind });
    validateManifest(manifest);
    return manifest;
  }

  private track(job: StoredJob, task: Promise<void>): void {
    const done = task
      .catch((error) => {
        this.recordFailure(job, errorText(error), true);
      })
      .finally(() => {
        this.running.delete(job.id);
        this.store.changed();
      });
    this.running.set(job.id, done);
  }

  /** Drops the oldest finished jobs beyond the history limit; running jobs stay. */
  private pruneJobs(): void {
    const jobs = this.jobList();
    if (jobs.length <= JOB_HISTORY_LIMIT) return;
    for (let index = jobs.length - 1; index >= 0 && jobs.length > JOB_HISTORY_LIMIT; index--) {
      if (!this.isRunning(jobs[index])) jobs.splice(index, 1);
    }
    this.store.changed();
  }

  /**
   * One run cycle: the initial attempt plus up to `retries` automatic attempts. A manual
   * retry starts another cycle with the job's current `retries`; `attempts` counts them all.
   */
  private async runCycle(job: StoredJob): Promise<void> {
    const payload = job.payload;
    if (!payload) {
      this.recordFailure(job, 'The original publish payload is not available for this job', true);
      return;
    }
    const retries = clampRetries(job.retries);
    for (let attempt = 0; attempt <= retries; attempt++) {
      this.beginAttempt(job);
      try {
        if (payload.kind === 'publish') await this.attemptPublish(job, payload.request);
        else await this.attemptExternal(job, payload.request);
        if (job.status === 'done') return;
        throw new Error('The publish did not finish');
      } catch (error) {
        this.recordFailure(job, errorText(error), attempt === retries);
      }
    }
  }

  /** Starts one attempt: increments attempts, resets progress/steps/error and persists. */
  private beginAttempt(job: StoredJob): void {
    job.attempts += 1;
    job.status = 'running';
    job.progress = 0;
    job.steps = job.steps.map((step) => ({ label: step.label, status: 'waiting' }));
    job.error = undefined;
    job.result = undefined;
    job.finishedAt = undefined;
    job.updatedAt = new Date().toISOString();
    this.store.changed();
  }

  /** Records a failed attempt; the final one also closes the job with a finished time. */
  private recordFailure(job: StoredJob, message: string, final: boolean): void {
    job.status = 'error';
    job.error = message;
    job.updatedAt = new Date().toISOString();
    if (final) job.finishedAt = job.updatedAt;
    else job.finishedAt = undefined;
    const running = job.steps.find((step) => step.status === 'running');
    if (running) {
      running.status = 'error';
      running.detail = message;
    }
    this.traces.trace('error', 'publisher', final ? 'publish failed' : 'publish attempt failed', {
      data: { title: job.title.slice(0, 120), attempts: job.attempts },
      error: message,
    });
    this.store.changed();
  }

  private async attemptPublish(job: StoredJob, request: PublishRequest): Promise<void> {
    if (!/^f[a-z2-7]{16}$/.test(String(request.fileId))) throw new Error('The original publish request has no valid file id');
    const file = await this.uploads.get(request.fileId);
    if (!request.title?.trim()) throw new Error('A title is required');
    const providers = this.nodesOf(request.providers ?? [], 'provider');
    const algorithms = this.nodesOf(request.algorithms ?? [], 'algorithm');
    if (!providers.length) throw new Error('Pick at least one provider node to upload to');
    const sources = this.parseSources(request.sources);

    const step = (index: number, status: JobStep['status'], detail?: string) => {
      const current = job.steps[index];
      if (!current) return;
      current.status = status;
      current.detail = detail;
      job.updatedAt = new Date().toISOString();
    };

    step(0, 'running');
    const format = FORMATS.includes(request.format as Format) ? (request.format as Format) : undefined;
    const rating = RATINGS.includes(request.rating as Rating) ? (request.rating as Rating) : undefined;
    // Freeze the manifest before uploading: a retry then re-uploads exactly the same cid,
    // and the provider's /v1/uploads can answer with what it already has.
    let manifest: Manifest;
    if (request.manifest) {
      manifest = validateManifest(request.manifest);
    } else {
      manifest = await this.buildManifest(file, request, sources);
      request.manifest = manifest;
      this.store.changed();
    }
    if (manifest.size !== file.size) throw new Error('The manifest does not match the uploaded file');
    const profile = this.store.data.data.settings.profile;
    const cid = contentIdOf(manifest);
    step(0, 'done', `${manifest.chunks.length} chunks`);
    const total = manifest.chunks.length * providers.length + algorithms.length || 1;
    let done = 0;
    const tick = () => {
      done++;
      job.progress = Math.min(1, done / total);
      job.updatedAt = new Date().toISOString();
    };

    const stored: NodeEntry[] = [];
    for (const [i, provider] of providers.entries()) {
      const index = 1 + i;
      step(index, 'running');
      try {
        const client = this.nodes.client(provider);
        const uploadStarted = Date.now();
        const started = await client.json<{ cid: string; missing: string[]; cost: number }>('/v1/uploads', {
          body: { manifest },
          timeoutMs: 60000,
        });
        const missing = new Set(started.missing);
        for (const [chunkIndex, chunk] of manifest.chunks.entries()) {
          if (missing.has(chunk.id)) {
            const data = await file.read(chunkIndex * manifest.chunkSize, chunk.size);
            await client.fetch(`/v1/uploads/${cid}/chunks/${chunk.id}`, { method: 'PUT', raw: data, timeoutMs: 120000 });
            missing.delete(chunk.id);
          }
          tick();
        }
        await client.json(`/v1/uploads/${cid}/commit`, { method: 'POST', timeoutMs: 60000 });
        stored.push(provider);
        this.traces.trace('dependency', 'publisher', `POST /v1/uploads/${cid.slice(0, 12)}/commit`, {
          message: provider.name,
          data: this.traces.summarize({ node: provider.id, url: `${client.url}/v1/uploads/${cid}/commit`, method: 'POST', ms: Date.now() - uploadStarted, cost: started.cost }),
        });
        step(index, 'done', started.cost ? `${started.cost} credits` : undefined);
        void this.nodes.refreshBalance(provider);
      } catch (error) {
        this.traces.trace('error', 'publisher', 'upload failed', { message: provider.name, data: { node: provider.id }, error: errorText(error) });
        step(index, 'error', errorText(error));
        done += manifest.chunks.length;
      }
    }
    if (!stored.length) throw new Error('No provider node accepted the upload');

    const id = withSources(cid, sources.map((text) => parseSource(text)!));
    const library: LibraryItem = {
      id,
      title: request.title.trim(),
      mime: manifest.mime,
      size: manifest.size,
      publishedAt: new Date().toISOString(),
      providers: stored.map((node) => node.id),
      algorithms: [],
      native: true,
    };
    const submission: SubmissionRequest = {
      data: request.data,
      id,
      title: request.title.trim(),
      description: request.description?.trim() || undefined,
      format,
      rating,
      topics: [...new Set([...(request.topics ?? []), ...(request.tags ?? [])])],
      language: request.language || undefined,
      durationSeconds: request.durationSeconds,
      gallery: request.gallery?.length ? request.gallery.slice(0, 64) : undefined,
      creator: request.sign ? { id: this.store.identity.id, name: profile.name || undefined, kind: profile.kind } : undefined,
      thumbnail: request.thumbnail,
      providers: stored.map((node) => node.ref),
      publishedAt: library.publishedAt,
    };
    await this.submitAll(job, 1 + providers.length, algorithms, submission, cid, request.sign, library, tick);
    this.store.data.data.library.unshift(library);
    rememberPublished(this.store, id, library.title);
    // The content is committed and submitted: only now may the uploaded file go. Doing
    // this before the job turns done means a finished job never still has its file.
    try {
      await this.uploads.remove(request.fileId);
    } catch (error) {
      this.traces.trace('error', 'publisher', 'upload cleanup failed', { data: { title: job.title.slice(0, 120) }, error: errorText(error) });
    }
    job.result = { id };
    job.status = 'done';
    job.progress = 1;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.error = undefined;
    this.traces.trace('basic', 'publisher', 'publish → done', { data: { cid, stored: stored.length, algorithms: library.algorithms.length } });
    this.store.changed();
  }

  private async attemptExternal(job: StoredJob, request: ExternalPublishRequest): Promise<void> {
    const source = sourceFromUrl(request.url ?? '');
    if (!source) throw new Error('Not a link this client understands');
    if (!request.title?.trim()) throw new Error('A title is required');
    const algorithms = this.nodesOf(request.algorithms ?? [], 'algorithm');
    if (!algorithms.length) throw new Error('Pick at least one algorithm node');
    const id = formatSource(source);
    const format = FORMATS.includes(request.format as Format) ? (request.format as Format) : undefined;
    const rating = RATINGS.includes(request.rating as Rating) ? (request.rating as Rating) : undefined;
    const profile = this.store.data.data.settings.profile;
    const library: LibraryItem = {
      id,
      title: request.title.trim(),
      publishedAt: new Date().toISOString(),
      providers: [],
      algorithms: [],
      native: false,
    };
    const submission: SubmissionRequest = {
      id,
      title: request.title.trim(),
      description: request.description?.trim() || undefined,
      format,
      rating,
      topics: [...new Set([...(request.topics ?? []), ...(request.tags ?? [])])],
      language: request.language || undefined,
      creator: profile.name ? { name: profile.name, kind: profile.kind } : undefined,
      thumbnail: request.thumbnail,
      data: request.data,
      publishedAt: library.publishedAt,
    };
    let done = 0;
    const tick = () => {
      done++;
      job.progress = Math.min(1, done / algorithms.length);
      job.updatedAt = new Date().toISOString();
    };
    await this.submitAll(job, 0, algorithms, submission, id, false, library, tick);
    if (!library.algorithms.some((entry) => entry.submissionId)) throw new Error('No algorithm node accepted the submission');
    this.store.data.data.library.unshift(library);
    this.store.changed();
    rememberPublished(this.store, id, library.title);
    job.result = { id };
    job.status = 'done';
    job.progress = 1;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.error = undefined;
    this.traces.trace('basic', 'publisher', 'publish external → done', { data: { id, algorithms: library.algorithms.length } });
    this.store.changed();
  }

  /** Lists content hosted elsewhere (YouTube, archive.org, IPFS, any link) on algorithm nodes. */
  publishExternal(request: ExternalPublishRequest): Job {
    const source = sourceFromUrl(request.url ?? '');
    if (!source) throw badRequest('Not a link this client understands');
    if (!request.title?.trim()) throw badRequest('A title is required');
    const algorithms = this.nodesOf(request.algorithms ?? [], 'algorithm');
    if (!algorithms.length) throw badRequest('Pick at least one algorithm node');
    const id = formatSource(source);
    this.traces.trace('basic', 'publisher', 'publish external', {
      message: request.title.trim().slice(0, 120),
      data: { id, algorithms: algorithms.length },
    });
    const payload: JobPayload = { kind: 'external', request: cloneExternalRequest(request) };
    const job = this.newJob('external', request.title, algorithms.map((node) => `Submit to ${node.name}`), payload);
    this.track(job, this.runCycle(job));
    this.pruneJobs();
    return this.view(job);
  }

  private async submitAll(
    job: Job,
    firstStep: number,
    algorithms: NodeEntry[],
    submission: SubmissionRequest,
    base: string,
    sign: boolean,
    library: LibraryItem,
    tick: () => void
  ): Promise<void> {
    for (const [i, node] of algorithms.entries()) {
      const index = firstStep + i;
      const step = job.steps[index];
      if (step) step.status = 'running';
      job.updatedAt = new Date().toISOString();
      try {
        const client = this.nodes.client(node);
        const info = node.info ?? (await client.fetchInfo());
        const ts = Date.now();
        const body: SubmissionRequest = sign
          ? {
              ...submission,
              creatorProof: { key: this.store.identity.id, ts, sig: signData(this.store.identity, claimSigningPayload(info.id, base, ts)) },
            }
          : submission;
        const submitted = Date.now();
        const result = await client.json<{ id: string; status: string }>('/v1/submissions', { body, timeoutMs: 30000 });
        library.algorithms.push({ nodeId: node.id, submissionId: result.id });
        this.traces.trace('dependency', 'publisher', 'POST /v1/submissions', {
          message: node.name,
          data: this.traces.summarize({ node: node.id, url: `${client.url}/v1/submissions`, method: 'POST', ms: Date.now() - submitted, submission: result.id, status: result.status }),
        });
        if (step) {
          step.status = 'done';
          step.detail = result.status === 'accepted' ? 'Listed' : 'Waiting for review';
        }
      } catch (error) {
        library.algorithms.push({ nodeId: node.id, error: errorText(error) });
        this.traces.trace('error', 'publisher', 'submission failed', { message: node.name, data: { node: node.id }, error: errorText(error) });
        if (step) {
          step.status = 'error';
          step.detail = errorText(error);
        }
      }
      job.updatedAt = new Date().toISOString();
      tick();
    }
  }
}

function clonePublishRequest(request: PublishRequest): PublishRequest {
  return {
    ...request,
    providers: [...(request.providers ?? [])],
    algorithms: [...(request.algorithms ?? [])],
    ...(request.topics ? { topics: [...request.topics] } : {}),
    ...(request.tags ? { tags: [...request.tags] } : {}),
    ...(request.sources ? { sources: [...request.sources] } : {}),
    ...(request.gallery ? { gallery: [...request.gallery] } : {}),
    ...(request.data ? { data: { ...request.data } } : {}),
  };
}

function cloneExternalRequest(request: ExternalPublishRequest): ExternalPublishRequest {
  return {
    ...request,
    algorithms: [...(request.algorithms ?? [])],
    ...(request.topics ? { topics: [...request.topics] } : {}),
    ...(request.tags ? { tags: [...request.tags] } : {}),
    ...(request.data ? { data: { ...request.data } } : {}),
  };
}
