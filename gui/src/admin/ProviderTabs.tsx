import { Fragment, useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { ArrowDown, ArrowUp, Menu, RefreshCw, Trash2, UploadCloud } from 'lucide-react';
import { CopyButton, Loading, Modal, Spinner, StatusDot, Switch } from '../components/ui';
import { formatBytes, shortId, timeAgo } from '../util';
import { admin, adminBytes, adminUpload, message } from './api';
import { ListControls, Pager, Sentinel, useConsoleList } from './paging';
import { parseVvshNode, type VvshFile, type VvshNode } from '../../../src/shared/vvsh.js';
import { base64url } from '../../../src/shared/encoding.js';
import { assembleVvshWebm, normalizeVvshWebmChunk } from '../../../src/shared/vvsh-encode.js';
import { useToast } from './AdminApp';
import { ManualContentSync } from './ManualContentSync';
import { StorageJobs } from './StorageJobs';
import type {
  ProviderDownloadInitiator,
  ProviderDownloadItem,
  ProviderDownloadQueueAddResponse,
  ProviderDownloadQueueView,
  ProviderDownloadStatus,
  ProviderDownloadType,
} from '../../../src/shared/protocol/downloads.js';
import { freeSlots, holderState, jobOutcomeLong, jobTags } from './job-state';

type CompressionMode = 'gzip' | 'vvsh' | 'none';

interface CompressionReport {
  mode: CompressionMode;
  effective: 'gzip' | 'none';
  objects: number;
  rewritten: number;
  unchanged: number;
  shared: number;
  unknown: number;
  missing: number;
  failed: number;
  errors: string[];
}

interface ContentRow {
  cid: string;
  name: string;
  mime: string;
  size: number;
  title?: string;
  uploader: string;
  createdAt: string;
  downloads: number;
  bytesServed: number;
  creditsEarned: number;
  /** Platform links added from client suggestions (one cid can carry several). */
  sources?: string[];
  /** Content ids clients reported as duplicates of this one. */
  duplicates?: string[];
}

type UploadItem = { file: Blob; name: string };

/** Files picked in the file/folder picker (a folder's files come with their relative path). */
function fromInput(list: FileList | null): UploadItem[] {
  return [...(list ?? [])].map((file) => ({
    file,
    name: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}

/** Walks a dropped folder (or takes one dropped file) and collects every file inside. */
async function collectDropped(entry: FileSystemEntry, out: UploadItem[], prefix = ''): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ file, name: `${prefix}${file.name}` });
    return;
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await collectDropped(child, out, `${prefix}${entry.name}/`);
    }
  }
}

