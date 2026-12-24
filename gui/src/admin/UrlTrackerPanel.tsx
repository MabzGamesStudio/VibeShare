// The Ethereum URL tracker panel under Settings. The settings fields above it (Lead's
// URL_TRACKER_GROUP) choose the node's address, contract, RPC endpoint and chain; this
// panel reads the contract's record for that address and lets the operator publish URLs
// or permanently lock the entry. The browser wallet signs every write after its own
// confirmation; the panel never receives or stores key material.
import { AlertTriangle, Check, ExternalLink, Link2, Lock, RefreshCw, Save, Wallet } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  NO_ETHEREUM_WALLET_MESSAGE,
  connectEthereumWallet,
  formatTrackerUrls,
  hasEthereumWallet,
  lockUrlTrackerEdits,
  normalizeEthereumAddress,
  parseTrackerUrls,
  readUrlTrackerRecordFromRpc,
  setUrlTrackerUrls,
  urlTrackerAddressesMatch,
  walletErrorMessage,
  type EthereumWalletConnection,
  type UrlTrackerEntry,
} from '../ethereumWallet';
import { Spinner } from '../components/ui';
import { useToast } from './AdminApp';

const URL_TRACKER_DOCS = 'https://github.com/MabzGamesStudio/VibeShare/blob/main/docs/ETHEREUM.md';

export interface UrlTrackerPanelProps {
  /** The node's full current config; the URL tracker values live under config.urlTracker. */
  config: Record<string, unknown>;
  /** Kept for symmetry with other Settings panels; the Settings fields above save the config. */
  save?: (patch: Record<string, unknown>) => Promise<void>;
}

interface TrackerSettings {
  enabled: boolean;
  ethereumAddress: string;
  contractAddress: string;
  rpcUrl: string;
  chainId: number;
}

