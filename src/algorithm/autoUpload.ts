// Automatic subscriber-content uploader: persisted jobs owned by an algorithm node.
// A job periodically collects the newest subscribed content, optionally transforms its
// URLs, and submits them to a provider through a signed delegation. The signed
// delegation is stored privately here and never included in the API's job view.
import { JsonFile } from '../shared/node/store.js';
import { type Ctx, HttpError, badRequest, forbidden, notFound } from '../shared/node/http.js';
import { log } from '../shared/node/log.js';
import type { Account } from '../node/ledger.js';
import type { AlgorithmNode } from './node.js';
import type {
  AutoUploadCreateResponse,
  AutoUploadDelegation,
  AutoUploadJob,
  AutoUploadJobInput,
  AutoUploadJobPatch,
  AutoUploadTransformInput,
  AutoUploadTransformRequest,
  AutoUploadTransformResult,
} from '../shared/protocol.js';
import { verifyAutoUploadDelegation } from '../shared/delegation.js';
import { NodeClient } from '../shared/nodeclient.js';
import { RemoteError } from '../shared/remote.js';
import { parseNodeRef } from '../shared/noderef.js';
import { contentDownloadUrl, hasNativeContentId } from '../shared/contentUrls.js';
import { isNativeId } from '../shared/sources.js';
import { SOURCE_CATALOG, sourceKeyOf } from './sources.js';
import {
  applyAutoUploadTransformer,
  compileAutoUploadTransformer,
  validateAutoUploadTransformer,
} from './autoUploadTransform.js';
import { refreshSubscriptions, subscriptionEntries, subscriptionTargets } from './subscriptions.js';

const HOUR_MS = 60 * 60 * 1000;
/** How soon a newly enabled job's first run happens; after that it runs every interval. */
export const AUTO_UPLOAD_FIRST_RUN_DELAY_MS = 1000;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 720;
const DEFAULT_INTERVAL_HOURS = 1;
const MIN_COUNT = 1;
const MAX_COUNT = 100;
const DEFAULT_COUNT = 10;
const MAX_CREATORS = 500;
const MAX_CREATOR_ID_LENGTH = 512;
const MAX_PLATFORMS = 64;
const MAX_JOBS_PER_ACCOUNT = 100;
const MAX_TIMEOUT_MS = 2_147_000_000;
const JOB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const KNOWN_PLATFORMS = new Set(SOURCE_CATALOG.map((source) => source.key));
const PATCH_KEYS = new Set(['creators', 'platforms', 'intervalHours', 'count', 'skipNativeCid', 'transformer', 'authorized', 'enabled']);

interface StoredAutoUploadJob extends Omit<AutoUploadJob, 'running'> {
  /** The signed authorization; private to the node and never returned by the API. */
  delegation: AutoUploadDelegation;
}
interface AutoUploadData {
  jobs: Record<string, StoredAutoUploadJob>;
}

function cleanStringList(value: unknown, label: string, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) throw badRequest(`${label} must be a list`);
  if (value.length > maxItems * 2) throw badRequest(`${label} can have at most ${maxItems} entries`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') throw badRequest(`${label} must be a list of strings`);
    const text = entry.trim();
    if (!text) continue;
    if (text.length > maxLength) throw badRequest(`${label} entries must be at most ${maxLength} characters`);
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  if (out.length > maxItems) throw badRequest(`${label} can have at most ${maxItems} entries`);
  return out;
}

function cleanCreators(value: unknown): string[] {
  const creators = cleanStringList(value, 'creators', MAX_CREATORS, MAX_CREATOR_ID_LENGTH);
  if (!creators.length) throw badRequest('Choose at least one subscription to watch');
  return creators;
}

