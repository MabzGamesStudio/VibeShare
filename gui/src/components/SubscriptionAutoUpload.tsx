// Auto-uploader form for the subscriptions info modal. An algorithm node watches the
// subscriptions on this page, finds recent subscriber content, optionally transforms its
// URLs, and submits it to a provider node on a schedule. The client signs the delegation
// for the chosen provider account; anonymous provider accounts cannot sign one.
import { AlertTriangle, Check, Play, RefreshCw, Save, Square } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SOURCE_CATALOG } from '../../../src/algorithm/sources';
import type { NodeEntry } from '../../../src/shared/clientapi';
import type { AutoUploadJob, AutoUploadJobPatch } from '../../../src/shared/protocol/automation';
import { api, errorMessage } from '../api';
import { useApp } from '../state';
import { Chips, Spinner, toggle } from './ui';

const PLATFORM_KEYS = SOURCE_CATALOG.map((source) => source.key);
const PLATFORM_LABELS: Record<string, string> = Object.fromEntries(SOURCE_CATALOG.map((source) => [source.key, source.name]));

const TRANSFORMER_EXAMPLE = `// Optional: turn a content page URL into the direct download URL for the provider.
// Input: { url, platform, creatorId, creatorName, title, contentId, contentKey }
// Comments are allowed. Return the URL to download, or input.url unchanged.
function transform(input) {
  const m = input.url.match(/^https:\\/\\/mabz\\.site\\/user\\/interface\\.html\\?id=(\\d+)$/);
  return m ? 'https://mabz.site/content/' + m[1] : input.url;
}`;

type ValidationKind = 'syntax' | 'test';

interface ValidationState {
  signature: string;
  kind: ValidationKind;
  ok: boolean;
  output?: string;
  error?: string;
}

function readJobs(answer: unknown): AutoUploadJob[] {
  if (Array.isArray(answer)) return answer as AutoUploadJob[];
  if (answer && typeof answer === 'object' && Array.isArray((answer as { jobs?: unknown }).jobs)) {
    return (answer as { jobs: AutoUploadJob[] }).jobs;
  }
  return [];
}

/** The job for a provider node: bridge/algorithm ids can be the node id or its ref. */
function jobMatchesProvider(job: AutoUploadJob, provider: NodeEntry): boolean {
  if (job.providerId === provider.id || job.providerId === provider.ref) return true;
  if (job.providerRef === provider.id || job.providerRef === provider.ref) return true;
  return Boolean(provider.accountId && job.providerAccount === provider.accountId);
}

function jobProviderName(job: AutoUploadJob, providers: NodeEntry[]): string {
  const byRef = providers.find(
    (node) => node.id === job.providerId || node.id === job.providerRef || node.ref === job.providerRef || node.ref === job.providerId
  );
  return byRef?.name ?? job.providerRef ?? job.providerId ?? 'Provider';
}

function autoUploadFee(algorithm: NodeEntry | undefined): number {
  // Algorithm node pricing.autoUpload; fall back to the documented default of 10 while
  // an older algorithm node (or the shared type) has no such field.
  return (algorithm?.info?.pricing as { autoUpload?: number } | undefined)?.autoUpload ?? 10;
}

