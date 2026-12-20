// Page display options: the safe viewing area of shorts and the images panel, and the
// sticky page header. These are per-page options stored in PageConfig.options; saved
// settings must keep them normalized and the save validator must not strip them.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PageConfig } from '../../src/shared/clientapi.js';
import {
  applySettingsPatch,
  clampSafeView,
  defaultSettings,
  FULL_SAFE_VIEW,
  normalizePage,
  normalizeSettings,
  presetPage,
  SAFE_VIEW_MIN_SPAN,
  safeViewOf,
  stickyHeaderEnabled,
  usesSafeView,
} from '../../src/shared/clientdefaults.js';

describe('safe viewing area', () => {
  it('is the whole screen until a page narrows it', () => {
    assert.deepEqual(safeViewOf(undefined), FULL_SAFE_VIEW);
    assert.deepEqual(safeViewOf({}), FULL_SAFE_VIEW);
    assert.deepEqual(safeViewOf({ imageHeight: 40 }), FULL_SAFE_VIEW, 'unrelated options leave it alone');
  });

  it('keeps values inside the screen, rounded, in order and at least a minimum span', () => {
    assert.deepEqual(clampSafeView({ startWidth: 12.6, endWidth: 87.4, startHeight: 9.2, endHeight: 80.8 }), {
      startWidth: 13,
      endWidth: 87,
      startHeight: 9,
      endHeight: 81,
    });
    assert.deepEqual(clampSafeView({ startWidth: -40, endWidth: 180, startHeight: -1, endHeight: 1000 }), FULL_SAFE_VIEW);
    assert.deepEqual(clampSafeView({ startWidth: Number.NaN, endWidth: '80' as unknown as number }), {
      startWidth: 0,
      endWidth: 80,
      startHeight: 0,
      endHeight: 100,
    });
    // A reversed or too-narrow pair is moved apart rather than left empty.
    const reversed = clampSafeView({ startWidth: 70, endWidth: 20 });
    assert.equal(reversed.startWidth, 70);
    assert.equal(reversed.endWidth, 80);
    assert.equal(reversed.endWidth - reversed.startWidth, SAFE_VIEW_MIN_SPAN);
    const edge = clampSafeView({ startHeight: 95, endHeight: 20 });
    assert.equal(edge.startHeight, 90);
    assert.equal(edge.endHeight, 100);
    assert.equal(edge.endHeight - edge.startHeight, SAFE_VIEW_MIN_SPAN);
  });

  it('reads the four option fields of a page', () => {
    assert.deepEqual(safeViewOf({ safeStartWidth: 5, safeEndWidth: 95, safeStartHeight: 10, safeEndHeight: 90 }), {
      startWidth: 5,
      endWidth: 95,
      startHeight: 10,
      endHeight: 90,
    });
  });
});

describe('sticky page header option', () => {
  it('is on by default, including for pages saved before the option existed', () => {
    assert.equal(stickyHeaderEnabled(undefined), true);
    assert.equal(stickyHeaderEnabled({}), true);
    assert.equal(stickyHeaderEnabled({ stickyHeader: true }), true);
    assert.equal(stickyHeaderEnabled({ stickyHeader: false }), false);
    const old = normalizePage({ id: 'p-old', title: 'Old', layout: 'list', fields: ['title'] } as Partial<PageConfig> & { id: string });
    assert.equal(old.options.stickyHeader, true, 'an old saved page gets the default');
    const off = normalizePage({ id: 'p-off', layout: 'list', options: { stickyHeader: false }, fields: ['title'] } as Partial<PageConfig> & { id: string });
    assert.equal(off.options.stickyHeader, false, 'an explicit off is kept');
  });

  it('is offered by the layouts that show media in a safe viewing area', () => {
    assert.equal(usesSafeView('shorts'), true);
    assert.equal(usesSafeView('stream'), true, 'the image panel, and the images home page, are streams');
    assert.equal(usesSafeView('grid'), false);
    assert.equal(usesSafeView('list'), false);
    assert.equal(usesSafeView('masonry'), false);
  });
});

