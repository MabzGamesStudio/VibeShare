// Client-side Ethereum URL tracker card for the Nodes page. Nodes may advertise an
// Ethereum address and a URL-tracker contract in their signed info; this client can read
// the record for each node through a JSON-RPC endpoint, cache the URLs locally, and only
// adopt a changed URL after the configured trust delay. It only reads the chain here; no
// ETH is moved and no wallet is needed for checks. A wallet connection is optional.
import { AlertTriangle, ExternalLink, RefreshCw, Wallet } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { NodeEntry } from '../../../src/shared/clientapi';
import { DEFAULT_URL_TRACKER_SETTINGS, type UrlTrackerCacheEntry, type UrlTrackerClientSettings } from '../../../src/shared/ethereum';
import { api, errorMessage } from '../api';
import {
  NO_ETHEREUM_WALLET_MESSAGE,
  connectEthereumWallet,
  hasEthereumWallet,
  normalizeEthereumAddress,
  walletErrorMessage,
} from '../ethereumWallet';
import { useApp } from '../state';
import { Spinner, Switch } from './ui';

const URL_TRACKER_DOCS = 'https://github.com/MabzGamesStudio/VibeShare/blob/main/docs/ETHEREUM.md';

/** Direct POST /api/url-tracker/check report (and GET's last report). */
interface UrlTrackerReport {
  /** Enabled nodes with an Ethereum address examined this run. */
  checked: number;
  /** Nodes whose cache record changed (new read, checkedAt, error or appliedUrl). */
  updated: number;
  /** Nodes whose active node.url was relocated this run. */
  applied: number;
  /** Nodes with cached URLs still inside the trust delay after this run. */
  pending: number;
  /** Nodes with a read or config error recorded this run. */
  errors: number;
  /** Enabled nodes skipped because no Ethereum address could be resolved. */
  skipped: number;
}

interface UrlTrackerOverviewNode {
  id: string;
  ethereumAddress?: string;
}

