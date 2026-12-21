// Saved playback positions: the settings defaults, the per-profile localStorage rules,
// and the wiring that makes the native video player resume and remember where it was.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { Settings } from '../../src/shared/clientapi.js';
import {
  VIDEO_POSITION_DEFAULT_LIFETIME_HOURS,
  VIDEO_POSITION_MAX_LIFETIME_HOURS,
  VIDEO_POSITION_MIN_LIFETIME_HOURS,
  applySettingsPatch,
  defaultSettings,
  normalizeSettings,
} from '../../src/shared/clientdefaults.js';
import {
  WATCH_POSITION_DEFAULT_LIFETIME_HOURS,
  WATCH_POSITION_END_FRACTION,
  WATCH_POSITION_END_SECONDS,
  WATCH_POSITION_KEY_PREFIX,
  WATCH_POSITION_MAX_ENTRIES,
  WATCH_POSITION_MIN_RESUME_SECONDS,
  WATCH_POSITION_SAVE_INTERVAL_MS,
  clearWatchPosition,
  clearWatchPositions,
  isWatchPositionResumable,
  loadWatchPositions,
  readWatchPosition,
  watchPositionsKey,
  writeWatchPosition,
  type WatchPositionSettings,
  type WatchPositionStorage,
} from '../../gui/src/watchPosition.js';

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
  raw(key: string): unknown {
    return JSON.parse(this.items.get(key) ?? 'null') as unknown;
  }
}

const NOW = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;
const settings: WatchPositionSettings = { saveVideoPositions: true, videoPositionLifetimeHours: 168 };
const state = (saveVideoPositions: boolean): WatchPositionSettings => ({ saveVideoPositions, videoPositionLifetimeHours: 168 });

