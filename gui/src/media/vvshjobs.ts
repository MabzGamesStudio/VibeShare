import { restoreJobRows, type EncodeRow, type JobRowShape } from './vvshConfig.js';
import type { Format, Rating } from '../../../src/shared/taxonomy.js';
export { restoreJobRows } from './vvshConfig.js';

// Minimal structural IndexedDB types. This browser module is also pulled into the Node
// tests' typecheck (where the DOM lib is intentionally absent), so it only describes the
// request/transaction surface it actually uses instead of requiring `lib.dom` globally.
interface IDBRequest<T> {
  result: T;
  error?: unknown;
  onsuccess?: (() => void) | null;
  onerror?: (() => void) | null;
}

interface IDBCursor {
  key: unknown;
  delete: () => unknown;
  continue: () => void;
}

interface IDBObjectStore {
  get: (key: string) => IDBRequest<unknown>;
  put: (value: unknown, key: string) => IDBRequest<unknown>;
  delete: (key: string) => IDBRequest<unknown>;
  getAll: () => IDBRequest<unknown[]>;
  openCursor: () => IDBRequest<IDBCursor | null>;
}

interface IDBTransaction {
  objectStore: (name: string) => IDBObjectStore;
  oncomplete?: (() => void) | null;
  onerror?: (() => void) | null;
  onabort?: (() => void) | null;
  error?: unknown;
}

interface IDBDatabase {
  objectStoreNames: { contains: (name: string) => boolean };
  createObjectStore: (name: string) => unknown;
  close: () => void;
  transaction: (store: string, mode?: 'readonly' | 'readwrite') => IDBTransaction;
}

interface IDBOpenDBRequest {
  result: IDBDatabase;
  onupgradeneeded?: (() => void) | null;
  onsuccess?: (() => void) | null;
  onerror?: (() => void) | null;
  error?: unknown;
}

declare const indexedDB: { open: (name: string, version?: number) => IDBOpenDBRequest };

// A metadata snapshot: the fields the publish form collected, kept with the job so a
// failed job can be retried after a reload without retyping or re-picking the video.
export interface VvshJobMeta {
  title: string;
  description: string;
  format: Format;
  rating: Rating;
  topics: string[];
  extraTopics: string;
  language: string;
}

// The publishing workspace, kept in the browser's IndexedDB. While a video is being
// encoded and uploaded, the picked file, every finished encoding and the exact progress
// of the job live here — so closing or refreshing the page loses nothing and publishing
// can be picked back up where it stopped (content-addressed uploads are skipped if their
// hash is already recorded). Jobs are also kept as a history (keyed by id); a successful
// publish stays in the history until the operator deletes it, and deleting a job removes
// its stored source/encoded blobs. The published content lives on the providers and is
// never removed by deleting a job record.
export interface VvshJob {
  id: string;
  name: string;
  totalSeconds: number;
  rows: {
    id: string;
    height: number;
    width?: number;
    fit?: 'crop' | 'squish';
    fps: number;
    kbps: number;
    /** This row is an audio-only Opus track; height/width/fps are then unused. */
    audioOnly?: boolean;
    customFps?: boolean;
    customHeight?: boolean;
    customWidth?: boolean;
  }[];
  chunkSeconds: number;
  previewSplits: number;
  /**
   * Legacy fields from the earlier top-level audio-only mode. New jobs describe audio
   * rows in `rows` (per-row `audioOnly`); restore migrates old jobs into one audio row.
   */
  audioOnly?: boolean;
  audioKbps?: number;
  sourceMime: string;
  status: 'working' | 'done' | 'error';
  stage: string;
  pct: number;
  /** Rendition ids whose encoding has finished (their bytes are stored under `enc:<id>`). */
  encoded: string[];
  /** Object hashes already uploaded — a resumed job does not send them again. */
  uploaded: string[];
  cid?: string;
  error?: string;
  updatedAt: number;
  /** Selected provider nodes, needed to retry without reselecting the upload targets. */
  providerIds?: string[];
  /** Selected algorithm nodes, needed to retry without reselecting the listing targets. */
  algorithmIds?: string[];
  /** The publish form's metadata at the time the job was started. */
  meta?: VvshJobMeta;
  sign?: boolean;
  thumbnail?: string;
  /** Fallback links, one per line, as entered in the form. */
  links?: string;
  /** Free-form content data pairs. */
  pairs?: Record<string, string>;
  previewWidth?: number;
  previewQuality?: number;
  /** Automatic extra attempts after a failed run (0–10; default 1). */
  retries?: number;
  /** Attempts started in the current retry cycle (1-based once a run begins). */
  attempts?: number;
  startedAt?: number;
  finishedAt?: number;
}

