// Independent checks for the Publish Upload jobs tab and VVSH job history: the tab
// wiring, the combined daemon/browser list, retry/delete/retries actions, persisted
// VVSH history helpers and retry clamping.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_VVSH_RETRIES,
  MAX_VVSH_RETRIES,
  clampVvshRetries,
} from '../../gui/src/media/vvshjobs.js';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const publish = read('gui/src/pages/Publish.tsx');
const uploadJobs = read('gui/src/components/UploadJobs.tsx');
const vvshJobs = read('gui/src/media/vvshjobs.ts');
const vvshCompose = read('gui/src/components/VvshCompose.tsx');

describe('Vvsh retry clamping', () => {
  it('defaults to one retry and clamps whole numbers to 0–10', () => {
    assert.equal(DEFAULT_VVSH_RETRIES, 1);
    assert.equal(MAX_VVSH_RETRIES, 10);
    for (const [input, expected] of [
      [undefined, 1],
      ['nope', 1],
      [Number.NaN, 1],
      [Number.POSITIVE_INFINITY, 1],
      [-5, 0],
      [-0.5, 0],
      [0, 0],
      [1, 1],
      [3, 3],
      [2.9, 2],
      ['4', 4],
      [10, 10],
      [11, 10],
      [999, 10],
    ] as const) {
      assert.equal(clampVvshRetries(input), expected, String(input));
    }
  });
});

describe('Publish Upload jobs tab', () => {
  it('adds the Upload jobs tab after Upload a file and renders UploadJobs with a VVSH handoff', () => {
    assert.ok(publish.includes("import { UploadJobs } from '../components/UploadJobs';"));
    assert.ok(publish.includes("import { CheckCircle2, Circle, CircleAlert, Film, History, ImagePlus, Link2, Loader2, Upload, UploadCloud } from 'lucide-react';"));
    assert.ok(publish.includes("const [tab, setTab] = useState<'file' | 'link' | 'vvsh' | 'jobs'>('vvsh');"));
    assert.ok(publish.includes('<History size={15} /> Upload jobs'));
    const fileTab = publish.indexOf('Upload a file');
    const jobsTab = publish.indexOf('Upload jobs');
    assert.ok(fileTab >= 0 && jobsTab > fileTab, 'the jobs tab comes after Upload a file');
    assert.ok(publish.includes('<UploadJobs onOpenVvsh={() => setTab(\'vvsh\')} />'));
    assert.match(publish, /tab === 'link' \? \(\s*<LinkTab \/>\s*\) : \(\s*<UploadJobs onOpenVvsh=\{\(\) => setTab\('vvsh'\)\} \/>\s*\)/);
  });

  it('keeps the existing Video stream, Share a link and Upload a file tabs and their defaults', () => {
    assert.ok(publish.includes("<Film size={15} /> Video stream"));
    assert.ok(publish.includes("<Link2 size={15} /> Share a link"));
    assert.ok(publish.includes("<Upload size={15} /> Upload a file"));
    assert.ok(publish.includes('<VvshCompose />'));
    assert.ok(publish.includes('<FileTab onVideo={() => setTab(\'vvsh\')} />'));
  });
});

