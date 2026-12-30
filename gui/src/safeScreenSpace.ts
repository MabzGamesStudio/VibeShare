// Global "safe screen space": four paddings (percent of the whole screen width/height)
// that keep Shorts and image streams clear of phone/system bars on every page. They live
// in this browser's localStorage, not in the client settings sent to nodes. The module
// keeps DOM access behind small guards (like watchPosition.ts) so its parsing, clamping
// and conversion helpers can be unit-tested in Node without a browser.
import type { SafeViewArea } from '../../src/shared/clientapi.js';
import { clampSafeView } from '../../src/shared/clientdefaults.js';

/** Exact localStorage key; the value is JSON `{ top, right, bottom, left }`. */
export const SAFE_SCREEN_SPACE_KEY = 'safeScreenSpace';
/** Custom event fired in this tab after a write; cross-tab changes use the storage event. */
export const SAFE_SCREEN_SPACE_EVENT = 'vibeshare:safe-screen-space';
/** The whole screen is safe until the user narrows it: zero padding on every edge. */
export const DEFAULT_SAFE_SCREEN_SPACE: SafeScreenSpace = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });
export const SAFE_SCREEN_SPACE_DEFAULT = DEFAULT_SAFE_SCREEN_SPACE;

/**
 * The four paddings, in whole percent of the whole screen. `top`/`bottom` are percentages
 * of the screen height; `left`/`right` of its width. 0 means the edge is not inset.
 */
export interface SafeScreenSpace {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface SafeScreenSpaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface SafeScreenSpaceWindow {
  localStorage?: SafeScreenSpaceStorage;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  dispatchEvent?(event: unknown): boolean;
  CustomEvent?: new (type: string, init?: { detail?: unknown }) => unknown;
}

/** The browser window, when there is one; Node tests can supply a fake globalThis.window. */
function browserWindow(): SafeScreenSpaceWindow | null {
  const candidate = (globalThis as { window?: unknown }).window;
  return candidate !== null && typeof candidate === 'object' ? (candidate as SafeScreenSpaceWindow) : null;
}

/** A whole percentage 0–100; anything malformed counts as 0. */
function percent(value: unknown): number {
  const number =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) return 0;
  return Math.min(100, Math.max(0, Math.round(number)));
}

/**
 * One start/end pair, keeping the safe span at least 10% of the screen. Like the old
 * per-page safe box, the first edge wins when both are too large: top/left are preserved
 * and bottom/right are reduced until the sum is at most 90.
 */
function edgePair(first: unknown, second: unknown): [number, number] {
  const start = Math.min(90, percent(first));
  const end = Math.min(90 - start, percent(second));
  return [start, Math.max(0, end)];
}

/**
 * Parses and clamps a candidate value. It never throws: malformed, missing or
 * non-object values become the all-zero default, decimals are rounded to whole
 * percentages, values are capped at 0–100, and left+right / top+bottom are capped at 90
 * so the safe span can never collapse below 10% of the screen.
 */
export function normalizeSafeScreenSpace(value: unknown): SafeScreenSpace {
  const bag =
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const [top, bottom] = edgePair(bag.top, bag.bottom);
  const [left, right] = edgePair(bag.left, bag.right);
  return { top, right, bottom, left };
}

/** Alias used by callers/tests that think of the clamp as its own operation. */
export const clampSafeScreenSpace = normalizeSafeScreenSpace;

/** Reads the global safe space; missing or malformed storage safely means all zeros. */
export function readSafeScreenSpace(): SafeScreenSpace {
  const win = browserWindow();
  if (!win?.localStorage) return { ...DEFAULT_SAFE_SCREEN_SPACE };
  try {
    const raw = win.localStorage.getItem(SAFE_SCREEN_SPACE_KEY);
    if (!raw) return { ...DEFAULT_SAFE_SCREEN_SPACE };
    return normalizeSafeScreenSpace(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SAFE_SCREEN_SPACE };
  }
}

function emitSafeScreenSpaceChange(space: SafeScreenSpace): void {
  const win = browserWindow();
  if (!win?.dispatchEvent) return;
  const Ctor =
    win.CustomEvent ??
    (globalThis as { CustomEvent?: new (type: string, init?: { detail?: unknown }) => unknown }).CustomEvent;
  const event = Ctor
    ? new Ctor(SAFE_SCREEN_SPACE_EVENT, { detail: space })
    : { type: SAFE_SCREEN_SPACE_EVENT, detail: space };
  try {
    win.dispatchEvent(event);
  } catch {
    // A window that rejects a synthetic event must not make saving fail.
  }
}

/**
 * Saves the clamped global safe space to localStorage and announces it in this tab via
 * the custom event so every mounted consumer/hook re-renders. Returns the saved value.
 */
export function writeSafeScreenSpace(value: Partial<SafeScreenSpace> | SafeScreenSpace): SafeScreenSpace {
  const next = normalizeSafeScreenSpace(value);
  const win = browserWindow();
  try {
    win?.localStorage?.setItem(SAFE_SCREEN_SPACE_KEY, JSON.stringify(next));
  } catch {
    // Private-mode/quota failures still update the in-memory UI below.
  }
  emitSafeScreenSpaceChange(next);
  return next;
}

/**
 * Subscribes to global safe-space changes: the custom event for writes in this tab and
 * the browser `storage` event for writes in another tab (key null means storage was
 * cleared). Returns the unsubscriber.
 */
export function subscribeSafeScreenSpace(listener: (space: SafeScreenSpace) => void): () => void {
  const win = browserWindow();
  if (!win?.addEventListener) return () => undefined;
  const onChange = (): void => listener(readSafeScreenSpace());
  const onStorage = (event: unknown): void => {
    const key = (event as { key?: unknown } | null)?.key;
    if (typeof key === 'string' && key !== SAFE_SCREEN_SPACE_KEY) return;
    onChange();
  };
  win.addEventListener(SAFE_SCREEN_SPACE_EVENT, onChange);
  win.addEventListener('storage', onStorage);
  return () => {
    win.removeEventListener?.(SAFE_SCREEN_SPACE_EVENT, onChange);
    win.removeEventListener?.('storage', onStorage);
  };
}

/**
 * Converts the paddings to the shared SafeViewArea shape used by the layouts' existing
 * CSS custom properties: left = startWidth, startHeight = top, endWidth = 100 - right,
 * endHeight = 100 - bottom. Missing input reads the current global value.
 */
export function safeScreenSpaceToSafeViewArea(space: Partial<SafeScreenSpace> = readSafeScreenSpace()): SafeViewArea {
  const safe = normalizeSafeScreenSpace(space);
  return {
    startWidth: safe.left,
    endWidth: 100 - safe.right,
    startHeight: safe.top,
    endHeight: 100 - safe.bottom,
  };
}

export const convertSafeScreenSpaceToSafeViewArea = safeScreenSpaceToSafeViewArea;

/** The inverse: edge positions in SafeViewArea form become the four paddings. */
export function safeViewAreaToSafeScreenSpace(area: Partial<SafeViewArea> | undefined): SafeScreenSpace {
  const safe = clampSafeView(area);
  return normalizeSafeScreenSpace({
    top: safe.startHeight,
    right: 100 - safe.endWidth,
    bottom: 100 - safe.endHeight,
    left: safe.startWidth,
  });
}

export type { SafeScreenSpace as SafeScreenSpaceValue };
