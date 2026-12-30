// Saved playback positions: where each video was left, so reopening it continues from
// there. Kept on this device only, in localStorage, one map per profile. The module has
// no DOM or React imports (the browser storage is reached through globalThis behind a
// guard), so the rules below can be tested in Node without a browser.
import {
  VIDEO_POSITION_DEFAULT_LIFETIME_HOURS,
  VIDEO_POSITION_MAX_LIFETIME_HOURS,
  VIDEO_POSITION_MIN_LIFETIME_HOURS,
} from '../../src/shared/clientdefaults.js';

/** Prefix of the localStorage key; the encoded profile id follows it. */
export const WATCH_POSITION_KEY_PREFIX = 'vibeshare-watch-positions:';

/** Window event fired after saved positions change, so preview cards refresh in place. */
export const WATCH_POSITION_EVENT = 'vibeshare:watch-position';

/** Formats whose preview cards can show a saved playback position. */
export const WATCH_PROGRESS_VIDEO_FORMATS: ReadonlySet<string> = new Set(['video', 'short-video', 'live']);

/** Positions this close to the start are not worth resuming from. */
export const WATCH_POSITION_MIN_RESUME_SECONDS = 5;
/** A position within this many seconds of the end counts as finished. */
export const WATCH_POSITION_END_SECONDS = 5;
/** A position within this share of the duration counts as finished too (1%). */
export const WATCH_POSITION_END_FRACTION = 0.01;
/** How often a playing video records its position (milliseconds). */
export const WATCH_POSITION_SAVE_INTERVAL_MS = 3000;
/** The newest N positions per profile are kept; older ones are dropped on write. */
export const WATCH_POSITION_MAX_ENTRIES = 500;

/** Lifetime choices, mirroring the settings defaults and range. */
export const WATCH_POSITION_DEFAULT_LIFETIME_HOURS = VIDEO_POSITION_DEFAULT_LIFETIME_HOURS;
export const WATCH_POSITION_MIN_LIFETIME_HOURS = VIDEO_POSITION_MIN_LIFETIME_HOURS;
export const WATCH_POSITION_MAX_LIFETIME_HOURS = VIDEO_POSITION_MAX_LIFETIME_HOURS;

/** One remembered playback position; times are seconds, updatedAt is epoch milliseconds. */
export interface SavedWatchPosition {
  position: number;
  duration: number;
  updatedAt: number;
}

/** Content id → saved position, as stored in localStorage. */
export type SavedWatchPositionMap = Record<string, SavedWatchPosition>;

/** The settings the helper needs: the two fields from Settings. */
export interface WatchPositionSettings {
  saveVideoPositions?: boolean;
  videoPositionLifetimeHours?: number;
}

/** The subset of the Web Storage API the helper uses (so tests can pass a stand-in). */
export interface WatchPositionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HOUR_MS = 3_600_000;

