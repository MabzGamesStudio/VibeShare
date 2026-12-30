// Publish → Upload jobs. One newest-first list combines the client daemon's persistent
// file/link publish jobs (GET /api/jobs) with the VVSH browser workspace's IndexedDB
// history. File jobs keep running in the daemon; VVSH jobs keep their source and encoded
// data in IndexedDB, so both can be retried after leaving the page. Deleting a history
// record never deletes content that was already published.
import { AlertTriangle, CheckCircle2, Circle, CircleAlert, Loader2, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  JOB_DEFAULT_RETRIES,
  JOB_MAX_RETRIES,
  type Job,
  type JobStep,
} from '../../../src/shared/clientapi';
import { api, errorMessage } from '../api';
import {
  clampVvshRetries,
  deleteVvshJob,
  isVvshJobActive,
  listVvshJobs,
  retryVvshJob,
  setVvshJobRetries,
  type VvshJob,
} from '../media/vvshjobs';
import { useApp } from '../state';
import { watchPath } from '../util';
import { Spinner } from './ui';

const POLL_MS = 1500;

function clampServerRetries(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return JOB_DEFAULT_RETRIES;
  return Math.min(JOB_MAX_RETRIES, Math.max(0, Math.trunc(numeric)));
}

function formatWhen(value: string | number | undefined): string {
  const ms = typeof value === 'number' ? value : value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toLocaleString() : '—';
}

function jobFromAnswer(answer: unknown, fallbackId: string): Job | null {
  if (answer && typeof answer === 'object') {
    const record = answer as { job?: unknown; id?: unknown };
    const candidate = record.job && typeof record.job === 'object' ? record.job : answer;
    const job = candidate as Partial<Job>;
    if (typeof job.id === 'string' || typeof job.status === 'string') {
      return { ...(job as Job), id: typeof job.id === 'string' ? job.id : fallbackId };
    }
  }
  return null;
}

function readJobs(answer: unknown): Job[] {
  const record = answer && typeof answer === 'object' ? (answer as { jobs?: unknown }) : null;
  const list = Array.isArray(answer) ? answer : Array.isArray(record?.jobs) ? record.jobs : [];
  return list.filter((entry): entry is Job => Boolean(entry && typeof entry === 'object' && typeof (entry as Job).id === 'string'));
}

/** A compact 0–10 retries editor shared by server and VVSH jobs. It commits on blur/Enter. */
function RetriesControl({
  value,
  disabled,
  max,
  onCommit,
}: {
  value: number;
  disabled: boolean;
  max: number;
  onCommit: (value: number) => Promise<void> | void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    // Also resync when a save starts/finishes: a failed PATCH must not leave the input
    // showing a value the server (or IndexedDB) never accepted.
    setDraft(String(value));
  }, [value, disabled]);
  const commit = () => {
    const parsed = Number(draft.trim());
    const next = Number.isFinite(parsed) && draft.trim() !== '' ? Math.min(max, Math.max(0, Math.round(parsed))) : value;
    setDraft(String(next));
    if (next !== value) void onCommit(next);
  };
  return (
    <label className="upload-jobs-retries">
      <span>Retries</span>
      <input
        type="number"
        min={0}
        max={max}
        step={1}
        value={draft}
        disabled={disabled}
        aria-label="Automatic retries after a failure (0 to 10)"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
      />
    </label>
  );
}

function StepIcon({ status }: { status: JobStep['status'] }) {
  if (status === 'done') return <CheckCircle2 size={16} color="var(--ok)" />;
  if (status === 'error') return <CircleAlert size={16} color="var(--danger)" />;
  if (status === 'running') return <Loader2 size={16} className="spin" style={{ animation: 'spin 1s linear infinite' }} />;
  return <Circle size={16} color="var(--text-faint)" />;
}

