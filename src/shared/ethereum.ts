// Ethereum URL tracking: a tiny registry contract holds a comma-separated list of URLs
// for each address, plus the block time of the last change and an irreversible edit lock.
// Browser-safe: ethers works in the client daemon, the static web client and the GUI.
import { Contract, JsonRpcProvider, computeAddress, getAddress, type Provider, type Signer } from 'ethers';

/** The deployed VibeShare URL tracker contract's ABI (see ethereum/UrlTracker.sol). */
export const URL_TRACKER_ABI = [
  'function setUrls(string commaSeparatedUrls)',
  'function lockEdits()',
  'function getEntry(address account) view returns (string urls, uint64 updatedAt, bool locked)',
  'event UrlsUpdated(address indexed account, string urls, uint64 updatedAt)',
  'event EditLocked(address indexed account)',
] as const;

export interface UrlTrackerEntry {
  /** The contract's comma-separated string exactly as stored. */
  urls: string;
  /** Unix seconds (the block timestamp of the last update; 0 = never updated). */
  updatedAt: number;
  /** When true, no address can change this entry again. */
  locked: boolean;
}

/** Configuration a provider or algorithm node keeps for its own URL record. */
export interface UrlTrackerNodeConfig {
  enabled: boolean;
  /** Ethereum address (or uncompressed/compressed public key) tied to the node. */
  ethereumAddress: string;
  contractAddress: string;
  rpcUrl: string;
  chainId: number;
}

export const DEFAULT_URL_TRACKER_NODE_CONFIG: UrlTrackerNodeConfig = {
  enabled: false,
  ethereumAddress: '',
  contractAddress: '',
  rpcUrl: '',
  chainId: 1,
};

/** One node's locally cached on-chain record, kept in the client settings. */
export interface UrlTrackerCacheEntry {
  ethereumAddress?: string;
  contractAddress?: string;
  /** Valid http(s) URLs parsed from the last on-chain value. */
  urls: string[];
  /** Unix seconds from the contract's updatedAt. */
  updatedAt?: number;
  /** ISO time of the last successful check. */
  checkedAt?: string;
  /** The URL currently applied to the node, if any. */
  appliedUrl?: string;
  error?: string;
}

/** The client's URL-tracking configuration. Off by default. */
export interface UrlTrackerClientSettings {
  enabled: boolean;
  /** Optional global contract override; otherwise each node's advertised contract is used. */
  contractAddress: string;
  /** Ethereum JSON-RPC endpoint used for reads. */
  rpcUrl: string;
  chainId: number;
  /** How often cached node URLs are refreshed (default 24 hours). */
  refreshHours: number;
  /** How old an on-chain update must be before the client trusts it (default 60 minutes). */
  trustDelayMinutes: number;
  /** Locally cached records, keyed by client node id. */
  cache: Record<string, UrlTrackerCacheEntry>;
}

export const DEFAULT_URL_TRACKER_SETTINGS: UrlTrackerClientSettings = {
  enabled: false,
  contractAddress: '',
  rpcUrl: '',
  chainId: 1,
  refreshHours: 24,
  trustDelayMinutes: 60,
  cache: {},
};