describe('saved playback positions', () => {
  it('are on by default, keep for one week, and snap to the allowed range', () => {
    const fresh = defaultSettings();
    assert.equal(fresh.saveVideoPositions, true);
    assert.equal(fresh.videoPositionLifetimeHours, 168);
    assert.equal(VIDEO_POSITION_DEFAULT_LIFETIME_HOURS, 168);
    assert.equal(WATCH_POSITION_DEFAULT_LIFETIME_HOURS, 168);
    assert.equal(VIDEO_POSITION_MIN_LIFETIME_HOURS, 1);
    assert.equal(VIDEO_POSITION_MAX_LIFETIME_HOURS, 8760);

    // Settings saved before these fields existed gain the defaults; "off" is kept.
    const old: Record<string, unknown> = { ...fresh };
    delete old.saveVideoPositions;
    delete old.videoPositionLifetimeHours;
    const loaded = normalizeSettings(old as Partial<Settings>);
    assert.equal(loaded.saveVideoPositions, true);
    assert.equal(loaded.videoPositionLifetimeHours, 168);
    assert.equal(normalizeSettings({ ...fresh, saveVideoPositions: false }).saveVideoPositions, false);

    // Out-of-range or unusable lifetimes are brought back into the range.
    const lifetime = (value: unknown) => normalizeSettings({ ...fresh, videoPositionLifetimeHours: value as number }).videoPositionLifetimeHours;
    assert.equal(lifetime(0), 1);
    assert.equal(lifetime(-5), 1);
    assert.equal(lifetime(1), 1);
    assert.equal(lifetime(24.6), 25);
    assert.equal(lifetime(8760), 8760);
    assert.equal(lifetime(99_999), 8760);
    assert.equal(lifetime(Number.NaN), 168);
    assert.equal(lifetime('not a number'), 168);

    const patched = applySettingsPatch(fresh, { saveVideoPositions: false, videoPositionLifetimeHours: 48 });
    assert.equal(patched.saveVideoPositions, false);
    assert.equal(patched.videoPositionLifetimeHours, 48);
  });

  it('stores one position per content in a per-profile localStorage map', () => {
    const store = new MemoryStorage();
    const saved = writeWatchPosition('alice', 'vs1abc~yt:dQw4w9WgXcQ', 120.5, 600, settings, NOW, store);
    assert.deepEqual(saved, { position: 120.5, duration: 600, updatedAt: NOW });
    const key = watchPositionsKey('alice');
    assert.equal(key, `${WATCH_POSITION_KEY_PREFIX}alice`);
    assert.equal(watchPositionsKey('name:friend'), `${WATCH_POSITION_KEY_PREFIX}name%3Afriend`, 'the profile id is encoded in the key');
    assert.equal(watchPositionsKey(''), `${WATCH_POSITION_KEY_PREFIX}main`, 'a missing profile falls back to main');
    assert.deepEqual(store.raw(key), {
      'vs1abc~yt:dQw4w9WgXcQ': { position: 120.5, duration: 600, updatedAt: NOW },
    });
    assert.deepEqual(readWatchPosition('alice', 'vs1abc~yt:dQw4w9WgXcQ', settings, NOW + 1000, store), saved);
    assert.equal(readWatchPosition('alice', 'another content', settings, NOW, store), null);
    assert.equal(readWatchPosition('bob', 'vs1abc~yt:dQw4w9WgXcQ', settings, NOW, store), null, 'another profile never sees it');
    assert.equal(readWatchPosition('alice', 'vs1abc~yt:dQw4w9WgXcQ', settings, NOW + 1000, store)?.position, 120.5);
  });

  it('keeps profiles separate and clearing one leaves the other alone', () => {
    const store = new MemoryStorage();
    writeWatchPosition('alice', 'shared', 100, 600, settings, NOW, store);
    writeWatchPosition('bob', 'shared', 200, 900, settings, NOW, store);
    assert.equal(readWatchPosition('alice', 'shared', settings, NOW, store)?.position, 100);
    assert.equal(readWatchPosition('bob', 'shared', settings, NOW, store)?.position, 200);
    clearWatchPosition('alice', 'shared', store);
    assert.equal(readWatchPosition('alice', 'shared', settings, NOW, store), null);
    assert.equal(readWatchPosition('bob', 'shared', settings, NOW, store)?.position, 200);
    clearWatchPositions('bob', store);
    assert.equal(readWatchPosition('bob', 'shared', settings, NOW, store), null);
    assert.equal(store.getItem(watchPositionsKey('bob')), null);
  });

  it('forgets one content on request, and the whole profile when saving is turned off', () => {
    const store = new MemoryStorage();
    writeWatchPosition('alice', 'one', 100, 600, settings, NOW, store);
    writeWatchPosition('alice', 'two', 200, 900, settings, NOW, store);
    clearWatchPosition('alice', 'one', store);
    assert.equal(readWatchPosition('alice', 'one', settings, NOW, store), null);
    assert.equal(readWatchPosition('alice', 'two', settings, NOW, store)?.position, 200);

    // Turning saving off clears what this profile kept, even on a plain read or write.
    const off = state(false);
    assert.equal(readWatchPosition('alice', 'two', off, NOW, store), null);
    assert.equal(store.getItem(watchPositionsKey('alice')), null);
    writeWatchPosition('alice', 'one', 100, 600, settings, NOW, store);
    assert.equal(writeWatchPosition('alice', 'one', 100, 600, off, NOW, store), null);
    assert.equal(store.getItem(watchPositionsKey('alice')), null);
    writeWatchPosition('alice', 'one', 100, 600, settings, NOW, store);
    assert.deepEqual(loadWatchPositions('alice', off, NOW, store), {});
    assert.equal(store.getItem(watchPositionsKey('alice')), null);
    // Without settings nothing is read or written, but the stored positions are left
    // alone: only an explicit "off" clears them.
    writeWatchPosition('alice', 'one', 100, 600, settings, NOW, store);
    assert.equal(readWatchPosition('alice', 'one', undefined, NOW, store), null);
    assert.equal(writeWatchPosition('alice', 'one', 200, 600, undefined, NOW, store), null);
    assert.equal(readWatchPosition('alice', 'one', settings, NOW, store)?.position, 100);
  });

  it('resumes only away from the start and the end', () => {
    assert.equal(WATCH_POSITION_MIN_RESUME_SECONDS, 5);
    assert.equal(WATCH_POSITION_SAVE_INTERVAL_MS, 3000);
    assert.equal(WATCH_POSITION_END_SECONDS, 5);
    assert.equal(WATCH_POSITION_END_FRACTION, 0.01);
    for (const [position, duration, expected] of [
      [5, 600, true],
      [4.9, 600, false],
      [0, 600, false],
      [593, 600, true], // 7 seconds left is more than 1% (6s)
      [594, 600, false], // exactly 1% left counts as the end
      [595, 600, false], // exactly 5 seconds from the end
      [599, 600, false],
      [94, 100, true],
      [95, 100, false], // 5 seconds, though only 5%
      [985, 1000, true], // 15 seconds left is more than 1%
      [989, 1000, true], // 11 seconds left is more than 10
      [990, 1000, false], // 10 seconds left is exactly 1%
      [999, 1000, false],
    ] as const) {
      assert.equal(isWatchPositionResumable(position, duration), expected, `position ${position} of ${duration}s`);
    }
    assert.equal(isWatchPositionResumable(Number.NaN, 600), false);
    assert.equal(isWatchPositionResumable(100, 0), false);
    assert.equal(isWatchPositionResumable(100, Number.POSITIVE_INFINITY), false);
    assert.equal(isWatchPositionResumable(600, 600), false);
  });

  it('does not store a position at the start or end, and removes an earlier one instead', () => {
    const store = new MemoryStorage();
    assert.equal(writeWatchPosition('alice', 'clip', 4.9, 600, settings, NOW, store), null);
    assert.equal(store.getItem(watchPositionsKey('alice')), null);
    assert.equal(writeWatchPosition('alice', 'clip', 595, 600, settings, NOW, store), null);
    assert.equal(store.getItem(watchPositionsKey('alice')), null);
    assert.equal(writeWatchPosition('alice', 'clip', 100, 600, settings, NOW, store)?.position, 100);
    // Seeking back near the start or finishing near the end clears the old position.
    assert.equal(writeWatchPosition('alice', 'clip', 3, 600, settings, NOW + 1000, store), null);
    assert.equal(readWatchPosition('alice', 'clip', settings, NOW + 1000, store), null);
    assert.equal(writeWatchPosition('alice', 'clip', 100, 600, settings, NOW + 2000, store)?.position, 100);
    assert.equal(writeWatchPosition('alice', 'clip', 598, 600, settings, NOW + 3000, store), null);
    assert.equal(readWatchPosition('alice', 'clip', settings, NOW + 3000, store), null);
    assert.equal(store.getItem(watchPositionsKey('alice')), null, 'the empty map is removed');
  });

  it('ignores positions under the start threshold or too near the end already in storage', () => {
    const store = new MemoryStorage();
    for (const position of [3, 598, 0, Number.NaN]) {
      store.setItem(watchPositionsKey('alice'), JSON.stringify({ clip: { position, duration: 600, updatedAt: NOW } }));
      assert.equal(readWatchPosition('alice', 'clip', settings, NOW, store), null, `position ${position}`);
      assert.equal(store.getItem(watchPositionsKey('alice')), null, 'the unusable entry is pruned');
    }
  });

  it('deletes positions older than the lifetime and keeps fresher ones', () => {
    const store = new MemoryStorage();
    const day: WatchPositionSettings = { saveVideoPositions: true, videoPositionLifetimeHours: 24 };
    writeWatchPosition('alice', 'clip', 100, 600, day, NOW, store);
    assert.equal(readWatchPosition('alice', 'clip', day, NOW + 23 * HOUR, store)?.position, 100);
    assert.equal(readWatchPosition('alice', 'clip', day, NOW + 24 * HOUR, store)?.position, 100, 'the exact boundary is still kept');
    assert.equal(readWatchPosition('alice', 'clip', day, NOW + 24 * HOUR + 1, store), null, 'one millisecond past it is gone');
    assert.equal(store.getItem(watchPositionsKey('alice')), null, 'the pruned map is removed from storage');

    // A fresh entry survives while an old one is pruned on the same access.
    writeWatchPosition('alice', 'old', 100, 600, day, NOW, store);
    writeWatchPosition('alice', 'fresh', 200, 600, day, NOW + 20 * HOUR, store);
    assert.equal(readWatchPosition('alice', 'old', day, NOW + 25 * HOUR, store), null);
    const remaining = readWatchPosition('alice', 'fresh', day, NOW + 25 * HOUR, store);
    assert.equal(remaining?.position, 200);
    assert.deepEqual(Object.keys(store.raw(watchPositionsKey('alice')) as object), ['fresh']);
    // Writing again refreshes the clock for that content.
    writeWatchPosition('alice', 'fresh', 210, 600, day, NOW + 26 * HOUR, store);
    assert.equal(readWatchPosition('alice', 'fresh', day, NOW + 49 * HOUR, store)?.position, 210);
  });

  it('uses one week by default and respects a custom lifetime', () => {
    const store = new MemoryStorage();
    writeWatchPosition('alice', 'clip', 100, 600, { saveVideoPositions: true }, NOW, store);
    assert.equal(readWatchPosition('alice', 'clip', { saveVideoPositions: true }, NOW + 167 * HOUR, store)?.position, 100);
    assert.equal(readWatchPosition('alice', 'clip', { saveVideoPositions: true }, NOW + 169 * HOUR, store), null);
    writeWatchPosition('alice', 'clip', 100, 600, { saveVideoPositions: true, videoPositionLifetimeHours: 2 }, NOW, store);
    assert.equal(readWatchPosition('alice', 'clip', { saveVideoPositions: true, videoPositionLifetimeHours: 2 }, NOW + 2 * HOUR + 1, store), null);
    // Out-of-range lifetimes are clamped by the helper too (zero means one hour).
    writeWatchPosition('alice', 'clip', 100, 600, { saveVideoPositions: true, videoPositionLifetimeHours: 0 }, NOW, store);
    assert.equal(readWatchPosition('alice', 'clip', { saveVideoPositions: true, videoPositionLifetimeHours: 0 }, NOW + HOUR + 1, store), null);
  });

  it('keeps the newest entries up to the cap and drops the oldest on write', () => {
    const store = new MemoryStorage();
    assert.equal(WATCH_POSITION_MAX_ENTRIES, 500);
    const seeded: Record<string, { position: number; duration: number; updatedAt: number }> = {};
    for (let i = 0; i < WATCH_POSITION_MAX_ENTRIES; i++) seeded[`old-${i}`] = { position: 100, duration: 600, updatedAt: NOW + i * 1000 };
    store.setItem(watchPositionsKey('alice'), JSON.stringify(seeded));
    writeWatchPosition('alice', 'newest', 100, 600, settings, NOW + 1_000_000, store);
    const kept = loadWatchPositions('alice', settings, NOW + 1_000_000, store);
    assert.equal(Object.keys(kept).length, WATCH_POSITION_MAX_ENTRIES);
    assert.equal('old-0' in kept, false, 'the oldest entry is dropped');
    assert.equal('old-1' in kept, true);
    assert.equal(kept.newest?.position, 100);
  });

  it('ignores corrupt storage and never throws when storage is missing or broken', () => {
    const store = new MemoryStorage();
    const key = watchPositionsKey('alice');
    for (const raw of ['not json', 'null', '[]', '42', '{}']) {
      store.setItem(key, raw);
      assert.deepEqual(loadWatchPositions('alice', settings, NOW, store), {});
    }
    store.setItem(key, JSON.stringify({ good: { position: 100, duration: 600, updatedAt: NOW }, bad: { position: 'x' }, worse: null }));
    assert.deepEqual(Object.keys(loadWatchPositions('alice', settings, NOW, store)), ['good']);
    assert.deepEqual(Object.keys(store.raw(key) as object), ['good'], 'invalid entries are pruned');
    store.setItem(key, 'not json');
    assert.equal(readWatchPosition('alice', 'good', settings, NOW, store), null);
    assert.equal(store.getItem(key), null, 'unreadable storage is removed');

    const throwing: WatchPositionStorage = {
      getItem() {
        throw new Error('storage disabled');
      },
      setItem() {
        throw new Error('storage full');
      },
      removeItem() {
        throw new Error('storage disabled');
      },
    };
    assert.deepEqual(loadWatchPositions('alice', settings, NOW, throwing), {});
    assert.equal(readWatchPosition('alice', 'clip', settings, NOW, throwing), null);
    assert.equal(writeWatchPosition('alice', 'clip', 100, 600, settings, NOW, throwing), null);
    assert.doesNotThrow(() => clearWatchPosition('alice', 'clip', throwing));
    assert.doesNotThrow(() => clearWatchPositions('alice', throwing));
    // No storage at all (server rendering, a browser that refuses localStorage).
    assert.deepEqual(loadWatchPositions('alice', settings, NOW, null), {});
    assert.equal(readWatchPosition('alice', 'clip', settings, NOW, null), null);
    assert.equal(writeWatchPosition('alice', 'clip', 100, 600, settings, NOW, null), null);
    assert.doesNotThrow(() => clearWatchPositions('alice', null));
  });
});