function ServerJobCard({
  job,
  busy,
  onRetry,
  onDelete,
  onRetries,
}: {
  job: Job;
  busy: boolean;
  onRetry: (job: Job) => void;
  onDelete: (job: Job) => void;
  onRetries: (job: Job, retries: number) => void;
}) {
  const running = job.status === 'running';
  const errorMessageText = job.error;
  const interrupted = job.status === 'error' && /interrupted when/i.test(errorMessageText ?? '');
  const statusLabel = running ? 'Running' : job.status === 'done' ? 'Done' : interrupted ? 'Interrupted' : 'Failed';
  const tone = job.status === 'done' ? 'ok' : job.status === 'error' ? 'danger' : 'accent';
  const pct = Math.max(0, Math.min(100, Math.round((job.progress ?? 0) * 100)));
  const retries = job.retries ?? JOB_DEFAULT_RETRIES;
  const attempts = job.attempts ?? 0;
  const kindLabel = job.kind === 'external' ? 'Link' : 'File';
  return (
    <div className="card form-stack upload-jobs-card">
      <div className="row between upload-jobs-head">
        <div className="upload-jobs-title">
          <h3>{job.title}</h3>
          <span className="badge">Server</span>
          <span className="badge">{kindLabel}</span>
          <span className={`badge ${tone}`}>{statusLabel}</span>
        </div>
        <span className="mono tiny faint">{job.id}</span>
      </div>

      <div className={`progress${job.status === 'done' ? ' done' : ''}`} aria-label={`${kindLabel} upload progress`}>
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="upload-jobs-meta">
        <span>
          Progress: <strong>{pct}%</strong>
        </span>
        <span>
          Attempts: <strong>{attempts}</strong>
        </span>
        <span>
          Retries: <strong>{retries}</strong>
        </span>
        <span>Started: {formatWhen(job.startedAt)}</span>
        <span>Updated: {formatWhen(job.updatedAt ?? job.startedAt)}</span>
        {job.finishedAt && <span>Finished: {formatWhen(job.finishedAt)}</span>}
      </div>

      {job.steps?.length > 0 && (
        <div className="upload-jobs-steps">
          {job.steps.map((step, index) => (
            <div key={index} className="step">
              <StepIcon status={step.status} />
              <span>{step.label}</span>
              {step.detail && <span className="detail">{step.detail}</span>}
            </div>
          ))}
        </div>
      )}

      {job.error && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>{job.error}</div>
        </div>
      )}
      {job.result?.id && (
        <div className="upload-jobs-result">
          <Link className="button primary" to={watchPath(job.result.id)}>
            Open published content
          </Link>
          <code className="tiny faint">{job.result.id}</code>
        </div>
      )}

      <div className="row between upload-jobs-controls">
        <div className="row">
          <RetriesControl value={retries} max={JOB_MAX_RETRIES} disabled={running || busy} onCommit={(value) => onRetries(job, value)} />
          <span className="hint">Extra automatic attempts after a failure (0–10).</span>
        </div>
        <div className="row">
          {job.status === 'error' && (
            <button type="button" className="small primary" onClick={() => onRetry(job)} disabled={busy}>
              <RotateCcw size={14} /> Retry
            </button>
          )}
          <button type="button" className="small" onClick={() => onDelete(job)} disabled={running || busy}>
            <Trash2 size={14} /> Delete history
          </button>
        </div>
      </div>
      <p className="hint">This job runs in the client daemon, so switching pages does not stop it. Deleting it forgets the job/history; already-published content stays.</p>
    </div>
  );
}