function cleanPlatforms(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest('platforms must be a list of source platforms');
  if (value.length > MAX_PLATFORMS * 2) throw badRequest(`platforms can have at most ${MAX_PLATFORMS} entries`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') throw badRequest('platforms must be a list of source platforms');
    const key = entry.trim().toLowerCase();
    if (!key) continue;
    if (!KNOWN_PLATFORMS.has(key)) throw badRequest(`Unknown content platform: ${key.slice(0, 64)}`);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  if (out.length > MAX_PLATFORMS) throw badRequest(`platforms can have at most ${MAX_PLATFORMS} entries`);
  return out;
}

function cleanIntervalHours(value: unknown): number {
  if (value === undefined) return DEFAULT_INTERVAL_HOURS;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < MIN_INTERVAL_HOURS || hours > MAX_INTERVAL_HOURS) {
    throw badRequest(`intervalHours must be between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}`);
  }
  return hours;
}

function cleanCount(value: unknown): number {
  if (value === undefined) return DEFAULT_COUNT;
  const count = Number(value);
  if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
    throw badRequest(`count must be a whole number between ${MIN_COUNT} and ${MAX_COUNT}`);
  }
  return count;
}

function cleanBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw badRequest(`${label} must be true or false`);
  return value;
}

function cleanTransformer(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw badRequest('transformer must be JavaScript source text');
  if (!value.trim()) return undefined;
  const compiled = compileAutoUploadTransformer(value);
  if (!compiled.ok) throw badRequest(`The transformer is invalid: ${compiled.error}`);
  return value;
}

function requireDelegation(value: unknown): AutoUploadDelegation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('delegation is required');
  const d = value as Partial<AutoUploadDelegation>;
  if (
    d.v !== 1 ||
    d.purpose !== 'auto-upload' ||
    typeof d.provider !== 'string' ||
    typeof d.account !== 'string' ||
    typeof d.algorithm !== 'string' ||
    typeof d.user !== 'string' ||
    typeof d.jobId !== 'string' ||
    typeof d.sig !== 'string' ||
    typeof d.issuedAt !== 'number' ||
    typeof d.expiresAt !== 'number'
  ) {
    throw badRequest('delegation must be a signed auto-upload delegation');
  }
  return d as AutoUploadDelegation;
}

function cleanAuthorized(value: unknown): true {
  if (value !== true) throw badRequest('Set authorized to true to confirm you may download this subscriber’s content');
  return true;
}

function describeError(error: unknown): string {
  if (error instanceof RemoteError) {
    const status = Number.isFinite(error.status) && error.status > 0 ? ` (${error.status})` : '';
    return `Provider error${status}: ${error.message}`;
  }
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? '').trim() || 'The auto-upload run failed';
}

function parseProviderRef(value: unknown): { ref: NonNullable<ReturnType<typeof parseNodeRef>>; providerId: string; text: string } {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('providerRef is required');
  const text = value.trim();
  const ref = parseNodeRef(text);
  if (!ref || ref.type !== 'provider' || !ref.id) throw badRequest('providerRef must be a full provider node reference (vs:provider:<id>@<url>)');
  return { ref, providerId: ref.id, text };
}

export class AutoUploadService {
  private readonly store: JsonFile<AutoUploadData>;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private started = false;
  private stopped = false;
  /** True once this process has changed the store; flush only then so an empty node
   *  does not create auto-upload.json merely because it shut down. */
  private dirty = false;

  constructor(
    private readonly node: AlgorithmNode,
    path: string | null
  ) {
    this.store = new JsonFile<AutoUploadData>(path, () => ({ jobs: {} }));
    this.store.data.jobs ??= {};
  }