const readGui = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');

describe('native video playback positions wiring', () => {
  it('loads, saves and clears through the helper, with no autoplay racing the seek', () => {
    const player = readGui('gui/src/components/NativeVideoPlayer.tsx');
    for (const helper of ['readWatchPosition', 'writeWatchPosition', 'clearWatchPosition', 'isWatchPositionResumable', 'WATCH_POSITION_SAVE_INTERVAL_MS']) {
      assert.ok(player.includes(helper), `NativeVideoPlayer uses ${helper}`);
    }
    for (const prop of ['contentId?: string', 'profileId?: string', 'positionSettings?: WatchPositionSettings']) {
      assert.ok(player.includes(prop), `NativeVideoPlayer accepts ${prop}`);
    }
    assert.doesNotMatch(player, /autoPlay=\{autoplay\}/, 'the browser autoplay attribute must not start playback before the resume seek');
    assert.match(player, /if \(autoplay\) void v\.play\(\)/, 'autoplay starts only after metadata and the resume seek');
    assert.ok(player.includes('onLoadedMetadata'), 'resume happens after metadata');
    assert.ok(player.includes('onSeeked'));
    assert.ok(player.includes('onTimeUpdate'));
    assert.ok(player.includes('onEnded'));
    assert.ok(player.includes("addEventListener('pagehide'"), 'the position is saved when the page is hidden');
    assert.match(player, /writeWatchPosition\(target\.profileId, target\.contentId, v\.currentTime, duration, target\.positionSettings\)/);
  });

  it('Watch passes the content id, active profile and settings to the native video player', () => {
    const watch = readGui('gui/src/pages/Watch.tsx');
    assert.match(watch, /<NativeVideoPlayer\s+key=\{view\.id\}/, 'a new content starts a fresh player');
    assert.ok(watch.includes('contentId={view.id}'), 'the content id is view.id');
    assert.ok(watch.includes('profileId={state.activeProfile}'));
    assert.ok(watch.includes('positionSettings={state.settings}'));
    assert.ok(watch.includes('profileId={profileId}'));
    assert.ok(watch.includes('positionSettings={positionSettings}'));
    // The ordinary audio branch follows the same rules with the same props.
    assert.ok(watch.includes('function NativeAudioPlayer'));
    assert.match(watch, /<NativeAudioPlayer[\s\S]*?contentId=\{view\.id\}[\s\S]*?profileId=\{profileId\}[\s\S]*?positionSettings=\{positionSettings\}/);
    assert.doesNotMatch(watch, /<audio[^>]*autoPlay=/, 'audio autoplay also waits for the resume seek');
    assert.ok(watch.includes('readWatchPosition') && watch.includes('writeWatchPosition'), 'audio uses the shared helper');
  });

  it('Settings exposes the switch and lifetime under the media tab', () => {
    const source = readGui('gui/src/pages/Settings.tsx');
    assert.ok(source.includes('Remember where I stopped in a video'));
    assert.ok(source.includes('saveVideoPositions'));
    assert.ok(source.includes('videoPositionLifetimeHours'));
    assert.ok(source.includes('clearWatchPositions(state.activeProfile)'), 'turning the switch off clears saved positions');
    assert.match(source, /tab === 'media'[\s\S]*saveVideoPositions/);
  });
});

