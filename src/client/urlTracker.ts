// Ethereum URL tracking for the client: when enabled, each enabled node that advertises
// an Ethereum address is read from the URL tracker contract, cached in the client
// settings, and (after the trust delay) the node is moved to the first URL in the list.
// One check runs at a time; a failure for one node never aborts the others.
import type { NodeEntry } from '../shared/clientapi.js';
import {
  DEFAULT_URL_TRACKER_SETTINGS,
  normalizeContractAddress,
  normalizeEthereumAddress,
  parseTrackerUrls,
  readUrlTrackerEntry,
  urlTrackerChainTime,
  urlTrackerProvider,
  type UrlTrackerCacheEntry,
  type UrlTrackerClientSettings,
} from '../shared/ethereum.js';
import { normalizeNodeUrl } from '../shared/noderef.js';
import type { ClientCore } from './core.js';

const HOUR_MS = 3600_000;
const SECONDS = 1000;

/** What one check did; returned directly by POST /api/url-tracker/check. */
export interface UrlTrackerCheckReport {
  /** Enabled nodes with an Ethereum address examined in this check. */
  checked: number;
  /** Nodes whose cached record changed (read, checkedAt, appliedUrl or error). */
  updated: number;
  /** Nodes whose active URL was relocated to a newly trusted tracker URL. */
  applied: number;
  /** Nodes whose cached record has URLs but is still inside the trust delay. */
  pending: number;
  /** Nodes with a read or configuration error recorded in this check. */
  errors: number;
  /** Enabled nodes skipped because no Ethereum address could be resolved. */
  skipped: number;
}

export interface UrlTrackerPublicSettings {
  enabled: boolean;
  contractAddress: string;
  rpcUrl: string;
  chainId: number;
  refreshHours: number;
  trustDelayMinutes: number;
}

/** One node's tracker facts for the GUI; safe, public data only. */
export interface UrlTrackerNodeSummary {
  id: string;
  name: string;
  type: NodeEntry['type'];
  enabled: boolean;
  url: string;
  ref: string;
  /** True when an Ethereum address is advertised or cached for this node. */
  tracked: boolean;
  ethereumAddress?: string;
  contractAddress?: string;
  rpcUrl?: string;
  chainId?: number;
  cache: UrlTrackerCacheEntry | null;
}

/** GET /api/url-tracker: the tracker settings (without the cache), cache and node rows. */
export interface UrlTrackerStatus {
  enabled: boolean;
  settings: UrlTrackerPublicSettings;
  cache: Record<string, UrlTrackerCacheEntry>;
  nodes: UrlTrackerNodeSummary[];
  report: UrlTrackerCheckReport | null;
  lastCheckAt: string | null;
  running: boolean;
}

function zeroReport(): UrlTrackerCheckReport {
  return { checked: 0, updated: 0, applied: 0, pending: 0, errors: 0, skipped: 0 };
}

function messageOf(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

function httpUrl(value: string | undefined): string | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Whether two URLs name the same node address (trailing slashes do not matter). */
function sameNodeUrl(a: string, b: string): boolean {
  const left = normalizeNodeUrl(a);
  const right = normalizeNodeUrl(b);
  return Boolean(left && right && left === right);
}

function cloneEntry(entry: UrlTrackerCacheEntry): UrlTrackerCacheEntry {
  return { ...entry, urls: [...entry.urls] };
}

function sameCacheEntry(a: UrlTrackerCacheEntry | undefined, b: UrlTrackerCacheEntry | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.ethereumAddress !== b.ethereumAddress || a.contractAddress !== b.contractAddress) return false;
  if (a.updatedAt !== b.updatedAt || a.checkedAt !== b.checkedAt || a.appliedUrl !== b.appliedUrl || a.error !== b.error) return false;
  return a.urls.length === b.urls.length && a.urls.every((url, index) => url === b.urls[index]);
}

function chainIdOf(settings: UrlTrackerClientSettings, advertised: number | undefined): number {
  // The client's RPC/contract overrides name a deployment, so they pick the chain with
  // them. Without an override the node's advertised chain is used unless the user set a
  // non-default chain id explicitly.
  const overridden = Boolean(settings.contractAddress.trim()) || Boolean(settings.rpcUrl.trim());
  if (overridden || settings.chainId !== DEFAULT_URL_TRACKER_SETTINGS.chainId) return settings.chainId;
  return advertised && Number.isFinite(advertised) && advertised > 0 ? advertised : settings.chainId;
}

interface ResolvedTracker {
  address?: string;
  contractAddress?: string;
  rpcUrl?: string;
  chainId: number;
}

export class UrlTracker {
  lastReport: UrlTrackerCheckReport | null = null;
  lastCheckAt: string | null = null;
  private inflight: Promise<UrlTrackerCheckReport> | null = null;

  constructor(private readonly core: ClientCore) {}

