// Shared bridge to an EIP-1193 browser wallet (MetaMask and compatible wallets), used by
// the admin URL-tracker panel and the client's node-address cards. The wallet signs every
// transaction after its own confirmation UI; no key material is accepted or stored here.
import {
  BrowserProvider,
  type ContractTransactionResponse,
  type Eip1193Provider,
  type JsonRpcSigner,
  type TransactionReceipt,
} from 'ethers';
import {
  formatTrackerUrls,
  normalizeEthereumAddress,
  parseTrackerUrls,
  readUrlTrackerEntry,
  urlTrackerContract,
  urlTrackerProvider,
  type UrlTrackerEntry,
} from '../../src/shared/ethereum';

export { formatTrackerUrls, normalizeEthereumAddress, parseTrackerUrls, readUrlTrackerEntry, urlTrackerContract, urlTrackerProvider };
export type { UrlTrackerEntry };

/** The injected wallet API; EIP-1193 plus the optional events wallets commonly expose. */
export interface InjectedEthereumProvider extends Eip1193Provider {
  isMetaMask?: boolean;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
}

declare global {
  interface Window {
    ethereum?: InjectedEthereumProvider;
  }
}

export interface EthereumWalletConnection {
  /** Checksummed address of the wallet account currently selected by the viewer. */
  address: string;
  /** EVM chain id the wallet is connected to. */
  chainId: number;
  provider: BrowserProvider;
  signer: JsonRpcSigner;
}

export interface UrlTrackerTransactionResult {
  /** Hash of the transaction the wallet broadcast. */
  hash: string;
  /** The receipt after the requested confirmations, or null when not waited for. */
  receipt: TransactionReceipt | null;
  /** For setUrls: the canonical comma-separated URLs actually written. */
  urls?: string[];
}

export interface UrlTrackerWriteOptions {
  /** Confirmations to wait for (default 1). */
  confirmations?: number;
  /** Set false to return as soon as the wallet broadcasts, without waiting for a receipt. */
  waitForReceipt?: boolean;
}

export const NO_ETHEREUM_WALLET_MESSAGE =
  'No Ethereum wallet was found in this browser. Install a wallet such as MetaMask, or open this page in a wallet browser, then try again.';

/** True when the browser has an injected EIP-1193 wallet. */
export function hasEthereumWallet(): boolean {
  return typeof window !== 'undefined' && typeof window.ethereum?.request === 'function';
}

function injectedWallet(): InjectedEthereumProvider {
  if (!hasEthereumWallet() || !window.ethereum) throw new Error(NO_ETHEREUM_WALLET_MESSAGE);
  return window.ethereum;
}

function errorCode(error: unknown): string | number | undefined {
  const record = error as { code?: string | number; info?: { error?: { code?: string | number } } } | null;
  return record?.info?.error?.code ?? record?.code;
}

function rawWalletError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { shortMessage?: unknown; reason?: unknown; message?: unknown };
    return [record.shortMessage, record.reason, record.message].find((value): value is string => typeof value === 'string' && value.length > 0) ?? '';
  }
  return error === undefined || error === null ? '' : String(error);
}

/** Turns wallet/EIP-1193 errors into a short message an operator or client can act on. */
export function walletErrorMessage(error: unknown, fallback = 'The wallet request could not be completed.'): string {
  const code = errorCode(error);
  const message = rawWalletError(error);
  if (code === 4001 || code === 'ACTION_REJECTED' || /user rejected|user denied|rejected the request|action rejected/i.test(message)) {
    return 'The wallet request was rejected. Approve it in your wallet to continue.';
  }
  if (code === 4200 || /method .*not supported|unsupported method/i.test(message)) {
    return 'The wallet does not support this request.';
  }
  return message || fallback;
}

/**
 * Connects the injected wallet and returns its signer. The wallet asks the viewer to pick
 * and approve an account; if no wallet exists or approval is declined, this throws with a
 * clear message. Nothing is signed or sent here.
 */
export async function connectEthereumWallet(): Promise<EthereumWalletConnection> {
  const ethereum = injectedWallet();
  const provider = new BrowserProvider(ethereum);
  let accounts: unknown;
  try {
    accounts = await provider.send('eth_requestAccounts', []);
  } catch (error) {
    throw new Error(walletErrorMessage(error, 'The wallet did not allow this page to connect.'));
  }
  const selected = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0] : '';
  if (!selected) throw new Error('The wallet did not return an account. Unlock it and try again.');

  let signer: JsonRpcSigner;
  let chainId: number;
  let rawAddress: string;
  try {
    signer = await provider.getSigner(selected);
    const network = await provider.getNetwork();
    chainId = Number(network.chainId);
    rawAddress = await signer.getAddress();
  } catch (error) {
    throw new Error(walletErrorMessage(error, 'The wallet did not provide a usable account and network.'));
  }
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error('The wallet returned an invalid chain id.');
  const address = normalizeEthereumAddress(rawAddress);
  if (!address) throw new Error('The wallet returned an invalid Ethereum address.');
  return { address, chainId, provider, signer };
}

function requireTrackerAddress(value: unknown): string {
  const address = normalizeEthereumAddress(value);
  if (!address) throw new Error('The configured Ethereum address is not a valid address or public key.');
  return address;
}