/** GET /api/url-tracker: state + cache without making any network calls to nodes/RPC. */
interface UrlTrackerOverview {
  enabled?: boolean;
  cache?: Record<string, UrlTrackerCacheEntry>;
  nodes?: UrlTrackerOverviewNode[];
  report?: UrlTrackerReport | null;
  lastCheckAt?: string | null;
  running?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function numericField(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * A human summary of the daemon's check report. POST returns the report directly; GET
 * wraps the last report under `report`. Extra counters are read defensively so the card
 * keeps working if the report grows.
 */
function summarizeTrackerCheck(result: unknown): string {
  const root = asRecord(result);
  if (!root) return 'Check complete.';
  const report = asRecord(root.report) ?? root;
  const explicit = [report.summary, root.summary].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (explicit) return explicit.trim();
  const entries = Array.isArray(report.nodes) ? report.nodes : Array.isArray(report.results) ? report.results : undefined;
  const entryCount = (predicate: (entry: Record<string, unknown>) => boolean): number | undefined => {
    if (!entries) return undefined;
    return entries.filter((entry) => {
      const record = asRecord(entry);
      return record ? predicate(record) : false;
    }).length;
  };
  const checked =
    numericField(report, ['checked', 'nodesChecked', 'checkedNodes', 'nodeCount', 'total']) ?? (entries ? entries.length : undefined);
  // `updated` is a cache/record change; `applied` is an actual node-url relocation.
  const updated =
    numericField(report, ['updated', 'cacheUpdated', 'cacheChanges', 'recordsUpdated']) ??
    entryCount((entry) => entry.updated === true || entry.cacheUpdated === true || entry.cacheChanged === true);
  const applied =
    numericField(report, ['applied', 'appliedUrls', 'appliedNodes', 'relocated', 'relocations']) ??
    entryCount((entry) => entry.applied === true || entry.relocated === true);
  const pending =
    numericField(report, ['pending', 'pendingTrust', 'delayed', 'notTrustedYet']) ??
    entryCount((entry) => entry.pending === true || entry.pendingTrust === true);
  const errors =
    numericField(report, ['errors', 'errorCount', 'failed']) ??
    (Array.isArray(report.errors) ? report.errors.length : undefined) ??
    entryCount((entry) => Boolean(entry.error));
  const skipped = numericField(report, ['skipped', 'unavailable', 'ignored']);
  const parts: string[] = [];
  if (checked !== undefined) parts.push(`${checked} node${checked === 1 ? '' : 's'} checked`);
  if (updated !== undefined) parts.push(`${updated} cache record${updated === 1 ? '' : 's'} updated`);
  if (applied !== undefined) parts.push(`${applied} node URL${applied === 1 ? '' : 's'} applied`);
  if (pending !== undefined) parts.push(`${pending} pending trust`);
  if (errors !== undefined) parts.push(`${errors} error${errors === 1 ? '' : 's'}`);
  if (skipped !== undefined) parts.push(`${skipped} skipped`);
  return parts.length ? `Check complete: ${parts.join(' · ')}.` : 'Check complete.';
}

function formatUnixSeconds(seconds: number | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function formatIsoTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

interface TrackedNode {
  node: NodeEntry;
  ethereumAddress?: string;
  updatedAt?: number;
  cachedUrls: number;
  checkedAt?: string;
  appliedUrl?: string;
  error?: string;
}

export function UrlTrackerSettings() {
  const { state } = useApp();
  if (!state) return null;
  return <UrlTrackerCard tracker={state.settings.urlTracker ?? DEFAULT_URL_TRACKER_SETTINGS} nodes={state.nodes} />;
}

function UrlTrackerCard({ tracker, nodes }: { tracker: UrlTrackerClientSettings; nodes: NodeEntry[] }) {
  const { updateSettings, refresh, toast } = useApp();
  const [contractDraft, setContractDraft] = useState(tracker.contractAddress);
  const [rpcDraft, setRpcDraft] = useState(tracker.rpcUrl);
  const [chainDraft, setChainDraft] = useState(String(tracker.chainId));
  const [refreshDraft, setRefreshDraft] = useState(String(tracker.refreshHours));
  const [trustDraft, setTrustDraft] = useState(String(tracker.trustDelayMinutes));

  const [wallet, setWallet] = useState<{ address: string; chainId: number } | null>(null);
  const [walletConnecting, setWalletConnecting] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkSummary, setCheckSummary] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [overview, setOverview] = useState<UrlTrackerOverview | null>(null);

  // Keep the editors in step when the saved settings change (this card or another tab).
  useEffect(() => setContractDraft(tracker.contractAddress), [tracker.contractAddress]);
  useEffect(() => setRpcDraft(tracker.rpcUrl), [tracker.rpcUrl]);
  useEffect(() => setChainDraft(String(tracker.chainId)), [tracker.chainId]);
  useEffect(() => setRefreshDraft(String(tracker.refreshHours)), [tracker.refreshHours]);
  useEffect(() => setTrustDraft(String(tracker.trustDelayMinutes)), [tracker.trustDelayMinutes]);

  // Re-render periodically so a pending-trust indicator clears while the card stays open.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // GET /api/url-tracker is the read-only view of the current cache and last report. Load
  // it on mount and whenever the cached settings change (for example after an automatic
  // due check refreshes state); POST'ing a check does this too. Failures are ignored so
  // the card still works against an older daemon.
  const loadOverview = useCallback(async (): Promise<UrlTrackerOverview | null> => {
    try {
      return await api<UrlTrackerOverview>('/api/url-tracker');
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    void loadOverview().then((next) => {
      if (!cancelled && next) setOverview(next);
    });
    return () => {
      cancelled = true;
    };
  }, [loadOverview, tracker.cache]);

  const nowSeconds = Math.floor(now / 1000);
  const walletAvailable = hasEthereumWallet();

  const tracked = useMemo<TrackedNode[]>(() => {
    // The settings cache is normally authoritative; the GET view is a fallback for a
    // cache the state has not picked up yet. An advertised node's info fills the gaps
    // when it has no cache entry. (GET nodes repeats the effective Ethereum address.)
    const cache = { ...(overview?.cache ?? {}), ...(tracker.cache ?? {}) };
    const rows: TrackedNode[] = [];
    for (const node of nodes) {
      const entry = cache[node.id];
      const info = node.info?.urlTracker;
      if (!entry && !info) continue;
      const advertisedAddress = overview?.nodes?.find((item) => item.id === node.id)?.ethereumAddress;
      rows.push({
        node,
        ethereumAddress: entry?.ethereumAddress ?? info?.ethereumAddress ?? advertisedAddress,
        updatedAt: typeof entry?.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : undefined,
        cachedUrls: Array.isArray(entry?.urls) ? entry.urls.length : 0,
        checkedAt: entry?.checkedAt,
        appliedUrl: entry?.appliedUrl,
        error: entry?.error,
      });
    }
    return rows;
  }, [nodes, tracker.cache, overview?.cache, overview?.nodes]);

  const saveTracker = async (patch: Partial<UrlTrackerClientSettings>): Promise<boolean> => {
    return updateSettings({ urlTracker: { ...tracker, ...patch } });
  };

  const changeEnabled = async (enabled: boolean) => {
    await saveTracker({ enabled });
  };

  const saveContract = async () => {
    const raw = contractDraft.trim();
    if (!raw) {
      if (tracker.contractAddress !== '') await saveTracker({ contractAddress: '' });
      return;
    }
    const address = normalizeEthereumAddress(raw);
    if (!address) {
      toast('Enter a valid Ethereum contract address, or leave it blank to use each node’s advertised contract.', 'error');
      return;
    }
    setContractDraft(address);
    if (address === tracker.contractAddress) return;
    await saveTracker({ contractAddress: address });
  };

  const saveRpc = async () => {
    const raw = rpcDraft.trim();
    if (raw) {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http');
      } catch {
        toast('The RPC URL must be an http(s) URL, for example https://rpc.example.', 'error');
        return;
      }
    }
    if (raw === tracker.rpcUrl) return;
    setRpcDraft(raw);
    await saveTracker({ rpcUrl: raw });
  };

  const saveChainId = async () => {
    const raw = chainDraft.trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < 1) {
      toast('Chain ID must be a positive whole number (for example 1 for Ethereum mainnet).', 'error');
      return;
    }
    setChainDraft(String(value));
    if (value === tracker.chainId) return;
    await saveTracker({ chainId: value });
  };

  const saveRefreshHours = async () => {
    const raw = refreshDraft.trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value < 1 || value > 8760) {
      toast('Refresh interval must be between 1 and 8760 hours.', 'error');
      return;
    }
    setRefreshDraft(String(value));
    if (value === tracker.refreshHours) return;
    await saveTracker({ refreshHours: value });
  };

