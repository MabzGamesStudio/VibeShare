// Saved-playback progress on video preview cards: the pure width/format rules, the
// window event that refreshes previews in place, and the Cards wiring. Non-video cards,
// unknown positions/durations and saving-off must never render a bar.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  WATCH_POSITION_EVENT,
  WATCH_PROGRESS_VIDEO_FORMATS,
  clearWatchPosition,
  clearWatchPositions,
  previewWatchProgressOf,
  readWatchPosition,
  watchProgressOf,
  watchPositionsKey,
  writeWatchPosition,
  type WatchPositionSettings,
  type WatchPositionStorage,
} from '../../gui/src/watchPosition.js';

const readGui = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const cards = readGui('gui/src/components/feed/Cards.tsx');
const styles = readGui('gui/src/styles.css');

const NOW = Date.UTC(2026, 0, 1);
const active: WatchPositionSettings = { saveVideoPositions: true, videoPositionLifetimeHours: 168 };
const entry = { position: 120, duration: 600 };

class MemoryStorage implements WatchPositionStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

type Listener = (event: { type: string; key?: string | null }) => void;

/** Enough of a window for the position event: listeners plus dispatch into them. */
class FakeWindow {
  readonly listeners = new Map<string, Set<Listener>>();
  readonly seen: string[] = [];
  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: { type: string }): boolean {
    this.seen.push(event.type);
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event as { type: string });
    return true;
  }
}

function withWindow(run: (fake: FakeWindow) => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const fake = new FakeWindow();
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fake });
  try {
    run(fake);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete (globalThis as unknown as { window?: unknown }).window;
  }
}

describe('saved-progress preview rules', () => {
  it('clamps a known position into the bar width', () => {
    assert.deepEqual(watchProgressOf({ position: 30, duration: 60 }), { position: 30, duration: 60, percent: 50 });
    assert.equal(watchProgressOf({ position: 90, duration: 60 })?.percent, 100, 'past the end clamps to 100');
    assert.equal(watchProgressOf({ position: -10, duration: 60 })?.percent, 0, 'negative positions clamp to 0');
    assert.equal(watchProgressOf({ position: 60, duration: 60 })?.percent, 100);
    assert.equal(watchProgressOf({ position: 1, duration: 3 })?.percent, (1 / 3) * 100);
  });

  it('returns nothing when the position or the total length is unknown', () => {
    assert.equal(watchProgressOf(null), null);
    assert.equal(watchProgressOf(undefined), null);
    for (const bad of [
      { position: 10, duration: 0 },
      { position: 10, duration: -5 },
      { position: 10, duration: Number.NaN },
      { position: 10, duration: Number.POSITIVE_INFINITY },
      { position: Number.NaN, duration: 60 },
      { position: Number.POSITIVE_INFINITY, duration: 60 },
      { position: 10 },
      { duration: 60 },
      {},
    ]) {
      assert.equal(watchProgressOf(bad), null, JSON.stringify(bad));
    }
  });

  it('derives the bar from the position actually stored for the content', () => {
    const store = new MemoryStorage();
    writeWatchPosition('alice', 'clip', 120, 600, active, NOW, store);
    const saved = readWatchPosition('alice', 'clip', active, NOW, store);
    assert.equal(previewWatchProgressOf({ format: 'video' }, saved, active)?.percent, 20);
    assert.equal(previewWatchProgressOf({ format: 'image' }, saved, active), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, readWatchPosition('alice', 'other', active, NOW, store), active), null);
  });

  it('shows only for video formats while saving positions is enabled', () => {
    for (const format of ['video', 'short-video', 'live']) {
      assert.equal(previewWatchProgressOf({ format }, entry, active)?.percent, 20);
      assert.equal(previewWatchProgressOf({ format }, entry, { saveVideoPositions: true })?.percent, 20);
      // The literal setting rule is saveVideoPositions !== false; the component also
      // clears/does not load positions when settings are missing entirely.
      assert.equal(previewWatchProgressOf({ format }, entry, undefined)?.percent, 20);
      assert.equal(previewWatchProgressOf({ format }, entry, { saveVideoPositions: false }), null);
      assert.equal(previewWatchProgressOf({ format }, undefined, active), null);
      assert.equal(previewWatchProgressOf({ format }, { position: 120, duration: 0 }, active), null);
      assert.equal(previewWatchProgressOf({ format }, { position: Number.NaN, duration: 600 }, active), null);
    }
    for (const format of ['image', 'image-list', 'audio', 'music', 'podcast', 'article', 'game', 'software', 'book', 'file', undefined, '']) {
      assert.equal(previewWatchProgressOf(format === undefined ? {} : { format }, entry, active), null, `no bar for ${String(format)}`);
    }
    assert.equal(previewWatchProgressOf(null, entry, active), null);
    assert.equal(previewWatchProgressOf(undefined, entry, active), null);
    assert.ok(WATCH_PROGRESS_VIDEO_FORMATS.has('video') && WATCH_PROGRESS_VIDEO_FORMATS.has('short-video'));
  });
});