export function normalizeUrlTrackerSettings(value: Partial<UrlTrackerClientSettings> | undefined): UrlTrackerClientSettings {
  const base = DEFAULT_URL_TRACKER_SETTINGS;
  const input = value ?? {};
  const refreshHours = Number(input.refreshHours);
  const trustDelayMinutes = Number(input.trustDelayMinutes);
  const chainId = Number(input.chainId);
  const cache: Record<string, UrlTrackerCacheEntry> = {};
  for (const [id, entry] of Object.entries(input.cache ?? {})) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const urls = Array.isArray(entry.urls) ? entry.urls.filter((url): url is string => typeof url === 'string' && Boolean(httpUrl(url))) : [];
    cache[id] = {
      ethereumAddress: typeof entry.ethereumAddress === 'string' ? entry.ethereumAddress : undefined,
      contractAddress: typeof entry.contractAddress === 'string' ? entry.contractAddress : undefined,
      urls,
      updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : undefined,
      checkedAt: typeof entry.checkedAt === 'string' ? entry.checkedAt : undefined,
      appliedUrl: typeof entry.appliedUrl === 'string' ? entry.appliedUrl : undefined,
      error: typeof entry.error === 'string' ? entry.error : undefined,
    };
  }
  return {
    enabled: input.enabled === true,
    contractAddress: typeof input.contractAddress === 'string' ? input.contractAddress.trim() : base.contractAddress,
    rpcUrl: typeof input.rpcUrl === 'string' ? input.rpcUrl.trim() : base.rpcUrl,
    chainId: Number.isFinite(chainId) && chainId > 0 ? Math.floor(chainId) : base.chainId,
    refreshHours: Number.isFinite(refreshHours) && refreshHours > 0 ? Math.min(8760, Math.max(1, refreshHours)) : base.refreshHours,
    trustDelayMinutes: Number.isFinite(trustDelayMinutes) && trustDelayMinutes >= 0 ? Math.min(525600, Math.floor(trustDelayMinutes)) : base.trustDelayMinutes,
    cache,
  };
}

function httpUrl(value: string): string | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Accepts an Ethereum address (with or without 0x), or a compressed/uncompressed public
 * key, and returns its checksummed address. Private keys are deliberately not accepted.
 */
export function normalizeEthereumAddress(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  try {
    if (/^0x[0-9a-fA-F]{40}$/.test(text)) return getAddress(text);
    if (/^[0-9a-fA-F]{40}$/.test(text)) return getAddress(`0x${text}`);
    if (/^0x[0-9a-fA-F]{66}$/.test(text) || /^0x[0-9a-fA-F]{130}$/.test(text)) return computeAddress(text);
    return undefined;
  } catch {
    return undefined;
  }
}

/** Accepts only a 20-byte address (with or without 0x), never a public key. */
export function normalizeContractAddress(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) return normalizeEthereumAddress(text);
  if (/^[0-9a-fA-F]{40}$/.test(text)) return normalizeEthereumAddress(`0x${text}`);
  return undefined;
}

/** Whether a value is a contract address or an account address. */
export function isEthereumAddress(value: unknown): boolean {
  return Boolean(normalizeEthereumAddress(value));
}

/** Splits a contract string (commas or newlines) into valid, deduplicated http(s) URLs. */
export function parseTrackerUrls(value: unknown): { urls: string[]; invalid: string[] } {
  const parts = String(value ?? '')
    .split(/[\n,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const urls: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const valid = httpUrl(part);
    if (!valid) {
      invalid.push(part);
      continue;
    }
    if (!seen.has(valid)) {
      seen.add(valid);
      urls.push(valid);
    }
  }
  return { urls, invalid };
}

export function formatTrackerUrls(urls: readonly string[]): string {
  return urls.join(', ');
}

/** A JSON-RPC provider for a chain. Static network avoids an extra chain-id probe before calls. */
export function urlTrackerProvider(rpcUrl: string, chainId: number): JsonRpcProvider {
  return new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
}

export function urlTrackerContract(contractAddress: string, runner: Provider | Signer): Contract {
  return new Contract(getAddress(contractAddress), URL_TRACKER_ABI, runner);
}

/** Reads one address's record. Throws when the RPC or contract fails. */
export async function readUrlTrackerEntry(
  runner: Provider | Signer,
  contractAddress: string,
  account: string
): Promise<UrlTrackerEntry> {
  const address = normalizeEthereumAddress(account);
  if (!address) throw new Error('Invalid Ethereum address');
  const contract = urlTrackerContract(contractAddress, runner);
  const [urls, updatedAt, locked] = await contract.getEntry(address);
  return { urls: String(urls ?? ''), updatedAt: Number(updatedAt), locked: Boolean(locked) };
}

/** The latest chain timestamp in Unix seconds, for trust-delay comparisons. */
export async function urlTrackerChainTime(provider: Provider): Promise<number> {
  try {
    const block = await provider.getBlock('latest');
    if (block && Number.isFinite(block.timestamp)) return Number(block.timestamp);
  } catch {
    // Fall through to wall-clock time.
  }
  return Math.floor(Date.now() / 1000);
}
