// Publish → Upload jobs and the VVSH browser job history. The runtime checks drive the
// IndexedDB helpers against a small in-memory IndexedDB so history, retry preparation,
// blob retention and deletion are exercised (not just string-matched). The source checks
// pin the UI wiring and the no-file-needed VVSH resume path.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

interface TestVvshJob {
  id: string;
  name: string;
  totalSeconds: number;
  rows: { id: string; height: number; width?: number; fit?: 'crop' | 'squish'; fps: number; kbps: number; audioOnly?: boolean }[];
  chunkSeconds: number;
  previewSplits: number;
  sourceMime: string;
  status: 'working' | 'done' | 'error';
  stage: string;
  pct: number;
  encoded: string[];
  uploaded: string[];
  cid?: string;
  error?: string;
  updatedAt: number;
  providerIds?: string[];
  algorithmIds?: string[];
  meta?: { title: string; description: string; format: string; rating: string; topics: string[]; extraTopics: string; language: string };
  sign?: boolean;
  thumbnail?: string;
  links?: string;
  pairs?: Record<string, string>;
  previewWidth?: number;
  previewQuality?: number;
  retries?: number;
  attempts?: number;
  startedAt?: number;
  finishedAt?: number;
}

interface TestJobModule {
  loadJob(): Promise<TestVvshJob | undefined>;
  saveJob(job: TestVvshJob): Promise<void>;
  loadVvshJob(id: string): Promise<TestVvshJob | undefined>;
  listVvshJobs(): Promise<TestVvshJob[]>;
  deleteVvshJob(id: string): Promise<boolean>;
  setVvshJobRetries(id: string, retries: number): Promise<TestVvshJob | undefined>;
  retryVvshJob(id: string): Promise<TestVvshJob | undefined>;
  clearJob(): Promise<void>;
  putBlob(key: string, data: Uint8Array | Blob): Promise<void>;
  getBlob(key: string): Promise<Uint8Array | null>;
  markVvshJobActive(id: string, active: boolean): void;
  isVvshJobActive(id: string): boolean;
  clampVvshRetries(value: unknown): number;
}

type FakeRequest = {
  result?: unknown;
  error?: unknown;
  onsuccess?: () => void;
  onerror?: () => void;
  onupgradeneeded?: () => void;
};

type FakeCursor = {
  key?: unknown;
  delete: () => void;
  continue: () => void;
};

type FakeTransaction = {
  oncomplete?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  objectStore: (name?: string) => FakeStore;
};

type FakeStore = {
  get: (key: string) => FakeRequest;
  put: (value: unknown, key: string) => FakeRequest;
  delete: (key: string) => FakeRequest;
  getAll: () => FakeRequest;
  openCursor: () => FakeRequest;
};

/** A minimal asynchronous IndexedDB with the request kinds the job store uses. */
function fakeIndexedDb(): unknown {
  const stores = new Map<string, Map<string, unknown>>([
    ['jobs', new Map<string, unknown>()],
    ['blobs', new Map<string, unknown>()],
  ]);
  const answer = (request: FakeRequest, value: unknown): FakeRequest => {
    queueMicrotask(() => {
      request.result = value;
      request.onsuccess?.();
    });
    return request;
  };
  const makeStore = (tx: FakeTransaction, data: Map<string, unknown>): FakeStore => ({
    get: (key) => answer({}, data.get(key)),
    put: (value, key) => {
      data.set(key, value);
      return answer({}, undefined);
    },
    delete: (key) => {
      data.delete(key);
      return answer({}, undefined);
    },
    getAll: () => answer({}, [...data.values()]),
    openCursor: () => {
      const request: FakeRequest = {};
      const keys = [...data.keys()];
      let index = 0;
      const deliver = () => {
        if (index >= keys.length) {
          request.result = null;
          request.onsuccess?.();
          queueMicrotask(() => tx.oncomplete?.());
          return;
        }
        const key = keys[index++];
        const cursor: FakeCursor = {
          key,
          delete: () => {
            data.delete(key);
          },
          continue: () => {
            queueMicrotask(deliver);
          },
        };
        request.result = cursor;
        request.onsuccess?.();
      };
      queueMicrotask(deliver);
      return request;
    },
  });
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
    },
    close: () => undefined,
    transaction: (name: string) => {
      const data = stores.get(name) ?? new Map<string, unknown>();
      const tx: FakeTransaction = { objectStore: () => store };
      const store = makeStore(tx, data);
      return tx;
    },
  };
  return {
    open: () => {
      const request: FakeRequest = {};
      queueMicrotask(() => {
        request.result = db;
        request.onsuccess?.();
      });
      return request;
    },
  };
}

