// Crop geometry for VVSH thumbnails: every cutout is a static 16:9 rectangle, whatever
// the video's orientation. Covers the base fit, zoom, pan clamping, minimum cutout size,
// missing dimensions, and the capture wiring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_CROP_ZOOM,
  MIN_CROP_SOURCE_PIXELS,
  THUMBNAIL_ASPECT_RATIO,
  canPanCrop,
  clampCropState,
  cropPixels,
  fullFrameCrop,
  isDefaultCrop,
  maxCropZoom,
  moveCropState,
  normalizedCropRect,
  zoomCropState,
} from '../../gui/src/components/videoCrop.js';

const RATIO = 16 / 9;

function near(actual: number, expected: number, epsilon = 1e-9): void {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} should be ${expected} (±${epsilon})`);
}

function closeRect(
  actual: { x: number; y: number; width: number; height: number } | undefined,
  expected: { x: number; y: number; width: number; height: number },
  epsilon = 1e-9
): void {
  assert.ok(actual, 'expected a crop rectangle');
  near(actual.x, expected.x, epsilon);
  near(actual.y, expected.y, epsilon);
  near(actual.width, expected.width, epsilon);
  near(actual.height, expected.height, epsilon);
}

describe('VVSH static 16:9 thumbnail crop geometry', () => {
  it('uses the largest centred 16:9 rectangle as the base crop for every frame shape', () => {
    assert.equal(THUMBNAIL_ASPECT_RATIO, RATIO);
    const cases = [
      {
        width: 1920,
        height: 1080,
        pixels: { x: 0, y: 0, width: 1920, height: 1080 },
        normalized: { x: 0, y: 0, width: 1, height: 1 },
      },
      {
        width: 1080,
        height: 1920,
        pixels: { x: 0, y: 656.25, width: 1080, height: 607.5 },
        normalized: { x: 0, y: 0.341796875, width: 1, height: 0.31640625 },
      },
      {
        width: 2560,
        height: 1080,
        pixels: { x: 320, y: 0, width: 1920, height: 1080 },
        normalized: { x: 0.125, y: 0, width: 0.75, height: 1 },
      },
      {
        width: 1440,
        height: 1080,
        pixels: { x: 0, y: 135, width: 1440, height: 810 },
        normalized: { x: 0, y: 0.125, width: 1, height: 0.75 },
      },
      {
        width: 360,
        height: 640,
        pixels: { x: 0, y: 218.75, width: 360, height: 202.5 },
        normalized: { x: 0, y: 0.341796875, width: 1, height: 0.31640625 },
      },
    ];
    for (const { width, height, pixels, normalized } of cases) {
      const actual = cropPixels(fullFrameCrop(), width, height);
      assert.ok(actual);
      closeRect(actual, pixels);
      closeRect(normalizedCropRect(fullFrameCrop(), width, height), normalized);
      near(actual.width / actual.height, RATIO);
      // The base crop is the largest fitting 16:9 rectangle: one side fills the frame.
      assert.ok(
        Math.abs(actual.width - width) <= 1e-9 || Math.abs(actual.height - height) <= 1e-9,
        'base crop should touch the frame on one axis'
      );
    }
  });

  it('zooms the 16:9 cutout without changing its shape', () => {
    const centre = { zoom: 2, centerX: 0.5, centerY: 0.5 };
    const portrait = cropPixels(centre, 1080, 1920);
    assert.ok(portrait);
    closeRect(portrait, { x: 270, y: 808.125, width: 540, height: 303.75 });
    near(portrait.width / portrait.height, RATIO);

    const ultrawide = cropPixels(centre, 2560, 1080);
    assert.ok(ultrawide);
    closeRect(ultrawide, { x: 800, y: 270, width: 960, height: 540 });
    near(ultrawide.width / ultrawide.height, RATIO);

    const landscape4x = cropPixels({ zoom: 4, centerX: 0.5, centerY: 0.5 }, 1920, 1080);
    assert.ok(landscape4x);
    closeRect(landscape4x, { x: 720, y: 405, width: 480, height: 270 });
    near(landscape4x.width / landscape4x.height, RATIO);

    for (const [width, height] of [
      [1920, 1080],
      [1080, 1920],
      [2560, 1080],
      [1440, 1080],
    ]) {
      for (const zoom of [1, 1.5, 2, 4, 8]) {
        const rect = cropPixels({ zoom, centerX: 0.5, centerY: 0.5 }, width, height);
        assert.ok(rect);
        near(rect.width / rect.height, RATIO);
      }
    }
  });

  it('clamps the crop inside the frame and allows base-crop slack on non-16:9 frames', () => {
    const zoomed = { zoom: 2, centerX: 0.5, centerY: 0.5 };
    const moved = moveCropState(zoomed, 0.1, -0.1, 1920, 1080);
    near(moved.zoom, 2);
    near(moved.centerX, 0.6);
    near(moved.centerY, 0.4);

    const bottomRight = moveCropState(zoomed, 1, 1, 1920, 1080);
    near(bottomRight.centerX, 0.75);
    near(bottomRight.centerY, 0.75);
    closeRect(normalizedCropRect(bottomRight, 1920, 1080), { x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
    const topLeft = moveCropState(zoomed, -1, -1, 1920, 1080);
    near(topLeft.centerX, 0.25);
    near(topLeft.centerY, 0.25);
    assert.deepEqual(moveCropState(fullFrameCrop(), 0.4, -0.4, 1920, 1080), fullFrameCrop());

    // Portrait: the base crop is a full-width band, so it can pan vertically at 1x.
    const portraitBase = moveCropState(fullFrameCrop(), 0, 1, 1080, 1920);
    near(portraitBase.centerX, 0.5);
    near(portraitBase.centerY, 0.841796875);
    closeRect(normalizedCropRect(portraitBase, 1080, 1920), {
      x: 0,
      y: 0.68359375,
      width: 1,
      height: 0.31640625,
    });
    const portraitSideways = moveCropState(fullFrameCrop(), 1, 0, 1080, 1920);
    near(portraitSideways.centerX, 0.5);
    near(portraitSideways.centerY, 0.5);

    // Ultrawide: the base crop is full-height, so it can pan horizontally at 1x.
    const wideBase = moveCropState(fullFrameCrop(), 1, 0, 2560, 1080);
    near(wideBase.centerX, 0.625);
    near(wideBase.centerY, 0.5);
    closeRect(normalizedCropRect(wideBase, 2560, 1080), { x: 0.25, y: 0, width: 0.75, height: 1 });
    const wideVertically = moveCropState(fullFrameCrop(), 0, 1, 2560, 1080);
    near(wideVertically.centerX, 0.5);
    near(wideVertically.centerY, 0.5);
  });

  it('keeps every clamped crop inside the frame and at 16:9', () => {
    for (const [width, height] of [
      [1920, 1080],
      [1080, 1920],
      [2560, 1080],
      [1440, 1080],
      [360, 640],
      [30, 40],
    ]) {
      for (const zoom of [1, 1.5, 2, 4, 8]) {
        for (const centerX of [-1, 0, 0.5, 1, 2]) {
          for (const centerY of [-1, 0, 0.5, 1, 2]) {
            const state = clampCropState({ zoom, centerX, centerY }, width, height);
            const rect = cropPixels(state, width, height);
            assert.ok(rect);
            assert.ok(rect.x >= -1e-9 && rect.y >= -1e-9);
            assert.ok(rect.x + rect.width <= width + 1e-9);
            assert.ok(rect.y + rect.height <= height + 1e-9);
            assert.ok(rect.width > 0 && rect.height > 0);
            near(rect.width / rect.height, RATIO);
            const normalized = normalizedCropRect(state, width, height);
            assert.ok(normalized);
            assert.ok(normalized.x >= -1e-9 && normalized.y >= -1e-9);
            assert.ok(normalized.x + normalized.width <= 1 + 1e-9);
            assert.ok(normalized.y + normalized.height <= 1 + 1e-9);
          }
        }
      }
    }
  });

  it('clamps the centre again when zooming out from an edge of a 16:9 frame', () => {
    const atEdge = moveCropState({ zoom: 4, centerX: 0.5, centerY: 0.5 }, 1, 1, 1920, 1080);
    near(atEdge.centerX, 0.875);
    near(atEdge.centerY, 0.875);
    const zoomedOut = zoomCropState(atEdge, 2, 1920, 1080);
    near(zoomedOut.centerX, 0.75);
    near(zoomedOut.centerY, 0.75);
    assert.deepEqual(zoomCropState(atEdge, 1, 1920, 1080), fullFrameCrop());
    const maxed = zoomCropState(atEdge, 100, 1920, 1080);
    near(maxed.zoom, MAX_CROP_ZOOM);
    near(maxed.centerX, 0.875);
    near(maxed.centerY, 0.875);
    assert.deepEqual(zoomCropState(atEdge, 0.1, 1920, 1080), fullFrameCrop());
  });

  it('caps the zoom so the 16:9 cutout never drops below the minimum size', () => {
    assert.equal(MAX_CROP_ZOOM, 8);
    assert.equal(MIN_CROP_SOURCE_PIXELS, 32);
    assert.equal(maxCropZoom(1920, 1080), 8);
    assert.equal(maxCropZoom(320, 180), 5.625);
    assert.equal(maxCropZoom(1080, 1920), 8);
    assert.equal(maxCropZoom(2560, 1080), 8);
    // A frame too short for a 32px-tall 16:9 base crop cannot zoom.
    assert.equal(maxCropZoom(30, 40), 1);
    // The limit uses the 16:9 cutout's height (56.25px here), not the full frame height.
    near(maxCropZoom(100, 1000), 56.25 / 32);

    const narrow = cropPixels({ zoom: maxCropZoom(320, 180), centerX: 0.5, centerY: 0.5 }, 320, 180);
    assert.ok(narrow);
    near(narrow.height, MIN_CROP_SOURCE_PIXELS);
    assert.ok(narrow.width >= MIN_CROP_SOURCE_PIXELS);
    near(narrow.width / narrow.height, RATIO);
  });

  it('handles missing, zero and non-finite frame dimensions', () => {
    assert.equal(maxCropZoom(0, 1080), 1);
    assert.equal(maxCropZoom(1080, 0), 1);
    assert.equal(maxCropZoom(Number.NaN, 1080), 1);
    assert.equal(maxCropZoom(1920, Number.POSITIVE_INFINITY), 1);
    assert.equal(cropPixels(fullFrameCrop(), 0, 0), undefined);
    assert.equal(cropPixels(fullFrameCrop(), 1920, 0), undefined);
    assert.equal(cropPixels(fullFrameCrop(), Number.NaN, 1080), undefined);
    assert.equal(normalizedCropRect(fullFrameCrop(), 0, 0), undefined);
    assert.equal(canPanCrop(fullFrameCrop(), 0, 0), false);
    assert.deepEqual(clampCropState({ zoom: 4, centerX: 0.8, centerY: 0.8 }, 0, 0), fullFrameCrop());
  });

  it('treats bad crop values as the safe default', () => {
    assert.deepEqual(clampCropState({ zoom: Number.NaN, centerX: Number.NaN, centerY: Number.NaN }, 1920, 1080), {
      zoom: 1,
      centerX: 0.5,
      centerY: 0.5,
    });
    assert.deepEqual(clampCropState({ zoom: -3, centerX: 99, centerY: -99 }, 1920, 1080), {
      zoom: 1,
      centerX: 0.5,
      centerY: 0.5,
    });
    const moved = moveCropState({ zoom: 2, centerX: 0.5, centerY: 0.5 }, Number.NaN, Number.NaN, 1920, 1080);
    near(moved.zoom, 2);
    near(moved.centerX, 0.5);
    near(moved.centerY, 0.5);
  });

  it('knows when the crop has pan slack and when it is back at the centred base', () => {
    assert.equal(isDefaultCrop(fullFrameCrop()), true);
    assert.equal(isDefaultCrop({ zoom: 2, centerX: 0.5, centerY: 0.5 }), false);
    assert.equal(isDefaultCrop(moveCropState(fullFrameCrop(), 0, 0.1, 1080, 1920)), false);

    assert.equal(canPanCrop(fullFrameCrop(), 1920, 1080), false);
    assert.equal(canPanCrop(fullFrameCrop(), 1080, 1920), true);
    assert.equal(canPanCrop(fullFrameCrop(), 2560, 1080), true);
    assert.equal(canPanCrop(fullFrameCrop(), 1440, 1080), true);
    assert.equal(canPanCrop({ zoom: 2, centerX: 0.5, centerY: 0.5 }, 1920, 1080), true);
    assert.equal(canPanCrop(fullFrameCrop(), 0, 0), false);
  });
});

describe('VVSH crop capture wiring', () => {
  const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');

  it('keeps the default capture export and routes both captures through the 16:9 region path', () => {
    const fields = read('gui/src/components/PublishFields.tsx');
    assert.ok(fields.includes('export async function videoFrameThumbnail('));
    assert.ok(fields.includes('export async function videoFrameCropThumbnail('));
    assert.ok(fields.includes('const MAX_THUMB = 190 * 1024;'));
    assert.ok(fields.includes('Math.min(1, 640 / width)'));
    assert.ok(fields.includes('THUMBNAIL_ASPECT_RATIO'));
    assert.ok(fields.includes('Math.round(canvas.width / targetAspect)'));
    assert.ok(fields.includes('cropPixels(crop ?? fullFrameCrop(), width, height)'));
    assert.ok(
      fields.includes(
        'drawScaledRegion(video, region.x, region.y, region.width, region.height, THUMBNAIL_ASPECT_RATIO)'
      )
    );

    const picker = read('gui/src/components/VideoFramePicker.tsx');
    assert.ok(picker.includes('videoFrameCropThumbnail(video, clampFrameTime(time, duration), selectedCrop)'));
    assert.ok(picker.includes("import { videoFrameCropThumbnail } from './PublishFields';"));
    assert.ok(picker.includes('normalizedCropRect(selectedCrop, frameWidth, frameHeight)'));
  });
});
