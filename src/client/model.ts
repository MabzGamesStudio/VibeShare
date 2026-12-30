// What a client keeps, independent of where it keeps it: files for the desktop and
// command-line client, IndexedDB for the web client. Browser-safe.
import type {
  ExternalPublishRequest,
  HistoryItem,
  Job,
  LibraryItem,
  NodeEntry,
  PublishRequest,
  SavedState,
  SearchHistoryItem,
  Settings,
  Subscription,
  ToastMessage,
} from '../shared/clientapi.js';
import type { BloomFilterData } from '../shared/bloom.js';
import { defaultSettings } from '../shared/clientdefaults.js';
import type { Identity, IdentityAlgorithm } from '../shared/crypto.js';
import { base32Decode, base32Encode } from '../shared/encoding.js';
import type { StoredAccount } from '../shared/nodeclient.js';
import type { ProfileAccess, SealedBlob } from '../shared/profiles.js';
import type { StoredReceipt } from './receipts.js';

/** The saved form of the seen-content bloom filters of one profile. */
export interface BloomData {
  selected?: BloomFilterData;
  preview?: BloomFilterData;
  /** The filter carried inside search and explore requests. */
  search?: BloomFilterData;
  /** The account's much larger filter, kept long term on search nodes. */
  account?: BloomFilterData;
  /** The old single node filter, read as the search filter until it is saved again. */
  node?: BloomFilterData;
}

/** No saved cids and no collections yet. */
export function emptySavedState(): SavedState {
  return { collections: [], items: [] };
}

/** The private input a publish job can be retried from; never exposed by `/api/jobs`. */
export type JobPayload =
  | { kind: 'publish'; request: PublishRequest }
  | { kind: 'external'; request: ExternalPublishRequest };

/** A job as the client keeps it: the public Job view plus its retry payload. */
export interface StoredJob extends Job {
  payload?: JobPayload;
}

/** One profile of the client: its own nodes, settings, history and client id. */
export interface ProfileRecord {
  id: string;
  name: string;
  /** public: anyone using this client may switch to it; password: username + password. */
  access: ProfileAccess;
  /**
   * Hidden profiles do not appear in the profile list at all, and everything below
   * (name included) is only stored inside `sealed` — encrypted with the profile's
   * password. The plaintext fields stay empty at rest.
   */
  hidden?: boolean;
  /** The encrypted data of a hidden profile. */
  sealed?: SealedBlob;
  /** The profile's own client id (its key seed, base32). */
  identitySeed: string;
  /** The key algorithm of that seed (absent on profiles made before ML-DSA). */
  identityAlgorithm?: IdentityAlgorithm;
  nodes: NodeEntry[];
  settings: Settings;
  subscriptions: Subscription[];
  library: LibraryItem[];
  history: HistoryItem[];
  /** The profile's saved cids and their collections. */
  saved: SavedState;
  /** The profile's search history (what the search bar suggests from). */
  searchHistory: SearchHistoryItem[];
  /** The profile's saved toast messages (kept only while the user wants it). */
  toasts: ToastMessage[];
  /** The profile's publish jobs, including their private retry payloads. */
  jobs: StoredJob[];
  /** The profile's bloom filters of seen content. */
  blooms: BloomData;
}

/** What a profile keeps; the payload sealed inside a hidden profile's blob. */
export interface ProfilePayload {
  name: string;
  identitySeed: string;
  identityAlgorithm?: IdentityAlgorithm;
  nodes: NodeEntry[];
  settings: Settings;
  subscriptions: Subscription[];
  library: LibraryItem[];
  history: HistoryItem[];
  saved: SavedState;
  searchHistory: SearchHistoryItem[];
  /** Saved toast messages (only kept while the user has that on). */
  toasts: ToastMessage[];
  jobs: StoredJob[];
  blooms: BloomData;
}

export interface ClientData {
  /** The active profile's data (what the client uses); mirrored into `profiles` on switch. */
  nodes: NodeEntry[];
  settings: Settings;
  subscriptions: Subscription[];
  library: LibraryItem[];
  history: HistoryItem[];
  /** The active profile's saved cids and their collections. */
  saved: SavedState;
  /** The active profile's search history (what the search bar suggests from). */
  searchHistory: SearchHistoryItem[];
  /** The active profile's saved toast messages (kept only while the user wants it). */
  toasts: ToastMessage[];
  /** The active profile's publish jobs, with their private retry payloads. */
  jobs: StoredJob[];
  /** The active profile's bloom filters of seen content. */
  blooms: BloomData;
  /** Every profile of this client. Empty = the implicit single profile. */
  profiles: ProfileRecord[];
  /** The id of the profile whose data fills the fields above. */
  activeProfile: string;
}