  /** The one-time job creation fee; missing/zero/negative values charge nothing. */
  fee(): number {
    const value = Number(this.node.config.pricing.autoUpload ?? 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  flush(): void {
    if (!this.dirty) return;
    this.store.flush();
    this.dirty = false;
  }

  /** Records a store change; the JSON write is debounced by JsonFile and flushed on stop. */
  private touch(): void {
    this.dirty = true;
    this.store.changed();
  }

  /** Starts the scheduler and re-arms persisted enabled jobs from their nextRunAt. */
  start(): void {
    this.started = true;
    this.stopped = false;
    const now = Date.now();
    for (const job of Object.values(this.store.data.jobs)) {
      if (!job.enabled) {
        if (job.nextRunAt) {
          delete job.nextRunAt;
          this.touch();
        }
        continue;
      }
      let at = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
      let needsWrite = false;
      if (!Number.isFinite(at)) {
        at = now + AUTO_UPLOAD_FIRST_RUN_DELAY_MS;
        job.nextRunAt = new Date(at).toISOString();
        needsWrite = true;
      } else if (at < now) {
        // The job was due (or was interrupted mid-run before its next time was written):
        // run it soon after start rather than waiting a whole interval.
        at = now;
        job.nextRunAt = new Date(at).toISOString();
        needsWrite = true;
      }
      if (needsWrite) this.touch();
      this.arm(job.id, at);
    }
  }

  /** Stops scheduling and waits for in-flight runs to finish before the node flushes. */
  async stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.inflight.values()]);
  }

  list(account: Account): AutoUploadJob[] {
    return Object.values(this.store.data.jobs)
      .filter((job) => job.account === account.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map((job) => this.view(job));
  }

  validate(request: unknown): AutoUploadTransformResult {
    return validateAutoUploadTransformer(request as AutoUploadTransformRequest);
  }

  create(account: Account, input: AutoUploadJobInput, ctx: Ctx): AutoUploadCreateResponse {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('An auto-upload job is required');
    requireDelegation(input.delegation);
    if (typeof input.id !== 'string' || !JOB_ID_RE.test(input.id)) {
      throw badRequest('id must be 1–128 characters of letters, digits, dots, underscores, colons or hyphens');
    }
    const id = input.id;
    const { ref, providerId, text: providerRef } = parseProviderRef(input.providerRef);
    const delegation = input.delegation;
    cleanAuthorized(input.authorized);
    const creators = cleanCreators(input.creators);
    const platforms = cleanPlatforms(input.platforms);
    const intervalHours = cleanIntervalHours(input.intervalHours);
    const count = cleanCount(input.count);
    const skipNativeCid = cleanBoolean(input.skipNativeCid, 'skipNativeCid', true);
    const enabled = cleanBoolean(input.enabled, 'enabled', true);
    const transformer = cleanTransformer(input.transformer);

    // A job id names its delegation and is also its API path/queue key: it must be unique.
    if (this.store.data.jobs[id]) throw new HttpError(409, 'conflict', 'An auto-upload job with this id already exists');
    // The delegation binds the provider, this algorithm node, the job id and the paying
    // user account; the providerRef must name the same provider.
    if (delegation.algorithm !== this.node.identity.id) throw forbidden('delegation is for another algorithm node');
    if (delegation.jobId !== id) throw forbidden('delegation is for another job');
    if (delegation.user !== account.id) throw forbidden('delegation is for another algorithm account');
    if (delegation.provider !== providerId) throw forbidden('delegation is for another provider');
    const problem = verifyAutoUploadDelegation(delegation, { provider: ref.id, algorithm: this.node.identity.id });
    if (problem) throw forbidden(problem);

    const accountJobs = Object.values(this.store.data.jobs).filter((job) => job.account === account.id).length;
    if (accountJobs >= MAX_JOBS_PER_ACCOUNT) throw badRequest(`This account can have at most ${MAX_JOBS_PER_ACCOUNT} auto-upload jobs`);

    const now = new Date().toISOString();
    const record: StoredAutoUploadJob = {
      id,
      account: account.id,
      providerId,
      providerRef,
      providerAccount: delegation.account,
      algorithm: this.node.identity.id,
      user: delegation.user,
      creators,
      platforms,
      intervalHours,
      count,
      skipNativeCid,
      transformer,
      authorized: true,
      enabled,
      createdAt: now,
      delegation,
    };
    // Charge only after every validation passed; a rejected job never costs credits.
    const fee = this.fee();
    this.node.charge(ctx, fee, 'auto-upload job');
    this.store.data.jobs[id] = record;
    if (enabled) {
      const at = Date.now() + AUTO_UPLOAD_FIRST_RUN_DELAY_MS;
      record.nextRunAt = new Date(at).toISOString();
      this.touch();
      this.arm(id, at);
    } else {
      this.touch();
    }
    return { job: this.view(record), charged: fee };
  }

  update(account: Account, id: string, patch: AutoUploadJobPatch): AutoUploadJob {
    const record = this.owned(account, id);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('An auto-upload job update is required');
    for (const key of Object.keys(patch)) {
      if (!PATCH_KEYS.has(key)) throw badRequest(`The auto-upload job field "${key.slice(0, 64)}" cannot be changed`);
    }
    const previousEnabled = record.enabled;
    const previousInterval = record.intervalHours;
    const next: Partial<StoredAutoUploadJob> = {};
    if ('creators' in patch && patch.creators !== undefined) next.creators = cleanCreators(patch.creators);
    if ('platforms' in patch && patch.platforms !== undefined) next.platforms = cleanPlatforms(patch.platforms);
    if ('intervalHours' in patch && patch.intervalHours !== undefined) next.intervalHours = cleanIntervalHours(patch.intervalHours);
    if ('count' in patch && patch.count !== undefined) next.count = cleanCount(patch.count);
    if ('skipNativeCid' in patch && patch.skipNativeCid !== undefined) {
      next.skipNativeCid = cleanBoolean(patch.skipNativeCid, 'skipNativeCid', record.skipNativeCid);
    }
    if ('transformer' in patch && patch.transformer !== undefined) next.transformer = cleanTransformer(patch.transformer);
    if ('authorized' in patch && patch.authorized !== undefined) cleanAuthorized(patch.authorized);
    if ('enabled' in patch && patch.enabled !== undefined) next.enabled = cleanBoolean(patch.enabled, 'enabled', record.enabled);
    Object.assign(record, next);

    const intervalChanged = record.intervalHours !== previousInterval;
    if (!record.enabled) {
      this.clearTimer(id);
      delete record.nextRunAt;
      this.touch();
    } else if (!this.inflight.has(id) && (!previousEnabled || intervalChanged || !this.timers.has(id) || !record.nextRunAt)) {
      // Enabling or changing the interval re-arms the job from now. A job that has never
      // run starts soon; one that has run waits the new interval.
      const at = Date.now() + (record.lastRunAt ? record.intervalHours * HOUR_MS : AUTO_UPLOAD_FIRST_RUN_DELAY_MS);
      record.nextRunAt = new Date(at).toISOString();
      this.touch();
      this.arm(id, at);
    } else {
      this.touch();
    }
    return this.view(record);
  }

  remove(account: Account, id: string): void {
    this.owned(account, id);
    this.clearTimer(id);
    delete this.store.data.jobs[id];
    this.touch();
  }

  /** Runs the job now, waiting for a run already in flight instead of overlapping it. */
  async runNow(account: Account, id: string): Promise<AutoUploadJob> {
    this.owned(account, id);
    this.clearTimer(id);
    await this.runJob(id);
    const current = this.store.data.jobs[id];
    if (!current || current.account !== account.id) throw notFound('No such auto-upload job');
    return this.view(current);
  }

  private owned(account: Account, id: string): StoredAutoUploadJob {
    const job = this.store.data.jobs[id];
    if (!job || job.account !== account.id) throw notFound('No such auto-upload job');
    return job;
  }

  private view(record: StoredAutoUploadJob): AutoUploadJob {
    // Strip the private delegation and never persist a stale `running` flag; it is
    // derived from the in-memory run map.
    const { delegation: _delegation, running: _running, ...job } = record as StoredAutoUploadJob & { running?: boolean };
    return this.inflight.has(record.id) ? { ...job, running: true } : job;
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  private arm(id: string, atMs: number): void {
    if (!this.started || this.stopped) return;
    this.clearTimer(id);
    const delay = Math.max(0, Math.min(atMs - Date.now(), MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      this.timers.delete(id);
      const job = this.store.data.jobs[id];
      if (!job || !job.enabled) return;
      const target = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
      // Very long intervals are split into safe setTimeout chunks; re-arm the rest.
      if (Number.isFinite(target) && target > Date.now() + 50) {
        this.arm(id, target);
        return;
      }
      void this.runJob(id).catch((error) => log.debug(`Auto-upload job ${id}: ${describeError(error)}`));
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(id, timer);
  }

  private runJob(id: string): Promise<void> {
    const existing = this.inflight.get(id);
    if (existing) return existing;
    if (!this.store.data.jobs[id]) return Promise.resolve();
    const run = this.executeRun(id)
      .catch((error) => log.debug(`Auto-upload job ${id} failed: ${describeError(error)}`))
      .finally(() => {
        this.inflight.delete(id);
        const current = this.store.data.jobs[id];
        if (current) this.scheduleNext(current);
      });
    this.inflight.set(id, run);
    return run;
  }

  private scheduleNext(record: StoredAutoUploadJob): void {
    if (!record.enabled) {
      this.clearTimer(record.id);
      delete record.nextRunAt;
      this.touch();
      return;
    }
    const at = Date.now() + record.intervalHours * HOUR_MS;
    record.nextRunAt = new Date(at).toISOString();
    this.touch();
    this.arm(record.id, at);
  }

  private async executeRun(id: string): Promise<void> {
    const job = this.store.data.jobs[id];
    if (!job) return;
    let urls: string[] = [];
    let submitted = 0;
    let lastError: string | undefined;
    try {
      if (!job.authorized) throw new Error('The job is not authorized to download subscriber content');
      const compiled = compileAutoUploadTransformer(job.transformer);
      if (!compiled.ok) throw new Error(compiled.error);
      const targets = subscriptionTargets(this.node, job.creators);
      await refreshSubscriptions(this.node, targets);
      let entries = subscriptionEntries(this.node, targets, this.node.preferencesOf({}));
      if (job.platforms.length) {
        const allowed = new Set(job.platforms);
        entries = entries.filter((entry) => allowed.has(sourceKeyOf(entry)));
      }
      if (job.skipNativeCid) entries = entries.filter((entry) => !hasNativeContentId(entry));
      entries.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.id.localeCompare(b.id));
      const selected = entries.slice(0, job.count);
      const seen = new Set<string>();
      let transformError: string | undefined;
      for (const entry of selected) {
        const sourceUrl = contentDownloadUrl(entry);
        if (!sourceUrl) continue;
        const input: AutoUploadTransformInput = {
          url: sourceUrl,
          platform: sourceKeyOf(entry),
          creatorId: entry.creatorId,
          creatorName: entry.creatorId ? this.node.registry.creator(entry.creatorId)?.name : undefined,
          title: entry.title,
          contentId: entry.contentId ?? (isNativeId(entry.id) ? entry.id : undefined),
          contentKey: entry.id,
        };
        const result = applyAutoUploadTransformer(compiled.transformer, input);
        if (!result.ok || !result.output) {
          transformError ??= result.error ?? 'A URL could not be transformed';
          continue;
        }
        if (!seen.has(result.output)) {
          seen.add(result.output);
          urls.push(result.output);
        }
      }
      if (urls.length) {
        await this.submit(job, urls);
        submitted = urls.length;
      }
      if (transformError !== undefined) {
        lastError = urls.length ? `Some links were skipped: ${transformError}` : transformError;
      }
    } catch (error) {
      submitted = 0;
      lastError = describeError(error);
    }
    const current = this.store.data.jobs[id];
    if (!current) return;
    current.lastRunAt = new Date().toISOString();
    current.runs = (current.runs ?? 0) + 1;
    current.lastSubmitted = submitted;
    current.lastUrls = urls;
    current.lastError = lastError;
    this.touch();
  }

  private async submit(job: StoredAutoUploadJob, urls: string[]): Promise<void> {
    const ref = parseNodeRef(job.providerRef);
    if (!ref || ref.type !== 'provider' || !ref.id) throw new Error('The job provider reference is invalid');
    // The signed delegation travels in the JSON body: a post-quantum signature is far too
    // large for an HTTP header. The provider identifies the initiating account from it.
    const client = new NodeClient({
      url: ref.url,
      expectedId: ref.id,
      expectedType: 'provider',
      auth: 'anonymous',
      identity: this.node.identity,
      transport: () => this.node.transport(ref.url),
      encryption: () => this.node.encryptionPolicy(),
    });
    await client.json('/v1/content/queue', {
      method: 'POST',
      auth: false,
      body: { urls, delegation: job.delegation },
    });
  }
}
