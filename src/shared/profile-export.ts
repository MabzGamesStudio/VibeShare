// The data exchanged when a profile is sent to another device: the export envelope
// (used by the export API and the dynamic QR transfer) and the list of selectable data
// groups. No media bytes or caches live here — only the profile's own account data.
import type {
  HistoryItem,
  LibraryItem,
  NodeEntry,
  SavedState,
  SearchHistoryItem,
  Settings,
  Subscription,
  ToastMessage,
} from './clientapi.js';
import type { IdentityAlgorithm } from './crypto.js';
import type { ProfileAccess } from './profiles.js';
import type { BloomFilterData } from './bloom.js';

export const PROFILE_EXPORT_FIELDS = [
  'identity',
  'nodes',
  'settings',
  'subscriptions',
  'library',
  'history',
  'saved',
  'searchHistory',
  'toasts',
  'blooms',
] as const;

export type ProfileExportField = (typeof PROFILE_EXPORT_FIELDS)[number];

/** The privacy/format label shown with each selectable data group. */
export const PROFILE_EXPORT_LABELS: Record<ProfileExportField, string> = {
  identity: 'Identity and private key',
  nodes: 'Nodes and connections',
  settings: 'Settings and preferences',
  subscriptions: 'Subscriptions',
  library: 'Library',
  history: 'Watch history',
  saved: 'Saved content',
  searchHistory: 'Search history',
  toasts: 'Toast messages',
  blooms: 'Seen-content filters',
};

export interface ProfileExportIdentity {
  /** The private account seed, in the same base32 form the client stores it. */
  seed: string;
  algorithm: IdentityAlgorithm;
}

/** Saved seen-content filters, in the shape the client keeps them. */
export interface ProfileExportBlooms {
  selected?: BloomFilterData;
  preview?: BloomFilterData;
  search?: BloomFilterData;
  account?: BloomFilterData;
  node?: BloomFilterData;
}

export interface ProfileExportData {
  identity?: ProfileExportIdentity;
  nodes?: NodeEntry[];
  settings?: Settings;
  subscriptions?: Subscription[];
  library?: LibraryItem[];
  history?: HistoryItem[];
  saved?: SavedState;
  searchHistory?: SearchHistoryItem[];
  toasts?: ToastMessage[];
  blooms?: ProfileExportBlooms;
}

export interface ProfileExportProfile {
  id: string;
  name: string;
  access: ProfileAccess;
  hidden?: boolean;
}

/**
 * The complete payload sent between devices. Version 1. `fields` says which groups
 * were selected; `data` carries only those groups. `profile` metadata and access are
 * always present (the access is a salted password hash, never the password itself).
 */
export interface ProfileExportEnvelope {
  format: 'vibeshare-profile';
  version: 1;
  exportedAt: string;
  profile: ProfileExportProfile;
  fields: ProfileExportField[];
  data: ProfileExportData;
}

export function isProfileExportField(value: unknown): value is ProfileExportField {
  return typeof value === 'string' && (PROFILE_EXPORT_FIELDS as readonly string[]).includes(value);
}

/** A shallow structural check the sender and receiver both apply before using an export. */
export function isProfileExportEnvelope(value: unknown): value is ProfileExportEnvelope {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as Partial<ProfileExportEnvelope>;
  if (envelope.format !== 'vibeshare-profile' || envelope.version !== 1) return false;
  if (!envelope.profile || typeof envelope.profile !== 'object' || typeof envelope.profile.name !== 'string') return false;
  if (!Array.isArray(envelope.fields) || !envelope.fields.every(isProfileExportField)) return false;
  if (!envelope.data || typeof envelope.data !== 'object') return false;
  return true;
}