function VvshJobCard({
  job,
  busy,
  providers,
  algorithms,
  onRetry,
  onDelete,
  onRetries,
}: {
  job: VvshJob;
  busy: boolean;
  providers: { id: string; name: string }[];
  algorithms: { id: string; name: string }[];
  onRetry: (job: VvshJob) => void;
  onDelete: (job: VvshJob) => void;
  onRetries: (job: VvshJob, retries: number) => void;
}) {
  const active = isVvshJobActive(job.id);
  const done = job.status === 'done';
  const statusLabel = done ? 'Done' : active ? 'Running' : job.status === 'error' ? 'Failed' : 'Interrupted';
  const tone = done ? 'ok' : job.status === 'error' ? 'danger' : active ? 'accent' : 'warn';
  const pct = Math.max(0, Math.min(100, Math.round(job.pct ?? 0)));
  const retries = clampVvshRetries(job.retries ?? JOB_DEFAULT_RETRIES);
  const attempts = job.attempts ?? 0;
  const title = job.meta?.title?.trim() || job.name;
  const providerNames = (job.providerIds ?? []).map((id) => providers.find((node) => node.id === id)?.name ?? id);
  const algorithmNames = (job.algorithmIds ?? []).map((id) => algorithms.find((node) => node.id === id)?.name ?? id);
  return (
    <div className="card form-stack upload-jobs-card">
      <div className="row between upload-jobs-head">
        <div className="upload-jobs-title">
          <h3>{title}</h3>
          <span className="badge accent">This browser</span>
          <span className="badge">VVSH stream</span>
          <span className={`badge ${tone}`}>{statusLabel}</span>
        </div>
        <span className="mono tiny faint">{job.id}</span>
      </div>

      <div className={`progress${done ? ' done' : ''}`} aria-label="VVSH browser job progress">
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="upload-jobs-meta">
        <span>
          Progress: <strong>{pct}%</strong>
        </span>
        <span>
          Stage: <strong>{job.stage || '—'}</strong>
        </span>
        <span>
          Attempts: <strong>{attempts}</strong>
        </span>
        <span>
          Retries: <strong>{retries}</strong>
        </span>
        <span>
          Encoded: <strong>{job.encoded?.length ?? 0}/{job.rows?.length ?? 0}</strong>
        </span>
        <span>
          Uploaded: <strong>{job.uploaded?.length ?? 0}</strong>
        </span>
        <span>Started: {formatWhen(job.startedAt ?? job.updatedAt)}</span>
        <span>Updated: {formatWhen(job.updatedAt)}</span>
        {job.finishedAt && <span>Finished: {formatWhen(job.finishedAt)}</span>}
      </div>
      {providerNames.length > 0 && <div className="small muted">Providers: {providerNames.join(', ')}</div>}
      {algorithmNames.length > 0 && <div className="small muted">Algorithms: {algorithmNames.join(', ')}</div>}

      {job.error && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>
            {job.error}
            {!done && !active && (
              <>
                {' '}
                Retry resumes from the source, encoded chunks and uploaded objects already kept in this browser.
              </>
            )}
          </div>
        </div>
      )}
      {!done && !active && job.status === 'working' && !job.error && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>Interrupted — the browser stopped before this job finished. Retry resumes from the saved source and encoded/uploaded work without picking the video again.</div>
        </div>
      )}
      {job.cid && (
        <div className="upload-jobs-result">
          <Link className="button primary" to={watchPath(job.cid)}>
            Open published content
          </Link>
          <code className="tiny faint">{job.cid}</code>
        </div>
      )}

      <div className="row between upload-jobs-controls">
        <div className="row">
          <RetriesControl value={retries} max={10} disabled={active || busy} onCommit={(value) => onRetries(job, value)} />
          <span className="hint">Extra automatic attempts after a failure (0–10).</span>
        </div>
        <div className="row">
          {!done && (
            <button type="button" className="small primary" onClick={() => onRetry(job)} disabled={active || busy}>
              <RotateCcw size={14} /> Retry
            </button>
          )}
          <button type="button" className="small" onClick={() => onDelete(job)} disabled={active || busy}>
            <Trash2 size={14} /> Delete history
          </button>
        </div>
      </div>
      <p className="hint">
        The video, its encoded chunks and uploaded-object hashes stay in this browser&apos;s IndexedDB so this job survives a refresh. Deleting it removes
        those saved blobs, but never removes content that was already published.
      </p>
    </div>
  );
}