function formatWhen(iso: string | undefined): string {
  if (!iso) return 'never';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function SubscriptionAutoUpload({ active }: { active: boolean }) {
  const { state, providers, algorithms, toast } = useApp();
  const subscriptions = state?.subscriptions ?? [];
  const creators = useMemo(() => subscriptions.map((subscription) => subscription.id), [subscriptions]);
  const enabledAlgorithms = useMemo(() => algorithms.filter((node) => node.enabled), [algorithms]);
  const enabledProviders = useMemo(() => providers.filter((node) => node.enabled), [providers]);
  // Provider accounts must be key-based: the client signs an auto-upload delegation for
  // the provider account, and an anonymous token cannot sign. Keep anonymous entries
  // visible but disabled so the reason is clear.
  const eligibleProviders = useMemo(() => enabledProviders.filter((node) => node.auth !== 'anonymous'), [enabledProviders]);

  const [algorithmNodeId, setAlgorithmNodeId] = useState('');
  const [providerNodeId, setProviderNodeId] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [allPlatforms, setAllPlatforms] = useState(true);
  const [platforms, setPlatforms] = useState<string[]>([]);
  const [intervalHours, setIntervalHours] = useState(1);
  const [count, setCount] = useState(10);
  const [skipNative, setSkipNative] = useState(true);
  const [transformer, setTransformer] = useState(TRANSFORMER_EXAMPLE);
  const [testUrl, setTestUrl] = useState('https://mabz.site/user/interface.html?id=123');
  const [jobs, setJobs] = useState<AutoUploadJob[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsLoadedFor, setJobsLoadedFor] = useState('');
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionJobId, setActionJobId] = useState<string | null>(null);
  const [validationKind, setValidationKind] = useState<ValidationKind | null>(null);
  const [validation, setValidation] = useState<ValidationState | null>(null);
  const hydratedRef = useRef('');

  useEffect(() => {
    setAlgorithmNodeId((current) =>
      enabledAlgorithms.some((node) => node.id === current) ? current : (enabledAlgorithms[0]?.id ?? '')
    );
  }, [enabledAlgorithms]);

  useEffect(() => {
    setProviderNodeId((current) => (eligibleProviders.some((node) => node.id === current) ? current : (eligibleProviders[0]?.id ?? '')));
  }, [eligibleProviders]);

  const selectedAlgorithm = enabledAlgorithms.find((node) => node.id === algorithmNodeId);
  const selectedProvider = enabledProviders.find((node) => node.id === providerNodeId);
  const providerKeyBased = Boolean(selectedProvider && selectedProvider.auth !== 'anonymous');
  const fee = autoUploadFee(selectedAlgorithm);
  const providerPricing = selectedProvider?.info?.type === 'provider' ? selectedProvider.info.pricing : undefined;

  const fetchJobs = useCallback(async (algorithmId: string): Promise<AutoUploadJob[]> => {
    if (!algorithmId) return [];
    const answer = await api<{ jobs?: AutoUploadJob[] } | AutoUploadJob[]>(
      `/api/auto-upload/jobs?algorithmNodeId=${encodeURIComponent(algorithmId)}`
    );
    return readJobs(answer);
  }, []);

  useEffect(() => {
    if (!active) return;
    if (!algorithmNodeId) {
      setJobs([]);
      setJobsLoadedFor('');
      setJobsError(null);
      setJobsLoading(false);
      return;
    }
    let cancelled = false;
    setJobs([]);
    setJobsLoadedFor('');
    setJobsError(null);
    setJobsLoading(true);
    void fetchJobs(algorithmNodeId)
      .then((list) => {
        if (cancelled) return;
        setJobs(list);
        setJobsLoadedFor(algorithmNodeId);
      })
      .catch((error) => {
        if (!cancelled) setJobsError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setJobsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, algorithmNodeId, fetchJobs]);

  const jobsReady = Boolean(algorithmNodeId) && jobsLoadedFor === algorithmNodeId && !jobsLoading && !jobsError;
  const jobsCurrent = jobsLoadedFor === algorithmNodeId ? jobs : [];
  const existingJob = selectedProvider ? jobsCurrent.find((job) => jobMatchesProvider(job, selectedProvider)) ?? null : null;

  // Selecting a different algorithm/provider means the form now describes that pair:
  // clear stale messages and allow the existing job (if any) to be loaded into the form.
  useEffect(() => {
    hydratedRef.current = '';
    setFormError(null);
    setActionError(null);
    setValidation(null);
  }, [algorithmNodeId, providerNodeId]);

  // When the selected provider changes, load that provider's existing job settings into
  // the form once the job list has arrived. The ref prevents a later refresh (for
  // example after Run now) from overwriting edits the user is making.
  useEffect(() => {
    if (!active || !jobsReady || !algorithmNodeId || !selectedProvider) return;
    const key = `${algorithmNodeId}|${selectedProvider.id}`;
    if (hydratedRef.current === key) return;
    hydratedRef.current = key;
    const existing = jobs.find((job) => jobMatchesProvider(job, selectedProvider));
    if (!existing) return;
    setAuthorized(Boolean(existing.authorized));
    setIntervalHours(Number.isFinite(existing.intervalHours) && existing.intervalHours > 0 ? existing.intervalHours : 1);
    setCount(Number.isFinite(existing.count) && existing.count > 0 ? Math.floor(existing.count) : 10);
    setSkipNative(existing.skipNativeCid !== false);
    setTransformer(typeof existing.transformer === 'string' ? existing.transformer : '');
    const existingPlatforms = Array.isArray(existing.platforms) ? existing.platforms : [];
    setAllPlatforms(existingPlatforms.length === 0);
    setPlatforms(existingPlatforms);
    setValidation(null);
  }, [active, jobsReady, algorithmNodeId, selectedProvider, jobs]);

  const changeInterval = (raw: string) => {
    const next = Number(raw);
    setIntervalHours(Number.isFinite(next) ? Math.max(1, Math.min(720, Math.round(next))) : 1);
  };

  const changeCount = (raw: string) => {
    const next = Math.floor(Number(raw) || 0);
    setCount(Math.min(100, Math.max(1, next || 1)));
  };

  const changeAllPlatforms = (next: boolean) => {
    setAllPlatforms(next);
    if (!next && platforms.length === 0) setPlatforms(PLATFORM_KEYS.slice());
  };

  const refreshJobs = async () => {
    if (!algorithmNodeId || jobsLoading) return;
    setJobsLoading(true);
    setJobsError(null);
    try {
      const list = await fetchJobs(algorithmNodeId);
      setJobs(list);
      setJobsLoadedFor(algorithmNodeId);
    } catch (error) {
      setJobsError(errorMessage(error));
    } finally {
      setJobsLoading(false);
    }
  };

  const saveJob = async () => {
    if (!selectedAlgorithm || !selectedProvider || !providerKeyBased || saving) return;
    setSaving(true);
    setFormError(null);
    try {
      // Read the jobs list again just before creating/updating: this is what decides
      // whether the save is a free update (PATCH) or a new job with a fee (POST).
      let currentJobs: AutoUploadJob[];
      try {
        currentJobs = await fetchJobs(algorithmNodeId);
      } catch (error) {
        setJobsError(errorMessage(error));
        setFormError(`Could not check existing auto-uploader jobs: ${errorMessage(error)}`);
        return;
      }
      setJobs(currentJobs);
      setJobsLoadedFor(algorithmNodeId);
      setJobsError(null);
      const existing = currentJobs.find((job) => jobMatchesProvider(job, selectedProvider)) ?? null;
      const nextPlatforms = allPlatforms ? [] : platforms;
      const transformerValue = transformer.trim() ? transformer : '';

      if (existing) {
        const patch: AutoUploadJobPatch & { algorithmNodeId: string } = {
          algorithmNodeId,
          creators,
          platforms: nextPlatforms,
          intervalHours,
          count,
          skipNativeCid: skipNative,
          transformer: transformerValue,
          authorized: true,
          enabled: true,
        };
        await api<{ job: AutoUploadJob }>(`/api/auto-upload/jobs/${encodeURIComponent(existing.id)}`, { method: 'PATCH', body: patch });
        toast('Auto-uploader job updated (no job fee)', 'success');
      } else {
        const answer = await api<{ job: AutoUploadJob; charged?: number }>('/api/auto-upload/jobs', {
          method: 'POST',
          body: {
            algorithmNodeId,
            providerNodeId: selectedProvider.id,
            creators,
            platforms: nextPlatforms,
            intervalHours,
            count,
            skipNativeCid: skipNative,
            ...(transformerValue ? { transformer: transformerValue } : {}),
            authorized: true,
            enabled: true,
          },
        });
        const charged = typeof answer?.charged === 'number' ? answer.charged : fee;
        toast(
          charged > 0
            ? `Auto-uploader job created (${charged.toLocaleString()} credit${charged === 1 ? '' : 's'} charged)`
            : 'Auto-uploader job created',
          'success'
        );
      }
      try {
        const list = await fetchJobs(algorithmNodeId);
        setJobs(list);
        setJobsLoadedFor(algorithmNodeId);
        setJobsError(null);
      } catch (error) {
        setJobsError(errorMessage(error));
      }
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const runJob = async (job: AutoUploadJob) => {
    if (actionJobId || saving) return;
    setActionJobId(job.id);
    setActionError(null);
    try {
      await api<{ job: AutoUploadJob }>(`/api/auto-upload/jobs/${encodeURIComponent(job.id)}/run`, {
        method: 'POST',
        body: { algorithmNodeId },
      });
      toast('Auto-uploader run requested', 'success');
      try {
        const list = await fetchJobs(algorithmNodeId);
        setJobs(list);
        setJobsLoadedFor(algorithmNodeId);
        setJobsError(null);
      } catch (error) {
        setJobsError(errorMessage(error));
      }
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setActionJobId(null);
    }
  };

  const stopJob = async (job: AutoUploadJob) => {
    if (actionJobId || saving) return;
    setActionJobId(job.id);
    setActionError(null);
    try {
      await api<{ ok?: boolean }>(`/api/auto-upload/jobs/${encodeURIComponent(job.id)}?algorithmNodeId=${encodeURIComponent(algorithmNodeId)}`, {
        method: 'DELETE',
      });
      toast('Auto-uploader job stopped', 'success');
      try {
        const list = await fetchJobs(algorithmNodeId);
        setJobs(list);
        setJobsLoadedFor(algorithmNodeId);
        setJobsError(null);
      } catch (error) {
        setJobsError(errorMessage(error));
      }
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setActionJobId(null);
    }
  };

  const validationSignature = `${algorithmNodeId}|${transformer}|${testUrl}`;
  const shownValidation = validation?.signature === validationSignature ? validation : null;

  const validateTransformer = async (kind: ValidationKind) => {
    if (!algorithmNodeId || validationKind) return;
    if (kind === 'test' && !testUrl.trim()) {
      setValidation({ signature: validationSignature, kind, ok: false, error: 'Enter a URL to test.' });
      return;
    }
    setValidation(null);
    setValidationKind(kind);
    try {
      const body: { algorithmNodeId: string; code: string; input?: { url: string } } = { algorithmNodeId, code: transformer };
      if (kind === 'test') body.input = { url: testUrl.trim() };
      const answer = await api<{ ok?: boolean; output?: string; error?: string }>('/api/auto-upload/validate', { body });
      setValidation({
        signature: validationSignature,
        kind,
        ok: Boolean(answer?.ok),
        output: typeof answer?.output === 'string' ? answer.output : undefined,
        error: typeof answer?.error === 'string' ? answer.error : undefined,
      });
    } catch (error) {
      setValidation({ signature: validationSignature, kind, ok: false, error: errorMessage(error) });
    } finally {
      setValidationKind(null);
    }
  };

  const canSave = Boolean(
    selectedAlgorithm &&
      providerKeyBased &&
      algorithmNodeId &&
      providerNodeId &&
      creators.length > 0 &&
      authorized &&
      (allPlatforms || platforms.length > 0) &&
      jobsReady &&
      !saving
  );

  return (
    <div className="form-stack subscriptions-tools-auto">
      <p className="small muted">
        Schedule an algorithm node to watch the creators you subscribe to and submit their newest content to a provider node. Each run uses
        the subscriptions on this page as its creators.
      </p>

      {subscriptions.length === 0 && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>You have no subscriptions yet. Follow creators first; the auto-uploader has no creators to watch until then.</div>
        </div>
      )}

      <section className="subscriptions-tools-section">
        <h3>Service</h3>
        <div className="form-grid">
          <label className="field">
            Algorithm node
            <select value={algorithmNodeId} onChange={(e) => setAlgorithmNodeId(e.target.value)} disabled={enabledAlgorithms.length === 0}>
              {enabledAlgorithms.length === 0 ? (
                <option value="">No enabled algorithm nodes</option>
              ) : (
                enabledAlgorithms.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name}
                    {node.status.online ? '' : ' (offline)'}
                  </option>
                ))
              )}
            </select>
            <span className="hint">The algorithm node runs the schedule and charges the job fee. Its enabled pricing is used below.</span>
          </label>
          <label className="field">
            Provider node
            <select value={providerNodeId} onChange={(e) => setProviderNodeId(e.target.value)} disabled={enabledProviders.length === 0}>
              <option value="">
                {enabledProviders.length === 0
                  ? 'No enabled provider nodes'
                  : eligibleProviders.length === 0
                    ? 'No key-based provider account available'
                    : 'Choose a provider…'}
              </option>
              {enabledProviders.map((node) => (
                <option key={node.id} value={node.id} disabled={node.auth === 'anonymous'}>
                  {node.name}
                  {node.auth === 'anonymous' ? ' — anonymous (key auth required)' : ''}
                  {node.status.online ? '' : ' (offline)'}
                </option>
              ))}
            </select>
            <span className="hint">
              Key-based provider authentication is required: the client signs an auto-upload delegation for this provider account. Anonymous provider
              accounts can't delegate, so they are disabled here.
            </span>
          </label>
        </div>
        {enabledProviders.length > 0 && eligibleProviders.length === 0 && (
          <div className="banner warn small">
            <AlertTriangle size={16} />
            <div>
              Every enabled provider uses an anonymous account. Add or switch a provider to a key-based account (identity or pseudonym) in Nodes
              before using the auto-uploader. Anonymous accounts can't delegate the signed job.
            </div>
          </div>
        )}
        <div className="subscriptions-tools-creators hint">
          <strong>Creators:</strong>{' '}
          {creators.length === 0
            ? 'none — add subscriptions on this page first.'
            : `${creators.length} subscription${creators.length === 1 ? '' : 's'} from this page${
                subscriptions.length <= 6 ? ` (${subscriptions.map((subscription) => subscription.name).join(', ')})` : ''
              }.`}
        </div>
        <label className="subscriptions-tools-check">
          <input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} />
          <span>
            I am authorized to download this subscriber content — for example, it is my own content, or I have the creator’s permission to
            download and republish it. I understand the provider account may be charged for the transfer.
          </span>
        </label>
        {!authorized && <span className="hint">This acknowledgement is required before saving a job.</span>}
      </section>

      <section className="subscriptions-tools-section">
        <h3>Schedule and content</h3>
        <div className="form-grid">
          <label className="field">
            Interval (hours)
            <input type="number" min={1} step={1} value={intervalHours} max={720} onChange={(e) => changeInterval(e.target.value)} />
            <span className="hint">How often the algorithm node runs this job, from 1 to 720 hours. Default is every 1 hour.</span>
          </label>
          <label className="field">
            Pieces per run
            <input type="number" min={1} step={1} value={count} max={100} onChange={(e) => changeCount(e.target.value)} />
            <span className="hint">How many of the newest eligible pieces of content to upload each run, from 1 to 100.</span>
          </label>
        </div>
        <div className="subscriptions-tools-platforms">
          <span className="subscriptions-tools-label">Platforms</span>
          <label className="subscriptions-tools-inline-check">
            <input type="checkbox" checked={allPlatforms} onChange={(e) => changeAllPlatforms(e.target.checked)} />
            <span>All platforms</span>
          </label>
          {!allPlatforms && (
            <>
              <Chips options={PLATFORM_KEYS} selected={platforms} onToggle={(value) => setPlatforms((current) => toggle(current, value))} labels={PLATFORM_LABELS} />
              {platforms.length === 0 && <span className="hint">Choose at least one platform, or switch All platforms back on.</span>}
            </>
          )}
          <span className="hint">
            {allPlatforms
              ? 'Content from every source platform is eligible.'
              : `${platforms.length} of ${PLATFORM_KEYS.length} source platforms selected.`}
          </span>
        </div>
        <label className="subscriptions-tools-inline-check">
          <input type="checkbox" checked={skipNative} onChange={(e) => setSkipNative(e.target.checked)} />
          <span>Don't redownload if content already has a VibeShare native cid</span>
        </label>
        <span className="hint">When on, content already published on VibeShare is skipped and does not count toward the pieces per run.</span>
      </section>

      <section className="subscriptions-tools-section">
        <h3>URL transformer</h3>
        <p className="small muted">
          Optional. The algorithm node passes each content page URL through this function and submits the returned URL to the provider. The
          input object is <code>{'{url, platform, creatorId, creatorName, title, contentId, contentKey}'}</code>.
        </p>
        <label className="field">
          JavaScript function
          <textarea
            className="subscriptions-tools-transformer"
            rows={10}
            value={transformer}
            onChange={(e) => setTransformer(e.target.value)}
            spellCheck={false}
            aria-label="URL transformer JavaScript"
          />
          <span className="hint">
            Must define <code>function transform(input)</code>. Comments are allowed. Leave empty for no transformation. The example maps a
            mabz.site interface URL to its content URL; edit it or clear it.
          </span>
        </label>
        <label className="field">
          Test input URL
          <input type="url" value={testUrl} onChange={(e) => setTestUrl(e.target.value)} placeholder="https://example.com/page" />
          <span className="hint">The Test button sends only <code>{'{url}'}</code> as the input. A run supplies all the fields listed above.</span>
        </label>
        <div className="row subscriptions-tools-transform-actions">
          <button type="button" className="small" disabled={!algorithmNodeId || validationKind !== null} onClick={() => void validateTransformer('syntax')}>
            {validationKind === 'syntax' ? <Spinner /> : <Check size={14} />} Check syntax
          </button>
          <button type="button" className="small" disabled={!algorithmNodeId || validationKind !== null} onClick={() => void validateTransformer('test')}>
            {validationKind === 'test' ? <Spinner /> : <Play size={14} />} Test
          </button>
          <button
            type="button"
            className="small"
            disabled={validationKind !== null}
            onClick={() => {
              setTransformer(TRANSFORMER_EXAMPLE);
              setValidation(null);
            }}
          >
            Use example
          </button>
          <button
            type="button"
            className="small"
            disabled={validationKind !== null}
            onClick={() => {
              setTransformer('');
              setValidation(null);
            }}
          >
            Clear
          </button>
          {!algorithmNodeId && <span className="hint">Choose an algorithm node to validate the transformer.</span>}
        </div>
        {shownValidation &&
          (shownValidation.ok ? (
            shownValidation.kind === 'syntax' ? (
              <div className="banner info small">
                <Check size={16} />
                <div>Syntax OK — the transformer compiles.</div>
              </div>
            ) : (
              <div className="subscriptions-tools-validation-ok">
                <div className="row between">
                  <strong>Test output</strong>
                  <span className="badge accent">Test passed</span>
                </div>
                <pre className="subscriptions-tools-output">{shownValidation.output ?? '(no URL returned)'}</pre>
              </div>
            )
          ) : (
            <div className="banner danger small">
              <AlertTriangle size={16} />
              <div>
                <strong>{shownValidation.kind === 'test' ? 'Compile or test error:' : 'Syntax error:'}</strong>{' '}
                {shownValidation.error ?? 'The transformer could not be validated.'}
              </div>
            </div>
          ))}
      </section>

      <section className="subscriptions-tools-section">
        <h3>Cost and authorization</h3>
        <div className="subscriptions-tools-cost">
          <div>
            <strong>Algorithm job fee:</strong>{' '}
            {selectedAlgorithm ? (
              <>
                {fee.toLocaleString()} credit{fee === 1 ? '' : 's'} when a new job is created. Updating an existing job for the same provider
                does not charge the fee again.
              </>
            ) : (
              'Choose an algorithm node to see its auto-upload job fee.'
            )}
          </div>
          <div className="hint">
            Provider cost note: download, conversion and storage charges are set and billed separately by{' '}
            {selectedProvider?.name ?? 'the provider node'} under its own pricing; they are not part of the algorithm node’s job fee.
            {providerPricing && (
              <>
                {' '}
                Its listing currently shows {providerPricing.manifest} credit{providerPricing.manifest === 1 ? '' : 's'} per manifest and{' '}
                {providerPricing.upload.mode === 'closed'
                  ? 'uploads closed'
                  : `${providerPricing.upload.perMiB} credit${providerPricing.upload.perMiB === 1 ? '' : 's'}/MiB upload (${providerPricing.upload.mode})`}
                .
              </>
            )}
          </div>
        </div>
        {jobsError && (
          <div className="banner danger small">
            <AlertTriangle size={16} />
            <div>
              Could not load auto-uploader jobs for this algorithm node: {jobsError}{' '}
              <button type="button" className="small" onClick={() => void refreshJobs()} disabled={jobsLoading}>
                <RefreshCw size={14} /> Retry
              </button>
            </div>
          </div>
        )}
        {jobsLoading && !jobsError && (
          <span className="hint">
            <Spinner /> Checking existing auto-uploader jobs…
          </span>
        )}
        {jobsReady && existingJob && (
          <div className="banner info small">
            <Check size={16} />
            <div>
              An existing job for {selectedProvider?.name ?? 'this provider'} will be updated; the job fee is not charged again. Its current
              settings were loaded above.
            </div>
          </div>
        )}
        {jobsReady && !existingJob && selectedProvider && (
          <span className="hint">No existing job for this provider: saving creates a new job and charges the job fee.</span>
        )}
        {formError && (
          <div className="banner danger small">
            <AlertTriangle size={16} />
            <div>{formError}</div>
          </div>
        )}
        <div className="row">
          <button
            type="button"
            className="primary"
            disabled={!canSave}
            onClick={() => void saveJob()}
            title={jobsError ? 'Refresh jobs before saving' : undefined}
          >
            {saving ? <Spinner /> : <Save size={16} />}{' '}
            {saving
              ? 'Saving…'
              : !jobsReady
                ? 'Save job'
                : existingJob
                  ? 'Save changes (no fee)'
                  : `Create job · ${fee.toLocaleString()} credit${fee === 1 ? '' : 's'}`}
          </button>
          {!canSave && (
            <span className="hint">
              {!selectedAlgorithm
                ? 'Choose an enabled algorithm node.'
                : !providerKeyBased
                  ? 'Choose an enabled provider node with a key-based account.'
                  : creators.length === 0
                    ? 'Add subscriptions on this page first.'
                    : !authorized
                      ? 'Tick the authorization acknowledgement.'
                      : !allPlatforms && platforms.length === 0
                        ? 'Choose at least one platform or All platforms.'
                        : jobsError
                          ? 'Refresh the job list before saving.'
                          : jobsLoading
                            ? 'Waiting for the existing jobs check.'
                            : ''}
            </span>
          )}
        </div>
      </section>

      <section className="subscriptions-tools-section">
        <div className="row between">
          <div>
            <h3>Active jobs</h3>
            <span className="hint">
              {selectedAlgorithm
                ? `Jobs on ${selectedAlgorithm.name} for this account.`
                : 'Choose an algorithm node to see its jobs.'}
            </span>
          </div>
          <button type="button" className="small" disabled={!algorithmNodeId || jobsLoading} onClick={() => void refreshJobs()}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
        {jobsLoading && jobs.length === 0 && (
          <span className="hint">
            <Spinner /> Loading jobs…
          </span>
        )}
        {jobsError && <span className="hint">The job list could not be loaded above; use Retry or Refresh.</span>}
        {jobsReady && jobs.length === 0 && (
          <p className="small muted">No auto-uploader jobs exist on {selectedAlgorithm?.name ?? 'this algorithm node'} yet.</p>
        )}
        {actionError && (
          <div className="banner danger small">
            <AlertTriangle size={16} />
            <div>{actionError}</div>
          </div>
        )}
        {jobsReady && jobs.length > 0 && (
          <div className="subscriptions-tools-job-list">
            {jobs.map((job) => (
              <div key={job.id} className="subscriptions-tools-job">
                <div className="row between subscriptions-tools-job-head">
                  <div>
                    <strong>{jobProviderName(job, providers)}</strong>{' '}
                    <span className={`badge ${job.enabled ? 'accent' : ''}`}>{job.enabled ? 'active' : 'disabled'}</span>
                    {job.running && <span className="badge accent">running</span>}
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="small"
                      disabled={actionJobId !== null || saving || job.running}
                      onClick={() => void runJob(job)}
                      title={job.running ? 'This job is already running' : 'Run this job now'}
                    >
                      {actionJobId === job.id ? <Spinner /> : <Play size={14} />} Run now
                    </button>
                    <button
                      type="button"
                      className="small danger"
                      disabled={actionJobId !== null || saving}
                      onClick={() => void stopJob(job)}
                      title="Stop and delete this auto-uploader job"
                    >
                      {actionJobId === job.id ? <Spinner /> : <Square size={13} />} Stop
                    </button>
                  </div>
                </div>
                <div className="subscriptions-tools-job-meta">
                  <span>
                    Every {job.intervalHours} hour{job.intervalHours === 1 ? '' : 's'}
                  </span>
                  <span>{job.count} piece{job.count === 1 ? '' : 's'}/run</span>
                  <span>{job.platforms.length === 0 ? 'all platforms' : `${job.platforms.length} platform${job.platforms.length === 1 ? '' : 's'}`}</span>
                  <span>{job.creators.length} creator{job.creators.length === 1 ? '' : 's'}</span>
                  <span>skip native cid {job.skipNativeCid ? 'on' : 'off'}</span>
                </div>
                <div className="subscriptions-tools-job-times">
                  <span>Last run: {job.lastRunAt ? formatWhen(job.lastRunAt) : 'never'}</span>
                  <span>Next run: {job.nextRunAt ? formatWhen(job.nextRunAt) : '—'}</span>
                  {typeof job.lastSubmitted === 'number' && (
                    <span>
                      Last submitted: {job.lastSubmitted} URL{job.lastSubmitted === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                {job.lastError && (
                  <div className="banner danger small">
                    <AlertTriangle size={16} />
                    <div>{job.lastError}</div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