describe('VVSH video playback positions wiring', () => {
  it('resumes and saves a VVSH stream, and clears it when playback ends', () => {
    const player = readGui('gui/src/components/VvshPlayer.tsx');
    for (const helper of [
      'readWatchPosition',
      'writeWatchPosition',
      'clearWatchPosition',
      'isWatchPositionResumable',
      'WATCH_POSITION_SAVE_INTERVAL_MS',
    ]) {
      assert.ok(player.includes(helper), `VvshPlayer uses ${helper}`);
    }
    assert.ok(player.includes('contentId?: string'), 'VvshPlayer accepts the content id');
    assert.match(player, /playFrom\(resume, resume === 0\)/, 'the saved position becomes the initial pending seek');
    assert.ok(player.includes('onSeeked={(e) => savePosition(true)}') || player.includes('onSeeked={() => savePosition(true)}'));
    assert.ok(player.includes('onTimeUpdate'));
    assert.ok(player.includes('onEnded'));
    assert.match(player, /onEnded=\{\(\) => \{[\s\S]*?clearWatchPosition\(target\.profileId, target\.contentId\)/);
    assert.ok(player.includes("addEventListener('pagehide'"), 'the position is saved when the page is hidden');
    assert.ok(player.includes('savePosition(true)'), 'pause, seek and leaving force a save');
  });

  it('Watch passes view.id as the VVSH content id and remounts per item', () => {
    const watch = readGui('gui/src/pages/Watch.tsx');
    assert.match(watch, /<VvshPlayer\s+key=\{view\.id\}[\s\S]*?contentId=\{view\.id\}/);
  });
});
