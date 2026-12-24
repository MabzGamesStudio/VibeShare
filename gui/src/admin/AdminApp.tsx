import { LogOut, RefreshCw, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { NodeInfo } from '../../../src/shared/protocol';
import { CodeBox, Loading, Modal, Spinner } from '../components/ui';
import { FoldableId } from '../components/FoldableId';
import { CryptoSafetyNotice } from '../components/CryptoSafetyNotice';
import { postToast, ToastArea } from './toasts';
import { formatBytes, timeAgo } from '../util';
import { isMobileViewport } from '../mobileViewport';
import { admin, loadToken, message, setToken } from './api';
import { PageSize, Pager, useConsoleList } from './paging';
import { AlgorithmTabs } from './AlgorithmTabs';
import { ProviderTabs } from './ProviderTabs';
import { DeleteReview } from './DeleteReview';
import { Review } from './Review';
import { TracingTab } from './TracingTab';
import { EncryptionSettings } from './EncryptionSettings';
import { UrlTrackerPanel } from './UrlTrackerPanel';

export interface Status {
  reference: string;
  info: NodeInfo;
  accounts: number;
  credits: { outstanding: number; earned: number; spent: number };
  content?: { contents: number; bytes: number; chunks: number };
  storageService?: { jobs: number; activeAssignments: number; onlineHolders: number };
  registry?: { listed: number; blocked: number; creators: number; pending?: number; discovered?: number };
  pending?: {
    suggestions?: number;
    submissions?: number;
    creatorSuggestions?: number;
    iconSuggestions?: number;
    accountLinks?: number;
    groupSuggestions?: number;
    topicSuggestions?: number;
    /** Provider: content pushed from outside waiting in the review queue. */
    reviewContent?: number;
    /** Removal requests waiting on the delete review page (both node kinds). */
    removals?: number;
  };
}

export function useToast(): [string | null, (text: string) => void] {
  // Every message pops up at the bottom right (and stays in the Messages history)
  // instead of being rendered inline — see admin/toasts.tsx.
  return [null, postToast];
}

function Login({ onLogin }: { onLogin: () => void }) {
  const [token, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setToken(token.trim());
    try {
      await admin('/v1/admin/status');
      onLogin();
    } catch (e) {
      setError(message(e));
      setToken('');
    }
  };
  return (
    <div className="page page-narrow" style={{ maxWidth: 480, marginTop: '12vh' }}>
      <div className="brand">
        <div className="brand-logo">
          <Sparkles size={18} />
        </div>
        VibeShare node
      </div>
      <form className="card form-stack" onSubmit={submit}>
        <h2>Operator sign in</h2>
        <p className="small muted">
          The admin token is in the node's data directory (<code>admin-token</code>) and is printed when the node starts.
        </p>
        <input type="password" value={token} onChange={(e) => setValue(e.target.value)} placeholder="Admin token" autoFocus={!isMobileViewport()} />
        {error && <div className="banner danger small">{error}</div>}
        <button className="primary" type="submit" disabled={!token.trim()}>
          Sign in
        </button>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// VVSH encoding: FFmpeg/GPU visibility and configuration. The node probes its
// configured FFmpeg on /v1/admin/encoder; the same server-side validation as the
// rest of the config applies to the modal's save.

type EncoderMode = 'auto' | 'cpu' | 'gpu';

interface EncoderHardwareInfo {
  name: string;
  supported: boolean;
  listed: boolean;
  tested: boolean;
  usable: boolean;
  device?: string;
  error?: string;
}

interface EncoderStatus {
  settings: { ffmpegPath: string; mode: EncoderMode };
  executable: { setting: string; path: string; origin: 'config' | 'env' | 'PATH'; exists: boolean };
  version: string | null;
  codecs: { vp9: boolean; opus: boolean };
  usable: boolean;
  error: string | null;
  gpu: {
    available: boolean;
    selected: string | null;
    reason: string;
    hwaccels: string[];
    devices: string[];
    encoders: EncoderHardwareInfo[];
  };
  effective: { backend: 'ffmpeg' | 'mediabunny'; codec: string | null; gpu: boolean; reason?: string };
  probedAt: string;
  testedDraft?: boolean;
}

const ENCODER_MODE_LABELS: Record<EncoderMode, string> = { auto: 'Auto', cpu: 'CPU', gpu: 'GPU' };

function encoderOriginLabel(origin: EncoderStatus['executable']['origin']): string {
  return origin === 'config' ? 'configured path' : origin === 'env' ? 'VIBESHARE_FFMPEG' : 'PATH';
}

function encoderBackendLabel(status: EncoderStatus): string {
  if (status.effective.backend === 'mediabunny') return 'Mediabunny fallback';
  return status.effective.gpu ? `FFmpeg · GPU (${status.effective.codec})` : 'FFmpeg · CPU (libvpx-vp9)';
}

function encoderBackendBadge(status: EncoderStatus): string {
  if (status.effective.backend !== 'ffmpeg') return 'warn';
  return status.effective.gpu ? 'accent' : 'ok';
}

/** Read-only probe result, shared by the Overview card and the configure modal's test. */
function EncoderStatusView({ status }: { status: EncoderStatus }) {
  const gpu = status.gpu;
  return (
    <div className="form-stack">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <span className={`badge ${encoderBackendBadge(status)}`}>{encoderBackendLabel(status)}</span>
        <span className="small muted">Configured mode: {ENCODER_MODE_LABELS[status.settings.mode]}</span>
        <span className="tiny faint">probed {timeAgo(status.probedAt)}</span>
      </div>
      {status.effective.reason && <div className="banner info small">{status.effective.reason}</div>}
      {status.error && <div className="banner danger small">{status.error}</div>}
      <div className="form-grid">
        <div>
          <div className="tiny faint">FFmpeg executable</div>
          <div className="mono small" style={{ wordBreak: 'break-all' }}>
            {status.executable.path}
          </div>
          <div className="tiny faint">
            from {encoderOriginLabel(status.executable.origin)}
            {status.executable.exists ? '' : ' · not found'}
          </div>
        </div>
        <div>
          <div className="tiny faint">Version</div>
          <div className="small">{status.version ?? 'Not available'}</div>
        </div>
        <div>
          <div className="tiny faint">Required encoders</div>
          <div className="small">
            VP9 (libvpx-vp9): <span className={`badge ${status.codecs.vp9 ? 'ok' : 'danger'}`}>{status.codecs.vp9 ? 'present' : 'missing'}</span>{' '}
            Opus (libopus): <span className={`badge ${status.codecs.opus ? 'ok' : 'danger'}`}>{status.codecs.opus ? 'present' : 'missing'}</span>
          </div>
        </div>
      </div>
      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }} className="form-stack">
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <strong className="small">GPU acceleration</strong>
          <span className={`badge ${gpu.available ? 'ok' : 'warn'}`}>{gpu.available ? `Usable: ${gpu.selected}` : 'Not usable'}</span>
          {gpu.available && !status.effective.gpu && <span className="tiny faint">usable, but the configured mode is CPU</span>}
        </div>
        <div className="small muted">{gpu.reason}</div>
        <div className="tiny faint">
          FFmpeg hwaccels: {gpu.hwaccels.length ? gpu.hwaccels.join(', ') : 'none reported'} · Devices:{' '}
          {gpu.devices.length ? gpu.devices.join(', ') : 'none found'}
        </div>
        {gpu.encoders.length > 0 && (
          <div className="form-stack" style={{ gap: 4 }}>
            {gpu.encoders.map((encoder) => (
              <div key={encoder.name} className="small">
                <span className="mono">{encoder.name}</span>{' '}
                <span className={`badge ${encoder.usable ? 'ok' : 'warn'}`}>
                  {encoder.usable ? 'usable' : encoder.supported ? (encoder.tested ? 'failed test' : 'not tested') : 'unsupported'}
                </span>
                {encoder.device && <span className="tiny faint"> on {encoder.device}</span>}
                {encoder.error && <div className="tiny faint">{encoder.error}</div>}
              </div>
            ))}
          </div>
        )}
        <div className="tiny faint">
          Hardware VP9 is experimental: a candidate must pass a real test encode before the node will use it, and a hardware failure during a
          conversion automatically falls back to CPU libvpx-vp9. VAAPI/QSV need a Linux DRM render node; NVENC needs NVIDIA drivers.
        </div>
      </div>
    </div>
  );
}

function EncoderConfigModal({
  status,
  onClose,
  onSaved,
}: {
  status: EncoderStatus;
  onClose: () => void;
  onSaved: (status: EncoderStatus) => void;
}) {
  const [ffmpegPath, setFfmpegPath] = useState(status.settings.ffmpegPath);
  const [mode, setMode] = useState<EncoderMode>(status.settings.mode);
  const [tested, setTested] = useState<EncoderStatus | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const draft = { ffmpegPath: ffmpegPath.trim(), mode };
  const edit = () => setTested(null);

  const test = async () => {
    setBusy('test');
    setError(null);
    try {
      setTested(await admin<EncoderStatus>('/v1/admin/encoder/test', { body: draft }));
    } catch (e) {
      setTested(null);
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy('save');
    setError(null);
    try {
      await admin('/v1/admin/config', { method: 'PUT', body: { encoder: draft } });
      onSaved(await admin<EncoderStatus>('/v1/admin/encoder'));
      onClose();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      title="Configure VVSH encoder"
      onClose={onClose}
      wide
      actions={
        <>
          <button onClick={onClose} disabled={busy !== null}>
            Cancel
          </button>
          <button onClick={() => void test()} disabled={busy !== null}>
            {busy === 'test' ? <Spinner /> : <RefreshCw size={14} />} Test settings
          </button>
          <button className="primary" onClick={() => void save()} disabled={busy !== null}>
            {busy === 'save' ? <Spinner /> : 'Save'}
          </button>
        </>
      }
    >
      <div className="form-stack">
        {error && <div className="banner danger small">{error}</div>}
        <label className="field">
          FFmpeg executable
          <input
            value={ffmpegPath}
            onChange={(e) => {
              setFfmpegPath(e.target.value);
              edit();
            }}
            placeholder="ffmpeg (from PATH)"
            spellCheck={false}
          />
          <span className="hint">
            An absolute path or a command name. Leave empty to use <code>VIBESHARE_FFMPEG</code>, then <code>ffmpeg</code> on PATH. Currently
            effective: <code>{status.executable.path}</code> from {encoderOriginLabel(status.executable.origin)}.
          </span>
        </label>
        <label className="field">
          Encoder mode
          <select
            value={mode}
            onChange={(e) => {
              setMode(e.target.value as EncoderMode);
              edit();
            }}
          >
            <option value="auto">Auto — use GPU when a hardware VP9 encoder passes the probe, otherwise CPU</option>
            <option value="cpu">CPU — always libvpx-vp9</option>
            <option value="gpu">GPU — prefer hardware VP9; fall back to CPU when it is not usable</option>
          </select>
          <span className="hint">
            Auto and GPU only select a hardware encoder when its test encode passes; GPU encodes are experimental and a hardware failure during a
            conversion automatically retries on CPU. Mediabunny stays the fallback when FFmpeg is not usable.
          </span>
        </label>
        {tested && (
          <div className="card form-stack" style={{ padding: 12 }}>
            <strong className="small">{tested.testedDraft ? 'Test result (draft settings — not saved)' : 'Test result'}</strong>
            <EncoderStatusView status={tested} />
          </div>
        )}
      </div>
    </Modal>
  );
}

/** VVSH encoding card: used in the provider Overview and the Settings group. */
function EncoderPanel() {
  const [status, setStatus] = useState<EncoderStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [, show] = useToast();

  const load = useCallback(async (force = false) => {
    setBusy(true);
    try {
      const next = force
        ? await admin<EncoderStatus>('/v1/admin/encoder/test', { body: {} })
        : await admin<EncoderStatus>('/v1/admin/encoder');
      setStatus(next);
      setError(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="card form-stack">
      <div className="row between" style={{ alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h3>Video encoding</h3>
          <p className="small muted" style={{ margin: '4px 0 0' }}>
            VVSH conversions use FFmpeg when it is usable, otherwise the Mediabunny fallback. Settings apply to the next conversion without a
            restart.
          </p>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button className="small" disabled={busy} onClick={() => void load(true)} title="Run the FFmpeg/GPU probe again">
            {busy ? <Spinner /> : <RefreshCw size={14} />} Re-probe
          </button>
          <button className="small primary" disabled={!status || busy} onClick={() => setConfiguring(true)}>
            <SlidersHorizontal size={14} /> Configure encoder
          </button>
        </div>
      </div>
      {error && <div className="banner danger small">{error}</div>}
      {!status && !error && (
        <div className="small muted">
          <Spinner /> Probing FFmpeg and GPU encoding…
        </div>
      )}
      {status && <EncoderStatusView status={status} />}
      {configuring && status && (
        <EncoderConfigModal
          status={status}
          onClose={() => setConfiguring(false)}
          onSaved={(next) => {
            setStatus(next);
            show('Encoder settings saved — they apply to the next conversion.');
          }}
        />
      )}
    </div>
  );
}

function Overview({ status }: { status: Status }) {
  const info = status.info;
  return (
    <div className="form-stack">
      <div className="card">
        <h3>Node reference</h3>
        <p className="small" style={{ margin: '4px 0 12px' }}>
          Share it: clients paste it into Nodes → Add nodes. Set <code>publicUrl</code> in Settings if clients reach this node under another address.
        </p>
        <FoldableId id={status.reference} label="Node reference" previewLength={40} />
        {info.onion && (
          <p className="small" style={{ marginTop: 12 }}>
            Tor onion address: <code>{info.onion}</code>
            {status.reference.includes('.onion') ? '' : ' — clients with Tor on for every node use it automatically.'}
          </p>
        )}
      </div>
      {info.type === 'provider' && <EncoderPanel />}
      <div className="stat-grid">
        <div className="stat">
          <div className="label">Accounts</div>
          <div className="value">{status.accounts}</div>
        </div>
        <div className="stat">
          <div className="label">Credits held by users</div>
          <div className="value">{status.credits.outstanding.toLocaleString()}</div>
        </div>
        <div className="stat">
          <div className="label">Credits issued</div>
          <div className="value">{status.credits.earned.toLocaleString()}</div>
        </div>
        <div className="stat">
          <div className="label">Credits spent</div>
          <div className="value">{status.credits.spent.toLocaleString()}</div>
        </div>
        {status.content && (
          <>
            <div className="stat">
              <div className="label">Content</div>
              <div className="value">{status.content.contents}</div>
            </div>
            <div className="stat">
              <div className="label">Stored</div>
              <div className="value">{formatBytes(status.content.bytes)}</div>
            </div>
          </>
        )}
        {status.storageService && (
          <div className="stat">
            <div className="label">Client storage</div>
            <div className="value">{status.storageService.activeAssignments}</div>
            <div className="tiny faint">
              {status.storageService.onlineHolders} online · {status.storageService.jobs} open jobs
            </div>
          </div>
        )}
        {status.registry && (
          <>
            <div className="stat">
              <div className="label">Listed</div>
              <div className="value">{status.registry.listed}</div>
            </div>
            <div className="stat">
              <div className="label">Blocked</div>
              <div className="value">{status.registry.blocked}</div>
            </div>
          </>
        )}
        {status.pending && (
          <div className="stat">
            <div className="label">Waiting for review</div>
            <div className="value">
              {(status.pending.submissions ?? 0) +
                (status.pending.suggestions ?? 0) +
                (status.pending.creatorSuggestions ?? 0) +
                (status.pending.iconSuggestions ?? 0) +
                (status.pending.accountLinks ?? 0) +
                (status.pending.reviewContent ?? 0)}
            </div>
            <div className="tiny faint">
              {[
                status.pending.submissions ? `${status.pending.submissions} submissions` : null,
                status.pending.suggestions ? `${status.pending.suggestions} suggestions` : null,
                status.pending.reviewContent ? `${status.pending.reviewContent} pushed content` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
        )}
      </div>
      <div className="card">
        <h3>What clients see</h3>
        <pre className="mono tiny" style={{ whiteSpace: 'pre-wrap', marginTop: 10 }}>
          {JSON.stringify(info, null, 2)}
        </pre>
      </div>
    </div>
  );
}

interface AccountRow {
  id: string;
  kind: string;
  balance: number;
  earned: number;
  spent: number;
  createdAt: string;
  lastSeen?: string;
  note?: string;
}

function Accounts() {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<AccountRow[] | null>(null);
  const [adjusting, setAdjusting] = useState<AccountRow | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [page, setPage] = useState(0);
  const { prefs, save: savePaging } = useConsoleList('accounts');
  const [toast, show] = useToast();
  const load = useCallback(() => {
    admin<{ accounts: AccountRow[] }>(`/v1/admin/accounts?q=${encodeURIComponent(q)}`)
      .then((r) => setRows(r.accounts))
      .catch((e) => show(message(e)));
  }, [q, show]);
  useEffect(load, [load]);

  // The whole filtered list comes in at once; it is shown one page at a time.
  const perPage = prefs.perPage;
  const pages = Math.max(1, Math.ceil((rows?.length ?? 0) / perPage));
  const current = Math.min(page, pages - 1);
  const pager = rows && rows.length > 0 && <Pager page={current} perPage={perPage} total={rows.length} loading={false} go={setPage} />;

  return (
    <div className="form-stack">
      <div className="row">
        <input
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(0);
          }}
          placeholder="Search accounts by id or note"
          style={{ flex: 1 }}
        />
        <PageSize prefs={prefs} save={savePaging} />
      </div>
      {toast && <div className="banner info small">{toast}</div>}
      {pager}
      {!rows ? (
        <Loading />
      ) : (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Account</th>
                <th>Kind</th>
                <th>Balance</th>
                <th>Earned</th>
                <th>Spent</th>
                <th>Last seen</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.slice(current * perPage, (current + 1) * perPage).map((row) => (
                <tr key={row.id}>
                  <td className="mono tiny" title={row.id}>
                    {row.id.slice(0, 22)}…{row.note && <div className="faint">{row.note}</div>}
                  </td>
                  <td className="small">{row.kind}</td>
                  <td>
                    <strong>{row.balance}</strong>
                  </td>
                  <td className="small">{row.earned}</td>
                  <td className="small">{row.spent}</td>
                  <td className="tiny faint">{timeAgo(row.lastSeen ?? row.createdAt)}</td>
                  <td>
                    <div className="row" style={{ gap: 4 }}>
                      <button className="small" onClick={() => setAdjusting(row)}>
                        Adjust
                      </button>
                      <button
                        className="small"
                        title="Ban this account for good"
                        onClick={async () => {
                          try {
                            await admin('/v1/admin/moderation', { body: { subject: 'account', target: row.id, action: 'permaban', reason: 'banned by operator' } });
                            show(`Banned ${row.id.slice(0, 16)}…`);
                          } catch (e) {
                            show(message(e));
                          }
                        }}
                      >
                        Ban
                      </button>
                      <button
                        className="small"
                        title="Hold this account to 30 requests a minute"
                        onClick={async () => {
                          try {
                            await admin('/v1/admin/moderation', { body: { subject: 'account', target: row.id, action: 'ratelimit', perMinute: 30, reason: 'rate limited by operator' } });
                            show(`Rate limited ${row.id.slice(0, 16)}… to 30/min`);
                          } catch (e) {
                            show(message(e));
                          }
                        }}
                      >
                        Limit
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pager}
      {adjusting && (
        <Modal
          title="Adjust credits"
          onClose={() => setAdjusting(null)}
          actions={
            <button
              className="primary"
              onClick={async () => {
                try {
                  await admin(`/v1/admin/accounts/${encodeURIComponent(adjusting.id)}/adjust`, { body: { amount: Number(amount), reason } });
                  setAdjusting(null);
                  setAmount('');
                  load();
                } catch (e) {
                  show(message(e));
                }
              }}
            >
              Apply
            </button>
          }
        >
          <div className="form-stack">
            <p className="mono tiny">{adjusting.id}</p>
            <label className="field">
              Amount <span className="hint">Negative to remove credits</span>
              <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <label className="field">
              Reason
              <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Refund, prize, …" />
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}

interface ModRow {
  id: string;
  subject: string;
  target: string;
  action: string;
  until?: string;
  perMinute?: number;
  reason?: string;
  by: string;
}

/** Bans, suspensions and rate limits for accounts, IPs and node peers — kept and shared. */
function ModerationPanel() {
  const [rows, setRows] = useState<ModRow[] | null>(null);
  const [subject, setSubject] = useState('account');
  const [target, setTarget] = useState('');
  const [action, setAction] = useState('permaban');
  const [until, setUntil] = useState('');
  const [perMinute, setPerMinute] = useState('30');
  const [reason, setReason] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [toast, show] = useToast();
  const load = useCallback(() => {
    admin<{ entries: ModRow[] }>('/v1/admin/moderation')
      .then((r) => setRows(r.entries))
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);
  const add = async () => {
    if (!target) return show('Give the account id, IP address or peer node id to moderate');
    try {
      await admin('/v1/admin/moderation', {
        body: {
          subject,
          target,
          action,
          reason,
          ...(action === 'tempban' ? { until: until ? new Date(until).toISOString() : undefined } : {}),
          ...(action === 'ratelimit' ? { perMinute: Number(perMinute) || 30 } : {}),
        },
      });
      setTarget('');
      load();
    } catch (e) {
      show(message(e));
    }
  };
  return (
    <div className="card form-stack">
      <h3>Moderation</h3>
      <p className="small muted">
        Ban for good, suspend for a while, or hold to so many requests a minute — accounts, whole IP addresses and node peers alike. Entries live on this
        node and travel to its peers when they sync, so a ban here reaches the rest of the network.
      </p>
      {toast && <div className="banner info small">{toast}</div>}
      <div className="form-grid">
        <label className="field">
          Subject
          <select value={subject} onChange={(e) => setSubject(e.target.value)}>
            <option value="account">Account</option>
            <option value="ip">IP address</option>
            <option value="peer">Node peer</option>
          </select>
        </label>
        <label className="field">
          Target
          <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder={subject === 'ip' ? '203.0.113.5' : 'vk1… or account id'} />
        </label>
        <label className="field">
          Action
          <select value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="permaban">Ban for good</option>
            <option value="tempban">Suspend for a while</option>
            <option value="ratelimit">Rate limit</option>
          </select>
        </label>
        {action === 'tempban' && (
          <label className="field">
            Until
            <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
          </label>
        )}
        {action === 'ratelimit' && (
          <label className="field">
            Requests / minute
            <input type="number" min={1} value={perMinute} onChange={(e) => setPerMinute(e.target.value)} />
          </label>
        )}
        <label className="field">
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="spam, abuse, flooding…" />
        </label>
      </div>
      <div className="row">
        <button className="primary" onClick={() => void add()}>
          Apply
        </button>
        <button
          disabled={syncing}
          onClick={async () => {
            setSyncing(true);
            try {
              const answer = await admin<{ peers: number; accepted: number }>('/v1/admin/moderation/sync', { method: 'POST', body: {} });
              show(`Synced with ${answer.peers} peer${answer.peers === 1 ? '' : 's'} — took in ${answer.accepted}`);
              load();
            } catch (e) {
              show(message(e));
            }
            setSyncing(false);
          }}
        >
          {syncing ? 'Syncing…' : 'Sync with peers'}
        </button>
      </div>
      {!rows ? (
        <Loading />
      ) : rows.length === 0 ? (
        <p className="small muted">Nothing moderated right now.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Subject</th>
              <th>Target</th>
              <th>Action</th>
              <th>Reason</th>
              <th>By</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="small">{row.subject}</td>
                <td className="mono tiny" title={row.target}>
                  {row.target.length > 26 ? `${row.target.slice(0, 26)}…` : row.target}
                </td>
                <td className="small">
                  {row.action === 'permaban'
                    ? 'banned for good'
                    : row.action === 'tempban'
                      ? `suspended until ${new Date(row.until ?? '').toLocaleString()}`
                      : `${row.perMinute ?? 30}/min`}
                </td>
                <td className="small">{row.reason ?? '—'}</td>
                <td className="tiny faint">{row.by}</td>
                <td>
                  <button
                    className="small"
                    onClick={async () => {
                      await admin(`/v1/admin/moderation/${row.id}`, { method: 'DELETE' }).catch((e) => show(message(e)));
                      load();
                    }}
                  >
                    Lift
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

interface InvoiceRow {
  id: string;
  method: string;
  credits: number;
  status: string;
  createdAt: string;
  accountId: string;
  note?: string;
  tx?: string;
}

interface CryptoField {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  kind?: 'number' | 'select';
  options?: string[];
}

/**
 * The four built-in crypto options. They ship disabled with an empty address: the
 * operator fills in a public address (and at most an endpoint) and switches them on.
 * Nothing here ever asks for a seed phrase, a private key or a view key.
 */
const CRYPTO_METHODS: {
  id: string;
  type: string;
  label: string;
  note: string;
  stub: Record<string, unknown>;
  fields: CryptoField[];
}[] = [
  {
    id: 'btc',
    type: 'bitcoin',
    label: 'Bitcoin (on-chain)',
    note: 'Transfers are checked against a public Esplora API (mempool.space) unless you name your own.',
    stub: { type: 'bitcoin', label: 'Bitcoin', enabled: false, address: '', apiUrl: '', creditsPerCoin: 100_000_000, confirmations: 1 },
    fields: [
      { key: 'address', label: 'Public address', placeholder: 'bc1…', hint: 'Where payments arrive. An address only — never a key.' },
      { key: 'apiUrl', label: 'Esplora API (optional)', placeholder: 'https://mempool.space/api' },
      { key: 'creditsPerCoin', label: 'Credits per BTC', kind: 'number' },
      { key: 'confirmations', label: 'Confirmations needed', kind: 'number' },
    ],
  },
  {
    id: 'ln',
    type: 'lightning',
    label: 'Bitcoin Lightning',
    note: 'A lightning address needs nothing else: you confirm each transfer in your wallet. An LNbits URL + invoice key checks payments automatically — an invoice key can only create and read invoices, and is still never a seed or private key.',
    stub: {
      type: 'lightning',
      label: 'Bitcoin Lightning',
      enabled: false,
      mode: 'address',
      address: '',
      lnbitsUrl: '',
      invoiceKey: '',
      creditsPerCoin: 100_000_000,
    },
    fields: [
      { key: 'mode', label: 'Mode', kind: 'select', options: ['address', 'lnbits'], hint: 'address = you confirm; lnbits = automatic' },
      { key: 'address', label: 'Lightning address', placeholder: 'you@wallet.example' },
      { key: 'lnbitsUrl', label: 'LNbits URL (optional)', placeholder: 'https://lnbits.example' },
      { key: 'invoiceKey', label: 'LNbits invoice key (optional)', hint: 'Invoice scoped only — still never a seed or private key.' },
      { key: 'creditsPerCoin', label: 'Credits per BTC', kind: 'number' },
    ],
  },
  {
    id: 'eth',
    type: 'evm',
    label: 'Ethereum (ETH)',
    note: 'Transfers are checked over a public JSON-RPC endpoint unless you name your own.',
    stub: {
      type: 'evm',
      label: 'Ethereum',
      enabled: false,
      network: 'Ethereum',
      chainId: 1,
      rpcUrl: '',
      address: '',
      currency: 'ETH',
      decimals: 18,
      creditsPerCoin: 1_000_000,
      confirmations: 1,
    },
    fields: [
      { key: 'address', label: 'Public address', placeholder: '0x…' },
      { key: 'rpcUrl', label: 'RPC URL (optional)', placeholder: 'https://…' },
      { key: 'chainId', label: 'Chain id', kind: 'number' },
      { key: 'creditsPerCoin', label: 'Credits per ETH', kind: 'number' },
      { key: 'confirmations', label: 'Confirmations needed', kind: 'number' },
    ],
  },
  {
    id: 'xmr',
    type: 'monero',
    label: 'Monero (XMR)',
    note: 'No node ever receives a Monero view key (that is a private key), so a payer sends the transaction id and you confirm the transfer in your own wallet.',
    stub: { type: 'monero', label: 'Monero', enabled: false, address: '', creditsPerCoin: 1_000 },
    fields: [
      { key: 'address', label: 'Public address', placeholder: '4…' },
      { key: 'creditsPerCoin', label: 'Credits per XMR', kind: 'number' },
    ],
  },
];

/**
 * The built-in crypto payments: one card per coin with the shortest possible setup
 * (an address, maybe an endpoint), a quick on/off switch, and the safety notice.
 */
/**
 * Checks the format of what the admin typed before it is ever saved: a wrong public
 * address is caught here first, with a toast in the bottom right and the field marked.
 */
function addressProblem(type: string, key: string, value: string): string | null {
  const text = value.trim();
  if (!text) return null; // empty is fine here — the card asks for one when the method is on
  if (key === 'lnbitsUrl' || key === 'apiUrl' || key === 'rpcUrl') {
    return /^https?:\/\/\S+$/.test(text) ? null : 'That is not a valid http(s) URL';
  }
  if (key !== 'address') return null;
  switch (type) {
    case 'bitcoin':
      return /^(bc1[a-z0-9]{20,55}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(text)
        ? null
        : 'That does not look like a Bitcoin address (bc1…, 1… or 3…)';
    case 'lightning':
      return /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(text) ? null : 'A lightning address looks like name@wallet.example';
    case 'evm':
      return /^0x[a-fA-F0-9]{40}$/.test(text) ? null : 'That does not look like an EVM address (0x + 40 hex characters)';
    case 'monero':
      return /^[48][0-9AB][1-9A-HJ-NP-Za-km-z]{93}$/.test(text) ? null : 'That does not look like a Monero address (95 characters, starting with 4 or 8)';
    default:
      return null;
  }
}

function CryptoPayments() {
  const [methods, setMethods] = useState<Record<string, unknown>[] | null>(null);
  // Field edits live in a per-method draft until Save — Discard throws them away.
  const [drafts, setDrafts] = useState<Record<string, Record<string, unknown>>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [toast, show] = useToast();

  const load = useCallback(() => {
    admin<{ payments?: Record<string, unknown>[] }>('/v1/admin/config')
      .then((config) => setMethods(config.payments ?? []))
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  if (!methods) return null;
  const find = (id: string) => methods.find((method) => method.id === id);
  const merged = (method: (typeof CRYPTO_METHODS)[number]) => ({
    ...method.stub,
    ...(find(method.id) ?? {}),
    ...(drafts[method.id] ?? {}),
  });
  // The on/off switch saves right away; everything typed into the fields waits for Save.
  const put = async (method: (typeof CRYPTO_METHODS)[number], patch: Record<string, unknown>) => {
    const next = { ...merged(method), id: method.id, ...patch };
    const list = [...methods.filter((entry) => entry.id !== method.id), next];
    setMethods(list);
    try {
      await admin('/v1/admin/config', { method: 'PUT', body: { payments: list } });
      load();
    } catch (e) {
      // The node refuses configurations carrying secrets, among other things.
      show(message(e));
      load();
    }
  };
  const editField = (method: (typeof CRYPTO_METHODS)[number], key: string, value: unknown) =>
    setDrafts((d) => ({ ...d, [method.id]: { ...(d[method.id] ?? {}), [key]: value } }));
  const saveDraft = async (method: (typeof CRYPTO_METHODS)[number]) => {
    const next = merged(method);
    const bad: Record<string, string> = {};
    for (const field of method.fields) {
      const problem = addressProblem(method.type, field.key, String(next[field.key] ?? ''));
      if (problem) bad[`${method.id}.${field.key}`] = problem;
    }
    setProblems((old) => ({
      ...Object.fromEntries(Object.entries(old).filter(([key]) => !key.startsWith(`${method.id}.`))),
      ...bad,
    }));
    if (Object.keys(bad).length) {
      show('That does not look right — check the highlighted fields before saving');
      return;
    }
    const list = [...methods.filter((entry) => entry.id !== method.id), { ...next, id: method.id }];
    setMethods(list);
    setDrafts((d) => {
      const { [method.id]: _drop, ...rest } = d;
      return rest;
    });
    try {
      await admin('/v1/admin/config', { method: 'PUT', body: { payments: list } });
      show(`Saved ${method.label}`);
      load();
    } catch (e) {
      show(message(e));
      load();
    }
  };
  const discardDraft = (method: (typeof CRYPTO_METHODS)[number]) => {
    setDrafts((d) => {
      const { [method.id]: _drop, ...rest } = d;
      return rest;
    });
    setProblems((old) => Object.fromEntries(Object.entries(old).filter(([key]) => !key.startsWith(`${method.id}.`))));
  };

  return (
    <div className="card form-stack">
      <h3>Crypto payments (built-in)</h3>
      <p className="small muted">
        Four ready-made crypto options, all off until you switch them on. Add an operator address — a public address, nothing else is ever
        needed — and clients can buy credits with a transfer they make themselves in their own wallet. Payments never happen inside the app.
      </p>
      <CryptoSafetyNotice />
      {toast && <div className="banner info small">{toast}</div>}
      <div className="form-stack">
        {CRYPTO_METHODS.map((method) => {
          const config = merged(method);
          const enabled = config.enabled === true;
          const address = String(config.address ?? '').trim();
          const wallet = String(config.lnbitsUrl ?? '').trim();
          const dirty = Boolean(drafts[method.id]);
          return (
            <div key={method.id} className="card form-stack">
              <div className="row between">
                <div>
                  <strong>{method.label}</strong>
                  <div className="tiny faint mono">{method.type}</div>
                </div>
                <label className="row small" style={{ gap: 6 }}>
                  <input type="checkbox" checked={enabled} onChange={(e) => void put(method, { enabled: e.target.checked })} />
                  {enabled ? 'Offered to clients' : 'Disabled'}
                </label>
              </div>
              <div className="form-grid">
                {method.fields.map((field) => {
                  const problem = problems[`${method.id}.${field.key}`];
                  return (
                    <label className="field" key={field.key}>
                      {field.label}
                      {field.hint ? <span className="hint">{field.hint}</span> : null}
                      {field.kind === 'select' ? (
                        <select
                          value={String(config[field.key] ?? field.options?.[0] ?? '')}
                          onChange={(e) => editField(method, field.key, e.target.value)}
                        >
                          {(field.options ?? []).map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type={field.kind === 'number' ? 'number' : 'text'}
                          className={`${field.key === 'address' ? 'mono' : ''} ${problem ? 'invalid' : ''}`}
                          value={String(config[field.key] ?? '')}
                          placeholder={field.placeholder}
                          onChange={(e) => editField(method, field.key, field.kind === 'number' ? Number(e.target.value) : e.target.value)}
                        />
                      )}
                      {problem ? <span className="tiny field-problem">{problem}</span> : null}
                    </label>
                  );
                })}
              </div>
              <div className="row">
                <button className="primary small" disabled={!dirty} onClick={() => void saveDraft(method)}>
                  Save
                </button>
                <button className="small" disabled={!dirty} onClick={() => discardDraft(method)}>
                  Discard
                </button>
                {dirty ? <span className="tiny faint">Unsaved changes</span> : null}
              </div>
              <p className="small muted">{method.note}</p>
              {enabled && !address && !wallet ? (
                <div className="banner danger small">Add a public address (or a Lightning wallet) — without one clients cannot pay here.</div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Payments() {
  const [credits, setCredits] = useState('1000');

  const [count, setCount] = useState('5');
  const [note, setNote] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [vouchers, setVouchers] = useState<{ total: number; redeemed: number } | null>(null);
  const [status, setStatus] = useState('pending-review');
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [page, setPage] = useState(0);
  const { prefs, save: savePaging } = useConsoleList('invoices');
  const [toast, show] = useToast();

  const load = useCallback(() => {
    admin<{ total: number; redeemed: number }>('/v1/admin/vouchers').then(setVouchers).catch(() => undefined);
    admin<{ invoices: InvoiceRow[] }>(`/v1/admin/invoices?status=${status}`)
      .then((r) => setInvoices(r.invoices))
      .catch((e) => show(message(e)));
  }, [status, show]);
  useEffect(load, [load]);

  // The invoices for the chosen status come in whole; they are shown one page at a time.
  const perPage = prefs.perPage;
  const pages = Math.max(1, Math.ceil(invoices.length / perPage));
  const current = Math.min(page, pages - 1);
  const pager = invoices.length > 0 && <Pager page={current} perPage={perPage} total={invoices.length} loading={false} go={setPage} />;

  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <CryptoPayments />
      <div className="card form-stack">
        <h3>Vouchers</h3>
        <p className="small muted">
          Codes worth credits on this node — sell them in your shop, give them away, print them. {vouchers && `${vouchers.redeemed} of ${vouchers.total} redeemed.`}
        </p>
        <div className="form-grid">
          <label className="field">
            Credits each
            <input type="number" min={1} value={credits} onChange={(e) => setCredits(e.target.value)} />
          </label>
          <label className="field">
            How many
            <input type="number" min={1} max={1000} value={count} onChange={(e) => setCount(e.target.value)} />
          </label>
          <label className="field">
            Note
            <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Launch giveaway" />
          </label>
        </div>
        <div>
          <button
            className="primary"
            onClick={async () => {
              try {
                const result = await admin<{ codes: string[] }>('/v1/admin/vouchers', { body: { credits: Number(credits), count: Number(count), note } });
                setCodes(result.codes);
                load();
              } catch (e) {
                show(message(e));
              }
            }}
          >
            Create vouchers
          </button>
        </div>
        {codes && <textarea className="mono" readOnly rows={Math.min(10, codes.length + 1)} value={codes.join('\n')} />}
      </div>
      <div className="card form-stack">
        <div className="row between">
          <h3>Invoices</h3>
          <div className="row">
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(0);
              }}
              style={{ width: 'auto' }}
            >
              <option value="pending-review">Waiting for approval</option>
              <option value="open">Open</option>
              <option value="paid">Paid</option>
              <option value="expired">Expired</option>
              <option value="rejected">Rejected</option>
            </select>
            <PageSize prefs={prefs} save={savePaging} />
          </div>
        </div>
        {pager}
        {invoices.length === 0 ? (
          <p className="small muted">None.</p>
        ) : (
          <table className="table">
            <tbody>
              {invoices.slice(current * perPage, (current + 1) * perPage).map((invoice) => (
                <tr key={invoice.id}>
                  <td className="small">
                    <strong>{invoice.credits}</strong> credits via {invoice.method}
                    <div className="tiny faint mono">{invoice.accountId.slice(0, 24)}…</div>
                    {invoice.note && <div className="small">“{invoice.note}”</div>}
                    {invoice.tx && <div className="tiny faint mono">{invoice.tx}</div>}
                  </td>
                  <td className="tiny faint">{timeAgo(invoice.createdAt)}</td>
                  <td>
                    {invoice.status !== 'paid' && invoice.status !== 'rejected' && (
                      <div className="row">
                        <button
                          className="small primary"
                          onClick={async () => {
                            await admin(`/v1/admin/invoices/${invoice.id}/approve`, { body: {} }).catch((e) => show(message(e)));
                            load();
                          }}
                        >
                          Approve
                        </button>
                        <button
                          className="small"
                          onClick={async () => {
                            await admin(`/v1/admin/invoices/${invoice.id}/reject`, { body: {} }).catch((e) => show(message(e)));
                            load();
                          }}
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {pager}
      </div>
    </div>
  );
}

export interface FieldDef {
  path: string;
  label: string;
  type: 'number' | 'text' | 'bool' | 'select' | 'list';
  options?: readonly string[];
  hint?: string;
  /** Number fields: the smallest value accepted (the field clamps to it). */
  min?: number;
  /** Number fields: whole numbers only (the field rounds to them). */
  integer?: boolean;
  /** Bool fields whose label is the negation of the stored value: the operator picks Yes and the config stores false. */
  invert?: boolean;
  /** Render as a password field (API tokens and other secrets). */
  secret?: boolean;
}

const COMMON_FIELDS: FieldDef[] = [
  { path: 'name', label: 'Name', type: 'text' },
  { path: 'description', label: 'Description', type: 'text' },
  { path: 'host', label: 'Listen address', type: 'text', hint: 'Address and port take effect after a restart' },
  { path: 'port', label: 'Listen port', type: 'number' },
  { path: 'trustProxy', label: 'Behind a reverse proxy', type: 'bool', hint: 'Trust X-Forwarded-For headers when counting signups per address' },
  { path: 'publicUrl', label: 'Public URL', type: 'text', hint: 'How clients reach this node (https://…). Used in the reference.' },
  { path: 'contact', label: 'Contact', type: 'text' },
  { path: 'signup.grant', label: 'Credits for new accounts', type: 'number' },
  { path: 'signup.powBits', label: 'Proof of work for new accounts (bits)', type: 'number', hint: '0 = none; 16–20 slows down account farming' },
  { path: 'signup.anonymous', label: 'Allow anonymous accounts', type: 'bool' },
  { path: 'signup.perIpPerHour', label: 'New accounts per address per hour', type: 'number', hint: '0 = unlimited' },
  { path: 'peers', label: 'Recommended nodes', type: 'list', hint: 'Node references, comma separated' },
  {
    path: 'tor.onionService',
    label: 'Publish as a Tor onion service',
    type: 'bool',
    hint: 'Needs Tor running with a ControlPort. Reachable without a public address or open port.',
  },
  { path: 'tor.controlPort', label: 'Tor control port', type: 'text', hint: 'ControlPort in torrc, e.g. 127.0.0.1:9051' },
  { path: 'tor.controlPassword', label: 'Tor control password', type: 'text', hint: 'For HashedControlPassword; empty = cookie authentication' },
  {
    path: 'tor.outbound',
    label: 'Outgoing requests through Tor',
    type: 'select',
    options: ['onion', 'all', 'off'],
    hint: 'onion: only to .onion nodes; all: every request to other nodes and the crawler',
  },
  { path: 'tor.proxy', label: 'Tor SOCKS address', type: 'text', hint: 'Empty: 127.0.0.1:9050, or Tor Browser on 9150' },
];

function get(config: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], config);
}

function patchFor(path: string, value: unknown): Record<string, unknown> {
  return path
    .split('.')
    .reverse()
    .reduce<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
}

function SettingsTab({ groups, only }: { groups: FieldGroup[]; only?: string }) {
  const [config, setConfig] = useState<Record<string, unknown> | null>(null);
  const [json, setJson] = useState('');
  const [toast, show] = useToast();
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    admin<Record<string, unknown>>('/v1/admin/config')
      .then((c) => {
        setConfig(c);
        setJson(JSON.stringify(c, null, 2));
      })
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const save = async (patch: Record<string, unknown>, replace = false) => {
    setSaving(true);
    try {
      const next = await admin<Record<string, unknown>>(`/v1/admin/config${replace ? '?replace=1' : ''}`, { method: 'PUT', body: patch });
      setConfig(next);
      setJson(JSON.stringify(next, null, 2));
      show('Saved. Address and port changes need a restart.');
    } catch (e) {
      show(message(e));
    } finally {
      setSaving(false);
    }
  };

  if (!config) return <Loading />;
  // No menu item picked: the full configuration card is the default view. A picked
  // group shows just its own card (and its extra panel), nothing else.
  const active = only ? groups.find((g) => g.id === only) : undefined;
  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      {active ? (
        <>
        <div className="card form-stack">
          <h3>{active.label}</h3>
          <div className="form-grid">
          {active.fields.map((field) => {
            const value = get(config, field.path);
            const commit = (next: unknown) => void save(patchFor(field.path, next));
            return (
              <label key={field.path} className="field">
                {field.label}
                {field.type === 'bool' ? (
                  <select
                    value={String(field.invert ? !Boolean(value) : Boolean(value))}
                    onChange={(e) => commit(field.invert ? e.target.value !== 'true' : e.target.value === 'true')}
                  >
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                ) : field.type === 'select' ? (
                  <select value={String(value)} onChange={(e) => commit(e.target.value)}>
                    {field.options!.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    key={JSON.stringify(value)}
                    type={field.type === 'number' ? 'number' : field.secret ? 'password' : 'text'}
                    min={field.min}
                    defaultValue={field.type === 'list' ? ((value as string[]) ?? []).join(', ') : String(value ?? '')}
                    onBlur={(e) => {
                      const text = e.target.value;
                      const raw = field.type === 'number' ? Number(text) : text;
                      const next =
                        field.type === 'number'
                          ? field.integer
                            ? Math.round(Math.max(field.min ?? Number.NEGATIVE_INFINITY, raw as number))
                            : Math.max(field.min ?? Number.NEGATIVE_INFINITY, raw as number)
                          : field.type === 'list'
                            ? text.split(',').map((s) => s.trim()).filter(Boolean)
                            : text || undefined;
                      if (JSON.stringify(next) !== JSON.stringify(value)) commit(next);
                    }}
                  />
                )}
                {field.hint && <span className="hint">{field.hint}</span>}
              </label>
            );
          })}
        </div>
      </div>
      {active.extra?.(config, save)}
        </>
      ) : (
        <div className="card form-stack">
          <h3>Full configuration</h3>
        <p className="small muted">
          Everything, including payment methods and storage backends. See docs/OPERATORS.md for every option. Saving replaces the whole
          configuration.
        </p>
        <textarea className="mono" rows={24} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
        <div className="row">
          <button
            className="primary"
            disabled={saving}
            onClick={() => {
              try {
                void save(JSON.parse(json), true);
              } catch {
                show('That is not valid JSON');
              }
            }}
          >
            {saving && <Spinner />} Save configuration
          </button>
          <button onClick={load}>Revert</button>
        </div>
      </div>
      )}
    </div>
  );
}

/** One price for keeping a client's seen-content filter here. */
interface Tier {
  id: string;
  label?: string;
  maxBits: number;
  durationSeconds: number;
  price: number;
}

interface StoredFilter {
  account: string;
  bits: number;
  expected: number;
  hashes: number;
  expiresAt: string;
}

/** An account's own long-term filter kept here (no expiry), refreshed by hand or by its job. */
interface AccountFilterRow {
  account: string;
  bits: number;
  expected: number;
  hashes: number;
  updatedAt: string;
}

/** The storage tiers the operator sells, and the client filters kept here right now. */
function BloomStorage({ config, save }: { config: Record<string, unknown>; save: (patch: Record<string, unknown>) => Promise<void> }) {
  const tiers = ((get(config, 'bloom.storage.tiers') as Tier[] | undefined) ?? []).map((tier) => ({ ...tier }));
  const [stored, setStored] = useState<StoredFilter[] | null>(null);
  const [accountFilters, setAccountFilters] = useState<AccountFilterRow[] | null>(null);
  const [toast, show] = useToast();

  const load = useCallback(() => {
    admin<{ stored: StoredFilter[]; accountFilters: AccountFilterRow[] }>('/v1/admin/bloom')
      .then((result) => {
        setStored(result.stored);
        setAccountFilters(result.accountFilters ?? []);
      })
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const commit = (next: Tier[]) => void save({ bloom: { storage: { tiers: next } } });

  return (
    <div className="card form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <h3>Storage tiers</h3>
      <p className="small muted">
        Clients pay to keep their seen-content filter on this node; whatever collides with it is never suggested again to them. Each tier is one
        price: how big a filter may be, for how long, at what cost in credits.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Label</th>
            <th>Id</th>
            <th>Biggest filter (bits)</th>
            <th>Duration (seconds)</th>
            <th>Credits</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {tiers.map((tier, index) => {
            const change = (patch: Partial<Tier>) => commit(tiers.map((t, i) => (i === index ? { ...t, ...patch } : t)));
            return (
              <tr key={`${index}:${JSON.stringify(tier)}`}>
                <td>
                  <input type="text" defaultValue={tier.label ?? ''} onBlur={(e) => change({ label: e.target.value })} />
                </td>
                <td>
                  <input type="text" className="mono" defaultValue={tier.id} onBlur={(e) => change({ id: e.target.value })} />
                </td>
                <td>
                  <input type="number" min={1} defaultValue={tier.maxBits} onBlur={(e) => change({ maxBits: Number(e.target.value) })} />
                </td>
                <td>
                  <input type="number" min={0} defaultValue={tier.durationSeconds} onBlur={(e) => change({ durationSeconds: Number(e.target.value) })} />
                </td>
                <td>
                  <input type="number" min={0} defaultValue={tier.price} onBlur={(e) => change({ price: Number(e.target.value) })} />
                </td>
                <td>
                  <button className="small" onClick={() => commit(tiers.filter((_, i) => i !== index))}>
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div>
        <button onClick={() => commit([...tiers, { id: `tier${tiers.length + 1}`, maxBits: 32_768, durationSeconds: 86_400, price: 1 }])}>
          Add tier
        </button>
      </div>
      <h3>Filters kept right now</h3>
      {!stored ? (
        <Loading />
      ) : stored.length === 0 ? (
        <p className="small muted">None.</p>
      ) : (
        <table className="table">
          <tbody>
            {stored.map((entry) => (
              <tr key={entry.account}>
                <td>
                  <div className="mono tiny">{entry.account}</div>
                </td>
                <td className="small">
                  {entry.bits} bits · made for {entry.expected} items · {entry.hashes} hashes
                </td>
                <td className="tiny faint">until {new Date(entry.expiresAt).toLocaleString()}</td>
                <td>
                  <button
                    className="small"
                    onClick={async () => {
                      await admin(`/v1/admin/bloom/${encodeURIComponent(entry.account)}`, { method: 'DELETE' }).catch((e) => show(message(e)));
                      load();
                    }}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h3>Account filters kept long term</h3>
      <p className="small muted">
        Each account's own much larger filter, kept until it is dropped: refreshed by hand in the client's settings, or by its resubmission
        job. Whatever collides with it is never suggested again to that account.
      </p>
      {!accountFilters ? (
        <Loading />
      ) : accountFilters.length === 0 ? (
        <p className="small muted">None.</p>
      ) : (
        <table className="table">
          <tbody>
            {accountFilters.map((entry) => (
              <tr key={entry.account}>
                <td>
                  <div className="mono tiny">{entry.account}</div>
                </td>
                <td className="small">
                  {entry.bits} bits · made for {entry.expected} items · {entry.hashes} hashes
                </td>
                <td className="tiny faint">updated {new Date(entry.updatedAt).toLocaleString()}</td>
                <td>
                  <button
                    className="small"
                    onClick={async () => {
                      await admin(`/v1/admin/account-filters/${encodeURIComponent(entry.account)}`, { method: 'DELETE' }).catch((e) =>
                        show(message(e))
                      );
                      load();
                    }}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

interface AlgorithmPeersState {
  refs: string[];
  autoAccept: boolean;
  nodes: { ref: string; id?: string; name?: string; online: boolean; ms?: number; error?: string }[];
}

/**
 * Trusted algorithm search nodes: what they have already listed is reviewed content,
 * so the review queue accepts pushed copies of it automatically (unless the operator
 * turns that off). Every entry is probed on load, so the list shows what is really
 * reachable — a broken node accepts nothing and breaks nothing.
 */
function AlgorithmPeers() {
  const [data, setData] = useState<AlgorithmPeersState | null>(null);
  const [adding, setAdding] = useState('');
  const [busy, setBusy] = useState(false);
  const [toast, show] = useToast();

  const load = useCallback(() => {
    admin<AlgorithmPeersState>('/v1/admin/algorithms')
      .then(setData)
      .catch((e) => show(message(e)));
  }, [show]);
  useEffect(load, [load]);

  const save = async (patch: { refs?: string[]; autoAccept?: boolean }) => {
    setBusy(true);
    try {
      setData(await admin<AlgorithmPeersState>('/v1/admin/algorithms', { method: 'PUT', body: patch }));
    } catch (e) {
      show(message(e));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <Loading />;
  return (
    <div className="form-stack">
      {toast && <div className="banner info small">{toast}</div>}
      <div className="card form-stack">
        <h3>Algorithm search node peers</h3>
        <p className="small muted">
          Content pushed to this node that one of these algorithm nodes already lists has been reviewed there — the
          review queue can accept it on its own. Only algorithm search node references (<span className="mono">vs:algorithm:…</span>)
          belong here.
        </p>
        <label className="row small" style={{ gap: 4 }}>
          <input
            type="checkbox"
            checked={data.autoAccept}
            disabled={busy}
            onChange={(e) => void save({ autoAccept: e.target.checked })}
          />
          Accept content already reviewed by these algorithm nodes automatically
        </label>
        <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          <label className="field" style={{ marginBottom: 0, flex: 1 }}>
            Add algorithm node references
            <input
              className="mono"
              value={adding}
              placeholder="vs:algorithm:vk1…@https://search.example — one per line or space-separated"
              onChange={(e) => setAdding(e.target.value)}
            />
          </label>
          <button
            className="small"
            disabled={busy || !adding.trim()}
            onClick={() => {
              const refs = adding.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
              if (!refs.length) return;
              setAdding('');
              void save({ refs: [...data.refs, ...refs] });
            }}
          >
            Add
          </button>
        </div>
      </div>
      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>Node</th>
              <th>State</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.nodes.length === 0 && (
              <tr>
                <td colSpan={3} className="small muted">
                  No algorithm search nodes are trusted yet.
                </td>
              </tr>
            )}
            {data.nodes.map((node) => (
              <tr key={node.ref}>
                <td>
                  <strong>{node.name ?? '—'}</strong>
                  <div className="mono tiny faint" title={node.ref}>
                    {node.ref}
                  </div>
                </td>
                <td className="small">
                  {node.online ? (
                    <span className="badge">online · {node.ms ?? 0} ms</span>
                  ) : (
                    <span className="badge danger">offline</span>
                  )}
                  {!node.online && node.error ? <div className="tiny faint">{node.error}</div> : null}
                </td>
                <td>
                  <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                    <button className="small danger" disabled={busy} onClick={() => void save({ refs: data.refs.filter((ref) => ref !== node.ref) })}>
                      Remove
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function AdminApp() {
  const [status, setStatus] = useState<Status | null>(null);
  const [needsLogin, setNeedsLogin] = useState(!loadToken());
  // The tab lives in the URL hash: refreshing the page keeps the operator where they were.
  const [tab, setTab] = useState(() => new URLSearchParams(window.location.search).get('tab') || 'overview');
  const [tabMenu, setTabMenu] = useState<{ id: string; top: number; left: number } | null>(null);
  const [settingsOnly, setSettingsOnly] = useState<string | undefined>(undefined);
  useEffect(() => {
    const wanted = tab || 'overview';
    const current = new URLSearchParams(window.location.search).get('tab') || 'overview';
    if (current !== wanted) window.history.replaceState(null, '', `?tab=${wanted}`);
  }, [tab]);

  const load = useCallback(() => {
    admin<Status>('/v1/admin/status')
      .then((s) => {
        setStatus(s);
        setNeedsLogin(false);
      })
      .catch(() => setNeedsLogin(true));
  }, []);
  useEffect(() => {
    if (!needsLogin) load();
  }, [needsLogin, load]);

  if (needsLogin) return <Login onLogin={() => setNeedsLogin(false)} />;
  if (!status) return <Loading />;
  const provider = status.info.type === 'provider';
  const tabs: [string, ReactNode][] = [
    ['overview', 'Overview'],
    ...(provider
      ? ([
          [
            'content',
            <>
              Content
              {(status.pending?.reviewContent ?? 0) > 0 ? <span className="tab-dot" /> : null}
            </>,
          ],
          ['storage', 'Storage'],
          ['tiers', 'Tiers'],
          ['peers', 'Peers'],
        ] as [string, ReactNode][])
      : ([
          // Review opens the submissions queue; its menu below jumps to the other
          // review pages. A dot (not a count) marks that something is waiting.
          [
            'review',
            <>
              Review
              {status.pending &&
              (status.pending.submissions ?? 0) +
                (status.pending.suggestions ?? 0) +
                (status.pending.creatorSuggestions ?? 0) +
                (status.pending.iconSuggestions ?? 0) +
                (status.pending.accountLinks ?? 0) >
                0 ? (
                <span className="tab-dot" />
              ) : null}
            </>,
          ],
          // Catalog opens the catalog itself; its menu below also reaches the creators,
          // groups and topics pages. A dot marks a page with something waiting.
          [
            'catalog',
            <>
              Catalog
              {(status.pending?.groupSuggestions ?? 0) + (status.pending?.topicSuggestions ?? 0) > 0 ? <span className="tab-dot" /> : null}
            </>,
          ],
          ['claims', 'Claims'],
          ['peers', 'Peers'],
          ['crawler', 'Crawler'],
          ['apis', 'API keys'],
          ['sources', 'Sources'],
          ['comments', 'Comments'],
        ] as [string, ReactNode][])),
    ['accounts', 'Accounts'],
    ['payments', 'Payments'],
    // Both node kinds serve the same /v1/admin/tracing endpoints, so one tab works
    // on a provider and on a search node.
    ['tracing', 'Tracing'],
    ['settings', 'Settings'],
  ];

  return (
    <div className="page" style={{ maxWidth: 1200, margin: '0 auto' }}>
      <div className="page-header">
        <div className="row">
          <div className="brand-logo">
            <Sparkles size={18} />
          </div>
          <div>
            <h1>{status.info.name}</h1>
            <p>
              {provider ? 'Content provider' : 'Search algorithm'} node · {status.info.software} · page built {__VS_BUILD__}
            </p>
          </div>
        </div>
        <button
          onClick={() => {
            setToken('');
            setNeedsLogin(true);
          }}
        >
          <LogOut size={15} /> Sign out
        </button>
      </div>
      <div className="tabs">
        {tabs.map(([id, label]) =>
          // Tabs with a hover menu below them: Review (the review pages), Catalog (the
          // catalog, creators, groups and topics), Content (add pages), Storage (the
          // backends and the storage jobs), Accounts (moderation) and Settings (the
          // configuration groups). The
          // menu is fixed-positioned so the scrolling tabs bar cannot clip it — it opens
          // over the content at the top.
          (id === 'content' && provider) ||
          (id === 'storage' && provider) ||
          (id === 'peers' && provider) ||
          id === 'accounts' ||
          id === 'settings' ||
          id === 'review' ||
          id === 'catalog' ? (
            <div
              key={id}
              className="tab-menu"
              onMouseEnter={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setTabMenu({ id, top: rect.bottom, left: rect.left });
              }}
              onMouseLeave={() => setTabMenu(null)}
            >
              <button
                className={`tab ${
                  tab === id ||
                  (id === 'content' && (tab === 'add-local' || tab === 'suggestions' || tab === 'content-review' || tab === 'delete-review' || tab === 'download-queue')) ||
                  (id === 'storage' && tab === 'storage-jobs') ||
                  (id === 'peers' && (tab === 'peers' || tab === 'algorithm-peers')) ||
                  (id === 'accounts' && tab === 'moderation') ||
                  (id === 'review' && (tab.startsWith('review') || tab === 'delete-review')) ||
                  (id === 'catalog' && (tab === 'creators' || tab === 'groups' || tab === 'groups-topics' || tab === 'subscriptions'))
                    ? 'on'
                    : ''
                }`}
                onClick={() => (
                  setTabMenu(null),
                  id === 'settings' && setSettingsOnly(undefined),
                  setTab(id),
                  load()
                )}
              >
                {label}
              </button>
              {tabMenu?.id === id && (
                <div className="tab-menu-items" style={{ position: 'fixed', top: tabMenu.top, left: tabMenu.left }}>
                  {id === 'content' && (
                    <>
                      <button onClick={() => (setTabMenu(null), setTab('add-local'), load())}>Add locally</button>
                      <button onClick={() => (setTabMenu(null), setTab('suggestions'), load())}>Client suggestion</button>
                      <button onClick={() => (setTabMenu(null), setTab('content-review'), load())}>
                        Review
                        {(status.pending?.reviewContent ?? 0) > 0 ? <span className="badge">{status.pending?.reviewContent}</span> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('delete-review'), load())}>
                        Delete review
                        {(status.pending?.removals ?? 0) > 0 ? <span className="badge">{status.pending?.removals}</span> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('download-queue'), load())}>Download queue</button>
                    </>
                  )}
                  {id === 'peers' && provider && (
                    <>
                      <button onClick={() => (setTabMenu(null), setTab('peers'), load())}>Peering &amp; sync</button>
                      <button onClick={() => (setTabMenu(null), setTab('algorithm-peers'), load())}>Algorithm search node peers</button>
                    </>
                  )}
                  {id === 'storage' && (
                    <>
                      <button onClick={() => (setTabMenu(null), setTab('storage'), load())}>Storage backends</button>
                      <button onClick={() => (setTabMenu(null), setTab('storage-jobs'), load())}>Storage Jobs</button>
                    </>
                  )}
                  {id === 'review' && (
                    <>
                      <button onClick={() => (setTabMenu(null), setTab('review'), load())}>
                        Submissions
                        {status.pending?.submissions ? <span className="tab-dot" /> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('review-suggestions'), load())}>
                        Suggestions
                        {status.pending?.suggestions ? <span className="tab-dot" /> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('review-content'), load())}>
                        Content for creators
                        {status.pending?.creatorSuggestions ? <span className="tab-dot" /> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('review-icons'), load())}>
                        Creator icons
                        {status.pending?.iconSuggestions ? <span className="tab-dot" /> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('review-links'), load())}>
                        Account links without the creator key
                        {status.pending?.accountLinks ? <span className="tab-dot" /> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('delete-review'), load())}>
                        Delete review
                        {(status.pending?.removals ?? 0) > 0 ? <span className="badge">{status.pending?.removals}</span> : null}
                      </button>
                    </>
                  )}
                  {id === 'catalog' && (
                    <>
                      <button onClick={() => (setTabMenu(null), setTab('catalog'), load())}>Catalog</button>
                      <button onClick={() => (setTabMenu(null), setTab('subscriptions'), load())}>Subscriptions</button>
                      <button onClick={() => (setTabMenu(null), setTab('creators'), load())}>Creators</button>
                      <button onClick={() => (setTabMenu(null), setTab('groups'), load())}>
                        Groups
                        {status.pending?.groupSuggestions ? <span className="tab-dot" /> : null}
                      </button>
                      <button onClick={() => (setTabMenu(null), setTab('groups-topics'), load())}>
                        Topics
                        {status.pending?.topicSuggestions ? <span className="tab-dot" /> : null}
                      </button>
                    </>
                  )}
                  {id === 'accounts' && <button onClick={() => (setTabMenu(null), setTab('moderation'), load())}>Moderation</button>}
                  {id === 'settings' &&
                    (provider ? PROVIDER_GROUPS : ALGORITHM_GROUPS).map((group) => (
                      <button key={group.id} onClick={() => (setTabMenu(null), setSettingsOnly(group.id), setTab('settings'), load())}>
                        {group.label}
                      </button>
                    ))}
                </div>
              )}
            </div>
          ) : (
            <button key={id} className={`tab ${tab === id ? 'on' : ''}`} onClick={() => (setTab(id), load())}>
              {label}
            </button>
          )
        )}
      </div>
      {tab === 'overview' && <Overview status={status} />}
      {tab === 'accounts' && <Accounts />}
      {tab === 'moderation' && <ModerationPanel />}
      {tab === 'payments' && <Payments />}
      {tab === 'settings' && <SettingsTab groups={provider ? PROVIDER_GROUPS : ALGORITHM_GROUPS} only={settingsOnly} />}
      {tab === 'tracing' && <TracingTab />}
      {tab === 'delete-review' ? (
        <DeleteReview onChanged={load} />
      ) : provider && tab === 'content-review' ? (
        <Review onChanged={load} />
      ) : provider && tab === 'algorithm-peers' ? (
        <AlgorithmPeers />
      ) : provider ? (
        <ProviderTabs tab={tab} />
      ) : (
        <AlgorithmTabs tab={tab} />
      )}
      <ToastArea />
    </div>
  );
}

/** The node's settings, grouped into tab categories on the settings page. */
export interface FieldGroup {
  id: string;
  label: string;
  fields: FieldDef[];
  /** A panel of its own under the fields, for settings that are more than one field. */
  extra?: (config: Record<string, unknown>, save: (patch: Record<string, unknown>) => Promise<void>) => ReactNode;
}

// The same logging and tracing options on both kinds of node — the console looks
// the same on a provider and on a search node, and both keep one local trace log.
// Every change saves through the config save like any other setting (nested
// patches merge into config.tracing).
const LOGGING_GROUP: FieldGroup = {
  id: 'logging',
  label: 'Logging and tracing',
  fields: [
    { path: 'tracing.enabled', label: 'Trace logs', type: 'bool', hint: 'Off by default: nothing at all is recorded until this is turned on' },
    { path: 'tracing.expirationHours', label: 'Expire logs after (hours)', type: 'number', hint: 'Trace events older than this are pruned (default 24)' },
    {
      path: 'tracing.payloadChars',
      label: 'Record first N characters of request/response payloads',
      type: 'number',
      hint: 'How much of a request or response body is kept in each trace line (default 256)',
    },
    {
      path: 'tracing.levels.basic',
      label: 'Trace level: basic',
      type: 'bool',
      hint: 'Algorithms and functions. Pre-selected when tracing is first enabled',
    },
    {
      path: 'tracing.levels.detail',
      label: 'Trace level: detailed',
      type: 'bool',
      hint: 'User actions, button clicks, changes, function detail and data. The chatty one — not pre-selected',
    },
    {
      path: 'tracing.levels.dependency',
      label: 'Trace level: dependency',
      type: 'bool',
      hint: 'APIs. Pre-selected when tracing is first enabled',
    },
    {
      path: 'tracing.levels.error',
      label: 'Trace level: errors',
      type: 'bool',
      hint: 'Errors. Pre-selected when tracing is first enabled',
    },
  ],
};

// Who may send credits to whom — the same rule on both kinds of node, because the
// base config carries it (default 1000; 0 disables the gate). Every change saves
// through the config save like any other setting (nested patches merge into
// config.transfers).
const CREDITS_TRANSFERS_GROUP: FieldGroup = {
  id: 'credits-transfers',
  label: 'Credits transfers',
  fields: [
    {
      path: 'transfers.minSenderBalance',
      label: 'Minimum sender balance',
      type: 'number',
      min: 0,
      integer: true,
      hint: 'Only accounts holding at least this many credits may send credits to another account (0 disables the gate; default 1000)',
    },
  ],
};

const ENCRYPTION_GROUP: FieldGroup = {
  id: 'encryption',
  label: 'Encryption',
  fields: [],
  extra: (config, save) => <EncryptionSettings config={config} save={save} />,
};

// Both node kinds can advertise their public URL through an Ethereum contract. The
// node holds no private key: the operator connects a wallet in the admin panel below
// the fields to publish or lock the record.
const URL_TRACKER_GROUP: FieldGroup = {
  id: 'url-tracker',
  label: 'Ethereum URL tracker',
  fields: [
    {
      path: 'urlTracker.enabled',
      label: 'Track this node’s public URL on Ethereum',
      type: 'bool',
      hint: 'Off by default. The node advertises its Ethereum address and URL tracker contract in signed info; clients can then find it at the URLs published on-chain. No ETH is held by the contract; the node never stores a wallet key.',
    },
    {
      path: 'urlTracker.ethereumAddress',
      label: 'Ethereum address (public key)',
      type: 'text',
      hint: 'The address that owns this node’s URL record — connect the matching wallet below. You can paste an Ethereum address or a public key; private keys are never accepted or stored.',
    },
    {
      path: 'urlTracker.contractAddress',
      label: 'URL tracker contract address',
      type: 'text',
      hint: 'The deployed UrlTracker contract (see ethereum/README.md and docs/ETHEREUM.md for deployment directions).',
    },
    { path: 'urlTracker.rpcUrl', label: 'Ethereum RPC URL', type: 'text', hint: 'JSON-RPC endpoint, e.g. https://ethereum-rpc.publicnode.com or your own node. Clients may use their own RPC.' },
    { path: 'urlTracker.chainId', label: 'Ethereum chain ID', type: 'number', min: 1, integer: true, hint: '1 = Ethereum mainnet; 11155111 = Sepolia; check the network you deployed on.' },
  ],
  extra: (config) => <UrlTrackerPanel config={config} />,
};

// Provider-only: optional Apify downloader that resolves a page URL to a media file.
// The provider does not hold any private Apify config; the token is saved in config.json
// like the platform API keys and is only sent to the configured Apify API endpoint.
const APIFY_GROUP: FieldGroup = {
  id: 'apify',
  label: 'Apify video downloader',
  fields: [
    {
      path: 'apify.enabled',
      label: 'Download URLs through Apify',
      type: 'bool',
      hint: 'Off: fetch each URL directly. On: the provider asks Apify to resolve/download the URL, then ingests the returned media file; the original URL is still the content source.',
    },
    {
      path: 'apify.autoConfigure',
      label: 'Auto-configure the recommended video downloader',
      type: 'bool',
      hint: 'On: use the built-in actor (hgservices/video-downloader-converter), input template and videoFileUrl result field. Off: use the custom fields below.',
    },
    {
      path: 'apify.apiToken',
      label: 'Apify API token',
      type: 'text',
      secret: true,
      hint: 'From apify.com → Settings → API tokens. Stored on this node; never sent to clients.',
    },
    { path: 'apify.actorId', label: 'Actor ID (custom mode)', type: 'text', hint: 'e.g. user/actor-name. Used when auto-configure is off.' },
    {
      path: 'apify.input',
      label: 'Actor input JSON template (custom mode)',
      type: 'text',
      hint: 'JSON with {{url}} and optional {{name}} placeholders. Used when auto-configure is off.',
    },
    { path: 'apify.resultField', label: 'Result field (custom mode)', type: 'text', hint: 'Dataset item field holding the media URL (default videoFileUrl).' },
    { path: 'apify.apiBaseUrl', label: 'Apify API base URL', type: 'text', hint: 'Default https://api.apify.com/v2' },
    { path: 'apify.maxWaitSeconds', label: 'Longest Apify run wait (seconds)', type: 'number', min: 1 },
    { path: 'apify.pollMs', label: 'Apify poll interval (ms)', type: 'number', min: 100, integer: true },
  ],
};

const PROVIDER_GROUPS: FieldGroup[] = [
  {
    id: 'general',
    label: 'General',
    fields: [
      ...COMMON_FIELDS,
      {
        path: 'review.enabled',
        label: 'Accept all content automatically without reviewing it',
        type: 'bool',
        invert: true,
        hint: 'Pushed content (uploads, peer pushes, vvsh manifests) goes straight into the catalog and is served. Off — the default — keeps it in the Review queue until you accept it or a trusted algorithm search node lists it.',
      },
    ],
  },
  {
    id: 'encoder',
    label: 'Video encoding',
    fields: [],
    extra: () => <EncoderPanel />,
  },
  {
    id: 'prices',
    label: 'Prices and storage',
    fields: [
      { path: 'pricing.perMiB', label: 'Credits per MiB downloaded', type: 'number' },
      { path: 'pricing.manifest', label: 'Credits per manifest', type: 'number' },
      { path: 'pricing.freeMiBPerDay', label: 'Free MiB per account per day', type: 'number' },
      { path: 'pricing.creatorShare', label: 'Share of download credits paid to uploaders (0–1)', type: 'number' },
      { path: 'pricing.upload.mode', label: 'Uploads', type: 'select', options: ['open', 'paid', 'closed'] },
      { path: 'pricing.upload.perMiB', label: 'Upload price per MiB (paid mode)', type: 'number' },
      { path: 'pricing.upload.maxBytes', label: 'Largest upload (bytes)', type: 'number' },
      { path: 'storage.replication', label: 'Copies of each chunk', type: 'number', hint: 'Across writable storage backends' },
      { path: 'storage.cacheMiB', label: 'Chunk cache (MiB)', type: 'number', hint: 'Hot chunks kept in memory' },
      { path: 'storage.cacheFetched', label: 'Keep chunks fetched from others', type: 'bool', hint: 'Copy chunks read from read-only backends or peers into writable backends' },
      { path: 'storage.usePeers', label: 'Fetch missing chunks from client storage', type: 'bool' },
      { path: 'catalog', label: 'Publish catalog', type: 'bool' },
    ],
  },
  {
    id: 'rewards',
    label: 'Rewards',
    fields: [
      { path: 'rewards.report', label: 'Reward per reported content id', type: 'number' },
      { path: 'rewards.reportDailyCap', label: 'Rewarded reports per day', type: 'number' },
      { path: 'rewards.suggestion', label: 'Reward per accepted suggestion', type: 'number' },
      { path: 'rewards.suggestionDailyCap', label: 'Rewarded suggestions per day', type: 'number' },
    ],
  },
  {
    id: 'links',
    label: 'Content URLs',
    fields: [
      { path: 'contentUrls.autoAccept', label: 'Accept client URLs without review', type: 'bool', hint: 'Otherwise the operator reviews each link in Content' },
      { path: 'contentUrls.maxUrlsPerClient', label: 'Single URLs per client', type: 'number' },
      { path: 'contentUrls.maxBaseUrlsPerClient', label: 'Base URLs per client', type: 'number' },
      { path: 'contentUrls.creditPerDownload', label: 'Credits per verified download', type: 'number' },
    ],
  },
  {
    id: 'storage-service',
    label: 'Storage service',
    fields: [
      { path: 'storageService.enabled', label: 'Storage service for clients', type: 'bool' },
      { path: 'storageService.offlineGraceSeconds', label: 'Seconds before a holder counts offline', type: 'number' },
      { path: 'storageService.taskTimeoutSeconds', label: 'Seconds until a storage task expires', type: 'number' },
      { path: 'storageService.auto.enabled', label: 'Storage job for every upload', type: 'bool' },
      { path: 'storageService.auto.replicas', label: 'Client copies per upload', type: 'number' },
      { path: 'storageService.auto.durationDays', label: 'Storage term (days)', type: 'number' },
      { path: 'storageService.auto.requireIdentity', label: 'Only key accounts may hold data', type: 'bool' },
      { path: 'storageService.auto.rewards.upfront', label: 'Credits when hired', type: 'number' },
      { path: 'storageService.auto.rewards.perRetrieval', label: 'Credits per retrieval', type: 'number' },
      { path: 'storageService.auto.rewards.completion', label: 'Credits at the end of the term', type: 'number' },
    ],
  },
  URL_TRACKER_GROUP,
  APIFY_GROUP,
  CREDITS_TRANSFERS_GROUP,
  ENCRYPTION_GROUP,
  LOGGING_GROUP,
];

const ALGORITHM_GROUPS: FieldGroup[] = [
  {
    id: 'general',
    label: 'General',
    fields: [
      ...COMMON_FIELDS,
      {
        path: 'policy.autoAccept',
        label: 'Accept all content automatically without reviewing it',
        type: 'bool',
        hint: 'Submissions and corrections are accepted the moment they arrive instead of waiting in the review queues',
      },
    ],
  },
  {
    id: 'ranking',
    label: 'Ranking',
    fields: [
      { path: 'ranking.strategy', label: 'Ranking', type: 'select', options: ['balanced', 'hot', 'new', 'top', 'random', 'custom'] },
      { path: 'ranking.module', label: 'Custom ranking module', type: 'text', hint: 'Path to an ES module (strategy = custom)' },
      { path: 'ranking.description', label: 'Ranking description', type: 'text' },
      { path: 'ranking.weights.quality', label: 'Weight: approval', type: 'number' },
      { path: 'ranking.weights.recency', label: 'Weight: freshness', type: 'number' },
      { path: 'ranking.weights.preference', label: 'Weight: favourite topics', type: 'number' },
      { path: 'ranking.weights.discovery', label: 'Weight: discovery', type: 'number' },
      { path: 'ranking.halfLifeHours', label: 'Freshness half-life (hours)', type: 'number', hint: 'After this long a new item is worth half as much for being new' },
      { path: 'ranking.gravity', label: 'Gravity (hot ranking)', type: 'number', hint: 'How steeply older items fall in the hot ranking' },
    ],
  },
  {
    id: 'prices',
    label: 'Prices',
    fields: [
      { path: 'pricing.feed', label: 'Credits per feed page', type: 'number' },
      { path: 'pricing.search', label: 'Credits per search', type: 'number' },
      { path: 'pricing.lookup', label: 'Credits per lookup', type: 'number' },
      { path: 'pricing.submission', label: 'Credits per submission', type: 'number' },
    ],
  },
  {
    id: 'rewards',
    label: 'Rewards',
    fields: [
      { path: 'rewards.vote', label: 'Reward per vote', type: 'number' },
      { path: 'rewards.voteDailyCap', label: 'Rewarded votes per day', type: 'number' },
      { path: 'rewards.acceptedSuggestion', label: 'Reward per accepted suggestion', type: 'number' },
      { path: 'rewards.autoAcceptAgreement', label: 'Auto-accept after N agreeing accounts', type: 'number', hint: '0 = only by hand' },
      { path: 'rewards.report', label: 'Reward per report', type: 'number' },
      { path: 'rewards.reportDailyCap', label: 'Rewarded reports per day', type: 'number' },
      { path: 'rewards.requireIdentity', label: 'Only key accounts earn', type: 'bool' },
    ],
  },
  {
    id: 'policy',
    label: 'Policy and creators',
    fields: [
      { path: 'policy.maxRating', label: 'Highest rating served', type: 'select', options: ['all', '10+', '13+', '16+', '18+', 'nsfw'] },
      { path: 'policy.defaultMaxRating', label: 'Default rating limit', type: 'select', options: ['all', '10+', '13+', '16+', '18+', 'nsfw'] },
      { path: 'policy.autoListSubmissions', label: 'List submissions without review', type: 'bool' },
      {
        path: 'maxCreatorAccounts',
        label: 'Accounts a creator may link',
        type: 'number',
        hint: 'YouTube, TikTok, Twitter… accounts one creator may link together here',
      },
      {
        path: 'allowUnsignedAccountLinks',
        label: 'Allow account links without the creator key',
        type: 'bool',
        hint: 'Anyone may propose external links to a creator; you decide in Review whether they are linked',
      },
      { path: 'pageSize', label: 'Items per page', type: 'number' },
      { path: 'topics', label: 'Topics offered to clients', type: 'list', hint: 'Comma separated' },
    ],
  },
  {
    id: 'discovery',
    label: 'Discovery',
    fields: [
      { path: 'crawler.enabled', label: 'Find content by itself', type: 'bool' },
      { path: 'crawler.searchPlatforms', label: 'Search platforms for queries', type: 'bool' },
      { path: 'crawler.maxEntries', label: 'Most contents kept', type: 'number' },
      { path: 'crawler.defaultRating', label: 'Rating for finds without one', type: 'select', options: ['all', '10+', '13+', '16+', '18+', 'nsfw'] },
    ],
  },
  {
    id: 'peering',
    label: 'Peering',
    fields: [
      { path: 'peering.bootstrap', label: 'Bootstrap nodes', type: 'list', hint: 'Seed node references a new node peers with first, comma separated' },
      { path: 'peering.maxPeers', label: 'Most peers kept', type: 'number', hint: 'The widest reach this node holds at once' },
    ],
  },
  {
    id: 'seen',
    label: 'Seen-content filters',
    fields: [
      {
        path: 'bloom.inlineMaxBits',
        label: 'Largest filter inside a request (bits)',
        type: 'number',
        hint: 'Clients may also pay to keep their filter here — the prices are the storage tiers below. Whatever collides is never suggested again',
      },
    ],
    extra: (config, save) => <BloomStorage config={config} save={save} />,
  },
  {
    id: 'comments',
    label: 'Comments',
    fields: [
      { path: 'comments.maxPerHour', label: 'Comments per account per hour', type: 'number', hint: 'The rate limit for one account (0 = unlimited)' },
      { path: 'comments.maxLength', label: 'Longest comment (characters)', type: 'number' },
      {
        path: 'comments.storage',
        label: 'Where comment data is kept',
        type: 'select',
        options: ['node', 'provider'],
        hint: 'The block headers always stay here. "provider" sends the comment data to a content provider instead',
      },
      { path: 'comments.provider.url', label: 'Content provider for comment data', type: 'text', hint: 'The provider node reference or URL; needed when comment data is kept on a provider' },
    ],
  },
  {
    id: 'console',
    label: 'Console',
    fields: [
      { path: 'console.catalog.paging', label: 'Catalog: lazy loading or pagination', type: 'select', options: ['lazy', 'pages'] },
      { path: 'console.catalog.perPage', label: 'Catalog: items per page', type: 'number', hint: '5–500' },
      { path: 'console.creators.paging', label: 'Creators: lazy loading or pagination', type: 'select', options: ['lazy', 'pages'] },
      { path: 'console.creators.perPage', label: 'Creators: items per page', type: 'number', hint: '5–500' },
      { path: 'console.comments.paging', label: 'Comments: lazy loading or pagination', type: 'select', options: ['lazy', 'pages'] },
      { path: 'console.comments.perPage', label: 'Comments: items per page', type: 'number', hint: '5–500' },
    ],
  },
  URL_TRACKER_GROUP,
  CREDITS_TRANSFERS_GROUP,
  ENCRYPTION_GROUP,
  LOGGING_GROUP,
];