export function emptyClientData(): ClientData {
  return {
    nodes: [],
    settings: defaultSettings(),
    subscriptions: [],
    library: [],
    history: [],
    saved: emptySavedState(),
    searchHistory: [],
    toasts: [],
    jobs: [],
    blooms: {},
    profiles: [],
    activeProfile: 'main',
  };
}

/**
 * The form of the data that is saved: hidden profiles never keep plaintext there.
 * Their fields (name, client id, nodes, settings, history) live only inside the
 * sealed blob, and while a hidden profile is active the live fields are left out
 * too — they are sealed into its blob on every change instead.
 */
export function prepareClientSave(data: ClientData): ClientData {
  const hiddenActive = data.profiles?.some((profile) => profile.id === data.activeProfile && profile.hidden) ?? false;
  return {
    ...data,
    nodes: hiddenActive ? [] : data.nodes,
    settings: hiddenActive ? defaultSettings() : data.settings,
    subscriptions: hiddenActive ? [] : data.subscriptions,
    library: hiddenActive ? [] : data.library,
    history: hiddenActive ? [] : data.history,
    saved: hiddenActive ? emptySavedState() : (data.saved ?? emptySavedState()),
    searchHistory: hiddenActive ? [] : (data.searchHistory ?? []),
    toasts: hiddenActive ? [] : (data.toasts ?? []),
    jobs: hiddenActive ? [] : (data.jobs ?? []),
    blooms: hiddenActive ? {} : data.blooms,
    profiles: (data.profiles ?? []).map((profile) =>
      profile.hidden
        ? {
            ...profile,
            name: '',
            identitySeed: '',
            nodes: [],
            settings: defaultSettings(),
            subscriptions: [],
            library: [],
            history: [],
            saved: emptySavedState(),
            searchHistory: [],
            toasts: [],
            jobs: [],
            blooms: {},
          }
        : profile
    ),
  };
}

/** A document held in memory and saved shortly after each `changed()`. */
export interface Doc<T> {
  data: T;
  changed(): void;
  /** Applied to the copy that is written out (e.g. to seal hidden profiles at rest). */
  prepare?: (data: T) => T;
}

export interface ClientStoreLike {
  readonly data: Doc<ClientData>;
  readonly accounts: Doc<{ accounts: Record<string, StoredAccount> }>;
  /** Payment receipts kept on this device (see client/receipts.ts). */
  readonly receipts: Doc<{ receipts: StoredReceipt[] }>;
  identity: Identity;
  changed(): void;
  replaceIdentity(seed: Uint8Array, algorithm?: IdentityAlgorithm): Identity;
  /** While a hidden profile is active its id is not kept in the clear at rest. */
  hideIdentity?(): void | Promise<void>;
}

/** Downloaded chunks, kept up to a size limit so rewatching and seeking cost nothing. */
export interface ChunkStore {
  get(id: string): Promise<Buffer | null>;
  put(id: string, data: Buffer): Promise<void>;
  usage(): { bytes: number; chunks: number };
  clear(): Promise<void>;
}

/** A file the GUI handed over for publishing. */
export interface UploadedFile {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface UploadStore {
  get(fileId: string): Promise<UploadedFile>;
  remove(fileId: string): Promise<void>;
  /** Takes bytes (e.g. pulled from a URL) as a file to publish. */
  put(data: Uint8Array): Promise<{ fileId: string; size: number }>;
  /** Streams bytes in (large downloads from a URL), when the host supports it. */
  putStream?(stream: ReadableStream<Uint8Array>): Promise<{ fileId: string; size: number }>;
}

const SEED_PREFIX = 'vibeshare-seed-';

export function formatSeed(seed: Uint8Array, algorithm: IdentityAlgorithm = 'ed25519'): string {
  const marker = algorithm === 'ml-dsa-87' ? 'ml-dsa-87-' : '';
  return SEED_PREFIX + marker + base32Encode(seed);
}

/** Reads a backup, including the key algorithm it was made for (old backups are Ed25519). */
export function parseSeedInfo(text: string): { seed: Uint8Array; algorithm: IdentityAlgorithm } {
  const clean = text.trim().toLowerCase().replace(/\s+/g, '');
  if (!clean.startsWith(SEED_PREFIX)) throw new Error('A backup starts with vibeshare-seed-');
  const body = clean.slice(SEED_PREFIX.length);
  const pqc = body.startsWith('ml-dsa-87-');
  const seed = base32Decode(pqc ? body.slice('ml-dsa-87-'.length) : body);
  if (seed.length !== 32) throw new Error('The backup is incomplete');
  return { seed, algorithm: pqc ? 'ml-dsa-87' : 'ed25519' };
}

export function parseSeed(text: string): Uint8Array {
  return parseSeedInfo(text).seed;
}
