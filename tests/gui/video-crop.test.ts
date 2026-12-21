// Crop geometry for the VVSH thumbnail picker: fixed frame aspect in every orientation,
// dragging clamped to the frame, zoom bounds and the minimum cutout size.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_CROP_ZOOM,
  MIN_CROP_SOURCE_PIXELS,
  clampCropState,
  cropPixels,
  fullFrameCrop,
  maxCropZoom,
  moveCropState,
  normalizedCropRect,
  zoomCropState,
} from '../../gui/src/components/videoCrop.js';

describe('VVSH thumbnail crop geometry', () => {
  it('starts at the full frame for landscape, portrait and ultrawide videos', () => {
    for (const [width, height] of [
      [1920, 1080],
      [1080, 1920],
      [2560, 1080],
    ]) {
      assert.deepEqual(cropPixels(fullFrameCrop(), width, height), { x: 0, y: 0, width, height });
      assert.deepEqual(normalizedCropRect(fullFrameCrop()), { x: 0, y: 0, width: 1, height: 1 });
    }
  });

  it('keeps the cutout aspect locked to the frame when zooming', () => {
    assert.deepEqual(cropPixels({ zoom: 2, centerX: 0.5, centerY: 0.5 }, 1920, 1080), {
      x: 480,
      y: 270,
      width: 960,
      height: 540,
    });
    assert.deepEqual(cropPixels({ zoom: 2, centerX: 0.5, centerY: 0.5 }, 1080, 1920), {
      x: 270,
      y: 480,
      width: 540,
      height: 960,
    });
    assert.deepEqual(cropPixels({ zoom: 4, centerX: 0.5, centerY: 0.5 }, 2560, 1080), {
      x: 960,
      y: 405,
      width: 640,
      height: 270,
    });
    // The pixel ratio always matches the video's own ratio, not a fixed 16:9.
    for (const [width, height, zoom] of [
      [1080, 1920, 3],
      [2560, 1080, 5],
      [1920, 1080, 1.5],
    ]) {
      const rect = cropPixels({ zoom, centerX: 0.5, centerY: 0.5 }, width, height);
      assert.ok(rect);
      assert.ok(Math.abs(rect.width / rect.height - width / height) < 1e-12);
    }
  });

  it('clamps the crop centre so the box can never leave the frame', () => {
    const zoomed = { zoom: 2, centerX: 0.5, centerY: 0.5 };
    assert.deepEqual(moveCropState(zoomed, 0.1, -0.1, 1920, 1080), { zoom: 2, centerX: 0.6, centerY: 0.4 });
    assert.deepEqual(moveCropState(zoomed, 1, 1, 1920, 1080), { zoom: 2, centerX: 0.75, centerY: 0.75 });
    assert.deepEqual(moveCropState(zoomed, -1, -1, 1920, 1080), { zoom: 2, centerX: 0.25, centerY: 0.25 });
    assert.deepEqual(normalizedCropRect(moveCropState(zoomed, 1, 1, 1920, 1080)), {
      x: 0.5,
      y: 0.5,
      width: 0.5,
      height: 0.5,
    });
    // At 1x the full frame already fills the space, so it cannot be moved.
    assert.deepEqual(moveCropState(fullFrameCrop(), 0.4, -0.4, 1920, 1080), fullFrameCrop());
  });

  it('keeps every clamped crop inside the frame with the frame aspect ratio', () => {
    for (const [width, height] of [
      [1920, 1080],
      [1080, 1920],
      [2560, 1080],
      [360, 640],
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
            assert.ok(Math.abs(rect.width / rect.height - width / height) < 1e-12);
          }
        }
      }
    }
  });

  it('clamps the centre again when zooming out from an edge', () => {
    const atEdge = moveCropState({ zoom: 4, centerX: 0.5, centerY: 0.5 }, 1, 1, 1920, 1080);
    assert.deepEqual(atEdge, { zoom: 4, centerX: 0.875, centerY: 0.875 });
    assert.deepEqual(zoomCropState(atEdge, 2, 1920, 1080), { zoom: 2, centerX: 0.75, centerY: 0.75 });
    assert.deepEqual(zoomCropState(atEdge, 1, 1920, 1080), fullFrameCrop());
    assert.deepEqual(zoomCropState(atEdge, 100, 1920, 1080), { zoom: MAX_CROP_ZOOM, centerX: 0.875, centerY: 0.875 });
    assert.deepEqual(zoomCropState(atEdge, 0.1, 1920, 1080), fullFrameCrop());
  });

  it('caps the zoom so the shorter cutout side never drops below the minimum size', () => {
    assert.equal(MAX_CROP_ZOOM, 8);
    assert.equal(MIN_CROP_SOURCE_PIXELS, 32);
    assert.equal(maxCropZoom(1920, 1080), 8);
    assert.equal(maxCropZoom(320, 180), 5.625);
    // A tiny frame cannot zoom at all; the whole frame is already the minimum.
    assert.equal(maxCropZoom(30, 40), 1);
    const narrow = cropPixels({ zoom: maxCropZoom(320, 180), centerX: 0.5, centerY: 0.5 }, 320, 180);
    assert.ok(narrow);
    assert.ok(Math.abs(narrow.height - MIN_CROP_SOURCE_PIXELS) < 1e-9);
    assert.ok(narrow.width >= MIN_CROP_SOURCE_PIXELS);
    assert.ok(Math.abs(narrow.width / narrow.height - 320 / 180) < 1e-12);
  });

  it('handles missing, zero and non-finite frame dimensions', () => {
    assert.equal(maxCropZoom(0, 1080), 1);
    assert.equal(maxCropZoom(1080, 0), 1);
    assert.equal(maxCropZoom(Number.NaN, 1080), 1);
    assert.equal(maxCropZoom(1920, Number.POSITIVE_INFINITY), 1);
    assert.equal(cropPixels(fullFrameCrop(), 0, 0), undefined);
    assert.equal(cropPixels(fullFrameCrop(), 1920, 0), undefined);
    assert.equal(cropPixels(fullFrameCrop(), Number.NaN, 1080), undefined);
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
    assert.deepEqual(moveCropState({ zoom: 2, centerX: 0.5, centerY: 0.5 }, Number.NaN, Number.NaN, 1920, 1080), {
      zoom: 2,
      centerX: 0.5,
      centerY: 0.5,
    });
  });
});

describe('VVSH crop capture wiring', () => {
  const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');

  it('keeps the full-frame export and routes the picker through the crop-aware capture', () => {
    const fields = read('gui/src/components/PublishFields.tsx');
    assert.ok(fields.includes('export async function videoFrameThumbnail('));
    assert.ok(fields.includes('export async function videoFrameCropThumbnail('));
    assert.ok(fields.includes('const MAX_THUMB = 190 * 1024;'));
    assert.ok(fields.includes('Math.min(1, 640 / width)'));
    assert.ok(fields.includes('drawScaledRegion(video, region.x, region.y, region.width, region.height)'));

    const picker = read('gui/src/components/VideoFramePicker.tsx');
    assert.ok(picker.includes('videoFrameCropThumbnail(video, clampFrameTime(time, duration), selectedCrop)'));
    assert.ok(picker.includes("import { videoFrameCropThumbnail } from './PublishFields';"));
  });
});