/** Adding a file from this machine: drop or pick files and folders, or type a path. */
function AddLocal() {
  const [importPath, setImportPath] = useState('');
  const [uploading, setUploading] = useState('');
  const [over, setOver] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const [toast, show] = useToast();

  // Files and folders dropped in (or picked), uploaded to the node one by one.
  const upload = async (items: UploadItem[]) => {
    if (!items.length) return;
    try {
      for (let i = 0; i < items.length; i++) {
        setUploading(`Uploading ${items[i].name} (${i + 1} of ${items.length})…`);
        await adminUpload('/v1/admin/content/upload', items[i].file, items[i].name);
      }
      show(`Added ${items.length} file${items.length === 1 ? '' : 's'}`);
    } catch (e) {
      show(message(e));
    } finally {
      setUploading('');
    }
  };

  const onDrop = async (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    const items: UploadItem[] = [];
    const entries = [...event.dataTransfer.items]
      .map((item) => item.webkitGetAsEntry?.() ?? null)
      .filter((entry): entry is FileSystemEntry => Boolean(entry));
    if (entries.length) {
      for (const entry of entries) await collectDropped(entry, items);
    } else {
      items.push(...fromInput(event.dataTransfer.files));
    }
    await upload(items);
  };

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div
        className={`dropzone ${over ? 'over' : ''}`}
        onClick={() => fileInput.current?.click()}
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => void onDrop(e)}
      >
        <UploadCloud size={44} />
        <h2 style={{ margin: '12px 0 6px', color: 'var(--text)' }}>Drop a file or folder, or click to choose</h2>
        <p>Each file becomes its own content on this node. Anyone can also upload through a VibeShare client (Publish).</p>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void upload(fromInput(e.target.files));
            e.target.value = '';
          }}
        />
        <input
          ref={folderInput}
          type="file"
          hidden
          {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
          onChange={(e) => {
            void upload(fromInput(e.target.files));
            e.target.value = '';
          }}
        />
      </div>
      {uploading && <div className="small muted">{uploading}</div>}
      <div className="card form-stack">
        <h3>Or set a path on this machine</h3>
        <p className="small muted">Path of a file on the computer running the node.</p>
        <div className="row">
          <input type="text" value={importPath} onChange={(e) => setImportPath(e.target.value)} placeholder="/srv/media/video.mp4" style={{ flex: 1 }} />
          <button
            className="primary"
            disabled={!importPath.trim()}
            onClick={async () => {
              try {
                const result = await admin<{ cid: string }>('/v1/admin/content/import', { body: { path: importPath.trim() } });
                show(`Added ${result.cid}`);
                setImportPath('');
              } catch (e) {
                show(message(e));
              }
            }}
          >
            Import
          </button>
        </div>
      </div>
    </div>
  );
}
/** The content list: search, lazy loading or pagination, and the details modal. */
function Content() {
  const [items, setItems] = useState<ContentRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [details, setDetails] = useState<string | null>(null);
  const [toast, show] = useToast();
  const { prefs, save: savePaging } = useConsoleList('content');

  // Lazy loading appends the next page as you scroll; pagination takes one page at a time.
  const fetchAt = useCallback(
    async (offset: number, append: boolean) => {
      setLoading(true);
      try {
        const r = await admin<{ items: ContentRow[]; total: number }>(
          `/v1/admin/content?offset=${offset}&limit=${prefs.perPage}${search ? `&q=${encodeURIComponent(search)}` : ''}`
        );
        setItems((current) => (append && current ? [...current, ...r.items] : r.items));
        setTotal(r.total ?? 0);
      } catch (e) {
        show(message(e));
      } finally {
        setLoading(false);
      }
    },
    [prefs.perPage, search, show]
  );
  useEffect(() => {
    setPage(0);
    void fetchAt(0, false);
  }, [fetchAt]);

  const pager =
    items &&
    prefs.paging === 'pages' && (
      <Pager
        page={page}
        perPage={prefs.perPage}
        total={total}
        loading={loading}
        go={(next) => {
          setPage(next);
          void fetchAt(next * prefs.perPage, false);
        }}
      />
    );

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="row">
        <input
          type="search"
          value={search}
          placeholder="Search content by name, content id or uploader"
          style={{ flex: 1 }}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
        />
        <ListControls prefs={prefs} save={savePaging} />
      </div>
      {pager}
      {!items ? (
        <Loading />
      ) : (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Content</th>
                <th>Size</th>
                <th>Downloads</th>
                <th>Credits</th>
                <th>Uploader</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && (
                <tr>
                  <td colSpan={6} className="small muted">
                    No content matches.
                  </td>
                </tr>
              )}
              {items.map((row) => (
                <tr key={row.cid}>
                  <td style={{ cursor: 'pointer' }} title="Open details" onClick={() => setDetails(row.cid)}>
                    <strong>{row.title ?? row.name}</strong>
                    <div className="tiny faint">
                      {row.mime} · {timeAgo(row.createdAt)}
                    </div>
                    <div className="mono tiny faint" title={row.cid}>
                      {row.cid.slice(-8)}
                    </div>
                    {(row.sources?.length ?? 0) + (row.duplicates?.length ?? 0) > 0 && (
                      <div className="tiny faint">
                        {row.sources?.length ? `${row.sources.length} suggested source${row.sources.length === 1 ? '' : 's'}` : ''}
                        {row.sources?.length && row.duplicates?.length ? ' · ' : ''}
                        {row.duplicates?.length ? `${row.duplicates.length} duplicate${row.duplicates.length === 1 ? '' : 's'}` : ''}
                      </div>
                    )}
                  </td>
                  <td className="small">{formatBytes(row.size)}</td>
                  <td className="small">
                    {row.downloads}
                    <div className="tiny faint">{formatBytes(row.bytesServed)} served</div>
                  </td>
                  <td className="small">{row.creditsEarned}</td>
                  <td className="mono tiny">{row.uploader.slice(0, 14)}</td>
                  <td>
                    <div className="row">
                      <CopyButton text={row.cid} label="Id" />
                      <button
                        className="small danger"
                        onClick={async () => {
                          if (!window.confirm(`Delete ${row.title ?? row.name} and its chunks from every backend?`)) return;
                          await admin(`/v1/admin/content/${row.cid}`, { method: 'DELETE' }).catch((e) => show(message(e)));
                          void fetchAt(prefs.paging === 'pages' ? page * prefs.perPage : 0, false);
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items && prefs.paging === 'lazy' && (
        <>
          <Sentinel onMore={() => !loading && void fetchAt(items.length, true)} done={items.length >= total} />
          {items.length < total && (
            <p className="hint">
              Scroll for more ({items.length} of {total})
            </p>
          )}
        </>
      )}
      {pager}
      {details && <ContentDetails cid={details} onClose={() => setDetails(null)} />}
    </div>
  );
}

export interface ContentDetailsData {
  record: ContentRow & { chunks: number; creatorEdit?: { id: string; name?: string }; compression?: CompressionMode };
  manifest?: {
    name: string;
    mime: string;
    size: number;
    chunkSize: number;
    createdAt: string;
    meta?: Record<string, unknown>;
    sources?: string[];
    creator?: { id: string; name?: string; kind?: string };
    vvsh?: VvshFile;
  };
  chunks?: { id: string; size: number; backends: string[]; stored?: Record<string, { bytes: number; compressed: boolean }> }[];
  compression?: {
    mode: CompressionMode | null;
    default: CompressionMode;
    effective: 'gzip' | 'none';
    /** Unique stored objects, including the whole VVSH tree; absent if the manifest is unreadable. */
    objects?: number;
    complete?: boolean;
    missing?: number;
    /** Physical copies by encoding, from the store's per-copy metadata. */
    copies?: { compressed: number; raw: number; unknown: number };
  };
  tier?: {
    cid: string;
    tier: string;
    label: string;
    assignedAt: string;
    expiresAt?: string;
    daysLeft?: number;
    manual?: boolean;
    plan: { media: Record<string, number>; externalUrls: number };
    backups: { urls: number; domains: string[]; satisfied: boolean; note?: string };
    upgrades: { id: string; label: string; price: number; lifecycleDays: number; downgradeTo: string | null }[];
  };
  jobs?: {
    id: string;
    title?: string;
    bytes: number;
    replicas: number;
    durationSeconds: number;
    status: string;
    createdAt: string;
    managed?: boolean;
    retrievalIntervalSeconds?: number;
    rewards: { upfront: number; perRetrieval: number; completion: number };
    holders: {
      id: string;
      accountId: string;
      status: string;
      acceptedAt: string;
      earned: number;
      /** Consecutive failed checks since the last success (per user, not per URL). */
      failedChecks?: number;
      links: { id: string; cid?: string; url?: string; baseUrl?: string; status: string; fails?: number; location?: string; lastOutcome?: TestOutcome }[];
    }[];
  }[];
  media?: { id: string; type: string; medium?: string; location?: string }[];
  /** Accepted URL backups offered for this content (or by base URL for any content). */
  urls?: { id: string; cid?: string; url?: string; baseUrl?: string; status: string; account: string; fails?: number; location?: string }[];
  suggestions?: SuggestionRow[];
}

/** Where each copy of one content should live by its tier plan: media and URL slots. */
function StorageMediaRows({ data }: { data: ContentDetailsData }) {
  const plan = data.tier?.plan;
  const wanted: { kind: string; label: string }[] = [];
  for (const [medium, count] of Object.entries(plan?.media ?? {})) {
    for (let i = 0; i < (count ?? 0); i++) wanted.push({ kind: 'medium', label: medium });
  }
  for (let i = 0; i < (plan?.externalUrls ?? 0); i++) wanted.push({ kind: 'url', label: 'url' });
  const media = data.media ?? [];
  // Accepted URL backups — deduplicated: the same endpoint must never fill two slots.
  const seen = new Set<string>();
  const links = [
    ...(data.urls ?? []).filter((entry) => entry.status === 'accepted'),
    ...(data.jobs ?? []).flatMap((job) => job.holders.flatMap((holder) => holder.links.filter((link) => link.status === 'accepted'))),
  ].filter((link) => {
    const location = link.location ?? link.url ?? `${link.baseUrl ?? ''}/${encodeURIComponent(data.record.cid)}`;
    if (!location || seen.has(location)) return false;
    seen.add(location);
    return true;
  });
  let urlSlot = 0;
  const rows: { name: string; active: boolean; location: string; unfulfilled: boolean }[] = wanted.map((slot) => {
    if (slot.kind === 'url') {
      const link = links[urlSlot++];
      const location = link ? (link.location ?? link.url ?? `${link.baseUrl ?? ''}/${encodeURIComponent(data.record.cid)}`) : '';
      return { name: 'url', active: Boolean(link), location, unfulfilled: !link };
    }
    const backend = media.find((entry) => (entry.medium ?? '').toLowerCase() === slot.label.toLowerCase() || entry.id === slot.label);
    return { name: slot.label, active: Boolean(backend), location: backend?.location ?? backend?.id ?? '', unfulfilled: false };
  });
  // Anything actually stored outside the plan still shows up (once per exact location).
  const rowLocations = new Set(rows.map((row) => row.location).filter(Boolean));
  for (const entry of media) {
    const location = entry.location ?? entry.id;
    if (!rowLocations.has(location)) {
      rowLocations.add(location);
      rows.push({ name: entry.medium ?? entry.id, active: true, location, unfulfilled: false });
    }
  }
  if (!rows.length) {
    return (
      <p className="small muted" style={{ marginTop: 6 }}>
        No local bytes — downloads come from URL backups, holders or peers.
      </p>
    );
  }
  return (
    <table className="table media-rows" style={{ marginTop: 6 }}>
      <tbody>
        {rows.map((row, index) => (
          <tr key={`${row.name}-${index}`}>
            <td className="small">
              <strong>{row.name}</strong>
            </td>
            <td>
              <span className={`badge ${row.unfulfilled ? 'warn' : row.active ? 'ok' : ''}`}>
                {row.unfulfilled ? 'unfulfilled' : row.active ? 'active' : 'not stored'}
              </span>
            </td>
            <td className="mono tiny" style={{ overflowWrap: 'anywhere' }}>
              {row.location || '—'}
            </td>
            <td>{row.location ? <CopyButton text={row.location} label="Location" /> : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What the last job test of a user did with one of their URLs. */
type TestOutcome = 'success' | 'failed' | 'not tested';

/** One endpoint row of a user inside a storage job: status tag, url and its buttons. */
function EndpointRow({
  cid,
  link,
  index,
  reload,
  outcome,
}: {
  cid: string;
  link: NonNullable<ContentDetailsData['jobs']>[number]['holders'][number]['links'][number];
  index: number;
  reload: () => void;
  /** The last job test's outcome for this URL, when the node reported one. */
  outcome?: TestOutcome;
}) {
  const [result, setResult] = useState('');
  const location = link.location ?? link.url ?? `${link.baseUrl ?? ''}/${encodeURIComponent(cid)}`;
  // The last test of this URL decides its tag: the running test's own outcome first, then
  // the outcome the node kept on the record (it survives the reload after a test), and
  // only when neither is known does the fail count speak. "Not tested" stays neutral.
  const tag = outcome ?? link.lastOutcome ?? ((link.fails ?? 0) > 0 ? 'failed' : 'success');
  const tone = tag === 'success' ? 'ok' : tag === 'not tested' ? '' : 'warn';
  const check = async (mode: 'test' | 'info') => {
    setResult(mode === 'test' ? 'Testing…' : 'Fetching…');
    try {
      const answer = await admin<{ verify: { ok: boolean; url: string; bytes: number; chunks?: { matched: number; total: number }; error?: string } }>(
        `/v1/admin/content/${encodeURIComponent(cid)}/verify`,
        { method: 'POST', body: { url: location, linkId: link.id } }
      );
      const v = answer.verify;
      const chunks = v.chunks ? `${v.chunks.matched} of ${v.chunks.total} chunks match the content id` : 'hash matches the content id';
      setResult(
        v.ok
          ? mode === 'test'
            ? `✓ ${chunks}`
            : `✓ ${(v.bytes / 1024 / 1024).toFixed(2)} MB · ${chunks}`
          : `✗ ${v.error ?? 'does not match the content id'}`
      );
    } catch (e) {
      setResult(`✗ ${message(e)}`);
    } finally {
      // The check moved fail counts on the node — refetch at once so the URL row, the
      // holder's badge and the credits stop showing what was true before it.
      reload();
    }
  };
  return (
    <div className="endpoint-row">
      <span className="faint">#{index + 1}</span>
      <span className={`badge ${tone}`}>{tag}</span>
      <span className="mono tiny endpoint-url" title={location}>
        {location}
      </span>
      <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
        <button className="small" title="Fetch the endpoint and check that every chunk matches the content id" onClick={() => void check('test')}>
          Test
        </button>
        <CopyButton text={location} label="Location" />
        <button className="small" title="Fetch the endpoint and show what it serves" onClick={() => void check('info')}>
          Fetch info
        </button>
      </span>
      {result ? <span className="tiny faint">{result}</span> : null}
    </div>
  );
}

/**
 * The storage jobs tab: one block per job (separated widely), and inside it one row per
 * user — # and the test storage job button, the storage job tag and the user id — with
 * that user's endpoint rows repeated underneath. Slots the plan still needs are shown
 * as skeleton rows that say the job needs to be filled (no buttons on them).
 */
export function StorageJobsTab({ data, cid, reload }: { data: ContentDetailsData; cid: string; reload: () => void }) {
  const [jobTests, setJobTests] = useState<Record<string, string>>({});
  // What the last test run did with each URL of one user (job.id:accountId → link id →
  // outcome). It drives the rows' tags until the next run for that user clears it.
  const [outcomes, setOutcomes] = useState<Record<string, Record<string, TestOutcome>>>({});
  const [toast, show] = useToast();

  const testJob = async (job: NonNullable<ContentDetailsData['jobs']>[number], accountId: string) => {
    const key = `${job.id}:${accountId}`;
    setJobTests((m) => ({ ...m, [key]: 'Testing each endpoint of this user…' }));
    // A new run speaks for itself: its outcomes replace the previous run's tags.
    setOutcomes((m) => ({ ...m, [key]: {} }));
    try {
      const result = await admin<{
        test: {
          ok: boolean;
          account?: string;
          endpoint?: string;
          chunks?: { matched: number; total: number };
          checked: number;
          total: number;
          error?: string;
          /** Holder-level outcome (newer nodes): how many holders serve the content. */
          holders?: { succeeded: number; total: number };
          /** URL-level outcome (newer nodes): how many endpoints answered. */
          urls?: { served: number; checked: number };
          /** Per-URL outcomes of the run (newer nodes), in the order they were tried. */
          links?: { id: string; outcome: TestOutcome }[];
        };
      }>(`/v1/admin/storage/jobs/${job.id}/test`, { method: 'POST', body: { account: accountId } });
      const t = result.test;
      setOutcomes((m) => ({ ...m, [key]: Object.fromEntries((t.links ?? []).map((entry) => [entry.id, entry.outcome])) }));
      // Holder counts decide the outcome: some holders serving the content is a partial
      // success and only zero of them is a failure. Older nodes send just the ok flag.
      const succeeded = t.holders ? t.holders.succeeded : t.ok ? 1 : 0;
      const total = t.holders ? t.holders.total : 1;
      const chunks = t.chunks ? `${t.chunks.matched} of ${t.chunks.total} chunks match the content id` : 'hash matches the content id';
      setJobTests((m) => ({
        ...m,
        [key]:
          succeeded > 0
            ? `✓ ${succeeded} of ${total} job${total === 1 ? '' : 's'} successful${t.urls ? ` · ${t.urls.served} of ${t.urls.checked} URLs served` : ''}${
                t.endpoint ? ` — ${t.endpoint} serves the content — ${chunks} (${t.checked} of ${t.total} tried) — moved to the top` : ''
              }`
            : `✗ ${t.error ?? 'no endpoint served the content'}`,
      }));
    } catch (e) {
      setJobTests((m) => ({ ...m, [key]: `✗ ${message(e)}` }));
    } finally {
      // Win or lose the test changed holder states and credits on the node — refetch so
      // the badges, the earned credits and the x/N counts stop showing the old world.
      reload();
    }
  };

  const jobs = data.jobs ?? [];
  if (!jobs.length) {
    return (
      <p className="small muted" style={{ marginTop: 6 }}>
        No storage jobs for this content yet.
      </p>
    );
  }
  return (
    <div className="form-stack jobs-stack" style={{ marginTop: 6 }}>
      {jobs.map((job) => {
        // A removed holder failed and was deleted from the job: its row stays visible (the
        // data keeps it), but its copy is free again — so one more slot needs filling.
        const freed = job.holders.filter((holder) => holder.status !== 'active' && holder.status !== 'downloading').length;
        // The copies the plan wants: the tier's media copies + URL backups (as the Storage
        // jobs panel counts them), or the job's own replicas without a tier.
        const plan = data.tier?.plan;
        const tierWanted = plan
          ? Object.values(plan.media ?? {}).reduce((sum, count) => sum + (count ?? 0), 0) + (plan.externalUrls ?? 0)
          : undefined;
        const wanted = tierWanted ?? Math.max(job.replicas + freed, job.holders.length);
        const slots = Math.max(wanted + freed, job.holders.length);
        return (
          <div key={job.id} className="card form-stack" style={{ padding: 12 }}>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {(() => {
                // Two tags, derived from the copies themselves (never from a stale job
                // status): open/closed for the free slots, and success / partial failure /
                // failure for the copies that are actually reachable.
                const tags = jobTags(job.holders, wanted);
                const outcome = jobOutcomeLong(tags);
                return (
                  <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                    <span className={`badge ${tags.availability.tone}`}>{tags.availability.label}</span>
                    <span className={`badge ${outcome.tone}`}>{outcome.label}</span>
                  </span>
                );
              })()}
              <span className="tiny faint">
                {job.rewards.upfront} upfront · {job.rewards.perRetrieval}/retrieval · {job.rewards.completion} end · test the URL every{' '}
                {Math.round((job.retrievalIntervalSeconds ?? 0) / 60)}m · {Math.round(job.durationSeconds / 86400)} days
              </span>
              <span className="row" style={{ marginLeft: 'auto', gap: 6 }}>
                <button
                  className="small danger"
                  onClick={async () => {
                    if (!window.confirm('Delete this storage job and every assignment under it?')) return;
                    await admin(`/v1/admin/storage/jobs/${job.id}`, { method: 'DELETE' }).catch((e) => show(message(e)));
                    reload();
                  }}
                >
                  Delete job
                </button>
              </span>
            </div>

            <div className="form-stack" style={{ gap: 12 }}>
              {Array.from({ length: slots }, (_unused, slot) => {
                const holder = job.holders[slot];
                // One storage job row per user: skeleton when the plan's copy is not filled yet.
                if (!holder) {
                  return (
                    <div key={`empty-${slot}`} className="job-row skeleton-row">
                      <span className="faint">#{slot + 1}</span>
                      <span className="badge warn">needs to be filled</span>
                      <span className="tiny faint">No user holds this copy of the job yet — accept offers or invite users to fill it.</span>
                    </div>
                  );
                }
                const links = [...holder.links].sort((a, b) => (a.fails ?? 0) - (b.fails ?? 0));
                // One derivation, shared with the details tab: active (or a URL that serves),
                // downloading, or failed when the node dropped the holder and nothing serves.
                const state = holderState(holder);
                return (
                  <div key={holder.id} className="form-stack" style={{ gap: 6 }}>
                    <div className="job-row">
                      <span className="faint">#{slot + 1}</span>
                      <button
                        className="small"
                        title="Test this user's storage job through each of their endpoints — the first that serves the content moves to the top of their list"
                        onClick={() => void testJob(job, holder.accountId)}
                      >
                        Test storage job
                      </button>
                      <span className={`badge ${state.tone}`}>storage job {state.label}</span>
                      {(holder.failedChecks ?? 0) > 0 ? (
                        <span
                          className="badge warn"
                          title="Failed checks for this user since the last success — the third in a row frees the slot"
                        >
                          {holder.failedChecks} failed
                        </span>
                      ) : null}
                      <span className="mono tiny">{holder.accountId}</span>
                      <span className="tiny faint">{holder.earned} credits earned</span>
                    </div>
                    {links.length ? (
                      <>
                        <div className="tiny faint" style={{ paddingLeft: 28 }}>
                          URL to get the full retrieved data
                        </div>
                        {links.map((link, index) => (
                          <EndpointRow
                            key={link.id}
                            cid={cid}
                            link={link}
                            index={index}
                            reload={reload}
                            outcome={outcomes[`${job.id}:${holder.accountId}`]?.[link.id]}
                          />
                        ))}
                      </>
                    ) : (
                      <div className="tiny faint" style={{ paddingLeft: 28 }}>
                        No URL offered for this job yet — this account has not given one.
                      </div>
                    )}
                    {jobTests[`${job.id}:${holder.accountId}`] ? (
                      <div className="tiny" style={{ paddingLeft: 28 }}>
                        {jobTests[`${job.id}:${holder.accountId}`]}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}


/** The content details tab: what the content is, with editable creator, sources, duplicates. */
function ContentDetailsTab({ data, cid, reload }: { data: ContentDetailsData; cid: string; reload: () => void }) {
  const meta = (data.manifest?.meta ?? {}) as {
    title?: string;
    description?: string;
    tags?: string[];
    topics?: string[];
    format?: string;
    rating?: string;
    durationSeconds?: number;
  };
  const sources = [...new Set([...(data.manifest?.sources ?? []), ...(data.record.sources ?? [])])];
  const creator = data.record.creatorEdit ?? data.manifest?.creator;
  const [editing, setEditing] = useState(false);
  const [creatorName, setCreatorName] = useState('');
  const [creatorId, setCreatorId] = useState('');
  const [editSources, setEditSources] = useState('');
  const [editDuplicates, setEditDuplicates] = useState('');
  const [showVvsh, setShowVvsh] = useState(false);
  const [compressionMode, setCompressionMode] = useState<CompressionMode>(data.compression?.mode ?? data.compression?.default ?? 'gzip');
  const [compressing, setCompressing] = useState(false);
  const [compressionReport, setCompressionReport] = useState<CompressionReport | null>(null);
  const [toast, show] = useToast();

  const applyCompression = async () => {
    setCompressing(true);
    try {
      const answer = await admin<{ record: unknown; result: CompressionReport }>(
        `/v1/admin/content/${encodeURIComponent(cid)}/compression`,
        { body: { compression: compressionMode } }
      );
      setCompressionReport(answer.result);
      reload();
    } catch (e) {
      show(message(e));
    } finally {
      setCompressing(false);
    }
  };

  const startEdit = () => {
    setCreatorName(creator?.name ?? '');
    setCreatorId(creator?.id ?? '');
    setEditSources(sources.join('\n'));
    setEditDuplicates((data.record.duplicates ?? []).join('\n'));
    setEditing(true);
  };
  const save = async () => {
    try {
      await admin(`/v1/admin/content/${encodeURIComponent(cid)}/details`, {
        body: {
          creator: creatorId.trim() || creatorName.trim() ? { id: creatorId.trim(), name: creatorName.trim() || undefined } : undefined,
          sources: editSources
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
          duplicates: editDuplicates
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
        },
      });
      setEditing(false);
      reload();
    } catch (e) {
      show(message(e));
    }
  };

  return (
    <div className="form-stack">
      <div className="row between">
        <strong>Content details</strong>
        {editing ? (
          <div className="row">
            <button className="small primary" onClick={() => void save()}>
              Save
            </button>
            <button className="small" onClick={() => setEditing(false)}>
              Discard
            </button>
          </div>
        ) : (
          <button className="small" onClick={startEdit}>
            Edit
          </button>
        )}
      </div>
      {editing ? (
        <div className="form-stack">
          <div className="form-grid">
            <label className="field">
              Creator name
              <input value={creatorName} onChange={(e) => setCreatorName(e.target.value)} />
            </label>
            <label className="field">
              Creator id
              <input className="mono" value={creatorId} onChange={(e) => setCreatorId(e.target.value)} />
            </label>
          </div>
          <label className="field">
            Sources (one per line)
            <textarea rows={3} style={{ resize: 'vertical' }} value={editSources} onChange={(e) => setEditSources(e.target.value)} />
          </label>
          <label className="field">
            Duplicates (one per line)
            <textarea rows={3} style={{ resize: 'vertical' }} value={editDuplicates} onChange={(e) => setEditDuplicates(e.target.value)} />
          </label>
          <p className="hint">Clear a field to delete it — an empty creator shows none, empty lists show “None reported”.</p>
        </div>

      ) : (
        <dl className="kv">
          <dt>File</dt>
          <dd>
            {data.record.name} · {data.record.mime} · {formatBytes(data.record.size)}
          </dd>
          <dt>Chunks</dt>
          <dd>
            {data.manifest?.vvsh ? (
              <>
                {data.manifest.vvsh.meta.chunkCount} chunks × {data.manifest.vvsh.meta.bitrates.length} encodings, each stored as its own object
                under the tree root — the .vvsh file is metadata and the root, so it lists no byte chunks.{' '}
                <button className="small" onClick={() => setShowVvsh(true)}>
                  View .vvsh
                </button>
              </>
            ) : (
              <>
                {data.record.chunks} × {formatBytes(data.manifest?.chunkSize ?? 0)} on{' '}
                {[...new Set((data.chunks ?? []).flatMap((chunk) => chunk.backends))].join(', ') || 'no backend'}
              </>
            )}
          </dd>
          <dt>Uploader</dt>
          <dd className="mono tiny">{data.record.uploader}</dd>
          <dt>Added</dt>
          <dd>
            {new Date(data.record.createdAt).toLocaleString()} <span className="faint">({timeAgo(data.record.createdAt)})</span>
          </dd>
          <dt>Downloads</dt>
          <dd>
            {data.record.downloads} ({formatBytes(data.record.bytesServed)} served, {data.record.creditsEarned} credits earned)
          </dd>
          <dt>Creator</dt>
          <dd>
            {creator?.id || creator?.name ? (
              <>
                {creator.name ?? creator.id}
                {creator.name ? <span className="mono tiny faint"> · {creator.id}</span> : null}
              </>
            ) : (
              <span className="muted">None</span>
            )}
          </dd>
          <dt>Sources</dt>
          <dd>{sources.length ? sources.join(' · ') : 'None'}</dd>
          <dt>Duplicates</dt>
          <dd>
            {(data.record.duplicates ?? []).length === 0 ? (
              <span className="muted">None reported</span>
            ) : (
              <textarea
                readOnly
                className="mono tiny"
                style={{
                  width: '100%',
                  resize: 'vertical',
                  height: `${((data.record.duplicates ?? []).length >= 3 ? 2.5 : (data.record.duplicates ?? []).length) * 1.5}em`,
                }}
                value={(data.record.duplicates ?? []).join('\n')}
              />
            )}
          </dd>
        </dl>
      )}
      {meta.description && <p className="small">{meta.description}</p>}
      {showVvsh && data.manifest?.vvsh && <VvshModal vvsh={data.manifest.vvsh} onClose={() => setShowVvsh(false)} />}
      <div className="card form-stack">
        <strong>Storage compression</strong>
        <p className="hint">
          Stored data is chunks, not one logical file: raw files, audio/video and .vvsh objects are content-addressed chunks or objects.
          Compression wraps each owned chunk separately, and only when gzip makes it smaller — chunk ids, hashes, ranges and streaming stay
          byte-exact. Already-compressed MP4/WebM/VP9 payloads usually gain little (about 0–5%) and stay raw when gzip would grow them.
          Shared chunks (also used by another content) and objects whose ownership cannot be verified are left as they are. Existing blobs
          are not rewritten until you apply; applying again is safe and never double-compresses.
        </p>
        <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          <label className="field" style={{ marginBottom: 0 }}>
            Mode for this content
            <select value={compressionMode} disabled={compressing} onChange={(e) => setCompressionMode(e.target.value as CompressionMode)}>
              <option value="gzip">Compress all stored chunks</option>
              <option value="vvsh">Compress VVSH chunks only</option>
              <option value="none">No compression</option>
            </select>
          </label>
          <button className="small primary" disabled={compressing} onClick={() => void applyCompression()}>
            {compressing ? 'Applying…' : 'Apply'}
          </button>
        </div>
        {data.compression?.mode === null && (
          <p className="hint">
            This content was stored before compression was recorded. Applying saves the mode and rewrites only objects this content exclusively
            owns.
          </p>
        )}
        {compressionMode === 'vvsh' && !data.manifest?.vvsh && (
          <p className="hint">This is not a VVSH stream, so “VVSH chunks only” leaves its chunks as they are stored.</p>
        )}
        {data.compression?.copies && (
          <p className="small">
            Stored now: {data.compression.objects ?? 0} object{data.compression.objects === 1 ? '' : 's'} · {data.compression.copies.compressed}{' '}
            gzip · {data.compression.copies.raw} raw · {data.compression.copies.unknown} untracked
            {data.compression.missing ? ` · ${data.compression.missing} missing` : ''}
            {data.compression.complete === false ? ' · VVSH tree partly unreadable' : ''}
          </p>
        )}
        {compressionReport && (
          <div className="banner info small">
            Rewrote {compressionReport.rewritten} of {compressionReport.objects} object{compressionReport.objects === 1 ? '' : 's'} ·{' '}
            {compressionReport.unchanged} already in that form · {compressionReport.shared} shared/left alone · {compressionReport.unknown}{' '}
            ownership unknown · {compressionReport.missing} missing · {compressionReport.failed} failed.
            {compressionReport.errors.length > 0 && <div className="tiny">{compressionReport.errors.join(' · ')}</div>}
          </div>
        )}
      </div>
      <div className="row">
        <button
          className="small"
          onClick={async () => {
            try {
              const result = await admin<{ fetched: number; missing: number }>('/v1/admin/peers/fetch', { body: { cid } });
              show(
                `Pulled ${result.fetched} missing chunk${result.fetched === 1 ? '' : 's'} from peers${result.missing ? ` (${result.missing} still missing)` : ''}`
              );
            } catch (e) {
              show(message(e));
            }
          }}
        >
          Fetch missing chunks from peers
        </button>
        <button
          className="small"
          onClick={async () => {
            try {
              const result = await admin<{ results: { peer: string; sent: number; error?: string }[] }>('/v1/admin/peers/push', {
                body: { cid },
              });
              show(result.results.map((r) => `${r.peer.slice(0, 24)}: ${r.sent} sent${r.error ? ` (${r.error})` : ''}`).join(' · ') || 'No peer sent to');
            } catch (e) {
              show(message(e));
            }
          }}
        >
          Send content to peers
        </button>
      </div>
    </div>
  );
}

/** Everything the node knows about one content, shown when its row is clicked. */
function ContentDetails({ cid, onClose }: { cid: string; onClose: () => void }) {
  const [data, setData] = useState<ContentDetailsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'details' | 'tier' | 'media' | 'suggestions' | 'jobs'>('details');
  const [tierPick, setTierPick] = useState('');
  const [extendDays, setExtendDays] = useState('30');
  const [configTiers, setConfigTiers] = useState<{ id: string; label: string }[]>([]);
  const [, show] = useToast();
  const load = useCallback(() => {
    admin<ContentDetailsData>(`/v1/admin/content/${encodeURIComponent(cid)}`)
      .then((answer) => {
        setData(answer);
        setTierPick(answer.tier?.tier || answer.tier?.upgrades[0]?.id || '');
      })
      .catch((e) => setError(message(e)));
    admin<{ config: { tiers: { id: string; label: string }[] } }>('/v1/admin/tiers')
      .then((answer) => setConfigTiers(answer.config.tiers ?? []))
      .catch(() => undefined);
  }, [cid]);
  useEffect(load, [load]);
  const tier = data?.tier;
  // The picker always has something to offer: the content's upgrade menu, or the node's
  // configured tiers — so a tier can be set even for content not on one yet.
  const tierOptions: { id: string; label: string }[] =
    tier?.upgrades?.length ? tier.upgrades : configTiers.length ? configTiers : [{ id: 'default', label: 'default' }];

  return (
    <Modal title="Content details" onClose={onClose} wide>
      {error ? (
        <div className="banner danger small">{error}</div>
      ) : !data ? (
        <Loading />
      ) : (
        <div className="form-stack" style={{ paddingBottom: 28 }}>
          <div>
            <h3>{data.record.title ?? (data.manifest?.meta as { title?: string } | undefined)?.title ?? data.record.name}</h3>
            <div className="mono tiny faint">{data.record.cid}</div>
          </div>
          <div className="tabs">
            {(
              [
                ['details', 'Content details'],
                ['tier', 'Storage tier'],
                ['media', 'Storage media'],
                ['suggestions', 'Client suggestions'],
                ['jobs', 'Storage jobs'],
              ] as const
            ).map(([id, label]) => (
              <button key={id} className={`tab ${tab === id ? 'on' : ''}`} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </div>
          {tab === 'details' && <ContentDetailsTab data={data} cid={cid} reload={load} />}
          {tab === 'media' && (
            <div>
              <h3>Storage media</h3>
              <StorageMediaRows data={data} />
            </div>
          )}
          {tab === 'jobs' && <StorageJobsTab data={data} cid={cid} reload={load} />}
          {tab === 'tier' && (
            <div>
              <h3>Storage tier</h3>
              {tier && tier.tier ? (
                <>
                  <div className="small" style={{ marginTop: 6 }}>
                    <strong>{tier.label}</strong>
                    <div className="muted">
                      {[
                        ...Object.entries(tier.plan.media)
                          .filter(([, count]) => count > 0)
                          .map(([medium, count]) => `${count}× ${medium}`),
                        ...(tier.plan.externalUrls > 0 ? [`${tier.plan.externalUrls} URL backups`] : []),
                      ].join(' · ') || 'no copies planned'}
                    </div>
                  </div>
                  <div className="small muted">
                    Lifecycle: {tier.expiresAt ? `${new Date(tier.expiresAt).toLocaleString()} (${timeAgo(tier.expiresAt)})` : 'no expiry'}
                    {tier.daysLeft !== undefined ? ` · ${tier.daysLeft} day${tier.daysLeft === 1 ? '' : 's'} left` : ''}
                  </div>
                  <div className="small muted">
                    URL backups: {tier.backups.urls} on {tier.backups.domains.length} domain
                    {tier.backups.domains.length === 1 ? '' : 's'} {tier.backups.satisfied ? '· satisfied' : '· still wanted'}
                    {tier.backups.note ? ` — ${tier.backups.note}` : ''}
                  </div>
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                    <label className="field" style={{ marginBottom: 0, maxWidth: 170 }}>
                      Tier
                      <select value={tierPick} onChange={(e) => setTierPick(e.target.value)}>
                        {tierOptions.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      className="small"
                      disabled={!tierPick}
                      onClick={async () => {
                        await admin(`/v1/admin/tiers/${encodeURIComponent(cid)}`, { body: { tier: tierPick } }).catch((e) => show(message(e)));
                        load();
                      }}
                    >
                      {tier.tier ? 'Set tier' : 'Add to tier'}
                    </button>
                    <label className="field" style={{ marginBottom: 0, maxWidth: 120 }}>
                      Extend (days)
                      <input type="number" min={0} value={extendDays} onChange={(e) => setExtendDays(e.target.value)} />
                    </label>
                    <button
                      className="small"
                      disabled={!(Number(extendDays) > 0)}
                      onClick={async () => {
                        await admin(`/v1/admin/tiers/${encodeURIComponent(cid)}`, { body: { extendDays: Number(extendDays) } }).catch((e) =>
                          show(message(e))
                        );
                        load();
                      }}
                    >
                      Extend lifecycle
                    </button>
                    <button
                      className="small danger"
                      onClick={async () => {
                        if (!window.confirm('Delete this content and its tier assignment?')) return;
                        await admin(`/v1/admin/tiers/${encodeURIComponent(cid)}`, { method: 'DELETE' }).catch((e) => show(message(e)));
                        load();
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </>
              ) : (
                <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                  <p className="small muted" style={{ width: '100%', margin: 0 }}>
                    This content is not on any tier yet — pick one and add it. The tier's plan decides the copies to keep and the content's
                    storage job.
                  </p>
                  <label className="field" style={{ marginBottom: 0, maxWidth: 170 }}>
                    Tier
                    <select value={tierPick} onChange={(e) => setTierPick(e.target.value)}>
                      {tierOptions.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    className="small"
                    disabled={!tierPick}
                    onClick={async () => {
                      await admin(`/v1/admin/tiers/${encodeURIComponent(cid)}`, { body: { tier: tierPick } }).catch((e) => show(message(e)));
                      load();
                    }}
                  >
                    Add to tier
                  </button>
                </div>
              )}
            </div>
          )}
          {tab === 'suggestions' && (
            <div>
              <h3>Client suggestions</h3>
              {data.suggestions && data.suggestions.length > 0 ? (
                data.suggestions.map((suggestion) => (
                  <div key={suggestion.id} className="small" style={{ marginTop: 6 }}>
                    <span className="badge">{suggestion.status}</span>{' '}
                    <strong>{suggestion.kind}</strong>{' '}
                    {suggestion.sources?.map((source) => `${source.platform}: ${source.url}`).join(', ') ?? suggestion.duplicateOf ?? suggestion.note ?? ''}
                    <div className="tiny faint">{timeAgo(suggestion.createdAt)}</div>
                  </div>
                ))
              ) : (
                <p className="small muted" style={{ marginTop: 6 }}>
                  None.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

interface SuggestionRow {
  id: string;
  contentId: string;
  title?: string;
  kind: 'source' | 'duplicate' | 'missing';
  sources?: { platform: string; url: string }[];
  duplicateOf?: string;
  note?: string;
  status: string;
  createdAt: string;
}

/** What clients suggest this node is missing: sources, duplicates, absent data. */
function Suggestions() {
  const [rows, setRows] = useState<SuggestionRow[] | null>(null);
  const [toast, show] = useToast();
  const load = useCallback(() => {
    admin<{ suggestions: SuggestionRow[] }>('/v1/admin/suggestions')
      .then((r) => setRows(r.suggestions))
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  return (
    <div className="card form-stack">
      <h3>Client suggestions</h3>
      <p className="small muted">
        What clients say this node is missing: links to the content on other platforms (one content id can carry several sources), other
        content ids it duplicates (helps dedupe and compression), or content data that is not here at all. Accepting merges the sources and
        duplicate ids into the content.
      </p>
      {!rows ? (
        <Loading />
      ) : rows.length === 0 ? (
        <p className="small faint">Nothing pending.</p>
      ) : (
        <table className="table">
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="small">
                  <strong>
                    {row.kind}: {row.title ?? row.contentId.slice(0, 24)}
                  </strong>
                  <div className="mono tiny faint">{row.contentId.slice(0, 40)}</div>
                  <div className="small">
                    {row.sources?.map((source) => (
                      <div key={source.url}>
                        {source.platform}: {source.url}
                      </div>
                    ))}
                    {row.duplicateOf && <div>duplicate of {row.duplicateOf}</div>}
                    {row.note && <div className="muted">{row.note}</div>}
                  </div>
                </td>
                <td className="tiny faint">{timeAgo(row.createdAt)}</td>
                <td>
                  <div className="row">
                    <button
                      className="small primary"
                      onClick={async () => {
                        await admin(`/v1/admin/suggestions/${row.id}/accept`, { body: {} }).catch((e) => show(message(e)));
                        load();
                      }}
                    >
                      Accept
                    </button>
                    <button
                      className="small"
                      onClick={async () => {
                        await admin(`/v1/admin/suggestions/${row.id}/reject`, { body: {} }).catch((e) => show(message(e)));
                        load();
                      }}
                    >
                      Reject
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {toast && <div className="banner info small">{toast}</div>}
    </div>
  );
}

interface Backend {
  id: string;
  type: string;
  writable: boolean;
  priority: number;
  status: { ok: boolean; detail: string };
  /** Exact resolved location: an absolute directory for local, a bucket/endpoint/note otherwise. */
  location: string;
  items: number;
  /** Logical (pre-compression) chunk bytes. */
  bytes: number;
  /** Actual bytes written, after keeping gzip only where it made the blob smaller. */
  storedBytes: number;
  compressed: number;
  raw: number;
  unknown: number;
}

/**
 * The storage page's backend section: the groups a node stores things in — the media
 * the tiers plan counts (HDD, SSD), local storage, cloud storage, IPFS and the URL
 * backups of user jobs — each with its total capacity and item count.
 */
function Storage() {
  const [data, setData] = useState<{
    backends: Backend[];
    compression: CompressionMode;
    media: { id: string; label: string; backends: string[] }[];
    urls: { items: number; bytes: number };
  } | null>(null);
  const [savingCompression, setSavingCompression] = useState(false);
  const [toast, show] = useToast();
  const load = useCallback(() => {
    admin<{
      backends: Backend[];
      compression: CompressionMode;
      media: { id: string; label: string; backends: string[] }[];
      urls: { items: number; bytes: number };
    }>('/v1/admin/storage/backends')
      .then(setData)
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const saveCompression = async (compression: CompressionMode) => {
    setSavingCompression(true);
    try {
      await admin('/v1/admin/config', { method: 'PUT', body: { storage: { compression } } });
      show(
        `Default compression for new content: ${
          compression === 'gzip' ? 'compress all stored chunks' : compression === 'vvsh' ? 'compress VVSH chunks only' : 'no compression'
        }`
      );
      load();
    } catch (e) {
      show(message(e));
    } finally {
      setSavingCompression(false);
    }
  };

  if (!data) return <Loading />;
  const claimed = new Set(data.media.flatMap((medium) => medium.backends ?? []));
  const unclaimed = (types: string[]) => data.backends.filter((backend) => !claimed.has(backend.id) && types.includes(backend.type));
  const groups: { label: string; rows: Backend[] }[] = [
    ...data.media.map((medium) => ({
      label: medium.label,
      rows: data.backends.filter((backend) => (medium.backends ?? []).includes(backend.id)),
    })),
    { label: 'Local storage', rows: unclaimed(['local', 'memory']) },
    { label: 'Cloud storage', rows: unclaimed(['s3', 'webdav', 'http', 'provider']) },
    { label: 'IPFS', rows: unclaimed(['ipfs']) },
    {
      label: 'User job urls',
      rows: [],
    },
  ];
  // Anything the sections above did not claim still gets a home.
  const leftover = data.backends.filter((backend) => !groups.some((group) => group.rows.includes(backend)));
  if (leftover.length) groups[1].rows.push(...leftover);
  const totalStored = data.backends.reduce((sum, row) => sum + row.storedBytes, 0) + data.urls.bytes;
  const totalLogical = data.backends.reduce((sum, row) => sum + row.bytes, 0) + data.urls.bytes;
  const totalCompressed = data.backends.reduce((sum, row) => sum + row.compressed, 0);

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="card form-stack">
        <h3>Storage backends</h3>
        <p className="small muted">
          Where chunks are kept, tried in priority order. Add S3-compatible buckets, WebDAV, IPFS, mirrors or other providers under
          Settings → storage.backends.
        </p>
        {groups.map((group) => {
          const stored = group.rows.reduce((sum, row) => sum + row.storedBytes, 0) + (group.label === 'User job urls' ? data.urls.bytes : 0);
          const logical = group.rows.reduce((sum, row) => sum + row.bytes, 0) + (group.label === 'User job urls' ? data.urls.bytes : 0);
          const items = group.rows.reduce((sum, row) => sum + row.items, 0) + (group.label === 'User job urls' ? data.urls.items : 0);
          const compressed = group.rows.reduce((sum, row) => sum + row.compressed, 0);
          return (
            <div key={group.label}>
              <div className="row between small" style={{ marginBottom: 4 }}>
                <strong>{group.label}</strong>
                <span className="muted">
                  {formatBytes(stored)} stored{stored !== logical ? ` · ${formatBytes(logical)} logical` : ''} · {items} item
                  {items === 1 ? '' : 's'}
                  {compressed > 0 ? ` · ${compressed} gzip` : ''}
                </span>
              </div>
              {group.rows.length === 0 ? (
                <div className="tiny faint" style={{ marginBottom: 6 }}>
                  {group.label === 'User job urls'
                    ? 'Accepted content URLs and base URLs offered by accounts — copies kept outside any backend.'
                    : 'Nothing here yet.'}
                </div>
              ) : (
                <table className="table">
                  <tbody>
                    {group.rows.map((backend) => (
                      <tr key={backend.id}>
                        <td>
                          <StatusDot online={backend.status.ok} /> <strong>{backend.id}</strong>
                        </td>
                        <td className="small">{backend.type}</td>
                        <td className="small">
                          {formatBytes(backend.storedBytes)} stored
                          {backend.storedBytes !== backend.bytes && (
                            <span className="faint"> of {formatBytes(backend.bytes)} logical</span>
                          )}
                          <div className="tiny faint">
                            {backend.compressed} gzip · {backend.raw} raw
                            {backend.unknown ? ` · ${backend.unknown} untracked` : ''} · {backend.items} item
                            {backend.items === 1 ? '' : 's'}
                          </div>
                        </td>
                        <td className="small">priority {backend.priority}</td>
                        <td className="small">{backend.writable ? 'read/write' : 'read only'}</td>
                        <td className="mono tiny" style={{ overflowWrap: 'anywhere' }}>
                          {backend.location}
                        </td>
                        <td className="small">{backend.type === 'local' ? <CopyButton text={backend.location} label="Location" /> : null}</td>
                        <td className="small muted">{backend.status.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          );
        })}
      </div>
      <div className="card form-stack">
        <h3>At-rest compression</h3>
        <p className="small muted">
          Stored data is always chunks, not one whole file: raw files, audio/video and .vvsh objects are content-addressed chunks or objects.
          Compression wraps each stored chunk separately, and only when gzip makes it smaller; chunk ids, hashes, ranges and streaming stay
          byte-exact. The default is gzip for new content on every backend, including local storage.
        </p>
        <label className="field" style={{ maxWidth: 360 }}>
          Default for new content
          <select
            value={data.compression}
            disabled={savingCompression}
            onChange={(e) => void saveCompression(e.target.value as CompressionMode)}
          >
            <option value="gzip">Compress all stored chunks</option>
            <option value="vvsh">Compress VVSH chunks only</option>
            <option value="none">No compression</option>
          </select>
        </label>
        <p className="hint">
          Applies to content added and chunks cached after this change. Existing content keeps its recorded setting; open a content's
          Content details tab to choose its mode and apply it to objects it exclusively owns. Shared chunks (also used by another content) and
          unverified objects are never rewritten here. “Compress VVSH chunks only” wraps each VVSH object separately and leaves raw files and
          video payloads raw. Already-compressed MP4/WebM/VP9 payloads usually gain only about 0–5% (or nothing), so gzip is skipped when it
          would make a blob larger.
        </p>
        <p className="small">
          Currently stored: {formatBytes(totalStored)} of {formatBytes(totalLogical)} logical across configured backends
          {totalCompressed > 0 ? ` · ${totalCompressed} gzip cop${totalCompressed === 1 ? 'y' : 'ies'}` : ''}. Sizes above are actual stored
          bytes, not the logical content size.
        </p>
      </div>
    </div>
  );
}

interface PeerRow {
  ref: string;
  send: boolean;
  receive: boolean;
}

/** Automatic syncing of content bytes with peers: how often, and the share/receive rates. */
function SyncJob() {
  const [sync, setSync] = useState<{ enabled: boolean; intervalMs: number; sendRatePerMin: number; receiveRatePerMin: number } | null>(null);
  const [running, setRunning] = useState(false);
  const [toast, show] = useToast();
  type Sync = { enabled: boolean; intervalMs: number; sendRatePerMin: number; receiveRatePerMin: number };
  const load = useCallback(() => {
    admin<{ sync: Sync }>('/v1/admin/peers')
      .then((r) => setSync(r.sync))
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const save = async (next: Sync) => {
    setSync(next);
    try {
      await admin('/v1/admin/peers/sync/config', { method: 'POST', body: next });
    } catch (e) {
      show(message(e));
      load();
    }
  };

  if (!sync) return <Loading />;
  return (
    <div className="card form-stack">
      <h3>Automatic content sync</h3>
      <p className="small muted">
        Periodically sync content bytes with peers: share chunks they are missing and pull chunks this node is missing. Set how often it runs
        and the most chunks shared and received per minute.
      </p>
      <Switch checked={sync.enabled} onChange={(enabled) => void save({ ...sync, enabled })} label="Run automatically" />
      <div className="form-grid">
        <label className="field">
          How often (minutes)
          <input type="number" min={1} defaultValue={Math.round(sync.intervalMs / 60000)} onBlur={(e) => void save({ ...sync, intervalMs: Math.round(Number(e.target.value) * 60000) })} />
        </label>
        <label className="field">
          Share rate (chunks/min)
          <input type="number" min={0} defaultValue={sync.sendRatePerMin} onBlur={(e) => void save({ ...sync, sendRatePerMin: Number(e.target.value) })} />
        </label>
        <label className="field">
          Receive rate (chunks/min)
          <input type="number" min={0} defaultValue={sync.receiveRatePerMin} onBlur={(e) => void save({ ...sync, receiveRatePerMin: Number(e.target.value) })} />
        </label>
      </div>
      <div className="row">
        <button
          disabled={running}
          onClick={async () => {
            setRunning(true);
            try {
              const r = await admin<{ sent: number; received: number }>('/v1/admin/peers/sync', { method: 'POST', body: {} });
              show(`Synced: shared ${r.sent}, received ${r.received}`);
            } catch (e) {
              show(message(e));
            }
            setRunning(false);
          }}
        >
          {running ? 'Syncing…' : 'Run sync now'}
        </button>
        <span className="hint">It also runs on its own when enabled.</span>
      </div>
      {toast && <div className="banner info small">{toast}</div>}
    </div>
  );
}

/** Other content providers this node exchanges content bytes (chunks) with. */
function Peering() {
  const [peers, setPeers] = useState<PeerRow[] | null>(null);
  const [acceptPush, setAcceptPush] = useState(true);
  const [ref, setRef] = useState('');
  const [toast, show] = useToast();
  const load = useCallback(() => {
    admin<{ peers: PeerRow[]; acceptPush: boolean }>('/v1/admin/peers')
      .then((r) => {
        setPeers(r.peers);
        setAcceptPush(r.acceptPush);
      })
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const save = async (next: PeerRow[], push = acceptPush) => {
    setPeers(next);
    setAcceptPush(push);
    try {
      await admin('/v1/admin/peers', { method: 'PUT', body: { peers: next, acceptPush: push } });
    } catch (e) {
      show(message(e));
      load();
    }
  };

  return (
    <div className="card form-stack">
      <h3>Peering with other providers</h3>
      <p className="small muted">
        Peer content providers exchange content bytes: every chunk is addressed by the hash of its bytes, so a peer can fetch what it is
        missing and send what the others lack. <strong>Send</strong> lets this node serve and push chunks to the peer; <strong>Receive</strong>{' '}
        lets it fetch missing chunks from the peer and accept the peer's pushes.
      </p>
      {!peers ? (
        <Loading />
      ) : (
        <>
          {peers.map((peer, index) => (
            <div key={peer.ref} className="row between small">
              <code className="tiny">{peer.ref.length > 60 ? peer.ref.slice(0, 60) + '…' : peer.ref}</code>
              <div className="row" style={{ gap: 10 }}>
                <label className="row small" style={{ gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={peer.send}
                    onChange={(e) => void save(peers.map((p, i) => (i === index ? { ...p, send: e.target.checked } : p)))}
                  />
                  Send
                </label>
                <label className="row small" style={{ gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={peer.receive}
                    onChange={(e) => void save(peers.map((p, i) => (i === index ? { ...p, receive: e.target.checked } : p)))}
                  />
                  Receive
                </label>
                <button className="small danger" onClick={() => void save(peers.filter((_, i) => i !== index))}>
                  Remove
                </button>
              </div>
            </div>
          ))}
          <div className="row">
            <input
              type="text"
              className="mono"
              placeholder="vs:provider:vk1…@https://other.example.org"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              style={{ flex: 1 }}
            />
            <button
              disabled={!ref.trim()}
              onClick={async () => {
                await save([...peers, { ref: ref.trim(), send: true, receive: true }]);
                setRef('');
              }}
            >
              Add peer
            </button>
          </div>
          <Switch checked={acceptPush} onChange={(push) => void save(peers, push)} label="Accept chunks peers push to this node" />
        </>
      )}
      {toast && <div className="banner info small">{toast}</div>}
    </div>
  );
}

interface TierJobRow {
  upfrontCredits: number;
  perMbRetrieval: number;
  endOfTerm: number;
  maxLatencyMs: number;
  retrievalTestEveryMinutes: number;
  failedRequestsBeforeFailure: number;
}
interface TierRow {
  id: string;
  label: string;
  media: Record<string, number>;
  externalUrls: number;
  pricePerMiB: number;
  lifecycleDays: number;
  downgradeTo: string | null;
  job?: TierJobRow;
}
interface TiersConfigRow {
  enabled: boolean;
  auto: boolean;
  defaultTier: string;
  media: { id: string; label: string; backends: string[] }[];
  tiers: TierRow[];
}

/** One content's tier assignment, as the admin tiers endpoint reports it. */
interface TierAssignmentRow {
  cid: string;
  tier: string;
  bytes: number;
}

/** Content storage tiers: the copy plans, their lifecycles, and every content's assignment. */
function Tiers() {
  const [config, setConfig] = useState<TiersConfigRow | null>(null);
  const [backends, setBackends] = useState<string[]>([]);
  const [assignments, setAssignments] = useState<TierAssignmentRow[]>([]);
  const [contentTotal, setContentTotal] = useState<number | null>(null);
  const [unassignedTier, setUnassignedTier] = useState('');
  const [busy, setBusy] = useState(false);
  const [toast, show] = useToast();

  const load = useCallback(() => {
    // The counts card needs the assignments and the catalog size on top of the config;
    // the catalog is only counted (one tiny page) — the counts come from the assignments.
    Promise.all([
      admin<{ config: TiersConfigRow; backends: string[]; assignments: TierAssignmentRow[] }>('/v1/admin/tiers'),
      admin<{ total: number }>('/v1/admin/content?limit=1'),
    ])
      .then(([tiers, content]) => {
        setConfig(tiers.config);
        setBackends(tiers.backends);
        setAssignments(tiers.assignments);
        setContentTotal(content.total ?? 0);
      })
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const save = async (next: TiersConfigRow) => {
    setConfig(next);
    try {
      await admin('/v1/admin/config', { method: 'PUT', body: { tiers: next } });
    } catch (e) {
      show(message(e));
    }
  };

  // Per-tier counts straight from the assignments: how many contents sit on the tier and
  // how many bytes they carry. The catalog minus the assigned cids is what is left over.
  const counts = new Map<string, { items: number; bytes: number }>();
  for (const assignment of assignments) {
    const entry = counts.get(assignment.tier) ?? { items: 0, bytes: 0 };
    entry.items++;
    entry.bytes += assignment.bytes ?? 0;
    counts.set(assignment.tier, entry);
  }
  const unassigned = contentTotal === null ? null : Math.max(0, contentTotal - assignments.length);

  const assignUnassigned = async () => {
    if (!unassignedTier) return;
    setBusy(true);
    try {
      const result = await admin<{ assigned: number }>('/v1/admin/tiers/assign-unassigned', {
        method: 'POST',
        body: { tier: unassignedTier },
      });
      show(`Assigned ${result.assigned} content ${result.assigned === 1 ? 'item' : 'items'}`);
      load();
    } catch (e) {
      show(message(e));
    } finally {
      setBusy(false);
    }
  };

  if (!config) return <Loading />;

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="card form-stack">
        <h3>Storage tiers</h3>
        <p className="small muted">
          Every upload is assigned the default tier — its plan says how many copies sit on which medium and how many external user URL
          backups it wants. Users pay credits to raise a content's tier or extend its lifecycle; expired assignments downgrade along
          their chain or are forgotten.
        </p>
        <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
          <label className="row small" style={{ gap: 4 }}>
            <input type="checkbox" checked={config.enabled} onChange={(e) => void save({ ...config, enabled: e.target.checked })} />
            Use storage tiers
          </label>
          <label className="row small" style={{ gap: 4 }}>
            <input type="checkbox" checked={config.auto} onChange={(e) => void save({ ...config, auto: e.target.checked })} />
            Assign tiers automatically
          </label>
          <label className="field" style={{ marginBottom: 0, maxWidth: 180 }}>
            Default tier
            <select value={config.defaultTier} onChange={(e) => void save({ ...config, defaultTier: e.target.value })}>
              {config.tiers.map((tier) => (
                <option key={tier.id} value={tier.id}>
                  {tier.label}
                </option>
              ))}
            </select>
          </label>
          <button
            className="small"
            title="Restores the bronze/silver/gold plan with its media"
            onClick={() =>
              void save({
                ...config,
                enabled: true,
                auto: true,
                defaultTier: 'bronze',
                media: [
                  { id: 'hdd', label: 'HDD', backends: [] },
                  { id: 'ssd', label: 'SSD', backends: [] },
                ],
                tiers: [
                  { id: 'bronze', label: 'Bronze', media: {}, externalUrls: 2, pricePerMiB: 0, lifecycleDays: 90, downgradeTo: null },
                  { id: 'silver', label: 'Silver', media: { hdd: 1 }, externalUrls: 2, pricePerMiB: 1, lifecycleDays: 180, downgradeTo: 'bronze' },
                  { id: 'gold', label: 'Gold', media: { hdd: 1, ssd: 1 }, externalUrls: 3, pricePerMiB: 3, lifecycleDays: 365, downgradeTo: 'silver' },
                ],
              })
            }
          >
            Reset to defaults
          </button>
        </div>
        <div>
          <h4>Storage media</h4>
          <p className="small muted">
            The medium names a tier counts copies on; backends ({backends.join(', ') || 'none'}) whose bytes count as that medium, empty
            for the node's defaults.
          </p>
          {config.media.map((medium, index) => (
            <div className="row" key={index} style={{ gap: 8, marginBottom: 8 }}>
              <input
                type="text"
                value={medium.label}
                placeholder="Label"
                style={{ maxWidth: 130 }}
                onChange={(e) => void save({ ...config, media: config.media.map((m, i) => (i === index ? { ...m, label: e.target.value } : m)) })}
              />
              <input
                type="text"
                className="mono"
                value={medium.backends.join(', ')}
                placeholder="backend ids (comma separated)"
                style={{ flex: 1 }}
                onChange={(e) =>
                  void save({
                    ...config,
                    media: config.media.map((m, i) =>
                      i === index ? { ...m, backends: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } : m
                    ),
                  })
                }
              />
              <button
                className="small danger"
                onClick={() => void save({ ...config, media: config.media.filter((_, i) => i !== index), tiers: config.tiers.map((t) => ({ ...t, media: Object.fromEntries(Object.entries(t.media).filter(([id]) => id !== medium.id)) })) })}
              >
                Remove
              </button>
            </div>
          ))}
          <button
            className="small"
            onClick={() =>
              void save({ ...config, media: [...config.media, { id: `medium${config.media.length + 1}`, label: `Medium ${config.media.length + 1}`, backends: [] }] })
            }
          >
            + Add medium
          </button>
        </div>
      </div>

<div className="card form-stack">
        <h3>Tiers</h3>
        <p className="tiny faint">
          One row per tier: how many copies sit on each medium and how many URL backups it wants, what it costs, how long it lasts, and what
          the storage job pays. Retrieval is the URL: the full data is fetched from each holder's URL.
        </p>
        {config.tiers.map((tier, index) => {
          const job: TierJobRow = {
            upfrontCredits: 20,
            perMbRetrieval: 5,
            endOfTerm: 20,
            maxLatencyMs: 2000,
            retrievalTestEveryMinutes: 60,
            failedRequestsBeforeFailure: 3,
            ...(tier.job ?? {}),
          };
          const saveJob = (patch: Partial<TierJobRow>) =>
            void save({ ...config, tiers: config.tiers.map((t, i) => (i === index ? { ...t, job: { ...job, ...patch } } : t)) });
          const patch = (values: Partial<(typeof config.tiers)[number]>) =>
            void save({ ...config, tiers: config.tiers.map((t, i) => (i === index ? { ...t, ...values } : t)) });
          return (
            <div key={tier.id} className="form-stack" style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, marginBottom: 8 }}>
              <div className="row" style={{ gap: 8 }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 280 }}>
                  Tier name
                  <input type="text" value={tier.label} onChange={(e) => patch({ label: e.target.value })} />
                </label>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {config.media.map((medium) => (
                  <label className="field" style={{ marginBottom: 0, maxWidth: 110 }} key={medium.id}>
                    {medium.label}
                    <input
                      type="number"
                      min={0}
                      value={tier.media[medium.id] ?? 0}
                      onChange={(e) => patch({ media: { ...tier.media, [medium.id]: Math.max(0, Number(e.target.value) || 0) } })}
                    />
                  </label>
                ))}
                <label className="field" style={{ marginBottom: 0, maxWidth: 110 }}>
                  URL backups
                  <input
                    type="number"
                    min={0}
                    value={tier.externalUrls}
                    onChange={(e) => patch({ externalUrls: Math.max(0, Number(e.target.value) || 0) })}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 130 }}>
                  Credits/MiB
                  <input
                    type="number"
                    min={0}
                    value={tier.pricePerMiB}
                    onChange={(e) => patch({ pricePerMiB: Math.max(0, Number(e.target.value) || 0) })}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 130 }}>
                  Lifecycle (days)
                  <input
                    type="number"
                    min={0}
                    value={tier.lifecycleDays}
                    onChange={(e) => patch({ lifecycleDays: Math.max(0, Number(e.target.value) || 0) })}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 120 }}>
                  Upfront credits
                  <input type="number" min={0} value={job.upfrontCredits} onChange={(e) => saveJob({ upfrontCredits: Math.max(0, Number(e.target.value) || 0) })} />
                </label>
                <label className="field" style={{ marginBottom: 0, maxWidth: 120 }}>
                  Per MiB retrieval
                  <input type="number" min={0} value={job.perMbRetrieval} onChange={(e) => saveJob({ perMbRetrieval: Math.max(0, Number(e.target.value) || 0) })} />
                </label>
                <label className="field" style={{ marginBottom: 0, maxWidth: 120 }}>
                  End of term
                  <input type="number" min={0} value={job.endOfTerm} onChange={(e) => saveJob({ endOfTerm: Math.max(0, Number(e.target.value) || 0) })} />
                </label>
                <label className="field" style={{ marginBottom: 0, maxWidth: 170 }}>
                  Retrieval every (min, 0 = off)
                  <input
                    type="number"
                    min={0}
                    value={job.retrievalTestEveryMinutes}
                    onChange={(e) => saveJob({ retrievalTestEveryMinutes: Math.max(0, Number(e.target.value) || 0) })}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 160 }}>
                  Maximum latency (ms)
                  <input
                    type="number"
                    min={50}
                    value={job.maxLatencyMs}
                    onChange={(e) => saveJob({ maxLatencyMs: Math.max(50, Number(e.target.value) || 50) })}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 220 }}>
                  Failed requests before failure
                  <input
                    type="number"
                    min={1}
                    value={job.failedRequestsBeforeFailure}
                    onChange={(e) => saveJob({ failedRequestsBeforeFailure: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <label className="field" style={{ marginBottom: 0, maxWidth: 200 }}>
                  Expires to
                  <select value={tier.downgradeTo ?? ''} onChange={(e) => patch({ downgradeTo: e.target.value || null })}>
                    <option value="">(nothing)</option>
                    {config.tiers
                      .filter((other) => other.id !== tier.id)
                      .map((other) => (
                        <option key={other.id} value={other.id}>
                          {other.label}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <div className="row">
                <button className="small danger" onClick={() => void save({ ...config, tiers: config.tiers.filter((_, i) => i !== index) })}>
                  Remove
                </button>
              </div>
            </div>
          );
        })}        <button
          className="small"
          onClick={() =>
            void save({
              ...config,
              tiers: [
                ...config.tiers,
                {
                  id: `tier${config.tiers.length + 1}`,
                  label: `Tier ${config.tiers.length + 1}`,
                  media: {},
                  externalUrls: 1,
                  pricePerMiB: 1,
                  lifecycleDays: 90,
                  downgradeTo: config.defaultTier,
                  job: {
                    upfrontCredits: 20,
                    perMbRetrieval: 5,
                    endOfTerm: 20,
                    maxLatencyMs: 2000,
                    retrievalTestEveryMinutes: 60,
                    failedRequestsBeforeFailure: 3,
                  },
                },
              ],
            })
          }
        >
          + Add tier
        </button>
      </div>

      <div className="card form-stack">
        <h3>Assigned content</h3>
        <p className="small muted">
          How much content sits on each tier right now, and a one-click way to put everything
          that has no tier yet onto one.
        </p>
        <div>
          {config.tiers.map((tier) => {
            const entry = counts.get(tier.id) ?? { items: 0, bytes: 0 };
            return (
              <div key={tier.id} className="row" style={{ gap: 8, justifyContent: 'space-between', borderBottom: '1px solid var(--border)', padding: '4px 0' }}>
                <span className="small">{tier.label} <span className="tiny faint">({tier.id})</span></span>
                <span className="small">
                  {entry.items} item{entry.items === 1 ? '' : 's'} · {formatBytes(entry.bytes)}
                </span>
              </div>
            );
          })}
          {/* Assignments whose tier is not (or no longer) in the config still count here. */}
          {[...counts.entries()]
            .filter(([tierId]) => !config.tiers.some((tier) => tier.id === tierId))
            .map(([tierId, entry]) => (
              <div key={tierId} className="row" style={{ gap: 8, justifyContent: 'space-between', borderBottom: '1px solid var(--border)', padding: '4px 0' }}>
                <span className="small">{tierId} <span className="tiny faint">(unknown tier)</span></span>
                <span className="small">
                  {entry.items} item{entry.items === 1 ? '' : 's'} · {formatBytes(entry.bytes)}
                </span>
              </div>
            ))}
          <div className="row" style={{ gap: 8, justifyContent: 'space-between', padding: '4px 0' }}>
            <span className="small muted">No tier yet</span>
            <span className="small muted">{unassigned === null ? '–' : `${unassigned} item${unassigned === 1 ? '' : 's'}`}</span>
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <label className="field" style={{ marginBottom: 0, maxWidth: 220 }}>
            Assign unassigned to
            <select value={unassignedTier} onChange={(e) => setUnassignedTier(e.target.value)}>
              <option value="">(choose a tier)</option>
              {config.tiers.map((tier) => (
                <option key={tier.id} value={tier.id}>
                  {tier.label}
                </option>
              ))}
            </select>
          </label>
          <button className="small" disabled={busy || !unassignedTier || unassigned === 0} onClick={() => void assignUnassigned()}>
            {busy ? 'Assigning…' : `Assign ${unassigned === null ? 'unassigned' : unassigned} to this tier`}
          </button>
        </div>
      </div>

    </div>
  );
}


// -------------------------------------------------------------- download queue

// Poll the provider's queue while this page is open: rows are added by clients and
// auto-uploaders elsewhere, so an operator who only ever watches this tab still sees them.
const QUEUE_POLL_MS = 1800;

const QUEUE_STATUS_LABEL: Record<ProviderDownloadStatus, string> = {
  queued: 'Queued',
  downloading: 'Downloading',
  processing: 'Encoding .vvsh',
  storing: 'Storing',
  completed: 'Completed',
  error: 'Failed',
};

const QUEUE_STATUS_TONE: Record<ProviderDownloadStatus, string> = {
  queued: '',
  downloading: 'accent',
  processing: 'accent',
  storing: 'accent',
  completed: 'ok',
  error: 'danger',
};

const QUEUE_TYPE_LABEL: Record<ProviderDownloadType, string> = {
  auto: 'Detecting…',
  video: 'Video',
  audio: 'Audio',
  image: 'Image',
  file: 'File',
};

function queueUrlsFromText(text: string): string[] {
  return text
    .split(/[\n,]+/)
    .map((url) => url.trim())
    .filter(Boolean);
}

function percent(value: number | undefined): number {
  return Math.max(0, Math.min(100, Math.round(value ?? 0)));
}

/** Who submitted a row, in the operator's terms: operator, client account, or auto-uploader. */
function QueueInitiator({ initiator }: { initiator: ProviderDownloadInitiator }) {
  if (initiator.via === 'operator') return <span>Operator</span>;
  if (initiator.via === 'client') {
    return (
      <span title={initiator.account}>
        Client account
        {initiator.account ? (
          <>
            {' '}
            · <span className="mono">{shortId(initiator.account, 12)}</span>
          </>
        ) : null}
      </span>
    );
  }
  return (
    <span>
      Auto-upload
      {initiator.algorithm ? (
        <>
          {' '}
          · algorithm <span className="mono" title={initiator.algorithm}>{shortId(initiator.algorithm, 12)}</span>
        </>
      ) : null}
      {initiator.user ? (
        <>
          {' '}
          · user <span className="mono" title={initiator.user}>{shortId(initiator.user, 12)}</span>
        </>
      ) : null}
    </span>
  );
}

/** One row's extra detail line: phase progress, the completed cid, or why it failed. */
function queueRowDetail(item: ProviderDownloadItem): string {
  if (item.status === 'downloading') {
    return item.downloadProgress !== undefined ? `Download ${percent(item.downloadProgress)}%` : 'Downloading the URL';
  }
  if (item.status === 'processing') {
    return item.processProgress !== undefined ? `VVSH encoding ${percent(item.processProgress)}%` : 'Encoding the video into .vvsh';
  }
  if (item.status === 'storing') return 'Storing the content on this node';
  if (item.status === 'queued') return 'Waiting its turn';
  return '';
}

/** Content → Download queue: operator-entered URLs the provider fetches (and encodes) in order. */
function DownloadQueue() {
  const [queue, setQueue] = useState<ProviderDownloadQueueView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [urls, setUrls] = useState('');
  const [adding, setAdding] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [addResult, setAddResult] = useState<{ added: number; skipped: { url: string; reason: string }[] } | null>(null);
  // Drag reorder: only the grip starts a drag, and a drop on the dragged row itself is
  // ignored. The row stays plain text so URLs and labels can be selected normally.
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [toast, show] = useToast();

  const load = useCallback(async (isAlive: () => boolean = () => true) => {
    try {
      const view = await admin<ProviderDownloadQueueView>('/v1/admin/content/queue');
      if (!isAlive()) return;
      setQueue(view);
      setLoadError(null);
    } catch (error) {
      if (isAlive()) setLoadError(message(error));
    }
  }, []);

  // Poll while mounted. The recursive timeout waits for each answer, so a slow node never
  // stacks requests, and unmounting clears the one timer that could still fire.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await load(() => active);
      if (active) timer = setTimeout(() => void tick(), QUEUE_POLL_MS);
    };
    void tick();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load]);

  const items = queue?.items ?? [];
  const pendingUrls = queueUrlsFromText(urls);
  const total = queue?.total ?? items.length;
  const running = queue
    ? queue.running || items.some((item) => item.status === 'downloading' || item.status === 'processing' || item.status === 'storing')
    : false;

  const add = async () => {
    if (!pendingUrls.length || adding) return;
    setAdding(true);
    setActionError(null);
    setAddResult(null);
    try {
      const response = await admin<ProviderDownloadQueueAddResponse>('/v1/admin/content/queue', { body: { urls: pendingUrls } });
      const { added, skipped, ...view } = response;
      const addedUrls = added ?? [];
      const skippedUrls = skipped ?? [];
      setQueue(view);
      setAddResult({ added: addedUrls.length, skipped: skippedUrls });
      // Leave rejected URLs in the box so they can be fixed; everything accepted clears.
      setUrls(skippedUrls.map((entry) => entry.url).join(', '));
      setLoadError(null);
      show(
        `Added ${addedUrls.length} URL${addedUrls.length === 1 ? '' : 's'} to the download queue${
          skippedUrls.length ? `; ${skippedUrls.length} skipped` : ''
        }`
      );
    } catch (error) {
      const detail = message(error);
      setActionError(detail);
      show(detail);
    } finally {
      setAdding(false);
    }
  };

  /** Persists one order; shared by the up/down buttons and drag-and-drop. */
  const saveOrder = async (ids: string[]) => {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const view = await admin<ProviderDownloadQueueView>('/v1/admin/content/queue/order', { method: 'PUT', body: { ids } });
      setQueue(view);
      show('Download queue order saved');
    } catch (error) {
      const detail = message(error);
      setActionError(detail);
      show(detail);
      await load();
    } finally {
      setActionBusy(false);
    }
  };

  const reorder = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= items.length || actionBusy) return;
    const ids = items.map((item) => item.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    void saveOrder(ids);
  };

  /** Moves the dragged row to the target row's position; dropping on itself is a no-op. */
  const reorderFromDrop = (sourceId: string, targetId: string) => {
    if (actionBusy || sourceId === targetId) return;
    const from = items.findIndex((item) => item.id === sourceId);
    const to = items.findIndex((item) => item.id === targetId);
    if (from < 0 || to < 0) return;
    const ids = items.map((item) => item.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    void saveOrder(ids);
  };

  const clearDrag = () => {
    setDragId(null);
    setDropTargetId(null);
  };

  const remove = async (item: ProviderDownloadItem) => {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const view = await admin<ProviderDownloadQueueView>(`/v1/admin/content/queue/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      setQueue(view);
      show('Removed URL from the download queue');
    } catch (error) {
      const detail = message(error);
      setActionError(detail);
      show(detail);
      await load();
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div className="form-stack queue-page">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="row between queue-head">
        <div>
          <h2>Download queue</h2>
          <p className="small muted">
            URLs this provider downloads in order; videos are encoded into .vvsh and stored in the catalog. Add URLs manually below, or let
            clients and auto-uploaders submit them.
          </p>
        </div>
        <div className="row queue-head-status">
          <span className="badge" aria-live="polite">
            {queue ? `${total} item${total === 1 ? '' : 's'} in queue` : 'Loading queue…'}
          </span>
          {running ? (
            <span className="badge accent queue-running">
              <Spinner /> Running
            </span>
          ) : (
            <span className="badge">Idle</span>
          )}
          <button type="button" className="small icon" onClick={() => void load()} aria-label="Refresh download queue" title="Refresh">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {loadError && (
        <div className="banner danger small row between queue-error-banner">
          <span>The queue could not be refreshed: {loadError}</span>
          <button type="button" className="small" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      <div className="card form-stack">
        <form
          className="queue-add"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <label className="field">
            Add URLs to the queue
            <div className="queue-add-row">
              <textarea
                value={urls}
                rows={2}
                placeholder="https://example.com/clip.mp4, https://example.com/album.wav"
                aria-label="URLs to add to the download queue"
                onChange={(e) => setUrls(e.target.value)}
              />
              <button type="submit" className="primary" disabled={adding || actionBusy || !pendingUrls.length}>
                {adding ? 'Adding…' : 'Add URLs'}
              </button>
            </div>
            <span className="hint">
              Comma-separated or one per line. Each URL is downloaded once, in queue order; duplicate or invalid URLs are reported below.
            </span>
          </label>
        </form>

        {(addResult || actionError) && (
          <div aria-live="polite">
            {addResult && (
              <div className={`banner small ${addResult.skipped.length ? 'warn' : 'info'}`}>
                Added {addResult.added} URL{addResult.added === 1 ? '' : 's'}.
                {addResult.skipped.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    Skipped {addResult.skipped.length}:{' '}
                    {addResult.skipped.map((entry) => `${entry.url} (${entry.reason})`).join('; ')}
                  </div>
                )}
              </div>
            )}
            {actionError && <div className="banner danger small">Could not update the queue: {actionError}</div>}
          </div>
        )}

        {!queue ? (
          loadError ? null : <Loading />
        ) : items.length === 0 ? (
          <div className="card muted small queue-empty">
            The queue is empty. Add URLs above; operators can also add a URL from the Content page and clients can submit them from their
            Content providers section.
          </div>
        ) : (
          <div className="queue-list">
            {items.map((item, index) => {
              // Only the row named by latestCompletedId is the latest completion; older
              // completed rows (if an older node ever exposes one) must not claim the cid.
              const completesLatest = item.status === 'completed' && (!queue.latestCompletedId || item.id === queue.latestCompletedId);
              const showCid = completesLatest && Boolean(item.cid);
              const statusLabel = item.status === 'completed' && !completesLatest ? 'Stored' : QUEUE_STATUS_LABEL[item.status] ?? item.status;
              const detail = queueRowDetail(item);
              return (
                <div
                  key={item.id}
                  className={`queue-row ${item.status === 'error' ? 'failed' : ''} ${dragId === item.id ? 'dragging' : ''} ${
                    dropTargetId === item.id ? 'drop-target' : ''
                  }`}
                  onDragOver={(event) => {
                    if (!dragId) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    setDropTargetId((current) => (current === item.id || dragId === item.id ? null : item.id));
                  }}
                  onDragLeave={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setDropTargetId((current) => (current === item.id ? null : current));
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const sourceId = dragId;
                    clearDrag();
                    if (!sourceId || sourceId === item.id) return;
                    void reorderFromDrop(sourceId, item.id);
                  }}
                >
                  <div className="queue-order">
                    {/* Only this grip is draggable; the row and its link must keep supporting
                        normal text selection. The up/down buttons remain the keyboard path. */}
                    <span
                      className="queue-grip"
                      draggable
                      title="Drag to reorder"
                      aria-label="Drag to reorder"
                      onDragStart={(event) => {
                        if (actionBusy) {
                          event.preventDefault();
                          return;
                        }
                        event.stopPropagation();
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', item.id);
                        setDragId(item.id);
                        setDropTargetId(null);
                      }}
                      onDragEnd={clearDrag}
                    >
                      <Menu size={16} />
                    </span>
                    <span className="queue-index" title="Queue order">
                      {item.order ?? index + 1}
                    </span>
                    <button
                      type="button"
                      className="ghost icon small"
                      disabled={index === 0 || actionBusy}
                      onClick={() => void reorder(index, -1)}
                      aria-label={`Move ${item.name ?? item.url} up`}
                      title="Move up"
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      className="ghost icon small"
                      disabled={index === items.length - 1 || actionBusy}
                      onClick={() => void reorder(index, 1)}
                      aria-label={`Move ${item.name ?? item.url} down`}
                      title="Move down"
                    >
                      <ArrowDown size={14} />
                    </button>
                  </div>

                  <div className="queue-main">
                    <div className="queue-line">
                      <a className="queue-url" href={item.url} target="_blank" rel="noreferrer" title={item.url} draggable={false}>
                        {item.url}
                      </a>
                      <span className="badge">{QUEUE_TYPE_LABEL[item.type] ?? item.type}</span>
                      {item.vvsh && (
                        <span
                          className={`badge ${item.vvsh.status === 'ready' ? 'ok' : item.vvsh.status === 'error' ? 'danger' : ''}`}
                          title={item.vvsh.error ?? item.vvsh.name}
                        >
                          VVSH {item.vvsh.status}
                        </span>
                      )}
                      <span className={`badge ${QUEUE_STATUS_TONE[item.status] ?? ''}`}>{statusLabel}</span>
                    </div>
                    {item.name && <div className="small muted queue-name">{item.name}</div>}
                    <div className="queue-meta tiny">
                      <QueueInitiator initiator={item.initiator} />
                      <span title={item.completedAt ?? item.startedAt ?? item.createdAt}>
                        {timeAgo(item.completedAt ?? item.startedAt ?? item.createdAt)}
                      </span>
                    </div>
                    <div className="queue-progress-line">
                      <div className={`progress ${item.status === 'completed' ? 'done' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent(item.progress)}>
                        <div style={{ width: `${percent(item.progress)}%` }} />
                      </div>
                      <span className="queue-pct tiny">{percent(item.progress)}%</span>
                    </div>
                    <div className="queue-detail tiny">
                      {detail && <span>{detail}</span>}
                      {showCid && (
                        <span>
                          cid <span className="mono" title={item.cid}>{shortId(item.cid, 16)}</span>
                        </span>
                      )}
                      {item.status === 'error' && item.error && <span className="queue-error">Failed: {item.error}</span>}
                      {item.vvsh?.status === 'error' && item.vvsh.error && <span className="queue-error">VVSH: {item.vvsh.error}</span>}
                    </div>
                  </div>

                  <div className="queue-actions">
                    <button
                      type="button"
                      className="small icon danger"
                      disabled={actionBusy}
                      onClick={() => void remove(item)}
                      aria-label={`Remove ${item.name ?? item.url} from the queue`}
                      title="Remove from queue"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function ProviderTabs({ tab }: { tab: string }) {

  if (tab === 'content') return <Content />;
  if (tab === 'download-queue') return <DownloadQueue />;
  if (tab === 'add-local') return <AddLocal />;
  if (tab === 'suggestions') return <Suggestions />;
  if (tab === 'storage-jobs') return <StorageJobs />;
  if (tab === 'storage') return <Storage />;
  // Everything about exchanging content with other providers lives together: the peer
  // list, the automatic sync job and the manual full-catalog sync.
  if (tab === 'peers')
    return (
      <div className="form-stack">
        <Peering />
        <SyncJob />
        <ManualContentSync />
      </div>
    );
  if (tab === 'tiers') return <Tiers />;
  return null;
}

interface VvshChunkRow {
  index: number;
  node: string;
  path: string[];
  renditions: { id: string; hash: string; size: number; frames: { i: number; p: number; b: number } }[];
}

/** One .vvsh stream in full: its metadata, every chunk, and the merkle tree over them. */
function VvshModal({ vvsh, onClose }: { vvsh: VvshFile; onClose: () => void }) {
  const meta = vvsh.meta;
  const [chunkPlay, setChunkPlay] = useState<{ url: string; label: string; start: number; end: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Plays one chunk's own bytes as a video — that block and nothing else. */
  const playChunk = async (index: number, renditionId: string) => {
    try {
      setError(null);
      const leaf = cursorNode?.kind === 'chunk' ? cursorNode.renditions.find((entry) => entry.id === renditionId) : undefined;
      if (!leaf) return;
      const start = index * meta.chunkSeconds;
      const end = Math.min(meta.totalSeconds, start + meta.chunkSeconds);
      if (meta.codec === 'vvsh-webm/1') {
        // A segmented block stands alone: its init part and the block itself.
        const rendition = meta.bitrates.find((entry) => entry.id === renditionId);
        const init = rendition?.initHash
          ? await adminBytes(`/v1/admin/vvsh/objects/${encodeURIComponent(rendition.initHash)}`)
          : new Uint8Array(0);
        const storedPayload = await adminBytes(`/v1/admin/vvsh/objects/${encodeURIComponent(leaf.hash)}`);
        const payload = normalizeVvshWebmChunk(storedPayload, index, meta.chunkSeconds);
        // A preview is a new one-chunk file: timestamps restart at zero and its Duration
        // is this block's few seconds, not the full source video's timeline.
        const out = assembleVvshWebm(init, [payload], { resetTimestamps: true, durationSeconds: end - start });
        const url = URL.createObjectURL(new Blob([Uint8Array.from(out)], { type: 'video/webm' }));
        setChunkPlay((old) => {
          if (old && old.url.startsWith('blob:')) URL.revokeObjectURL(old.url);
          return { url, label: `chunk ${index} · ${renditionId} (${out.length} bytes)`, start: 0, end: Number.POSITIVE_INFINITY };
        });
        return;
      }
      // frames-mode slices are part of the original file, so the browser has to decode the
      // whole stream and seek to this block. Fetch it with the admin token (never in a URL)
      // into a Blob; the admin route caps previews so a large video cannot be pulled in.
      const rendition = meta.bitrates.find((entry) => entry.id === renditionId) ?? meta.bitrates[0];
      const total = rendition?.decodedBytes ?? 0;
      if (!total) throw new Error('This stream does not declare its decoded size');
      const spec = base64url(new TextEncoder().encode(JSON.stringify({ r: vvsh.root, c: meta.chunkCount, q: renditionId, d: total })));
      const stream = await adminBytes(`/v1/admin/vvsh/stream/${spec}?preview=1`);
      if (stream.length !== total) throw new Error(`The admin preview returned ${stream.length} of ${total} bytes`);
      const url = URL.createObjectURL(new Blob([Uint8Array.from(stream)], { type: meta.sourceMime || 'video/mp4' }));
      setChunkPlay((old) => {
        if (old && old.url.startsWith('blob:')) URL.revokeObjectURL(old.url);
        return { url, label: `chunk ${index} · ${renditionId} (${stream.length} bytes)`, start, end };
      });
    } catch (e) {
      setError(message(e));
    }
  };
  // Exploring the stored tree by hand: a cursor on one node, moving left/right/down.
  const [cursor, setCursor] = useState<string[]>([vvsh.root]);
  const cursorHash = cursor[cursor.length - 1];
  const [cursorNode, setCursorNode] = useState<NonNullable<ReturnType<typeof parseVvshNode>> | null>(null);
  useEffect(() => {
    let cancelled = false;
    setChunkPlay((old) => {
      if (old) URL.revokeObjectURL(old.url);
      return null;
    });
    setCursorNode(null);
    void adminBytes(`/v1/admin/vvsh/objects/${encodeURIComponent(cursorHash)}`)
      .then((bytes) => {
        if (!cancelled) setCursorNode(parseVvshNode(bytes, cursorHash));
      })
      .catch((e) => {
        if (!cancelled) setError(message(e));
      });
    return () => {
      cancelled = true;
    };
  }, [cursorHash]);
  return (
    <Modal title={`Stream · ${meta.chunkCount} chunks · ${meta.bitrates.length} encodings`} onClose={onClose} wide>
      {error && <div className="banner danger small">{error}</div>}
      <dl className="kv">
        <dt>Version</dt>
        <dd>
          {meta.v} · {meta.codec}
          {meta.sourceMime ? ` · ${meta.sourceMime}` : ''}
        </dd>
        <dt>Chunks</dt>
        <dd>
          {meta.chunkCount} × {meta.chunkSeconds}s · {meta.totalSeconds}s total
          {meta.avgChunkBytes ? ` · ≈ ${(meta.avgChunkBytes / 1_048_576).toFixed(2)} MB per chunk (average)` : ''}
        </dd>
        <dt>Frames</dt>
        <dd>
          {meta.frames.gop} · {meta.frames.pattern}
        </dd>
        <dt>Previews</dt>
        <dd>
          {meta.previews
            ? `${meta.previews.images.length} × ${meta.previews.seconds.toFixed(2)}s` +
              (meta.previews.width ? ` · ${meta.previews.width}px` : '') +
              (meta.previews.quality ? ` · quality ${meta.previews.quality}` : '')
            : 'none'}
        </dd>
        <dt>Root</dt>
        <dd className="mono tiny">{vvsh.root}</dd>
      </dl>
      <details open>
        <summary>Explore the stored tree — one branch at a time</summary>
        <div className="row" style={{ alignItems: 'center', marginTop: 8 }}>
          {cursorNode?.kind === 'branch' ? (
            <>
              <button onClick={() => setCursor((path) => [...path, cursorNode.left])}>◀ left</button>
              <button onClick={() => setCursor((path) => [...path, cursorNode.right])}>right ▶</button>
            </>
          ) : null}
          {cursor.length > 1 ? <button onClick={() => setCursor((path) => path.slice(0, -1))}>↑ up</button> : null}
          <button onClick={() => setCursor([vvsh.root])}>reset to root</button>
        </div>
        <dl className="kv">
          <dt>Level</dt>
          <dd>
            {cursor.length - 1} of {meta.chunkCount > 1 ? Math.ceil(Math.log2(meta.chunkCount)) : 0}+ · at{' '}
            {cursorNode ? (cursorNode.kind === 'branch' ? 'a branch' : `chunk ${cursorNode.index}`) : 'loading…'}
          </dd>
          <dt>Hash</dt>
          <dd className="mono tiny">{cursorHash}</dd>
          {cursorNode?.kind === 'branch' && (
            <>
              <dt>Left child</dt>
              <dd className="mono tiny">{cursorNode.left}</dd>
              <dt>Right child</dt>
              <dd className="mono tiny">{cursorNode.right}</dd>
            </>
          )}
          {cursorNode?.kind === 'chunk' && (
            <>
              <dt>Leaves</dt>
              <dd>
                {cursorNode.renditions.map((leaf) => (
                  <div key={leaf.id} className="mono tiny">
                    {leaf.id} · {leaf.size} bytes · {leaf.frames.i} I / {leaf.frames.p} P / {leaf.frames.b} B · {leaf.hash}
                  </div>
                ))}
              </dd>
            </>
          )}
        </dl>
        {cursorNode?.kind === 'chunk' && (
          <div className="row">
            {cursorNode.renditions.map((leaf) => (
              <button key={leaf.id} onClick={() => void playChunk(cursorNode.index, leaf.id)}>
                ▶ play {leaf.id} (this block only)
              </button>
            ))}
          </div>
        )}
        {chunkPlay && (
          <div className="form-stack" style={{ marginTop: 8 }}>
            <div className="row between">
              <span className="small">
                Playing only {chunkPlay.label} — this block's own bytes, nothing before or after it
                {meta.codec === 'vvsh-frames/1' ? ' (a slice of the original file: it may not stand alone)' : ''}
              </span>
              <button
                className="small"
                onClick={() =>
                  setChunkPlay((old) => {
                    if (old) URL.revokeObjectURL(old.url);
                    return null;
                  })
                }
              >
                Close
              </button>
            </div>
            <video
              key={chunkPlay.url}
              src={chunkPlay.url}
              controls
              autoPlay
              playsInline
              style={{ width: '100%', borderRadius: 6 }}
              onLoadedMetadata={(e) => {
                if (chunkPlay.start > 0) e.currentTarget.currentTime = chunkPlay.start;
              }}
              onTimeUpdate={(e) => {
                if (e.currentTarget.currentTime >= chunkPlay.end) e.currentTarget.pause();
              }}
            />
          </div>
        )}
      </details>
    </Modal>
  );
}