function readTrackerSettings(config: Record<string, unknown>): TrackerSettings {
  const raw = config.urlTracker;
  const tracker = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const chainId = Number(tracker.chainId);
  return {
    enabled: tracker.enabled === true,
    ethereumAddress: typeof tracker.ethereumAddress === 'string' ? tracker.ethereumAddress.trim() : '',
    contractAddress: typeof tracker.contractAddress === 'string' ? tracker.contractAddress.trim() : '',
    rpcUrl: typeof tracker.rpcUrl === 'string' ? tracker.rpcUrl.trim() : '',
    chainId: Number.isInteger(chainId) && chainId > 0 ? chainId : 0,
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Contract addresses are 20-byte addresses (not arbitrary public keys). */
function trackerContractAddress(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(text) && !/^[0-9a-fA-F]{40}$/.test(text)) return undefined;
  return normalizeEthereumAddress(text);
}

function readPublicUrl(config: Record<string, unknown>): string {
  return typeof config.publicUrl === 'string' ? config.publicUrl.trim() : '';
}

export function UrlTrackerPanel({ config }: UrlTrackerPanelProps) {
  const [, notify] = useToast();
  const settings = readTrackerSettings(config);
  const configuredAddress = normalizeEthereumAddress(settings.ethereumAddress);
  const configuredContract = trackerContractAddress(settings.contractAddress);
  const chainId = settings.chainId;
  const rpcValid = isHttpUrl(settings.rpcUrl);
  const fieldsReady = Boolean(configuredAddress && configuredContract && rpcValid && chainId > 0);
  const publicUrl = readPublicUrl(config);

  const missing = [
    !configuredAddress ? 'Ethereum address is missing or invalid' : '',
    !configuredContract ? 'contract address is missing or invalid' : '',
    !rpcValid ? 'RPC URL is missing or invalid' : '',
    chainId <= 0 ? 'chain id is missing or invalid' : '',
  ].filter(Boolean);

  const [wallet, setWallet] = useState<EthereumWalletConnection | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [entry, setEntry] = useState<UrlTrackerEntry | null>(null);
  const [urlsText, setUrlsText] = useState('');
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'lock' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [lockAcknowledged, setLockAcknowledged] = useState(false);
  const readSeq = useRef(0);
  const hasWallet = hasEthereumWallet();
  const parsed = useMemo(() => parseTrackerUrls(urlsText), [urlsText]);
  const locked = entry?.locked === true;
  const accountMatches = Boolean(wallet && configuredAddress && urlTrackerAddressesMatch(configuredAddress, wallet.address));
  const chainMatches = Boolean(wallet && chainId > 0 && wallet.chainId === chainId);
  const entryLoaded = entry !== null;

  const readRecord = useCallback(async () => {
    if (!fieldsReady || !configuredAddress || !configuredContract) return;
    const seq = ++readSeq.current;
    setReading(true);
    setReadError(null);
    try {
      const record = await readUrlTrackerRecordFromRpc(settings.rpcUrl, chainId, configuredContract, configuredAddress);
      if (seq !== readSeq.current) return;
      setEntry(record);
      setUrlsText(record.urls);
    } catch (error) {
      if (seq !== readSeq.current) return;
      setReadError(walletErrorMessage(error, 'Could not read the on-chain URL record through the configured RPC URL.'));
    } finally {
      if (seq === readSeq.current) setReading(false);
    }
  }, [fieldsReady, configuredAddress, configuredContract, settings.rpcUrl, chainId]);

  // Reload the record whenever the configured identity/contract/RPC changes (and once on
  // load), even before a wallet is connected: reads go through the configured JSON-RPC URL.
  const trackerKey = `${configuredAddress ?? ''}|${configuredContract ?? ''}|${settings.rpcUrl}|${chainId}`;
  useEffect(() => {
    readSeq.current += 1;
    setEntry(null);
    setUrlsText('');
    setReadError(null);
    setActionError(null);
    setStatus(null);
    setTxHash(null);
    setLockAcknowledged(false);
    if (!fieldsReady) {
      setReading(false);
      return;
    }
    void readRecord();
  }, [trackerKey, fieldsReady, readRecord]);

  const connect = async () => {
    if (connecting) return;
    setConnecting(true);
    setWalletError(null);
    try {
      const connected = await connectEthereumWallet();
      setWallet(connected);
      if (fieldsReady) await readRecord();
    } catch (error) {
      const message = walletErrorMessage(error, 'Could not connect the Ethereum wallet.');
      setWalletError(message);
      notify(message);
    } finally {
      setConnecting(false);
    }
  };

  const addPublicUrl = () => {
    if (!publicUrl) return;
    const current = urlsText
      .split(/[\n,]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (!current.includes(publicUrl)) setUrlsText([...current, publicUrl].join(', '));
  };

  const baseWritable = fieldsReady && entryLoaded && !locked && !busy;
  const canSave = baseWritable && Boolean(wallet) && accountMatches && chainMatches && parsed.invalid.length === 0;
  const canLock = baseWritable && Boolean(wallet) && accountMatches && chainMatches && lockAcknowledged;

  const walletProblem = !wallet
    ? null
    : configuredAddress && !accountMatches
      ? `Connected wallet ${wallet.address} does not match this node's configured Ethereum address ${configuredAddress}. Switch accounts in your wallet; on-chain updates are disabled.`
      : chainId > 0 && !chainMatches
        ? `Connected wallet is on chain ${wallet.chainId}, but this node is configured for chain ${chainId}. Switch networks; on-chain updates are disabled.`
        : null;

  const saveUrls = async () => {
    if (!wallet || !configuredContract || !canSave) return;
    setBusy('save');
    setActionError(null);
    setStatus(null);
    setTxHash(null);
    try {
      const result = await setUrlTrackerUrls(wallet, configuredContract, urlsText, { confirmations: 1 });
      setTxHash(result.hash);
      setStatus('URLs saved on-chain.');
      setEntry((previous) => ({
        urls: formatTrackerUrls(parsed.urls),
        updatedAt: Math.floor(Date.now() / 1000),
        locked: previous?.locked ?? false,
      }));
      setUrlsText(formatTrackerUrls(parsed.urls));
      notify('URLs saved on-chain.');
      await readRecord();
    } catch (error) {
      const message = walletErrorMessage(error, 'The URL update could not be sent.');
      setActionError(message);
      notify(message);
    } finally {
      setBusy(null);
    }
  };

  const lockEdits = async () => {
    if (!wallet || !configuredContract || !canLock || !entry) return;
    const confirmed = window.confirm(
      `Permanently lock the URL record for ${configuredAddress} at ${configuredContract} on chain ${chainId}? ` +
        'This cannot be undone: no one, including this wallet, will be able to change or clear its on-chain URLs again.'
    );
    if (!confirmed) return;
    setBusy('lock');
    setActionError(null);
    setStatus(null);
    setTxHash(null);
    try {
      const result = await lockUrlTrackerEdits(wallet, configuredContract, { confirmations: 1 });
      setTxHash(result.hash);
      setStatus('Edit privileges locked permanently on-chain.');
      setEntry({ ...entry, locked: true });
      setLockAcknowledged(false);
      notify('Edit privileges permanently locked on-chain.');
      await readRecord();
    } catch (error) {
      const message = walletErrorMessage(error, 'The lock transaction could not be sent.');
      setActionError(message);
      notify(message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card form-stack">
      <div>
        <h3>Ethereum URL tracker</h3>
        <p className="small muted">
          Publish the comma-separated URLs clients may use to reach this node, and optionally lock the record permanently. The browser wallet signs
          and sends the transaction after its own approval; the node never receives the wallet&apos;s keys or signs Ethereum transactions itself. The
          contract holds no ETH — only network gas is spent.
        </p>
      </div>

      <dl className="kv">
        <dt>Tracking</dt>
        <dd>{settings.enabled ? <span className="badge ok">Enabled</span> : <span className="badge">Disabled</span>}</dd>
        <dt>Ethereum address</dt>
        <dd className="mono tiny">{configuredAddress ?? settings.ethereumAddress ?? 'Not set'}</dd>
        <dt>Contract</dt>
        <dd className="mono tiny">{configuredContract ?? settings.contractAddress ?? 'Not set'}</dd>
        <dt>Chain id</dt>
        <dd>{chainId > 0 ? chainId : 'Not set'}</dd>
        <dt>RPC URL</dt>
        <dd className="mono tiny">{settings.rpcUrl || 'Not set'}</dd>
      </dl>

      {!settings.enabled && (
        <div className="banner info small">
          <AlertTriangle size={16} />
          <div>
            URL tracking is disabled. Enable it and set the fields in the Settings group above so the node advertises this URL record in its signed
            <code> /v1/info</code>. You can still inspect and publish the on-chain record here.
          </div>
        </div>
      )}
      {missing.length > 0 && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>
            URL tracking is not ready: {missing.join('; ')}. Set the URL tracker fields in the Settings group above, save, and return to this panel.
          </div>
        </div>
      )}
      <p className="hint">
        Deploy the tracker contract and configure it in Settings first. Contract deployment and wallet setup are documented in{' '}
        <a href={URL_TRACKER_DOCS} target="_blank" rel="noreferrer">
          docs/ETHEREUM.md <ExternalLink size={12} />
        </a>
        .
      </p>

      <div className="row between">
        <div className="row">
          <button type="button" className="small" onClick={() => void connect()} disabled={!hasWallet || connecting}>
            {connecting ? <Spinner /> : <Wallet size={14} />} {connecting ? 'Connecting…' : wallet ? 'Reconnect wallet' : 'Connect wallet'}
          </button>
          {wallet && <span className="badge ok">Wallet connected</span>}
        </div>
        <button
          type="button"
          className="small"
          title="Refresh: read the on-chain URL record again"
          aria-label="Refresh the on-chain URL record"
          onClick={() => void readRecord()}
          disabled={!fieldsReady || reading || busy !== null}
        >
          {reading ? <Spinner /> : <RefreshCw size={14} />} Read on-chain record
        </button>
      </div>
      {!hasWallet && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>{NO_ETHEREUM_WALLET_MESSAGE}</div>
        </div>
      )}
      {walletError && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>{walletError}</div>
        </div>
      )}
      {wallet && (
        <dl className="kv">
          <dt>Connected account</dt>
          <dd className="mono tiny">{wallet.address}</dd>
          <dt>Wallet chain</dt>
          <dd>Chain {wallet.chainId}</dd>
        </dl>
      )}
      {walletProblem && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>{walletProblem}</div>
        </div>
      )}

      {readError && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>{readError}</div>
        </div>
      )}
      {entry && (
        <dl className="kv">
          <dt>On-chain record</dt>
          <dd>
            {entry.locked ? <span className="badge warn">Locked — no further edits</span> : <span className="badge ok">Unlocked</span>}
          </dd>
          <dt>Updated</dt>
          <dd>{entry.updatedAt > 0 ? new Date(entry.updatedAt * 1000).toLocaleString() : 'Never updated'}</dd>
          <dt>URLs on-chain</dt>
          <dd className="mono tiny">{entry.urls || 'No URLs yet'}</dd>
        </dl>
      )}
      {!entry && fieldsReady && !reading && !readError && <span className="hint">Reading the on-chain record…</span>}

      <label className="field">
        URLs to publish (comma-separated http/https links)
        <textarea
          className="mono"
          rows={5}
          value={urlsText}
          disabled={!fieldsReady || busy !== null}
          readOnly={locked}
          spellCheck={false}
          placeholder="https://cdn.example.com, https://mirror.example.com"
          onChange={(event) => setUrlsText(event.target.value)}
        />
        <span className="hint">
          The contract stores one comma-separated string. Duplicates are removed; entries that are not http(s) URLs are rejected before the wallet is
          asked to send anything. Clearing the list is allowed until the record is locked.
        </span>
      </label>
      {parsed.invalid.length > 0 && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>
            Not valid http(s) URLs: <span className="mono tiny">{parsed.invalid.join(', ')}</span>. Remove or fix these entries before saving.
          </div>
        </div>
      )}
      {publicUrl && (
        <div className="row">
          <button type="button" className="small" onClick={addPublicUrl} disabled={!fieldsReady || locked || busy !== null}>
            <Link2 size={14} /> Use this node&apos;s public URL
          </button>
          <span className="hint mono tiny">{publicUrl}</span>
        </div>
      )}

      {locked && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>
            This URL record is permanently locked on-chain. No wallet can change or clear it now; to move to new URLs, publish and lock a new record
            from a new Ethereum address.
          </div>
        </div>
      )}
      {entry && !locked && (
        <label className="row small">
          <input
            type="checkbox"
            checked={lockAcknowledged}
            disabled={!baseWritable}
            onChange={(event) => setLockAcknowledged(event.target.checked)}
          />
          <span>I understand that locking permanently removes the ability to edit this URL record on-chain. This cannot be undone.</span>
        </label>
      )}
      <p className="hint">
        You can keep changing the URL list for as long as the record is unlocked. Lock only when you are finished or if you believe the wallet key may
        be exposed: locking eliminates edit privileges forever, while the addresses that already hold the old URL remain a risk. Move to a new
        address and lock the old record when rotating a compromised identity.
      </p>
      {status && (
        <div className="banner info small" role="status">
          <Check size={16} />
          <div>
            {status}
            {txHash && (
              <>
                {' '}
                Transaction: <span className="mono tiny">{txHash}</span>
              </>
            )}
          </div>
        </div>
      )}
      {actionError && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>{actionError}</div>
        </div>
      )}
      {!wallet && fieldsReady && (
        <span className="hint">Connect the configured Ethereum address before saving or locking the on-chain record.</span>
      )}
      <div className="row">
        <button type="button" className="primary" onClick={() => void saveUrls()} disabled={!canSave}>
          {busy === 'save' ? <Spinner /> : <Save size={16} />} {busy === 'save' ? 'Saving…' : 'Save URLs on-chain'}
        </button>
        <button type="button" className="danger" onClick={() => void lockEdits()} disabled={!canLock}>
          {busy === 'lock' ? <Spinner /> : <Lock size={16} />} {busy === 'lock' ? 'Locking…' : 'Lock edit privileges permanently'}
        </button>
      </div>
      <p className="hint">
        Saving or locking sends a transaction from your browser wallet. You pay network gas; no ETH is transferred to VibeShare or any other account.
        On-chain URL records are public and remain public after locking. Clients consider a new URL only after their configured trust delay, so keep
        the old address reachable until they refresh.
      </p>
    </div>
  );
}