export function UploadJobs({ onOpenVvsh }: { onOpenVvsh: (jobId: string) => void }) {
  const { providers, algorithms, toast } = useApp();
  const [serverJobs, setServerJobs] = useState<Job[]>([]);
  const [vvshJobs, setVvshJobs] = useState<VvshJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [vvshError, setVvshError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const serverInFlight = useRef(false);
  const vvshInFlight = useRef(false);

  const loadServerJobs = useCallback(async () => {
    if (serverInFlight.current) return;
    serverInFlight.current = true;
    try {
      const answer = await api<{ jobs?: Job[] } | Job[]>('/api/jobs');
      setServerJobs(readJobs(answer));
      setServerError(null);
    } catch (error) {
      setServerError(errorMessage(error));
    } finally {
      serverInFlight.current = false;
    }
  }, []);

  const loadVvshJobs = useCallback(async () => {
    if (vvshInFlight.current) return;
    vvshInFlight.current = true;
    try {
      setVvshJobs(await listVvshJobs());
      setVvshError(null);
    } catch (error) {
      setVvshError(errorMessage(error));
    } finally {
      vvshInFlight.current = false;
    }
  }, []);

  const refresh = useCallback(async () => {
    await Promise.all([loadServerJobs(), loadVvshJobs()]);
  }, [loadServerJobs, loadVvshJobs]);

  // Fetch on opening the tab (mount), then poll while any daemon job is running or any
  // VVSH job is active in this page. A VVSH job left "working" after a reload is not
  // active until the workspace resumes it; its Retry button is what starts that.
  useEffect(() => {
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  }, [refresh]);

  const serverRunning = serverJobs.some((job) => job.status === 'running');
  const vvshActive = vvshJobs.some((job) => isVvshJobActive(job.id));
  useEffect(() => {
    if (!serverRunning && !vvshActive) return;
    const timer = setInterval(() => {
      void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [serverRunning, vvshActive, refresh]);

  const items = useMemo(() => {
    const combined = [
      ...serverJobs.map((job) => ({
        source: 'server' as const,
        job,
        at: Date.parse(job.updatedAt ?? job.startedAt) || 0,
      })),
      ...vvshJobs.map((job) => ({
        source: 'vvsh' as const,
        job,
        at: job.updatedAt || job.startedAt || 0,
      })),
    ];
    return combined.sort((left, right) => right.at - left.at);
  }, [serverJobs, vvshJobs]);

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  };

  const retryServer = async (job: Job) => {
    if (busyKey || job.status !== 'error') return;
    setBusyKey(`server:${job.id}`);
    try {
      const answer = await api<Job | { job: Job }>(`/api/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST' });
      const updated = jobFromAnswer(answer, job.id);
      if (updated) {
        setServerJobs((current) => current.map((item) => (item.id === job.id ? { ...item, ...updated } : item)));
      } else {
        await loadServerJobs();
      }
      toast('Retrying the upload job.', 'info');
    } catch (error) {
      toast(errorMessage(error), 'error');
      await loadServerJobs();
    } finally {
      setBusyKey(null);
    }
  };

  const deleteServer = async (job: Job) => {
    if (busyKey || job.status === 'running') return;
    if (!window.confirm(`Delete this upload job from history? The content it already published is not deleted.\n\n${job.title}`)) return;
    setBusyKey(`server:${job.id}`);
    try {
      await api(`/api/jobs/${encodeURIComponent(job.id)}`, { method: 'DELETE' });
      setServerJobs((current) => current.filter((item) => item.id !== job.id));
    } catch (error) {
      toast(errorMessage(error), 'error');
      await loadServerJobs();
    } finally {
      setBusyKey(null);
    }
  };

  const saveServerRetries = async (job: Job, retries: number) => {
    if (busyKey || job.status === 'running') return;
    const value = clampServerRetries(retries);
    if (value === (job.retries ?? JOB_DEFAULT_RETRIES)) return;
    setBusyKey(`server:${job.id}`);
    try {
      const answer = await api<Job | { job: Job }>(`/api/jobs/${encodeURIComponent(job.id)}`, { method: 'PATCH', body: { retries: value } });
      const updated = jobFromAnswer(answer, job.id);
      if (updated) {
        setServerJobs((current) => current.map((item) => (item.id === job.id ? { ...item, ...updated } : item)));
      } else {
        await loadServerJobs();
      }
    } catch (error) {
      toast(errorMessage(error), 'error');
      await loadServerJobs();
    } finally {
      setBusyKey(null);
    }
  };

  const retryVvsh = async (job: VvshJob) => {
    if (busyKey || job.status === 'done' || isVvshJobActive(job.id)) return;
    setBusyKey(`vvsh:${job.id}`);
    try {
      const prepared = await retryVvshJob(job.id);
      if (!prepared) {
        toast('That VVSH job is no longer available to retry.', 'error');
        await loadVvshJobs();
        return;
      }
      setVvshJobs((current) => current.map((item) => (item.id === job.id ? prepared : item)));
      // The job is now the current IndexedDB job with status "working"; VvshCompose
      // loads it on mount and its auto-resume path starts the run without the video picker.
      onOpenVvsh(job.id);
    } catch (error) {
      toast(errorMessage(error), 'error');
      await loadVvshJobs();
    } finally {
      setBusyKey(null);
    }
  };

  const deleteVvsh = async (job: VvshJob) => {
    if (busyKey || isVvshJobActive(job.id)) return;
    if (!window.confirm(`Delete this VVSH job and its saved browser data? Content it already published is not deleted.\n\n${job.name}`)) return;
    setBusyKey(`vvsh:${job.id}`);
    try {
      const removed = await deleteVvshJob(job.id);
      if (!removed) {
        toast('That VVSH job is still running or no longer exists.', 'error');
        await loadVvshJobs();
        return;
      }
      setVvshJobs((current) => current.filter((item) => item.id !== job.id));
    } catch (error) {
      toast(errorMessage(error), 'error');
      await loadVvshJobs();
    } finally {
      setBusyKey(null);
    }
  };

  const saveVvshRetries = async (job: VvshJob, retries: number) => {
    if (busyKey || isVvshJobActive(job.id)) return;
    setBusyKey(`vvsh:${job.id}`);
    try {
      const updated = await setVvshJobRetries(job.id, retries);
      if (updated) {
        setVvshJobs((current) => current.map((item) => (item.id === job.id ? updated : item)));
      } else {
        await loadVvshJobs();
      }
    } catch (error) {
      toast(errorMessage(error), 'error');
      await loadVvshJobs();
    } finally {
      setBusyKey(null);
    }
  };

  const busy = busyKey !== null;
  const providerOptions = providers.map((node) => ({ id: node.id, name: node.name }));
  const algorithmOptions = algorithms.map((node) => ({ id: node.id, name: node.name }));

  return (
    <div className="upload-jobs">
      <div className="upload-jobs-header">
        <div>
          <h3>Upload jobs</h3>
          <p className="small muted">
            Every publish job from this device&apos;s daemon and every VVSH job kept in this browser, newest first. File jobs continue on the daemon and
            VVSH work keeps its source and encoded data in IndexedDB while you visit other pages; failed jobs can be retried without starting over.
          </p>
        </div>
        <div className="upload-jobs-header-actions">
          {items.length > 0 && (
            <span className="badge">
              {items.length} job{items.length === 1 ? '' : 's'}
            </span>
          )}
          <button type="button" className="small" onClick={() => void refreshAll()} disabled={refreshing || busy}>
            {refreshing ? <Spinner /> : <RefreshCw size={14} />} Refresh
          </button>
        </div>
      </div>

      {serverError && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>The client&apos;s upload job list could not be read: {serverError}</div>
        </div>
      )}
      {vvshError && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>This browser&apos;s VVSH history could not be read: {vvshError}</div>
        </div>
      )}

      {loading ? (
        <div className="upload-jobs-empty">
          <Spinner /> Loading upload jobs…
        </div>
      ) : items.length === 0 ? (
        <div className="upload-jobs-empty">
          <p>No upload jobs yet. File and link publishes appear here while the daemon runs them, and VVSH browser jobs appear as soon as you start one in Video stream.</p>
        </div>
      ) : (
        <div className="upload-jobs-list">
          {items.map((item) =>
            item.source === 'server' ? (
              <ServerJobCard
                key={`server:${item.job.id}`}
                job={item.job}
                busy={busy}
                onRetry={(job) => void retryServer(job)}
                onDelete={(job) => void deleteServer(job)}
                onRetries={(job, value) => void saveServerRetries(job, value)}
              />
            ) : (
              <VvshJobCard
                key={`vvsh:${item.job.id}`}
                job={item.job}
                busy={busy}
                providers={providerOptions}
                algorithms={algorithmOptions}
                onRetry={(job) => void retryVvsh(job)}
                onDelete={(job) => void deleteVvsh(job)}
                onRetries={(job, value) => void saveVvshRetries(job, value)}
              />
            )
          )}
        </div>
      )}

      <p className="hint">
        Retry resumes a failed job with the data already kept (the daemon&apos;s persisted payload for file/link jobs; this browser&apos;s source, encoded
        chunks and uploaded-object hashes for VVSH jobs). Deleting history only forgets the job and its saved working data; published content is never
        deleted here.
      </p>
    </div>
  );
}