  /** The safe status for GET /api/url-tracker; never performs network I/O. */
  status(): UrlTrackerStatus {
    const settings = this.core.settings.urlTracker;
    const cache = settings.cache ?? {};
    const cacheCopy: Record<string, UrlTrackerCacheEntry> = {};
    for (const [id, entry] of Object.entries(cache)) cacheCopy[id] = cloneEntry(entry);
    const nodes: UrlTrackerNodeSummary[] = this.core.nodes.list().map((node) => {
      const cacheEntry = cache[node.id];
      const resolved = this.resolve(node, settings, cacheEntry);
      return {
        id: node.id,
        name: node.name,
        type: node.type,
        enabled: node.enabled,
        url: node.url,
        ref: node.ref,
        tracked: Boolean(resolved.address),
        ethereumAddress: resolved.address,
        contractAddress: resolved.contractAddress,
        rpcUrl: resolved.rpcUrl,
        chainId: resolved.chainId,
        cache: cacheEntry ? cloneEntry(cacheEntry) : null,
      };
    });
    return {
      enabled: settings.enabled,
      settings: {
        enabled: settings.enabled,
        contractAddress: settings.contractAddress,
        rpcUrl: settings.rpcUrl,
        chainId: settings.chainId,
        refreshHours: settings.refreshHours,
        trustDelayMinutes: settings.trustDelayMinutes,
      },
      cache: cacheCopy,
      nodes,
      report: this.lastReport ? { ...this.lastReport } : null,
      lastCheckAt: this.lastCheckAt,
      running: this.inflight !== null,
    };
  }

  /**
   * Checks due nodes. `force` ignores the refresh interval but still honors trust delay.
   * Disabled means no network calls at all. Concurrent calls share one in-flight check.
   */
  checkDue(options: { force?: boolean } = {}): Promise<UrlTrackerCheckReport> {
    if (!this.core.settings.urlTracker.enabled) return Promise.resolve(zeroReport());
    if (this.inflight) return this.inflight;
    const run = this.runCheck(options.force === true)
      .then((report) => {
        this.lastReport = { ...report };
        this.lastCheckAt = new Date().toISOString();
        return report;
      })
      .finally(() => {
        this.inflight = null;
      });
    this.inflight = run;
    return run;
  }

  /** The address/contract/RPC/chain a node check will use, derived from info and cache. */
  private resolve(node: NodeEntry, settings: UrlTrackerClientSettings, cache: UrlTrackerCacheEntry | undefined): ResolvedTracker {
    const info = node.info?.urlTracker;
    const address =
      normalizeEthereumAddress(info?.ethereumAddress) ?? normalizeEthereumAddress(cache?.ethereumAddress);
    // A non-empty client override wins even if it is invalid: the user chose it, and the
    // check should report that error instead of silently using the node's value.
    const contractSource = settings.contractAddress.trim() || info?.contractAddress || cache?.contractAddress || '';
    const contractAddress = normalizeContractAddress(contractSource);
    const rpcSource = settings.rpcUrl.trim() || info?.rpcUrl || '';
    const rpcUrl = httpUrl(rpcSource);
    const chainId = chainIdOf(settings, info?.chainId);
    return { address, contractAddress, rpcUrl, chainId };
  }

  private async runCheck(force: boolean): Promise<UrlTrackerCheckReport> {
    const settings = this.core.settings.urlTracker;
    const report = zeroReport();
    const providers = new Map<string, ReturnType<typeof urlTrackerProvider>>();
    const chainTimes = new Map<string, Promise<number>>();
    let changed = false;
    try {
      for (const node of this.core.nodes.list().filter((entry) => entry.enabled)) {
        try {
          if (await this.checkNode(node, report, force, settings, providers, chainTimes)) changed = true;
        } catch (error) {
          // An unexpected failure in one node still leaves the other nodes checked and a
          // readable error in that node's cached record.
          report.errors++;
          const cache = this.core.settings.urlTracker.cache;
          const previous = cache[node.id];
          const entry: UrlTrackerCacheEntry = {
            ...(previous ? cloneEntry(previous) : { urls: [] }),
            error: messageOf(error),
          };
          if (!sameCacheEntry(previous, entry)) {
            cache[node.id] = entry;
            report.updated++;
            changed = true;
          }
        }
      }
    } finally {
      for (const provider of providers.values()) {
        try {
          provider.destroy();
        } catch {
          // A provider that cannot be destroyed must not fail the check.
        }
      }
    }
    if (changed) this.core.store.changed();
    return report;
  }