describe('Upload jobs list and actions', () => {
  it('combines daemon jobs and this browser’s VVSH history newest-first, with a refresh and polling only while active', () => {
    assert.ok(uploadJobs.includes("api<{ jobs?: Job[] } | Job[]>('/api/jobs')"));
    assert.ok(uploadJobs.includes('listVvshJobs()'));
    assert.ok(uploadJobs.includes("source: 'server' as const"));
    assert.ok(uploadJobs.includes("source: 'vvsh' as const"));
    assert.ok(uploadJobs.includes('return combined.sort((left, right) => right.at - left.at);'));
    assert.ok(uploadJobs.includes('const serverRunning = serverJobs.some((job) => job.status === \'running\');'));
    assert.ok(uploadJobs.includes('const vvshActive = vvshJobs.some((job) => isVvshJobActive(job.id));'));
    assert.match(uploadJobs, /if \(!serverRunning && !vvshActive\) return;\s*const timer = setInterval\(\(\) => \{\s*void refresh\(\);\s*\}, POLL_MS\);/);
    assert.ok(uploadJobs.includes('const POLL_MS = 1500;'));
    assert.ok(uploadJobs.includes('{refreshing ? <Spinner /> : <RefreshCw size={14} />} Refresh'));
    assert.ok(uploadJobs.includes('<h3>Upload jobs</h3>'));
  });

  it('supports server retry, editable retries and delete through the job routes', () => {
    assert.ok(uploadJobs.includes('`/api/jobs/${encodeURIComponent(job.id)}/retry`, { method: \'POST\' }'));
    assert.ok(uploadJobs.includes('`/api/jobs/${encodeURIComponent(job.id)}`, { method: \'PATCH\', body: { retries: value } }'));
    assert.ok(uploadJobs.includes('`/api/jobs/${encodeURIComponent(job.id)}`, { method: \'DELETE\' }'));
    assert.ok(uploadJobs.includes('if (busyKey || job.status !== \'error\') return;'));
    assert.ok(uploadJobs.includes('if (busyKey || job.status === \'running\') return;'));
    assert.ok(uploadJobs.includes("if (!window.confirm(`Delete this upload job from history? The content it already published is not deleted.\\n\\n${job.title}`)) return;"));
    assert.ok(uploadJobs.includes('RetriesControl value={retries} max={JOB_MAX_RETRIES} disabled={running || busy}'));
    assert.ok(uploadJobs.includes('<span>Retries</span>'));
    assert.ok(uploadJobs.includes('aria-label="Automatic retries after a failure (0 to 10)"'));
    assert.ok(uploadJobs.includes('<span className="hint">Extra automatic attempts after a failure (0–10).</span>'));
    assert.ok(uploadJobs.includes('<RotateCcw size={14} /> Retry'));
    assert.ok(uploadJobs.includes('<Trash2 size={14} /> Delete history'));
  });

  it('supports VVSH retry that reopens Video stream, editable retries and delete of browser data', () => {
    assert.ok(uploadJobs.includes('retryVvshJob(job.id)'));
    assert.ok(uploadJobs.includes('onOpenVvsh(job.id)'));
    assert.ok(uploadJobs.includes('deleteVvshJob(job.id)'));
    assert.ok(uploadJobs.includes('setVvshJobRetries(job.id, retries)'));
    assert.ok(uploadJobs.includes("if (busyKey || job.status === 'done' || isVvshJobActive(job.id)) return;"));
    assert.ok(uploadJobs.includes('RetriesControl value={retries} max={10} disabled={active || busy}'));
    assert.ok(uploadJobs.includes('Delete this VVSH job and its saved browser data? Content it already published is not deleted.'));
    assert.ok(uploadJobs.includes('Deleting it removes'));
    assert.ok(uploadJobs.includes('those saved blobs, but never removes content that was already published.'));
    assert.ok(uploadJobs.includes('This job runs in the client daemon, so switching pages does not stop it.'));
    assert.ok(uploadJobs.includes('VVSH stream'));
    assert.ok(uploadJobs.includes('This browser'));
  });

  it('labels statuses, source badges and recovery states', () => {
    assert.ok(uploadJobs.includes("const statusLabel = running ? 'Running' : job.status === 'done' ? 'Done' : interrupted ? 'Interrupted' : 'Failed';"));
    assert.ok(uploadJobs.includes('const interrupted = job.status === \'error\' && /interrupted when/i.test(errorMessageText ?? \'\');'));
    assert.ok(uploadJobs.includes('const kindLabel = job.kind === \'external\' ? \'Link\' : \'File\';'));
    assert.ok(uploadJobs.includes('<span className="badge">Server</span>'));
    assert.ok(uploadJobs.includes('<span className="badge accent">This browser</span>'));
    assert.ok(uploadJobs.includes('<span className="badge">VVSH stream</span>'));
    assert.ok(uploadJobs.includes('Retry resumes from the source, encoded chunks and uploaded objects already kept in this browser.'));
    assert.ok(uploadJobs.includes('Interrupted — the browser stopped before this job finished. Retry resumes from the saved source and encoded/uploaded work without picking the video again.'));
  });
});