describe('watch-position update events', () => {
  it('dispatches WATCH_POSITION_EVENT whenever a write or clear changes positions', () => {
    const store = new MemoryStorage();
    withWindow((fake) => {
      let changes = 0;
      fake.addEventListener(WATCH_POSITION_EVENT, () => changes++);
      writeWatchPosition('alice', 'clip', 100, 600, active, NOW, store);
      assert.equal(changes, 1, 'storing a position notifies previews');
      writeWatchPosition('alice', 'clip', 4, 600, active, NOW, store);
      assert.equal(changes, 2, 'an unusable position removes the entry and notifies');
      writeWatchPosition('alice', 'clip', 100, 600, active, NOW, store);
      assert.equal(changes, 3);
      clearWatchPosition('alice', 'clip', store);
      assert.equal(changes, 4, 'clearing one content notifies');
      writeWatchPosition('alice', 'clip', 100, 600, active, NOW, store);
      clearWatchPositions('alice', store);
      assert.equal(changes, 6, 'clearing a profile notifies');
      writeWatchPosition('alice', 'clip', 100, 600, { ...active, saveVideoPositions: false }, NOW, store);
      assert.equal(changes, 7, 'turning saving off while writing clears the stored map and notifies');
      assert.deepEqual(fake.seen, Array(7).fill(WATCH_POSITION_EVENT));
    });
  });

  it('never fails when no window exists (Node/SSR), and ignores invalid writes with no change', () => {
    const store = new MemoryStorage();
    assert.doesNotThrow(() => writeWatchPosition('alice', 'clip', 100, 600, active, NOW, store));
    assert.doesNotThrow(() => clearWatchPosition('alice', 'clip', store));
    assert.doesNotThrow(() => clearWatchPositions('alice', store));
    withWindow((fake) => {
      let changes = 0;
      fake.addEventListener(WATCH_POSITION_EVENT, () => changes++);
      // A write that cannot be resumed and has no old entry changes nothing, so no event.
      writeWatchPosition('bob', 'clip', 2, 600, active, NOW, store);
      writeWatchPosition('bob', 'clip', 100, 0, active, NOW, store);
      assert.equal(changes, 0);
    });
  });
});