function requireContractAddress(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(text) && !/^[0-9a-fA-F]{40}$/.test(text)) {
    throw new Error('The configured URL tracker contract address is not a valid Ethereum contract address.');
  }
  const address = normalizeEthereumAddress(text);
  if (!address) throw new Error('The configured URL tracker contract address is not a valid Ethereum contract address.');
  return address;
}

function requireRpcUrl(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('No Ethereum RPC URL is configured.');
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http');
  } catch {
    throw new Error('The configured Ethereum RPC URL is not an http(s) URL.');
  }
  return text;
}

/** Whether a configured Ethereum address and a connected wallet address are the same account. */
export function urlTrackerAddressesMatch(configured: unknown, connected: unknown): boolean {
  const left = normalizeEthereumAddress(configured);
  const right = normalizeEthereumAddress(connected);
  return Boolean(left && right && left === right);
}

/**
 * Reads the configured address's on-chain record through a JSON-RPC endpoint, so the
 * panel can show state before a wallet is connected. Throws when the RPC or contract fails.
 */
export async function readUrlTrackerRecordFromRpc(
  rpcUrl: string,
  chainId: number,
  contractAddress: string,
  ethereumAddress: string
): Promise<UrlTrackerEntry> {
  const contract = requireContractAddress(contractAddress);
  const account = requireTrackerAddress(ethereumAddress);
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error('The URL tracker chain id must be a positive integer.');
  const provider = urlTrackerProvider(requireRpcUrl(rpcUrl), chainId);
  return readUrlTrackerEntry(provider, contract, account);
}

/**
 * Reads one entry through the connected wallet's provider/signer. The entry belongs to
 * ethereumAddress when given, otherwise to the connected wallet account itself.
 */
export async function readUrlTrackerRecord(
  wallet: EthereumWalletConnection,
  contractAddress: string,
  ethereumAddress?: string
): Promise<UrlTrackerEntry> {
  const contract = requireContractAddress(contractAddress);
  const account = requireTrackerAddress(ethereumAddress ?? wallet.address);
  return readUrlTrackerEntry(wallet.signer, contract, account);
}

function waitOptions(options: UrlTrackerWriteOptions): { confirmations: number; wait: boolean } {
  const confirmations = Number.isFinite(options.confirmations) ? Math.max(1, Math.floor(Number(options.confirmations))) : 1;
  return { confirmations, wait: options.waitForReceipt !== false };
}

/**
 * Sends setUrls(commaSeparatedUrls) to the tracker via the connected wallet. The wallet
 * shows the transaction for approval; this waits for the receipt by default. Only valid
 * http(s) URLs are accepted, and they are sent as the contract's comma-separated format.
 */
export async function setUrlTrackerUrls(
  wallet: EthereumWalletConnection,
  contractAddress: string,
  urls: string | readonly string[],
  options: UrlTrackerWriteOptions = {}
): Promise<UrlTrackerTransactionResult> {
  if (!wallet?.signer) throw new Error('Connect an Ethereum wallet before updating the URL record.');
  const contract = requireContractAddress(contractAddress);
  const parsed = parseTrackerUrls(typeof urls === 'string' ? urls : urls.join(','));
  if (parsed.invalid.length) {
    throw new Error(`Invalid URL entries (only http(s) URLs can be stored): ${parsed.invalid.join(', ')}`);
  }
  const tracker = urlTrackerContract(contract, wallet.signer);
  let transaction: ContractTransactionResponse;
  try {
    transaction = (await tracker.setUrls(formatTrackerUrls(parsed.urls))) as ContractTransactionResponse;
  } catch (error) {
    throw new Error(walletErrorMessage(error, 'The wallet did not broadcast the URL update transaction.'));
  }
  const { confirmations, wait } = waitOptions(options);
  let receipt: TransactionReceipt | null = null;
  if (wait) {
    try {
      receipt = await transaction.wait(confirmations);
    } catch (error) {
      throw new Error(walletErrorMessage(error, 'The URL update transaction was not confirmed.'));
    }
  }
  return { hash: transaction.hash, receipt, urls: parsed.urls };
}

/**
 * Sends lockEdits() through the connected wallet. This permanently removes the entry's
 * edit privilege on-chain; the wallet shows the transaction, and it cannot be undone.
 */
export async function lockUrlTrackerEdits(
  wallet: EthereumWalletConnection,
  contractAddress: string,
  options: UrlTrackerWriteOptions = {}
): Promise<UrlTrackerTransactionResult> {
  if (!wallet?.signer) throw new Error('Connect an Ethereum wallet before locking the URL record.');
  const contract = requireContractAddress(contractAddress);
  const tracker = urlTrackerContract(contract, wallet.signer);
  let transaction: ContractTransactionResponse;
  try {
    transaction = (await tracker.lockEdits()) as ContractTransactionResponse;
  } catch (error) {
    throw new Error(walletErrorMessage(error, 'The wallet did not broadcast the lock transaction.'));
  }
  const { confirmations, wait } = waitOptions(options);
  let receipt: TransactionReceipt | null = null;
  if (wait) {
    try {
      receipt = await transaction.wait(confirmations);
    } catch (error) {
      throw new Error(walletErrorMessage(error, 'The lock transaction was not confirmed.'));
    }
  }
  return { hash: transaction.hash, receipt };
}