describe('saving page display options', () => {
  const page = (patch: Omit<Partial<PageConfig>, 'options'> & { options?: Partial<PageConfig['options']> }): PageConfig => {
    const base = presetPage('shorts');
    return { ...base, id: 'p-custom', preset: undefined, ...patch, options: { ...base.options, ...patch.options } };
  };

  it('normalizes a saved safe area onto a stream or shorts page', () => {
    const images = normalizePage({ id: 'images', preset: 'images', layout: 'stream', filters: { formats: ['image'] } } as Partial<PageConfig> & { id: string });
    assert.deepEqual(
      [images.options.safeStartWidth, images.options.safeEndWidth, images.options.safeStartHeight, images.options.safeEndHeight],
      [0, 100, 0, 100],
      'the images page starts whole-screen'
    );
    // The images home page (source=feed, layout=stream, image formats) gets one too.
    const home = normalizePage({
      id: 'p-images-home',
      title: 'Pictures',
      layout: 'stream',
      source: 'feed',
      filters: { formats: ['image'] },
      options: { safeStartWidth: 8, safeEndWidth: 92 },
    } as Partial<PageConfig> & { id: string });
    assert.equal(home.options.safeStartWidth, 8);
    assert.equal(home.options.safeEndWidth, 92);
    assert.equal(home.options.safeStartHeight, 0, 'unset edges default to the whole screen');
    assert.equal(home.options.safeEndHeight, 100);
    // A grid page does not gain safe-view fields it never had.
    const grid = normalizePage({ id: 'p-grid', title: 'Grid', layout: 'grid', fields: ['title'] } as Partial<PageConfig> & { id: string });
    assert.equal(grid.options.safeStartWidth, undefined);
  });

  it('clamps and keeps the fields through the save validator', () => {
    const current = defaultSettings();
    const displayed = page({
      layout: 'shorts',
      options: { safeStartWidth: 12.4, safeEndWidth: 200, safeStartHeight: 5, safeEndHeight: 80, stickyHeader: false },
    });
    const saved = applySettingsPatch(current, { pages: [...current.pages, displayed] });
    const kept = saved.pages.find((entry) => entry.id === 'p-custom')!;
    assert.equal(kept.options.safeStartWidth, 12);
    assert.equal(kept.options.safeEndWidth, 100);
    assert.equal(kept.options.safeStartHeight, 5);
    assert.equal(kept.options.safeEndHeight, 80);
    assert.equal(kept.options.stickyHeader, false, 'turning the sticky header off is saved');
    // And an ordinary page saved without the option gets the sticky default.
    const plain = saved.pages.find((entry) => entry.id === 'images')!;
    assert.equal(plain.options.stickyHeader, true);
    assert.equal(plain.options.safeEndWidth, 100);
  });

  it('keeps a chosen safe area when the page changes to another layout', () => {
    const current = defaultSettings();
    const shorts = current.pages.find((entry) => entry.id === 'shorts')!;
    const narrowed = { ...shorts, options: { ...shorts.options, safeStartWidth: 20, safeEndWidth: 80, safeStartHeight: 10, safeEndHeight: 90 } };
    let saved = applySettingsPatch(current, { pages: current.pages.map((entry) => (entry.id === 'shorts' ? narrowed : entry)) });
    saved = applySettingsPatch(saved, {
      pages: saved.pages.map((entry) => (entry.id === 'shorts' ? { ...entry, layout: 'grid' as const } : entry)),
    });
    const kept = saved.pages.find((entry) => entry.id === 'shorts')!;
    assert.equal(kept.layout, 'grid');
    assert.equal(kept.options.safeStartWidth, 20, 'the box is remembered for when the layout comes back');
    // Back to shorts: the same box, not reset to the whole screen.
    const back = normalizeSettings({ ...saved, pages: saved.pages.map((entry) => (entry.id === 'shorts' ? { ...entry, layout: 'shorts' as const } : entry)) });
    const shortsAgain = back.pages.find((entry) => entry.id === 'shorts')!;
    assert.deepEqual(safeViewOf(shortsAgain.options), { startWidth: 20, endWidth: 80, startHeight: 10, endHeight: 90 });
  });
});