  const saveTrustDelay = async () => {
    const raw = trustDraft.trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < 0 || value > 525600) {
      toast('Trust delay must be a whole number of minutes between 0 and 525600.', 'error');
      return;
    }
    setTrustDraft(String(value));
    if (value === tracker.trustDelayMinutes) return;
    await saveTracker({ trustDelayMinutes: value });
  };

  const connectWallet = async () => {
    setWalletError(null);
    if (!hasEthereumWallet()) {
      setWalletError(NO_ETHEREUM_WALLET_MESSAGE);
      return;
    }
    setWalletConnecting(true);
    try {
      const connection = await connectEthereumWallet();
      setWallet({ address: connection.address, chainId: connection.chainId });
    } catch (error) {
      setWalletError(walletErrorMessage(error, NO_ETHEREUM_WALLET_MESSAGE));
    } finally {
      setWalletConnecting(false);
    }
  };

  const checkNow = async () => {
    if (checking) return;
    setChecking(true);
    setCheckError(null);
    setCheckSummary(null);
    try {
      const report = await api<UrlTrackerReport>('/api/url-tracker/check', { method: 'POST', body: { force: true } });
      // The POST report describes exactly this check (including an all-zero report when
      // tracking is disabled). Always re-read GET /api/url-tracker afterwards too: cache
      // entries and checkedAt can change even when the active URL was not relocated.
      setCheckSummary(summarizeTrackerCheck(report));
      const nextOverview = await loadOverview();
      if (nextOverview) setOverview(nextOverview);
      // Re-read state so relocated node URLs and the newly cached records appear here.
      await refresh();
    } catch (error) {
      const detail = errorMessage(error);
      setCheckError(detail);
      toast(detail, 'error');
    } finally {
      setChecking(false);
    }
  };

  const reportSummary = checkSummary ?? (overview?.report ? summarizeTrackerCheck(overview.report) : null);
  const lastCompletedCheck = overview?.lastCheckAt ? formatIsoTime(overview.lastCheckAt) : null;

  const walletNotice =
    walletError ??
    (!walletAvailable && !wallet
      ? `${NO_ETHEREUM_WALLET_MESSAGE} Wallet connection is optional for reads; URL checks use the RPC URL.`
      : null);

  return (
    <div className="card form-stack url-tracker-card">
      <div>
        <h2>Ethereum URL tracker</h2>
        <p className="small muted" style={{ marginTop: 6 }}>
          Optionally resolve this client’s node URLs from an Ethereum contract, so nodes can move to a new address without being re-added.
          Off by default. This card only reads chain data; no ETH moves and no transaction is sent. URLs are cached locally, and a newly
          changed record is not trusted until the configured trust delay has elapsed.{' '}
          <a href={URL_TRACKER_DOCS} target="_blank" rel="noreferrer">
            Deployment guide (docs/ETHEREUM.md) <ExternalLink size={12} style={{ verticalAlign: '-1px' }} />
          </a>
        </p>
      </div>

      <div className="url-tracker-enable">
        <Switch checked={tracker.enabled} onChange={(enabled) => void changeEnabled(enabled)} label="Enable Ethereum URL tracking" />
        <span className="hint">
          Off by default. While enabled, the client checks due records once when state loads and every 5 minutes, and the daemon also refreshes
          them on the configured schedule. The default refresh interval is 24 hours.
        </span>
      </div>

      <div className="url-tracker-grid">
        <label className="field">
          Contract address <span className="hint">optional</span>
          <input
            type="text"
            value={contractDraft}
            onChange={(e) => setContractDraft(e.target.value)}
            onBlur={() => void saveContract()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            placeholder="0x…"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <span className="hint">
            Blank uses the contract each node advertises. A node’s own contract is advertised when Ethereum URL tracking is enabled on that
            node.
          </span>
        </label>

        <label className="field">
          RPC URL
          <input
            type="url"
            value={rpcDraft}
            onChange={(e) => setRpcDraft(e.target.value)}
            onBlur={() => void saveRpc()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            placeholder="https://rpc.example"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <span className="hint">
            http(s) JSON-RPC endpoint used for reads. Blank uses the RPC a node advertises, if any; no wallet is needed for checks.
          </span>
        </label>

        <label className="field">
          Chain ID
          <input
            type="number"
            min={1}
            step={1}
            value={chainDraft}
            onChange={(e) => setChainDraft(e.target.value)}
            onBlur={() => void saveChainId()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
          <span className="hint">EVM chain the contract is deployed on: 1 for Ethereum mainnet, 11155111 for Sepolia.</span>
        </label>

        <label className="field">
          Refresh interval (hours)
          <input
            type="number"
            min={1}
            max={8760}
            step={1}
            value={refreshDraft}
            onChange={(e) => setRefreshDraft(e.target.value)}
            onBlur={() => void saveRefreshHours()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
          <span className="hint">Checked once per day by default. Range 1–8760 hours.</span>
        </label>

        <label className="field">
          Trust delay (minutes)
          <input
            type="number"
            min={0}
            max={525600}
            step={1}
            value={trustDraft}
            onChange={(e) => setTrustDraft(e.target.value)}
            onBlur={() => void saveTrustDelay()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
          <span className="hint">
            A changed URL must be this old before the client uses it. Default 60 minutes; 0 trusts a change immediately. Range 0–525600.
          </span>
        </label>
      </div>

      <div className="url-tracker-wallet">
        <div>
          <strong>Wallet</strong>
          <div className="hint">Optional for reads: checks use the RPC endpoint above. Connect a wallet to identify your account (and to manage records in a node’s admin panel).</div>
        </div>
        {wallet ? (
          <div className="url-tracker-wallet-status">
            <span className="badge accent">Connected</span>
            <code className="url-tracker-address" title={wallet.address}>
              {wallet.address}
            </code>
            <span className="hint">chain {wallet.chainId}</span>
          </div>
        ) : (
          <button type="button" className="small" onClick={() => void connectWallet()} disabled={walletConnecting}>
            {walletConnecting ? <Spinner /> : <Wallet size={14} />} {walletConnecting ? 'Connecting…' : 'Connect wallet'}
          </button>
        )}
      </div>
      {walletNotice && (
        <div className={`banner ${walletError ? 'danger' : 'warn'} small`} role="status">
          <AlertTriangle size={15} />
          <div>{walletNotice}</div>
        </div>
      )}

      <div className="url-tracker-check">
        <button type="button" className="primary" onClick={() => void checkNow()} disabled={checking}>
          {checking ? <Spinner /> : <RefreshCw size={15} />} {checking ? 'Checking…' : 'Check now'}
        </button>
        <span className="hint">
          Forces an immediate check and refresh, even when the refresh interval has not elapsed. Automatic checks never force one.
        </span>
      </div>
      {checkError && (
        <div className="banner danger small" role="alert">
          <AlertTriangle size={15} />
          <div>{checkError}</div>
        </div>
      )}
      {reportSummary && (
        <div className="banner info small" role="status">
          <div>
            {reportSummary}
            {lastCompletedCheck ? ` Last completed check: ${lastCompletedCheck}.` : ''} Tracked nodes are listed below.
          </div>
        </div>
      )}

      <div className="url-tracker-tracked">
        <div className="row between">
          <div>
            <h3>Tracked nodes</h3>
            <span className="hint">Nodes that advertise Ethereum URL tracking or have a cached on-chain record.</span>
          </div>
          <span className="hint">
            {tracked.length} node{tracked.length === 1 ? '' : 's'}
          </span>
        </div>
        {tracked.length === 0 ? (
          <p className="small muted">
            No nodes advertise URL tracking yet, and there is no cached record. On a node, enable Ethereum URL tracking in its settings to
            advertise its address and contract; see the deployment guide above.
          </p>
        ) : (
          <div className="url-tracker-node-list">
            {tracked.map(({ node, ethereumAddress, updatedAt, cachedUrls, checkedAt, appliedUrl, error }) => {
              // updatedAt is Unix seconds from the contract; nowSeconds is the client clock.
              const trustAt = typeof updatedAt === 'number' ? updatedAt + tracker.trustDelayMinutes * 60 : undefined;
              const pendingTrust =
                typeof updatedAt === 'number' && nowSeconds < updatedAt + tracker.trustDelayMinutes * 60;
              const pendingMinutes = pendingTrust && trustAt !== undefined ? Math.max(1, Math.ceil((trustAt - nowSeconds) / 60)) : 0;
              return (
                <div key={node.id} className="url-tracker-node">
                  <div className="row between url-tracker-node-head">
                    <div className="row" style={{ gap: 6 }}>
                      <strong>{node.name}</strong>
                      <span className={`badge ${pendingTrust ? 'warn' : ''}`}>{pendingTrust ? 'Pending trust' : checkedAt ? 'Cached' : 'Advertised'}</span>
                    </div>
                    <span className="hint">{node.type === 'provider' ? 'Content provider' : 'Algorithm node'}</span>
                  </div>
                  <div className="url-tracker-node-url">
                    <code>{node.url}</code>
                  </div>
                  {appliedUrl && appliedUrl !== node.url && (
                    <div className="url-tracker-node-applied">
                      <span className="hint">Applied URL:</span> <code>{appliedUrl}</code>
                    </div>
                  )}
                  <dl className="url-tracker-node-facts">
                    <div>
                      <dt>Ethereum address</dt>
                      <dd>
                        {ethereumAddress ? (
                          <code className="url-tracker-address" title={ethereumAddress}>
                            {ethereumAddress}
                          </code>
                        ) : (
                          '—'
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>Cached URLs</dt>
                      <dd>{cachedUrls}</dd>
                    </div>
                    <div>
                      <dt>Record updated</dt>
                      <dd>{formatUnixSeconds(updatedAt)}</dd>
                    </div>
                    <div>
                      <dt>Last checked</dt>
                      <dd>{formatIsoTime(checkedAt)}</dd>
                    </div>
                  </dl>
                  {pendingTrust && (
                    <div className="url-tracker-pending" role="status">
                      <span className="badge warn">Pending trust</span>
                      <span className="hint">
                        A changed URL is not used until the trust delay ends (about {pendingMinutes} minute{pendingMinutes === 1 ? '' : 's'}
                        ). The current URL stays in use.
                      </span>
                    </div>
                  )}
                  {error && (
                    <div className="banner danger small">
                      <AlertTriangle size={15} />
                      <div>{error}</div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