export const DEFAULT_VVSH_RETRIES = 1;
export const MAX_VVSH_RETRIES = 10;

/** Clamp a retries value to 0–10; an invalid/missing value falls back to the default 1. */
export function clampVvshRetries(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_VVSH_RETRIES;
  return Math.min(MAX_VVSH_RETRIES, Math.max(0, Math.trunc(numeric)));
}

const DB_NAME = 'vibeshare-vvsh';
const DB_VERSION = 1;
const JOB_PREFIX = 'job:';

/** Jobs with an active run in this page (ids only; a reload loses the Set, not the job). */
const activeJobs = new Set<string>();

export function markVvshJobActive(id: string, active: boolean): void {
  if (active) activeJobs.add(id);
  else activeJobs.delete(id);
}

/** Whether this page is currently running the job. After a reload the same saved job is
 *  "interrupted" until VvshCompose resumes it. */
export function isVvshJobActive(id: string): boolean {
  return activeJobs.has(id);
}

function jobKey(id: string): string {
  return `${JOB_PREFIX}${id}`;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs');
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB is not available'));
  });
}

async function withDb<T>(run: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await openDb();
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

async function withStore<T>(store: 'jobs' | 'blobs', mode: 'readonly' | 'readwrite', run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return withDb(async (db) => {
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(store, mode).objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
  });
}

/** The job currently loaded in the VVSH workspace (kept for the resume-and-reload path). */
export async function loadJob(): Promise<VvshJob | undefined> {
  return withStore('jobs', 'readonly', (store) => store.get('current') as IDBRequest<VvshJob | undefined>);
}

/** One history job by id, falling back to the old current-only record. */
export async function loadVvshJob(id: string): Promise<VvshJob | undefined> {
  const keyed = await withStore('jobs', 'readonly', (store) => store.get(jobKey(id)) as IDBRequest<VvshJob | undefined>);
  if (keyed) return keyed;
  const current = await loadJob();
  return current?.id === id ? current : undefined;
}

/** All remembered jobs, newest first. Includes the current job and old current-only data. */
export async function listVvshJobs(): Promise<VvshJob[]> {
  const values = await withStore('jobs', 'readonly', (store) => store.getAll() as IDBRequest<unknown[]>);
  const byId = new Map<string, VvshJob>();
  for (const value of values ?? []) {
    if (!value || typeof value !== 'object') continue;
    const job = value as VvshJob;
    if (typeof job.id !== 'string') continue;
    const existing = byId.get(job.id);
    if (!existing || (job.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) byId.set(job.id, job);
  }
  return [...byId.values()].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
}

/**
 * Saves a job to both the current slot and its history key. A job's stored blobs are never
 * removed here; a successful job must stay resumable/history-visible until deleted.
 */
export async function saveJob(job: VvshJob): Promise<void> {
  const now = Date.now();
  const saved: VvshJob = {
    ...job,
    updatedAt: now,
    startedAt: job.startedAt ?? now,
    // A working job is not finished yet; a terminal error/done gets its finish time once.
    finishedAt: job.status === 'done' || job.status === 'error' ? (job.finishedAt ?? now) : undefined,
  };
  await withStore('jobs', 'readwrite', (store) => store.put(saved, 'current'));
  await withStore('jobs', 'readwrite', (store) => store.put(saved, jobKey(job.id)));
}

/** Deletes every stored blob whose key belongs to one job (`<id>:source`, enc, etc.). */
async function deleteBlobsForJob(id: string): Promise<void> {
  const prefix = `${id}:`;
  await withDb(async (db) => {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      const request = tx.objectStore('blobs').openCursor();
      request.onerror = () => reject(request.error ?? new Error('Could not read the job blobs'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not delete the job blobs'));
      tx.onabort = () => reject(tx.error ?? new Error('Deleting the job blobs was aborted'));
    });
  });
}

async function removeJob(id: string): Promise<void> {
  const current = await loadJob();
  await withStore('jobs', 'readwrite', (store) => store.delete(jobKey(id)));
  if (current?.id === id) await withStore('jobs', 'readwrite', (store) => store.delete('current'));
  await deleteBlobsForJob(id);
}

/** Discards the current unfinished job and its blobs; other history jobs stay untouched. */
export async function clearJob(): Promise<void> {
  const current = await loadJob();
  if (current) await removeJob(current.id);
}

/**
 * Deletes one history job: its record and all of its source/encoded/uploaded blobs.
 * Returns false for a missing job or a job whose run is active in this page. Already
 * published content is not touched.
 */
export async function deleteVvshJob(id: string): Promise<boolean> {
  if (activeJobs.has(id)) return false;
  const job = await loadVvshJob(id);
  if (!job) return false;
  await removeJob(id);
  return true;
}

/** Persists a per-job retries value (clamped 0–10) without changing its status/order. */
export async function setVvshJobRetries(id: string, retries: number): Promise<VvshJob | undefined> {
  const job = await loadVvshJob(id);
  if (!job) return undefined;
  const value = clampVvshRetries(retries);
  const updated: VvshJob = { ...job, retries: value };
  await withStore('jobs', 'readwrite', (store) => store.put(updated, jobKey(id)));
  const current = await loadJob();
  if (current?.id === id) await withStore('jobs', 'readwrite', (store) => store.put(updated, 'current'));
  return updated;
}

/**
 * Prepares a failed/interrupted history job for a workspace retry: it becomes the current
 * job, gets a fresh retry budget (attempts 0) and keeps every encoded/uploaded hash and
 * blob so the work resumes instead of starting over. PublishPage then switches to the
 * VVSH tab, where VvshCompose loads this current job and starts it automatically.
 */
export async function retryVvshJob(id: string): Promise<VvshJob | undefined> {
  if (activeJobs.has(id)) return undefined;
  const job = await loadVvshJob(id);
  if (!job || job.status === 'done') return undefined;
  const prepared: VvshJob = {
    ...job,
    retries: clampVvshRetries(job.retries ?? DEFAULT_VVSH_RETRIES),
    status: 'working',
    stage: 'Waiting to resume',
    pct: 0,
    attempts: 0,
    error: undefined,
    finishedAt: undefined,
  };
  await saveJob(prepared);
  return prepared;
}

export async function putBlob(key: string, data: Uint8Array | Blob): Promise<void> {
  const value = data instanceof Blob ? data : new Blob([Uint8Array.from(data)]);
  await withStore('blobs', 'readwrite', (store) => store.put(value, key));
}

export async function getBlob(key: string): Promise<Uint8Array | null> {
  const blob = await withStore('blobs', 'readonly', (store) => store.get(key) as IDBRequest<Blob | undefined>);
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

export async function getStoredFile(key: string): Promise<Blob | null> {
  return (await withStore('blobs', 'readonly', (store) => store.get(key) as IDBRequest<Blob | undefined>)) ?? null;
}

/** A fresh job id for one publish. */
export function newJobId(): string {
  return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
