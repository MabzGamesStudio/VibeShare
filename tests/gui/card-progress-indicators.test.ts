// Independent checks for saved-playback progress on video preview cards: the pure
// conditions that decide whether a bar is shown and how wide it is, the same-tab
// refresh event, and the markup/stylesheet wiring in the cards.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  WATCH_POSITION_EVENT,
  WATCH_PROGRESS_VIDEO_FORMATS,
  clearWatchPosition,
  previewWatchProgressOf,
  watchProgressOf,
  writeWatchPosition,
  type WatchPositionStorage,
} from '../../gui/src/watchPosition.js';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const cards = read('gui/src/components/feed/Cards.tsx');
const styles = read('gui/src/styles.css');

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

describe('preview watch-progress conditions', () => {
  it('only covers video formats (not images, music, audio or podcasts)', () => {
    assert.deepEqual([...WATCH_PROGRESS_VIDEO_FORMATS].sort(), ['live', 'short-video', 'video']);
    for (const format of ['video', 'short-video', 'live']) {
      assert.ok(previewWatchProgressOf({ format }, { position: 30, duration: 120 }, { saveVideoPositions: true }), format);
    }
    for (const format of ['image', 'image-list', 'music', 'audio', 'podcast', '']) {
      assert.equal(previewWatchProgressOf({ format }, { position: 30, duration: 120 }, { saveVideoPositions: true }), null, format);
    }
    assert.equal(previewWatchProgressOf(undefined, { position: 30, duration: 120 }, { saveVideoPositions: true }), null);
  });

  it('is hidden when saving positions is off, but defaults to on without explicit settings', () => {
    assert.equal(
      previewWatchProgressOf({ format: 'video' }, { position: 30, duration: 120 }, { saveVideoPositions: false }),
      null
    );
    assert.deepEqual(previewWatchProgressOf({ format: 'video' }, { position: 30, duration: 120 }, undefined), {
      position: 30,
      duration: 120,
      percent: 25,
    });
    assert.deepEqual(previewWatchProgressOf({ format: 'video' }, { position: 30, duration: 120 }, {}), {
      position: 30,
      duration: 120,
      percent: 25,
    });
  });

  it('needs a known position and a known positive total duration', () => {
    assert.equal(previewWatchProgressOf({ format: 'video' }, undefined, { saveVideoPositions: true }), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, {}, { saveVideoPositions: true }), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, { position: 20 }, { saveVideoPositions: true }), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, { duration: 120 }, { saveVideoPositions: true }), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, { position: 20, duration: 0 }, { saveVideoPositions: true }), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, { position: 20, duration: -1 }, { saveVideoPositions: true }), null);
    assert.equal(previewWatchProgressOf({ format: 'video' }, { position: 20, duration: Number.NaN }, { saveVideoPositions: true }), null);
    assert.equal(
      previewWatchProgressOf({ format: 'video' }, { position: Number.POSITIVE_INFINITY, duration: 120 }, { saveVideoPositions: true }),
      null
    );
  });

  it('computes the bar width as a clamped percentage of the saved position', () => {
    assert.deepEqual(watchProgressOf({ position: 30, duration: 120 }), { position: 30, duration: 120, percent: 25 });
    assert.equal(watchProgressOf({ position: 30, duration: 120 })?.percent, 25);
    // A position outside the video clamps the bar (never below 0% or above 100%), but
    // the raw saved times are kept for the label.
    assert.deepEqual(watchProgressOf({ position: -10, duration: 120 }), { position: -10, duration: 120, percent: 0 });
    assert.deepEqual(watchProgressOf({ position: 200, duration: 120 }), { position: 200, duration: 120, percent: 100 });
    assert.equal(watchProgressOf({ position: 1, duration: 3 })?.percent, (1 / 3) * 100);
    assert.equal(watchProgressOf(null), null);
    assert.equal(watchProgressOf(undefined), null);
  });
});

describe('preview watch-progress refresh event', () => {
  it('dispatches WATCH_POSITION_EVENT when this tab saves or clears a position', () => {
    const globals = globalThis as unknown as { window?: unknown };
    const previousWindow = globals.window;
    const events: { type?: string }[] = [];
    globals.window = {
      dispatchEvent(event: { type?: string }): boolean {
        events.push(event);
        return true;
      },
    };
    try {
      const storage = new MemoryStorage();
      const saved = writeWatchPosition('main', 'content-1', 42, 100, { saveVideoPositions: true }, Date.UTC(2026, 0, 1), storage);
      assert.ok(saved, 'a position in the middle of the video is saved');
      assert.equal(events.at(-1)?.type, WATCH_POSITION_EVENT);
      const countAfterWrite = events.length;
      clearWatchPosition('main', 'content-1', storage);
      assert.ok(events.length > countAfterWrite, 'clearing also refreshes previews');
      assert.equal(events.at(-1)?.type, WATCH_POSITION_EVENT);
    } finally {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
    }
  });
});

describe('preview watch-progress card wiring', () => {
  it('renders the bar with an accessible label and width only inside video previews', () => {
    assert.ok(cards.includes('className="thumb-progress"'));
    assert.ok(cards.includes('role="progressbar"'));
    assert.ok(cards.includes('aria-label={`Saved playback position for ${item.title}`}'));
    assert.ok(cards.includes('aria-valuetext={label}'));
    assert.ok(cards.includes('title={label}'));
    assert.ok(cards.includes('Saved at ${formatDuration(progress.position)} of ${formatDuration(progress.duration)} (${percent}%)'));
    assert.ok(cards.includes('<div style={{ width: `${progress.percent}%` }} />'));
    // Two video preview paths are conditional on the video format; inline players are
    // already video-only. All four use the same helper, which rejects non-video items.
    assert.equal((cards.match(/<ThumbProgress item=\{item\} \/>/g) ?? []).length, 4);
    assert.equal((cards.match(/\{VIDEO_FORMATS\.has\(item\.format\) \? <ThumbProgress item=\{item\} \/> : null\}/g) ?? []).length, 2);
    assert.ok(cards.includes('previewWatchProgressOf(item, positions[item.id], settings)'));
    assert.ok(cards.includes('useEffect(() => {'));
  });

  it('refreshes on same-tab events, cross-tab storage changes and setting changes', () => {
    assert.ok(cards.includes("import { useApp } from '../../state';"));
    assert.ok(cards.includes('loadWatchPositions(profileId, settings)'));
    assert.ok(cards.includes('window.addEventListener(WATCH_POSITION_EVENT, refresh)'));
    assert.ok(cards.includes("window.addEventListener('storage', onStorage)"));
    assert.ok(cards.includes('event.key === null || event.key === watchPositionsKey(profileId)'));
    assert.ok(cards.includes('settings?.saveVideoPositions !== false'));
    assert.ok(cards.includes('state?.activeProfile'));
  });

  it('draws the bar at the bottom of the preview, above the image', () => {
    assert.match(styles, /\.thumb-progress\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?bottom:\s*0;[\s\S]*?height:\s*4px;/);
    assert.match(styles, /\.thumb-progress > div\s*\{[\s\S]*?height:\s*100%;/);
    assert.ok(cards.includes('Saved at ${formatDuration(progress.position)}'));
  });
});
