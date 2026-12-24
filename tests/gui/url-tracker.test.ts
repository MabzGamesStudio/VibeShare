// The shared Ethereum wallet helper and the admin URL tracker panel. These source-level
// checks pin the contract: the injected EIP-1193 wallet signs every write (no key
// material is accepted), the panel reads the on-chain record through JSON-RPC, checks
// the connected account/chain against the node config, calls setUrls/lockEdits, and
// requires an acknowledgement + browser confirmation before the irreversible lock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const wallet = read('gui/src/ethereumWallet.ts');
const panel = read('gui/src/admin/UrlTrackerPanel.tsx');
const admin = read('gui/src/admin/AdminApp.tsx');
const shared = read('src/shared/ethereum.ts');

describe('shared Ethereum wallet helper', () => {
  it('connects an injected EIP-1193 wallet through BrowserProvider and requests accounts', () => {
    assert.match(wallet, /import \{[\s\S]*?BrowserProvider[\s\S]*?\} from 'ethers';/);
    assert.match(wallet, /export interface InjectedEthereumProvider extends Eip1193Provider/);
    assert.match(wallet, /declare global \{[\s\S]*?interface Window \{[\s\S]*?ethereum\?: InjectedEthereumProvider;/);
    assert.match(wallet, /export function hasEthereumWallet\(\): boolean \{[\s\S]*?typeof window !== 'undefined'[\s\S]*?window\.ethereum\?\.request/);
    assert.match(wallet, /export async function connectEthereumWallet\(\): Promise<EthereumWalletConnection>/);
    assert.match(wallet, /const provider = new BrowserProvider\(ethereum\);/);
    assert.match(wallet, /provider\.send\('eth_requestAccounts', \[\]\)/);
    assert.match(wallet, /provider\.getSigner\(selected\)/);
    assert.match(wallet, /provider\.getNetwork\(\)/);
    assert.match(wallet, /signer\.getAddress\(\)/);
    assert.match(wallet, /NO_ETHEREUM_WALLET_MESSAGE/);
    assert.match(wallet, /throw new Error\(walletErrorMessage\(error, 'The wallet did not allow this page to connect\.'\)\)/);
    assert.match(wallet, /return \{ address, chainId, provider, signer \};/);
  });

  it('never accepts key material or bypasses the wallet confirmation with raw signing', () => {
    for (const forbidden of [/privateKey/i, /private_key/i, /mnemonic/i, /seedPhrase/i, /seed phrase/i, /signingKey/i, /new Wallet\(/, /Wallet\.from/]) {
      assert.doesNotMatch(wallet, forbidden, `wallet helper must not contain ${forbidden}`);
    }
    for (const forbidden of [/privateKey/i, /private_key/i, /mnemonic/i, /seedPhrase/i, /seed phrase/i, /type=["']password["']/i]) {
      assert.doesNotMatch(panel, forbidden, `URL tracker panel must not ask for ${forbidden}`);
    }
    assert.doesNotMatch(wallet, /sendTransaction\(|signTransaction\(|eth_sendTransaction|eth_sign|personal_sign/);
    // The only write path is a contract method call on the connected signer.
    assert.match(wallet, /const tracker = urlTrackerContract\(contract, wallet\.signer\);/);
    assert.ok(wallet.includes('shows the transaction for approval'));
  });

  it('validates addresses/URLs with the shared helpers and reads via the connected signer or JSON-RPC', () => {
    assert.match(wallet, /from '\.\.\/\.\.\/src\/shared\/ethereum';/);
    assert.match(wallet, /export \{ formatTrackerUrls, normalizeEthereumAddress, parseTrackerUrls, readUrlTrackerEntry, urlTrackerContract, urlTrackerProvider \};/);
    assert.match(wallet, /function requireTrackerAddress\(value: unknown\): string \{[\s\S]*?normalizeEthereumAddress\(value\)/);
    assert.match(wallet, /function requireContractAddress\(value: unknown\): string \{[\s\S]*?\/\^0x\[0-9a-fA-F\]\{40\}\$\//);
    assert.match(wallet, /export function urlTrackerAddressesMatch\(configured: unknown, connected: unknown\): boolean \{[\s\S]*?normalizeEthereumAddress\(configured\)[\s\S]*?normalizeEthereumAddress\(connected\)/);
    assert.match(wallet, /export async function readUrlTrackerRecordFromRpc\([\s\S]*?const provider = urlTrackerProvider\(requireRpcUrl\(rpcUrl\), chainId\);[\s\S]*?return readUrlTrackerEntry\(provider, contract, account\);/);
    assert.match(wallet, /export async function readUrlTrackerRecord\([\s\S]*?return readUrlTrackerEntry\(wallet\.signer, contract, account\);/);
    assert.match(wallet, /const parsed = parseTrackerUrls\(typeof urls === 'string' \? urls : urls\.join\(','\)\);/);
    assert.match(wallet, /if \(parsed\.invalid\.length\) \{[\s\S]*?Invalid URL entries/);
    assert.match(wallet, /formatTrackerUrls\(parsed\.urls\)/);
    assert.match(shared, /function getEntry\(address account\) view returns/);
    assert.match(shared, /contract\.getEntry\(address\)/);
  });

  it('sends setUrls and lockEdits through the wallet, waits for the receipt, and supports address matching', () => {
    assert.match(wallet, /export async function setUrlTrackerUrls\([\s\S]*?urls: string \| readonly string\[\],[\s\S]*?options: UrlTrackerWriteOptions = \{\}/);
    assert.match(wallet, /tracker\.setUrls\(formatTrackerUrls\(parsed\.urls\)\)/);
    assert.match(wallet, /export async function lockUrlTrackerEdits\([\s\S]*?options: UrlTrackerWriteOptions = \{\}/);
    assert.match(wallet, /tracker\.lockEdits\(\)/);
    assert.match(wallet, /transaction\.wait\(confirmations\)/);
    assert.match(wallet, /waitForReceipt !== false/);
    assert.match(wallet, /return \{ hash: transaction\.hash, receipt, urls: parsed\.urls \};/);
    assert.match(wallet, /return \{ hash: transaction\.hash, receipt \};/);
    assert.match(wallet, /export interface UrlTrackerTransactionResult \{[\s\S]*?hash: string;[\s\S]*?receipt: TransactionReceipt \| null;/);
  });
});

describe('admin URL tracker panel', () => {
  it('reads config.urlTracker safely and explains how the Settings fields configure it', () => {
    assert.match(panel, /export interface UrlTrackerPanelProps \{[\s\S]*?config: Record<string, unknown>;[\s\S]*?save\?: \(patch: Record<string, unknown>\) => Promise<void>;/);
    assert.match(panel, /export function UrlTrackerPanel\(\{ config \}: UrlTrackerPanelProps\)/);
    assert.match(panel, /function readTrackerSettings\(config: Record<string, unknown>\): TrackerSettings/);
    assert.match(panel, /const raw = config\.urlTracker;/);
    assert.match(panel, /typeof raw === 'object' && !Array\.isArray\(raw\)/);
    assert.match(panel, /const configuredAddress = normalizeEthereumAddress\(settings\.ethereumAddress\);/);
    assert.match(panel, /const configuredContract = trackerContractAddress\(settings\.contractAddress\);/);
    assert.ok(panel.includes('<dt>Ethereum address</dt>'));
    assert.ok(panel.includes('<dt>Contract</dt>'));
    assert.ok(panel.includes('<dt>Chain id</dt>'));
    assert.ok(panel.includes('<dt>RPC URL</dt>'));
    assert.ok(panel.includes('URL tracking is not ready:'));
    assert.ok(panel.includes('Set the URL tracker fields in the Settings group above'));
    assert.ok(panel.includes('URL tracking is disabled.'));
    assert.ok(panel.includes('settings.enabled'));
  });

  it('reads the record automatically through RPC and offers a Read on-chain record refresh', () => {
    assert.match(panel, /const readRecord = useCallback\(async \(\) => \{[\s\S]*?readUrlTrackerRecordFromRpc\(settings\.rpcUrl, chainId, configuredContract, configuredAddress\)[\s\S]*?setEntry\(record\);[\s\S]*?setUrlsText\(record\.urls\);/);
    assert.match(panel, /useEffect\(\(\) => \{[\s\S]*?void readRecord\(\);[\s\S]*?\}, \[trackerKey, fieldsReady, readRecord\]\);/);
    assert.match(panel, /const connected = await connectEthereumWallet\(\);[\s\S]*?setWallet\(connected\);[\s\S]*?await readRecord\(\);/);
    assert.match(panel, /onClick=\{\(\) => void readRecord\(\)\}/);
    assert.ok(panel.includes('Read on-chain record'));
    assert.ok(panel.includes('Refresh: read the on-chain URL record again'));
    assert.ok(panel.includes('reading ? <Spinner /> : <RefreshCw size={14} />'));
    assert.ok(panel.includes('entry.updatedAt'));
    assert.ok(panel.includes('Never updated'));
    assert.ok(panel.includes('Locked — no further edits'));
    assert.ok(panel.includes('Unlocked'));
    assert.ok(panel.includes('entry.urls'));
  });

  it('shows the connected account and chain, and disables writes for missing wallet or mismatched account/chain', () => {
    assert.match(panel, /const \[wallet, setWallet\] = useState<EthereumWalletConnection \| null>\(null\);/);
    assert.match(panel, /const connected = await connectEthereumWallet\(\);/);
    assert.ok(panel.includes('Connect wallet'));
    assert.ok(panel.includes('Reconnect wallet'));
    assert.ok(panel.includes('const hasWallet = hasEthereumWallet();'));
    assert.ok(panel.includes('disabled={!hasWallet || connecting}'));
    assert.ok(panel.includes('wallet.address'));
    assert.ok(panel.includes('wallet.chainId'));
    assert.ok(panel.includes('<dt>Connected account</dt>'));
    assert.ok(panel.includes('<dt>Wallet chain</dt>'));
    assert.match(panel, /const accountMatches = Boolean\(wallet && configuredAddress && urlTrackerAddressesMatch\(configuredAddress, wallet\.address\)\);/);
    assert.match(panel, /const chainMatches = Boolean\(wallet && chainId > 0 && wallet\.chainId === chainId\);/);
    assert.ok(panel.includes('does not match this node'));
    assert.ok(panel.includes('Switch accounts in your wallet; on-chain updates are disabled.'));
    assert.ok(panel.includes('configured for chain'));
    assert.ok(panel.includes('Switch networks; on-chain updates are disabled.'));
    assert.match(panel, /const canSave = baseWritable && Boolean\(wallet\) && accountMatches && chainMatches && parsed\.invalid\.length === 0;/);
    assert.match(panel, /const canLock = baseWritable && Boolean\(wallet\) && accountMatches && chainMatches && lockAcknowledged;/);
    assert.ok(panel.includes('disabled={!canSave}'));
    assert.ok(panel.includes('disabled={!canLock}'));
    assert.ok(panel.includes('NO_ETHEREUM_WALLET_MESSAGE'));
  });

  it('edits and validates comma-separated URLs, offers the node public URL and publishes via setUrls', () => {
    assert.match(panel, /const parsed = useMemo\(\(\) => parseTrackerUrls\(urlsText\), \[urlsText\]\);/);
    assert.ok(panel.includes('URLs to publish (comma-separated http/https links)'));
    assert.ok(panel.includes("Use this node&apos;s public URL"));
    assert.match(panel, /if \(!current\.includes\(publicUrl\)\) setUrlsText\(\[\.\.\.current, publicUrl\]\.join\(', '\)\);/);
    assert.ok(panel.includes('Not valid http(s) URLs:'));
    assert.ok(panel.includes('Save URLs on-chain'));
    assert.match(panel, /const result = await setUrlTrackerUrls\(wallet, configuredContract, urlsText, \{ confirmations: 1 \}\);/);
    assert.ok(panel.includes('setTxHash(result.hash)'));
    assert.ok(panel.includes('URLs saved on-chain.'));
    assert.match(panel, /setEntry\(\(previous\) => \(\{[\s\S]*?updatedAt: Math\.floor\(Date\.now\(\) \/ 1000\),[\s\S]*?locked: previous\?\.locked \?\? false,/);
    assert.ok(panel.includes('You can keep changing the URL list for as long as the record is unlocked.'));
    assert.ok(panel.includes('You pay network gas; no ETH is transferred'));
    assert.ok(panel.includes('URL_TRACKER_DOCS'));
    assert.ok(panel.includes("href={URL_TRACKER_DOCS}"));
    assert.ok(panel.includes("https://github.com/MabzGamesStudio/VibeShare/blob/main/docs/ETHEREUM.md"));
  });

  it('requires an acknowledgement and browser confirmation for the irreversible lock, then disables edits', () => {
    assert.ok(panel.includes('I understand that locking permanently removes the ability to edit this URL record on-chain. This cannot be undone.'));
    assert.match(panel, /checked=\{lockAcknowledged\}/);
    assert.ok(panel.includes('Lock edit privileges permanently'));
    assert.match(panel, /const confirmed = window\.confirm\([\s\S]*?Permanently lock the URL record[\s\S]*?This cannot be undone[\s\S]*?\);\s*if \(!confirmed\) return;/);
    assert.match(panel, /const result = await lockUrlTrackerEdits\(wallet, configuredContract, \{ confirmations: 1 \}\);/);
    assert.ok(panel.includes('Edit privileges locked permanently on-chain.'));
    assert.ok(panel.includes('readOnly={locked}'));
    assert.ok(panel.includes('This URL record is permanently locked on-chain.'));
    assert.match(panel, /Lock only when you are finished or if you believe the wallet key may\s+be exposed/);
    assert.match(panel, /disabled=\{!baseWritable\}/);
  });

  it('uses admin card/field/row/banner/badge classes and the toast hook', () => {
    assert.ok(panel.includes('import { useToast } from \'./AdminApp\';'));
    assert.ok(panel.includes('const [, notify] = useToast();'));
    for (const className of ['card form-stack', 'field', 'row', 'banner', 'badge']) {
      assert.ok(panel.includes(className), `panel should use the ${className} class`);
    }
    assert.ok(panel.includes('notify(\'URLs saved on-chain.\')'));
    assert.ok(panel.includes('notify(\'Edit privileges permanently locked on-chain.\')'));
  });
});

describe('admin settings wiring', () => {
  it('renders the panel as the extra content of the Ethereum URL tracker group on both node kinds', () => {
    assert.match(admin, /import \{ UrlTrackerPanel \} from '\.\/UrlTrackerPanel';/);
    assert.match(admin, /const URL_TRACKER_GROUP: FieldGroup = \{[\s\S]*?id: 'url-tracker'[\s\S]*?label: 'Ethereum URL tracker'[\s\S]*?extra: \(config\) => <UrlTrackerPanel config=\{config\} \/>/);
    assert.ok((admin.match(/\n  URL_TRACKER_GROUP,/g) ?? []).length >= 2, 'the group is in both provider and algorithm settings');
  });
});