describe('preview-card progress wiring', () => {
  it('reads positions for the active profile and saving setting, with no Node imports in watchPosition', () => {
    assert.ok(cards.includes("import { useApp } from '../../state'"));
    assert.ok(cards.includes('const settings = state?.settings'));
    assert.ok(cards.includes("const profileId = state?.activeProfile ?? ''"));
    assert.ok(cards.includes("const enabled = settings?.saveVideoPositions !== false"));
    assert.ok(cards.includes('loadWatchPositions(profileId, settings)'));
    assert.match(cards, /if \(!settings \|\| !enabled\) \{\s*setLoaded\(\{ key: contextKey, positions: \{\} \}\);\s*return;\s*\}/);
    assert.match(cards, /positions: enabled && loaded\.key === contextKey \? loaded\.positions : \{\}/);
    assert.ok(cards.includes('previewWatchProgressOf(item, positions[item.id], settings)'));
    // Watch positions are browser-safe: no Node-only imports in the helper module.
    assert.equal(/from ['"]node:|from ['"]fs['"]|from ['"]react['"]/.test(readGui('gui/src/watchPosition.ts')), false);
  });

  it('subscribes to the position event and storage events, filtering storage to this profile', () => {
    assert.ok(cards.includes('window.addEventListener(WATCH_POSITION_EVENT, refresh)'));
    assert.ok(cards.includes("window.addEventListener('storage', onStorage)"));
    assert.ok(cards.includes('event.key === null || event.key === watchPositionsKey(profileId)'));
    assert.ok(cards.includes('window.removeEventListener(WATCH_POSITION_EVENT, refresh)'));
    assert.ok(cards.includes("window.removeEventListener('storage', onStorage)"));
    assert.match(cards, /const refresh = \(\) => setLoaded\(\{ key: contextKey, positions: loadWatchPositions\(profileId, settings\) \}\);/);
    assert.match(cards, /const onStorage = \(event: StorageEvent\) => \{[\s\S]*?refresh\(\);[\s\S]*?\};/);
  });

  it('renders an accessible bottom bar only for video previews', () => {
    assert.ok(cards.includes('className="thumb-progress"'));
    assert.match(cards, /role="progressbar"/);
    assert.match(cards, /aria-label=\{`Saved playback position for \$\{item\.title\}`\}/);
    assert.match(cards, /aria-valuemin=\{0\}/);
    assert.match(cards, /aria-valuemax=\{100\}/);
    assert.match(cards, /aria-valuenow=\{percent\}/);
    assert.match(cards, /aria-valuetext=\{label\}/);
    assert.match(cards, /title=\{label\}/);
    assert.match(cards, /style=\{\{ width: `\$\{progress\.percent\}%` \}\}/);
    assert.match(cards, /const label = `Saved at \$\{formatDuration\(progress\.position\)\} of \$\{formatDuration\(progress\.duration\)\} \(\$\{percent\}%\)`;/);
    // The duration/seen overlay stays in place (the bar is 4px at bottom: 0).
    assert.ok(cards.includes('{item.durationSeconds ? <span className="thumb-label">{formatDuration(item.durationSeconds)}</span> : null}'));
    assert.match(styles, /\.thumb-overlay\s*\{[^}]*bottom:\s*8px/);
    assert.match(styles, /\.thumb-progress\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*0;[^}]*height:\s*4px/s);
    assert.match(styles, /\.thumb-progress > div\s*\{[^}]*height:\s*100%/s);
  });

  it('adds the bar to inline/paused video, grid/list links and masonry, never to image-only cards', () => {
    // Inline video (ItemThumb's early-return branch) keeps the bar inside the play/pause
    // button, after the conditional, so both the paused poster and the playing media show it.
    const inlineStart = cards.indexOf('if (video) {');
    const stillStart = cards.indexOf('if (still) {', inlineStart);
    assert.ok(inlineStart > 0 && stillStart > inlineStart);
    const inlineBranch = cards.slice(inlineStart, stillStart);
    assert.match(inlineBranch, /<ThumbProgress item=\{item\} \/>\s*<\/button>/, 'the inline video button always renders its bar');
    // The masonry media does the same for inline video and for its non-inline link.
    const tileStart = cards.indexOf('function TileMedia(');
    const tileEnd = cards.indexOf('function MasonryTile(', tileStart);
    assert.ok(tileStart > 0 && tileEnd > tileStart);
    const tile = cards.slice(tileStart, tileEnd);
    assert.match(tile, /<ThumbProgress item=\{item\} \/>\s*<\/button>/, 'inline masonry video keeps its bar');
    assert.ok(tile.includes('{VIDEO_FORMATS.has(item.format) ? <ThumbProgress item={item} /> : null}'));
    // Non-inline video links (generic thumb and masonry) gate the bar on a video format.
    assert.equal(
      [...cards.matchAll(/\{VIDEO_FORMATS\.has\(item\.format\) \? <ThumbProgress item=\{item\} \/> : null\}/g)].length,
      2,
      'both the generic preview link and the masonry link gate the bar by video format'
    );
    assert.ok(cards.includes('WATCH_PROGRESS_VIDEO_FORMATS as VIDEO_FORMATS'));
    assert.equal([...cards.matchAll(/<ThumbProgress item=\{item\} \/>/g)].length, 4, 'one bar per video preview placement, none elsewhere');
    // The still-image branch opens the lightbox and must stay bar-free.
    const stillEnd = cards.indexOf('return (\n    <div className="thumb" ref={seen}>', stillStart);
    assert.ok(stillEnd > stillStart);
    assert.equal(cards.slice(stillStart, stillEnd).includes('ThumbProgress'), false);
  });

  it('covers the Videos tab and the Subscriptions tab through PageView and shared card layouts', () => {
    const pageView = readGui('gui/src/components/feed/PageView.tsx');
    const subscriptions = readGui('gui/src/pages/Subscriptions.tsx');
    const defaults = readGui('src/shared/clientdefaults.ts');
    // Both tabs render through PageView: Videos as a normal page, Subscriptions as the
    // fixed source='subscriptions' page (grid/list/masonry layouts all use Cards).
    assert.match(pageView, /import \{ GridLayout, ListLayout, MasonryLayout \} from '\.\/Cards'/);
    assert.match(pageView, /page\.layout === 'list' \? ListLayout : page\.layout === 'masonry' \? MasonryLayout : .* GridLayout/);
    assert.ok(pageView.includes("page.source === 'subscriptions'"));
    assert.ok(subscriptions.includes("import { PageView } from '../components/feed/PageView'"));
    assert.match(subscriptions, /<PageView[\s\S]*?page=\{page\}/);
    assert.ok(subscriptions.includes('subscriptionsPage()'));
    assert.match(
      defaults,
      /export function subscriptionsPage\(\): PageConfig \{[\s\S]*?layout: 'grid'[\s\S]*?source: 'subscriptions'[\s\S]*?thumbnail: true/
    );
  });
});