const globals = globalThis as unknown as { indexedDB?: unknown };
const previousIndexedDB = globals.indexedDB;
after(() => {
  if (previousIndexedDB === undefined) delete globals.indexedDB;
  else globals.indexedDB = previousIndexedDB;
});

const jobModule = (await import(pathToFileURL(resolve(import.meta.dirname, '../../gui/src/media/vvshjobs.ts')).href)) as TestJobModule;

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const publish = read('gui/src/pages/Publish.tsx');
const uploadJobs = read('gui/src/components/UploadJobs.tsx');
const vvshCompose = read('gui/src/components/VvshCompose.tsx');

function useFakeIndexedDb(): void {
  globals.indexedDB = fakeIndexedDb();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function makeJob(id: string, extra: Partial<TestVvshJob> = {}): TestVvshJob {
  return {
    id,
    name: `${id}.vvsh`,
    totalSeconds: 60,
    rows: [{ id: '720p30', height: 720, width: 1280, fit: 'crop', fps: 30, kbps: 2500 }],
    chunkSeconds: 5,
    previewSplits: 6,
    sourceMime: 'video/webm',
    status: 'working',
    stage: 'Encoding',
    pct: 12,
    encoded: [],
    uploaded: [],
    updatedAt: 1000,
    providerIds: ['provider-1'],
    algorithmIds: ['algorithm-1'],
    meta: { title: `Title ${id}`, description: 'desc', format: 'video', rating: 'all', topics: ['topic'], extraTopics: '', language: 'en' },
    sign: true,
    thumbnail: 'data:image/jpeg;base64,thumb',
    links: 'https://example.org/copy',
    pairs: { key: 'value' },
    previewWidth: 256,
    previewQuality: 0.5,
    retries: 1,
    attempts: 1,
    startedAt: 1000,
    ...extra,
  };
}

describe('VVSH job history helpers', () => {
  it('stores the current job and a keyed history, keeps completed jobs and their blobs, and lists newest first', async () => {
    useFakeIndexedDb();
    const first = makeJob('job-a', { status: 'error', error: 'network failed', attempts: 2, retries: 2 });
    const second = makeJob('job-b', { status: 'done', cid: 'vs1-b', stage: 'Done', pct: 100 });
    await jobModule.saveJob(first);
    await delay(4);
    await jobModule.saveJob(second);

    assert.equal((await jobModule.loadJob())?.id, 'job-b');
    assert.equal((await jobModule.loadVvshJob('job-a'))?.meta?.title, 'Title job-a');
    assert.deepEqual((await jobModule.listVvshJobs()).map((job) => job.id), ['job-b', 'job-a']);

    // Completing the older job must not erase the newer history entry or either job's work.
    await jobModule.putBlob('job-a:source', new Uint8Array([1, 2, 3]));
    await jobModule.putBlob('job-a:enc3:720p30:5:1280x720', new Uint8Array([4, 5, 6]));
    await jobModule.putBlob('job-b:source', new Uint8Array([7, 8, 9]));
    await jobModule.saveJob({ ...first, status: 'done', cid: 'vs1-a', stage: 'Done', pct: 100 });
    const history = await jobModule.listVvshJobs();
    assert.deepEqual(new Set(history.map((job) => job.id)), new Set(['job-a', 'job-b']));
    assert.equal(history.find((job) => job.id === 'job-a')?.status, 'done');
    assert.ok(await jobModule.getBlob('job-b:source'), 'the other job source is still kept');
  });

  it('prepares a failed job for retry with attempts reset while preserving progress, targets and metadata', async () => {
    useFakeIndexedDb();
    const failed = makeJob('job-retry', {
      status: 'error',
      stage: 'Stopped',
      pct: 37,
      error: 'provider unavailable',
      attempts: 3,
      retries: 2,
      encoded: ['720p30'],
      uploaded: ['hash-one'],
      finishedAt: 5000,
    });
    await jobModule.saveJob(failed);
    await jobModule.putBlob('job-retry:source', new Uint8Array([1]));
    await jobModule.putBlob('job-retry:enc3:720p30:5:1280x720', new Uint8Array([2]));

    const prepared = await jobModule.retryVvshJob('job-retry');
    assert.ok(prepared);
    assert.equal(prepared.status, 'working');
    assert.equal(prepared.attempts, 0);
    assert.equal(prepared.retries, 2);
    assert.equal(prepared.error, undefined);
    assert.equal(prepared.finishedAt, undefined);
    assert.deepEqual(prepared.encoded, ['720p30']);
    assert.deepEqual(prepared.uploaded, ['hash-one']);
    assert.deepEqual(prepared.providerIds, ['provider-1']);
    assert.deepEqual(prepared.algorithmIds, ['algorithm-1']);
    assert.equal(prepared.meta?.title, 'Title job-retry');
    assert.equal(prepared.thumbnail, 'data:image/jpeg;base64,thumb');
    assert.equal(prepared.sign, true);
    assert.equal((await jobModule.loadJob())?.id, 'job-retry');
    assert.ok(await jobModule.getBlob('job-retry:source'));
    assert.ok(await jobModule.getBlob('job-retry:enc3:720p30:5:1280x720'));
  });

  it('persists retries 0–10 and refuses retry/delete for a job active in this page', async () => {
    useFakeIndexedDb();
    await jobModule.saveJob(makeJob('job-edit'));
    await jobModule.saveJob(makeJob('job-busy'));
    await jobModule.putBlob('job-busy:source', new Uint8Array([9]));

    const clampedLow = await jobModule.setVvshJobRetries('job-edit', -4);
    assert.equal(clampedLow?.retries, 0);
    const clampedHigh = await jobModule.setVvshJobRetries('job-edit', 99);
    assert.equal(clampedHigh?.retries, 10);
    assert.equal((await jobModule.loadVvshJob('job-edit'))?.retries, 10);

    jobModule.markVvshJobActive('job-busy', true);
    try {
      assert.equal(await jobModule.retryVvshJob('job-busy'), undefined);
      assert.equal(await jobModule.deleteVvshJob('job-busy'), false);
      assert.ok(await jobModule.getBlob('job-busy:source'), 'an active job keeps its blobs');
    } finally {
      jobModule.markVvshJobActive('job-busy', false);
    }
  });

  it('deleting a history item removes only that job record and its stored blobs', async () => {
    useFakeIndexedDb();
    await jobModule.saveJob(makeJob('job-delete'));
    await jobModule.saveJob(makeJob('job-keep'));
    await jobModule.putBlob('job-delete:source', new Uint8Array([1]));
    await jobModule.putBlob('job-delete:enc3:720p30:5:1280x720', new Uint8Array([2]));
    await jobModule.putBlob('job-keep:source', new Uint8Array([3]));

    assert.equal(await jobModule.deleteVvshJob('job-delete'), true);
    assert.equal(await jobModule.loadVvshJob('job-delete'), undefined);
    assert.equal(await jobModule.getBlob('job-delete:source'), null);
    assert.equal(await jobModule.getBlob('job-delete:enc3:720p30:5:1280x720'), null);
    assert.ok(await jobModule.getBlob('job-keep:source'));
    assert.deepEqual((await jobModule.listVvshJobs()).map((job) => job.id), ['job-keep']);
  });

  it('clearJob discards only the current job and its blobs, leaving older history intact', async () => {
    useFakeIndexedDb();
    await jobModule.saveJob(makeJob('job-old'));
    await jobModule.saveJob(makeJob('job-current'));
    await jobModule.putBlob('job-old:source', new Uint8Array([1]));
    await jobModule.putBlob('job-current:source', new Uint8Array([2]));

    await jobModule.clearJob();
    assert.equal(await jobModule.loadJob(), undefined);
    assert.equal(await jobModule.getBlob('job-current:source'), null);
    assert.ok(await jobModule.getBlob('job-old:source'));
    assert.deepEqual((await jobModule.listVvshJobs()).map((job) => job.id), ['job-old']);
  });

  it('clamps the VVSH retries helper to 0–10 with a default of 1', () => {
    assert.equal(jobModule.clampVvshRetries(undefined), 1);
    assert.equal(jobModule.clampVvshRetries('not a number'), 1);
    assert.equal(jobModule.clampVvshRetries(-3), 0);
    assert.equal(jobModule.clampVvshRetries(2.9), 2);
    assert.equal(jobModule.clampVvshRetries(99), 10);
  });
});

describe('Upload jobs wiring', () => {
  it('adds the Upload jobs tab and switches to the VVSH workspace after a browser retry', () => {
    assert.match(publish, /import \{ UploadJobs \} from '\.\.\/components\/UploadJobs';/);
    assert.ok(publish.includes("const [tab, setTab] = useState<'file' | 'link' | 'vvsh' | 'jobs'>('vvsh');"));
    assert.ok(publish.includes('<History size={15} /> Upload jobs'));
    assert.ok(publish.includes("<UploadJobs onOpenVvsh={() => setTab('vvsh')} />"));
  });

  it('lists both sources, polls while active, and wires retries/delete/API endpoints', () => {
    assert.ok(uploadJobs.includes("api<{ jobs?: Job[] } | Job[]>('/api/jobs')"));
    assert.ok(uploadJobs.includes('listVvshJobs()'));
    assert.ok(uploadJobs.includes("source: 'server' as const"));
    assert.ok(uploadJobs.includes("source: 'vvsh' as const"));
    assert.ok(uploadJobs.includes('return combined.sort((left, right) => right.at - left.at);'));
    assert.ok(uploadJobs.includes('const serverRunning = serverJobs.some((job) => job.status === \'running\');'));
    assert.ok(uploadJobs.includes('const vvshActive = vvshJobs.some((job) => isVvshJobActive(job.id));'));
    assert.match(uploadJobs, /if \(!serverRunning && !vvshActive\) return;\s*const timer = setInterval\(\(\) => \{\s*void refresh\(\);\s*\}, POLL_MS\);/);
    assert.ok(uploadJobs.includes('const POLL_MS = 1500;'));
    assert.ok(uploadJobs.includes('`/api/jobs/${encodeURIComponent(job.id)}/retry`, { method: \'POST\' }'));
    assert.ok(uploadJobs.includes('`/api/jobs/${encodeURIComponent(job.id)}`, { method: \'PATCH\', body: { retries: value } }'));
    assert.ok(uploadJobs.includes('`/api/jobs/${encodeURIComponent(job.id)}`, { method: \'DELETE\' }'));
    assert.ok(uploadJobs.includes('retryVvshJob(job.id)'));
    assert.ok(uploadJobs.includes('onOpenVvsh(job.id)'));
    assert.ok(uploadJobs.includes('deleteVvshJob(job.id)'));
    assert.ok(uploadJobs.includes('setVvshJobRetries(job.id, retries)'));
    assert.ok(uploadJobs.includes('type="number"'));
    assert.ok(uploadJobs.includes('min={0}'));
    assert.ok(uploadJobs.includes('max={max}'));
    assert.ok(uploadJobs.includes('<RotateCcw size={14} /> Retry'));
    assert.ok(uploadJobs.includes('<Trash2 size={14} /> Delete history'));
    assert.ok(uploadJobs.includes('window.confirm'));
  });

  it('resumes a VVSH retry in VvshCompose without asking for the file or targets again', () => {
    assert.ok(vvshCompose.includes('if (saved.providerIds !== undefined) setChosenProviders(saved.providerIds);'));
    assert.ok(vvshCompose.includes('if (saved.algorithmIds !== undefined) setChosenAlgorithms(saved.algorithmIds);'));
    assert.ok(vvshCompose.includes('if (saved.meta) setMeta({ ...emptyMeta(), ...saved.meta });'));
    assert.ok(vvshCompose.includes("if (saved.thumbnail) changeThumbnail(saved.thumbnail, true);"));
    assert.ok(vvshCompose.includes('const source: Blob | null = file ?? (resuming ? await getStoredFile(`${resuming.id}:source`) : null);'));
    assert.ok(vvshCompose.includes("if (autoStarted.current || running.current || job?.status !== 'working') return;"));
    assert.ok(vvshCompose.includes('if (!enabledProviders.some((node) => chosenProviders.includes(node.id))) return;'));
    assert.ok(vvshCompose.includes('autoStarted.current = true;'));
    assert.ok(vvshCompose.includes('void run(job);'));
    assert.ok(vvshCompose.includes('providerIds: [...chosenProviders],'));
    assert.ok(vvshCompose.includes('meta: { ...meta },'));
    assert.ok(vvshCompose.includes("if (alive.current && createdId && current?.id === createdId && current.status === 'working' && attempts <= maxRetries) {"));
    assert.ok(vvshCompose.includes('stage: `Retrying after failure (attempt ${nextAttempt} of ${maxRetries + 1})`,'));
    assert.ok(vvshCompose.includes('onClick={() => void run(job ? { ...job, attempts: 0 } : job)}'));
    assert.ok(vvshCompose.includes('markVvshJobActive(id, true);'));
    assert.ok(vvshCompose.includes('markVvshJobActive(ownedActiveId, false);'));
  });
});