describe('VVSH job history persistence', () => {
  it('stores each job under its own key as well as the current slot, and lists newest first', () => {
    assert.ok(vvshJobs.includes("const JOB_PREFIX = 'job:';"));
    assert.ok(vvshJobs.includes('function jobKey(id: string): string {'));
    assert.ok(vvshJobs.includes('return `${JOB_PREFIX}${id}`;'));
    assert.ok(vvshJobs.includes("store.put(saved, 'current')"));
    assert.ok(vvshJobs.includes('store.put(saved, jobKey(job.id))'));
    assert.ok(vvshJobs.includes('export async function listVvshJobs(): Promise<VvshJob[]>'));
    assert.ok(vvshJobs.includes("store.getAll() as IDBRequest<unknown[]>"));
    assert.ok(vvshJobs.includes('return [...byId.values()].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));'));
  });

  it('deletes a history job with its saved blobs and keeps active jobs protected', () => {
    assert.ok(vvshJobs.includes('const activeJobs = new Set<string>();'));
    assert.ok(vvshJobs.includes('export function markVvshJobActive(id: string, active: boolean): void'));
    assert.ok(vvshJobs.includes('export function isVvshJobActive(id: string): boolean'));
    assert.ok(vvshJobs.includes('export async function deleteVvshJob(id: string): Promise<boolean>'));
    assert.ok(vvshJobs.includes('if (activeJobs.has(id)) return false;'));
    assert.ok(vvshJobs.includes('const prefix = `${id}:`;'));
    assert.ok(vvshJobs.includes('cursor.key.startsWith(prefix)'));
    assert.ok(vvshJobs.includes('await withStore(\'jobs\', \'readwrite\', (store) => store.delete(jobKey(id)));'));
    assert.ok(vvshJobs.includes('if (current?.id === id) await withStore(\'jobs\', \'readwrite\', (store) => store.delete(\'current\'));'));
    assert.ok(vvshJobs.includes('await deleteBlobsForJob(id);'));
  });

  it('prepares a non-done history job for retry with attempts reset while keeping encoded/uploaded work', () => {
    assert.ok(vvshJobs.includes('export async function retryVvshJob(id: string): Promise<VvshJob | undefined>'));
    assert.match(vvshJobs, /const prepared: VvshJob = \{\s*\.\.\.job,\s*retries: clampVvshRetries\(job\.retries \?\? DEFAULT_VVSH_RETRIES\),\s*status: 'working',/);
    assert.match(vvshJobs, /stage: 'Waiting to resume',\s*pct: 0,\s*attempts: 0,\s*error: undefined,\s*finishedAt: undefined,/);
    assert.ok(vvshJobs.includes('await saveJob(prepared);'));
    assert.ok(vvshJobs.includes("if (!job || job.status === 'done') return undefined;"));
    assert.ok(vvshJobs.includes('export async function setVvshJobRetries(id: string, retries: number): Promise<VvshJob | undefined>'));
    assert.ok(vvshJobs.includes('const updated: VvshJob = { ...job, retries: value };'));
  });

  it('wires VVSH automatic retries and resume after an Upload jobs retry', () => {
    assert.ok(vvshCompose.includes('markVvshJobActive(id, true);'));
    assert.ok(vvshCompose.includes('markVvshJobActive(ownedActiveId, false);'));
    assert.ok(vvshCompose.includes('if (resuming && isVvshJobActive(resuming.id)) return;'));
    assert.ok(vvshCompose.includes('const attempt = (resuming?.attempts ?? 0) + 1;'));
    assert.ok(vvshCompose.includes('const retryBudget = clampVvshRetries(resuming?.retries ?? DEFAULT_VVSH_RETRIES);'));
    assert.ok(vvshCompose.includes("stage: `Retrying after failure (attempt ${nextAttempt} of ${maxRetries + 1})`,"));
    assert.ok(vvshCompose.includes('retryTimer.current = setTimeout(() => {'));
    assert.ok(vvshCompose.includes('void run(jobRef.current);'));
    assert.ok(vvshCompose.includes('providerIds: [...chosenProviders],'));
    assert.ok(vvshCompose.includes('algorithmIds: [...chosenAlgorithms],'));
    assert.ok(vvshCompose.includes('meta: { ...meta },'));
    assert.ok(vvshCompose.includes('attempts: attempt,'));
    assert.ok(vvshCompose.includes('onClick={() => void run(job ? { ...job, attempts: 0 } : job)}'));
  });
});
