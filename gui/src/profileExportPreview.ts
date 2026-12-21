// Reading a scanned profile export is untrusted input: the QR payload can be produced by
// anyone. isProfileExportEnvelope() is a shallow structural check, so this module guards
// every field it displays (access, arrays, saved state, settings) and reports
// "Unexpected format" instead of throwing. The raw envelope is still the only thing sent
// to the import endpoint; the client remains the final validator.
import {
  PROFILE_EXPORT_FIELDS,
  PROFILE_EXPORT_LABELS,
  isProfileExportEnvelope,
  isProfileExportField,
  type ProfileExportEnvelope,
  type ProfileExportField,
} from '../../src/shared/profile-export.js';

export const UNEXPECTED_FORMAT = 'Unexpected format' as const;

export interface ProfileExportRow {
  field: ProfileExportField;
  label: string;
  value: string;
  unexpected: boolean;
}

export interface ProfileExportPreview {
  /** A short display name; never used for the import request. */
  name: string;
  hidden: boolean;
  access: 'public' | 'password' | 'unknown';
  passwordProtected: boolean;
  /** ISO string only when it is a parseable date. */
  exportedAt: string | null;
  groups: { field: ProfileExportField; label: string }[];
  rows: ProfileExportRow[];
  identityIncluded: boolean;
  /** True when some part of the export could not be read as the expected shape. */
  unexpected: boolean;
}

export interface ParsedProfileExport {
  /** The raw, structurally valid envelope; the only value passed to /api/profiles/import. */
  envelope: ProfileExportEnvelope | null;
  preview: ProfileExportPreview | null;
  error: string | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function displayName(value: unknown, hidden: boolean): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) return hidden ? 'Hidden profile' : 'Unnamed profile';
  return name.length > 80 ? `${name.slice(0, 79)}…` : name;
}

function countArray(value: unknown, one: string, many = `${one}s`): string {
  if (value === undefined) return 'Not included';
  if (!Array.isArray(value)) return UNEXPECTED_FORMAT;
  return `${value.length.toLocaleString()} ${value.length === 1 ? one : many}`;
}

function previewRow(data: Record<string, unknown>, dataBroken: boolean, field: ProfileExportField): ProfileExportRow {
  const label = PROFILE_EXPORT_LABELS[field];
  if (dataBroken) return { field, label, value: UNEXPECTED_FORMAT, unexpected: true };
  let value: unknown;
  switch (field) {
    case 'identity':
      value = data.identity;
      return {
        field,
        label,
        value: value === undefined ? 'Not included' : record(value) ? 'Included — the private key travels in this export' : UNEXPECTED_FORMAT,
        unexpected: value !== undefined && !record(value),
      };
    case 'nodes':
      return rowFromCount(field, label, data.nodes, 'node', 'nodes');
    case 'settings':
      value = data.settings;
      return { field, label, value: value === undefined ? 'Not included' : record(value) ? 'Included' : UNEXPECTED_FORMAT, unexpected: value !== undefined && !record(value) };
    case 'subscriptions':
      return rowFromCount(field, label, data.subscriptions, 'subscription', 'subscriptions');
    case 'library':
      return rowFromCount(field, label, data.library, 'item', 'items');
    case 'history':
      return rowFromCount(field, label, data.history, 'watched item', 'watched items');
    case 'saved': {
      const saved = record(data.saved);
      if (data.saved === undefined) return { field, label, value: 'Not included', unexpected: false };
      if (!saved || !Array.isArray(saved.items) || !Array.isArray(saved.collections)) return { field, label, value: UNEXPECTED_FORMAT, unexpected: true };
      const items = `${saved.items.length.toLocaleString()} ${saved.items.length === 1 ? 'saved item' : 'saved items'}`;
      const collections = `${saved.collections.length.toLocaleString()} ${saved.collections.length === 1 ? 'collection' : 'collections'}`;
      return { field, label, value: `${items}, ${collections}`, unexpected: false };
    }
    case 'searchHistory':
      return rowFromCount(field, label, data.searchHistory, 'search', 'searches');
    case 'toasts':
      return rowFromCount(field, label, data.toasts, 'message', 'messages');
    case 'blooms':
      value = data.blooms;
      return { field, label, value: value === undefined ? 'Not included' : record(value) ? 'Included' : UNEXPECTED_FORMAT, unexpected: value !== undefined && !record(value) };
  }
}

function rowFromCount(field: ProfileExportField, label: string, value: unknown, one: string, many: string): ProfileExportRow {
  if (value === undefined) return { field, label, value: 'Not included', unexpected: false };
  if (!Array.isArray(value)) return { field, label, value: UNEXPECTED_FORMAT, unexpected: true };
  return { field, label, value: `${value.length.toLocaleString()} ${value.length === 1 ? one : many}`, unexpected: false };
}

/** Builds the safe preview of an envelope that already passed the shallow check. */
export function previewProfileExport(envelope: ProfileExportEnvelope): ProfileExportPreview {
  const profile = record(envelope.profile);
  const accessRecord = record(profile?.access);
  const access: ProfileExportPreview['access'] =
    accessRecord?.mode === 'public' ? 'public' : accessRecord?.mode === 'password' ? 'password' : 'unknown';
  const hidden = profile?.hidden === true;
  const dataRecord = record(envelope.data);
  const data = dataRecord ?? {};
  const dataBroken = dataRecord === null;
  const rawFields = Array.isArray(envelope.fields) ? envelope.fields : [];
  const included = new Set<ProfileExportField>(rawFields.filter(isProfileExportField));
  const fields = PROFILE_EXPORT_FIELDS.filter((field) => included.has(field));
  const rows = fields.map((field) => previewRow(data, dataBroken, field));
  const exported = typeof envelope.exportedAt === 'string' && Number.isFinite(Date.parse(envelope.exportedAt)) ? envelope.exportedAt : null;
  return {
    name: displayName(profile?.name, hidden),
    hidden,
    access,
    passwordProtected: access === 'password',
    exportedAt: exported,
    groups: fields.map((field) => ({ field, label: PROFILE_EXPORT_LABELS[field] })),
    rows,
    identityIncluded: !dataBroken && data.identity !== undefined && data.identity !== null && record(data.identity) !== null,
    unexpected: access === 'unknown' || dataBroken || rows.some((row) => row.unexpected),
  };
}

/**
 * Parses decoded QR text and, when it is a structurally valid profile export, produces a
 * safe preview. JSON or shape errors are returned as messages; nothing here throws.
 */
export function parseProfileExportText(text: string): ParsedProfileExport {
  if (!text) return { envelope: null, preview: null, error: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { envelope: null, preview: null, error: 'The decoded data is not valid JSON.' };
  }
  if (!isProfileExportEnvelope(value)) {
    return { envelope: null, preview: null, error: 'The decoded data is not a VibeShare profile export.' };
  }
  try {
    return { envelope: value, preview: previewProfileExport(value), error: null };
  } catch {
    // Even a pathological object that passed the shallow check must never break the
    // Settings page; the raw envelope is still the only thing the import endpoint gets.
    return {
      envelope: value,
      preview: {
        name: 'Unnamed profile',
        hidden: false,
        access: 'unknown',
        passwordProtected: false,
        exportedAt: null,
        groups: [],
        rows: [],
        identityIncluded: false,
        unexpected: true,
      },
      error: 'The decoded export has an unexpected format.',
    };
  }
}