function defaultWatchPositionStorage(): WatchPositionStorage | null {
  try {
    return (globalThis as { localStorage?: WatchPositionStorage }).localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Tells same-window previews that a position changed. Browsers only fire `storage` in
 * other tabs, so an explicit window event covers the tab that saved or cleared it. The
 * module stays DOM-free: the window/event constructors are read through guarded globals.
 */
function notifyWatchPositions(): void {
  try {
    const target = (globalThis as unknown as { window?: { dispatchEvent?: (event: unknown) => boolean } }).window;
    const globals = globalThis as unknown as {
      CustomEvent?: new (type: string) => unknown;
      Event?: new (type: string) => unknown;
    };
    const EventCtor = globals.CustomEvent ?? globals.Event;
    if (target?.dispatchEvent && EventCtor) target.dispatchEvent(new EventCtor(WATCH_POSITION_EVENT));
  } catch {
    // A preview refresh must never make saving a position fail.
  }
}

function validNow(now: number): number {
  return Number.isFinite(now) ? now : Date.now();
}

function savingEnabled(settings: WatchPositionSettings | undefined): boolean {
  return settings?.saveVideoPositions !== false;
}

function lifetimeMs(settings: WatchPositionSettings | undefined): number {
  const raw = Number(settings?.videoPositionLifetimeHours);
  const hours = Number.isFinite(raw) ? raw : WATCH_POSITION_DEFAULT_LIFETIME_HOURS;
  const clamped = Math.min(WATCH_POSITION_MAX_LIFETIME_HOURS, Math.max(WATCH_POSITION_MIN_LIFETIME_HOURS, Math.round(hours)));
  return clamped * HOUR_MS;
}

/**
 * Whether a position is worth resuming: a positive duration, at least the small start
 * threshold, and not already at the end (within 5 seconds or 1% of the duration).
 */
export function isWatchPositionResumable(position: number, duration: number): boolean {
  if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return false;
  if (position < WATCH_POSITION_MIN_RESUME_SECONDS || position >= duration) return false;
  return duration - position > Math.max(WATCH_POSITION_END_SECONDS, duration * WATCH_POSITION_END_FRACTION);
}

/** The parts of a saved entry a preview bar needs (updatedAt is irrelevant to its width). */
export interface WatchProgressEntry {
  position?: number;
  duration?: number;
}

/** A preview's saved-playback progress: the times in seconds and the bar width, 0–100. */
export interface WatchProgress {
  position: number;
  duration: number;
  /** Width of the preview bar: `clamp(position / duration * 100)`. */
  percent: number;
}

/**
 * Width for a saved position, or null when either time is unknown. A non-positive or
 * non-finite duration cannot yield a percentage; a finite position outside the video
 * clamps to 0 or 100 rather than overflowing the preview bar.
 */
export function watchProgressOf(entry: WatchProgressEntry | null | undefined): WatchProgress | null {
  const position = entry?.position;
  const duration = entry?.duration;
  if (typeof position !== 'number' || typeof duration !== 'number') return null;
  if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return null;
  const percent = Math.max(0, Math.min(100, (position / duration) * 100));
  return { position, duration, percent };
}

/**
 * Whether (and how wide) a preview card should show saved progress: video formats only,
 * while saving positions is on, and only when a saved position with a known total exists.
 */
export function previewWatchProgressOf(
  item: { format?: string } | null | undefined,
  entry: WatchProgressEntry | null | undefined,
  settings: WatchPositionSettings | undefined
): WatchProgress | null {
  if (!item?.format || !WATCH_PROGRESS_VIDEO_FORMATS.has(item.format)) return null;
  if (settings?.saveVideoPositions === false) return null;
  return watchProgressOf(entry);
}

/** The localStorage key holding one profile's positions. */
export function watchPositionsKey(profileId: string): string {
  const profile = String(profileId ?? '').trim() || 'main';
  return `${WATCH_POSITION_KEY_PREFIX}${encodeURIComponent(profile)}`;
}

function removeKey(storage: WatchPositionStorage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Storage may be unavailable (private mode, quota, browser settings): nothing to do.
  }
}

function parseStoredMap(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function storedEntry(value: unknown): SavedWatchPosition | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Record<string, unknown>;
  const position = entry.position;
  const duration = entry.duration;
  const updatedAt = entry.updatedAt;
  if (typeof position !== 'number' || typeof duration !== 'number' || typeof updatedAt !== 'number') return null;
  if (!Number.isFinite(position) || !Number.isFinite(duration) || !Number.isFinite(updatedAt) || updatedAt < 0) return null;
  if (!isWatchPositionResumable(position, duration)) return null;
  return { position, duration, updatedAt };
}

/** Store a map, dropping the oldest entries beyond the cap and removing an empty key. */
function storeMap(storage: WatchPositionStorage, key: string, map: SavedWatchPositionMap): boolean {
  try {
    const ids = Object.keys(map);
    if (!ids.length) {
      storage.removeItem(key);
      return true;
    }
    if (ids.length > WATCH_POSITION_MAX_ENTRIES) {
      ids.sort((a, b) => map[a].updatedAt - map[b].updatedAt);
      for (const id of ids.slice(0, ids.length - WATCH_POSITION_MAX_ENTRIES)) delete map[id];
    }
    storage.setItem(key, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

/**
 * Every current position of a profile. Expired, unreadable and no-longer-resumable
 * entries are dropped on the way, and the cleaned map is written back. While saving is
 * off the stored map is removed and nothing is returned.
 */
export function loadWatchPositions(
  profileId: string,
  settings: WatchPositionSettings | undefined,
  now = Date.now(),
  storage: WatchPositionStorage | null = defaultWatchPositionStorage()
): SavedWatchPositionMap {
  // Without settings there is nothing to go on: read nothing, but do not erase the
  // stored positions either (only the explicit "off" choice clears them).
  if (!settings) return {};
  if (!savingEnabled(settings)) {
    if (storage) removeKey(storage, watchPositionsKey(profileId));
    return {};
  }
  if (!storage) return {};
  const key = watchPositionsKey(profileId);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return {};
  }
  if (raw === null || raw === '') return {};
  const parsed = parseStoredMap(raw);
  if (!parsed) {
    removeKey(storage, key);
    return {};
  }
  const at = validNow(now);
  const lifetime = lifetimeMs(settings);
  const kept: SavedWatchPositionMap = {};
  let changed = false;
  for (const [contentId, value] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(contentId)) {
      changed = true;
      continue;
    }
    const entry = storedEntry(value);
    if (!entry || at - entry.updatedAt > lifetime) {
      changed = true;
      continue;
    }
    kept[contentId] = entry;
  }
  if (Object.keys(kept).length !== Object.keys(parsed).length) changed = true;
  if (changed) storeMap(storage, key, kept);
  return kept;
}

/** The position to resume one content from, or null when there is none. */
export function readWatchPosition(
  profileId: string,
  contentId: string,
  settings: WatchPositionSettings | undefined,
  now = Date.now(),
  storage: WatchPositionStorage | null = defaultWatchPositionStorage()
): SavedWatchPosition | null {
  if (!contentId || UNSAFE_KEYS.has(contentId)) return null;
  const positions = loadWatchPositions(profileId, settings, now, storage);
  const entry = Object.prototype.hasOwnProperty.call(positions, contentId) ? positions[contentId] : undefined;
  return entry ?? null;
}

/**
 * Remember where a content is now. Too-early or too-late positions remove the old entry
 * instead (there is nothing useful to resume), invalid input stores nothing, and with
 * saving off the profile's map is cleared.
 */
export function writeWatchPosition(
  profileId: string,
  contentId: string,
  position: number,
  duration: number,
  settings: WatchPositionSettings | undefined,
  now = Date.now(),
  storage: WatchPositionStorage | null = defaultWatchPositionStorage()
): SavedWatchPosition | null {
  if (!contentId || UNSAFE_KEYS.has(contentId) || !storage) return null;
  const key = watchPositionsKey(profileId);
  if (!settings) return null;
  if (!savingEnabled(settings)) {
    removeKey(storage, key);
    notifyWatchPositions();
    return null;
  }
  const at = validNow(now);
  const positions = loadWatchPositions(profileId, settings, at, storage);
  if (!isWatchPositionResumable(position, duration)) {
    if (Object.prototype.hasOwnProperty.call(positions, contentId)) {
      delete positions[contentId];
      storeMap(storage, key, positions);
      notifyWatchPositions();
    }
    return null;
  }
  const entry: SavedWatchPosition = { position, duration, updatedAt: at };
  positions[contentId] = entry;
  const stored = storeMap(storage, key, positions);
  if (stored) notifyWatchPositions();
  return stored ? entry : null;
}

/** Forget one content's position (for example after it played to the end). */
export function clearWatchPosition(
  profileId: string,
  contentId: string,
  storage: WatchPositionStorage | null = defaultWatchPositionStorage()
): void {
  if (!storage || !contentId || UNSAFE_KEYS.has(contentId)) return;
  const key = watchPositionsKey(profileId);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return;
  }
  const parsed = parseStoredMap(raw);
  if (!parsed || !Object.prototype.hasOwnProperty.call(parsed, contentId)) return;
  delete parsed[contentId];
  const map: SavedWatchPositionMap = {};
  for (const [id, value] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(id)) continue;
    const entry = storedEntry(value);
    if (entry) map[id] = entry;
  }
  storeMap(storage, key, map);
  notifyWatchPositions();
}

/** Forget every saved position of one profile. */
export function clearWatchPositions(profileId: string, storage: WatchPositionStorage | null = defaultWatchPositionStorage()): void {
  if (!storage) return;
  removeKey(storage, watchPositionsKey(profileId));
  notifyWatchPositions();
}