  /**
   * Checks one enabled node. Returns whether its cached record changed (counted once in
   * the report's `updated`), and updates the other counters itself.
   */
  private async checkNode(
    node: NodeEntry,
    report: UrlTrackerCheckReport,
    force: boolean,
    settings: UrlTrackerClientSettings,
    providers: Map<string, ReturnType<typeof urlTrackerProvider>>,
    chainTimes: Map<string, Promise<number>>
  ): Promise<boolean> {
    // An existing node may predate the admin enabling its tracker: its cached signed info
    // has no urlTracker. Ask the node for fresh info when reachable; an unreachable old URL
    // still falls back to the cached Ethereum address below.
    const initialAddress = normalizeEthereumAddress(node.info?.urlTracker?.ethereumAddress);
    if (!initialAddress && (force || node.status.online !== false)) {
      await this.core.nodes.refresh(node);
    }

    const cache = this.core.settings.urlTracker.cache;
    const previous = cache[node.id];
    const resolved = this.resolve(node, settings, previous);
    if (!resolved.address) {
      report.skipped++;
      return false;
    }
    report.checked++;

    let provider: ReturnType<typeof urlTrackerProvider> | undefined;
    let providerError: string | undefined;
    if (resolved.rpcUrl) {
      try {
        provider = this.providersFor(providers, resolved.rpcUrl, resolved.chainId);
      } catch (error) {
        providerError = messageOf(error);
      }
    }

    let entry: UrlTrackerCacheEntry = previous ? cloneEntry(previous) : { urls: [] };
    entry.ethereumAddress = resolved.address;
    if (resolved.contractAddress) entry.contractAddress = resolved.contractAddress;

    const configError = !resolved.contractAddress
      ? 'No URL tracker contract address for this node'
      : !resolved.rpcUrl
        ? 'No Ethereum RPC URL for this node'
        : providerError ?? (!provider ? 'Could not create the Ethereum RPC provider' : undefined);
    if (configError) {
      entry.error = configError;
      report.errors++;
    } else if (provider && resolved.contractAddress) {
      // A read is due when forced, never checked, or the last successful check is older
      // than the refresh interval. A failed read does not update checkedAt, so it retries.
      const checkedMs = previous?.checkedAt ? Date.parse(previous.checkedAt) : NaN;
      const due = force || !Number.isFinite(checkedMs) || Date.now() - checkedMs >= settings.refreshHours * HOUR_MS;
      if (due) {
        try {
          const raw = await readUrlTrackerEntry(provider, resolved.contractAddress, resolved.address);
          entry.urls = parseTrackerUrls(raw.urls).urls;
          entry.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined;
          entry.checkedAt = new Date().toISOString();
          entry.error = undefined;
        } catch (error) {
          entry.error = messageOf(error);
          report.errors++;
        }
      }
    }

    // Trust and apply the cached record (even when no network read happened this tick).
    if (entry.urls.length === 0) {
      // A cleared on-chain record leaves the node where it is and no longer claims a URL
      // was applied; the next tick still won't move it without a URL.
      entry.appliedUrl = undefined;
    } else if (!entry.updatedAt || entry.updatedAt <= 0) {
      report.pending++;
    } else {
      const chainNow = provider
        ? await this.chainTime(chainTimes, `${resolved.rpcUrl}|${resolved.chainId}`, provider)
        : Math.floor(Date.now() / SECONDS);
      if (chainNow - entry.updatedAt < settings.trustDelayMinutes * 60) {
        report.pending++;
      } else {
        const current = node.url;
        if (entry.urls.some((url) => sameNodeUrl(url, current))) {
          // The node already uses one of the listed URLs: leave it there.
          entry.appliedUrl = current;
        } else {
          const target = entry.urls[0];
          if (target && !sameNodeUrl(target, current)) {
            this.core.nodes.relocate(node.id, target);
            entry.appliedUrl = target;
            report.applied++;
            // Learn the new URL's signed info, when it is reachable; failure is harmless
            // (the node status changes, the key identity stays the same).
            void this.core.nodes.refresh(node);
          }
        }
      }
    }

    // Persist only this node's entry; other nodes' cached records are untouched.
    const liveCache = this.core.settings.urlTracker.cache;
    const currentEntry = liveCache[node.id];
    if (!sameCacheEntry(currentEntry, entry)) {
      liveCache[node.id] = entry;
      return true;
    }
    return false;
  }

  private providersFor(providers: Map<string, ReturnType<typeof urlTrackerProvider>>, rpcUrl: string, chainId: number): ReturnType<typeof urlTrackerProvider> {
    const key = `${rpcUrl}|${chainId}`;
    let provider = providers.get(key);
    if (!provider) {
      provider = urlTrackerProvider(rpcUrl, chainId);
      providers.set(key, provider);
    }
    return provider;
  }

  private chainTime(
    chainTimes: Map<string, Promise<number>>,
    key: string,
    provider: ReturnType<typeof urlTrackerProvider>
  ): Promise<number> {
    let pending = chainTimes.get(key);
    if (!pending) {
      pending = urlTrackerChainTime(provider).catch(() => Math.floor(Date.now() / SECONDS));
      chainTimes.set(key, pending);
    }
    return pending;
  }
}
