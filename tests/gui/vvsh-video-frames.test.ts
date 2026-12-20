// The VVSH thumbnail picker rules: midpoint defaults, one-frame stepping at the
// measured frame rate (30 fps fallback), clamping, and preserving a user's choice.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_VIDEO_FPS,
  clampFrameTime,
  clipSeconds,
  frameStepSeconds,
  midpointSeconds,
  stepFrame,
  thumbnailFps,
  thumbnailToPublish,
} from '../../gui/src/components/videoFrames.js';

describe('VVSH video frame timing', () => {
  it('uses the video midpoint as the default and treats unknown lengths as zero', () => {
    assert.equal(midpointSeconds(12), 6);
    assert.equal(midpointSeconds(0.1), 0.05);
    assert.equal(midpointSeconds(0), 0);
    assert.equal(midpointSeconds(undefined), 0);
    assert.equal(midpointSeconds(-4), 0);
    assert.equal(midpointSeconds(Number.NaN), 0);
    assert.equal(midpointSeconds(Number.POSITIVE_INFINITY), 0);
    assert.equal(clipSeconds(undefined), 0);
    assert.equal(clipSeconds(4), 4);
  });

  it('uses the measured frame rate and falls back to 30 fps when it is missing', () => {
    assert.equal(DEFAULT_VIDEO_FPS, 30);
    assert.equal(thumbnailFps(undefined), 30);
    assert.equal(thumbnailFps(null), 30);
    assert.equal(thumbnailFps(0), 30);
    assert.equal(thumbnailFps(-24), 30);
    assert.equal(thumbnailFps(Number.NaN), 30);
    assert.equal(thumbnailFps(Number.POSITIVE_INFINITY), 30);
    assert.equal(thumbnailFps(24), 24);
    assert.equal(thumbnailFps(29.97), 29.97);
    assert.equal(frameStepSeconds(undefined), 1 / 30);
    assert.equal(frameStepSeconds(60), 1 / 60);
  });

  it('steps one frame left or right, clamping at the start and end of the clip', () => {
    assert.equal(stepFrame(0, 1, 10, 30), 1 / 30);
    assert.equal(stepFrame(5, -1, 10, 30), 5 - 1 / 30);
    assert.equal(stepFrame(5, 1, 10, 24), 5 + 1 / 24);
    assert.equal(stepFrame(5, 1, 10, undefined), 5 + 1 / 30);
    assert.equal(stepFrame(0, -1, 10, 30), 0);
    assert.equal(stepFrame(10, 1, 10, 30), 10);
    assert.equal(stepFrame(10, -1, 10, 30), 10 - 1 / 30);
    assert.equal(stepFrame(-3, 1, 10, 30), 1 / 30);
    // No usable length: the position stays at the start.
    assert.equal(stepFrame(5, 1, 0, 30), 0);
    assert.equal(stepFrame(5, 1, undefined, 30), 0);
  });

  it('clamps scrub times to [0, duration] and handles bad input', () => {
    assert.equal(clampFrameTime(-1, 10), 0);
    assert.equal(clampFrameTime(4, 10), 4);
    assert.equal(clampFrameTime(11, 10), 10);
    assert.equal(clampFrameTime(Number.NaN, 10), 0);
    assert.equal(clampFrameTime(4, 0), 0);
    assert.equal(clampFrameTime(4, Number.NaN), 0);
  });

  it('publishes a chosen or default thumbnail without replacing a user choice', () => {
    assert.equal(thumbnailToPublish({ selected: 'custom', touched: true, midpoint: 'mid' }), 'custom');
    assert.equal(thumbnailToPublish({ selected: 'custom', touched: false, midpoint: 'mid' }), 'custom');
    assert.equal(thumbnailToPublish({ selected: undefined, touched: false, midpoint: 'mid' }), 'mid');
    assert.equal(thumbnailToPublish({ selected: undefined, touched: false, midpoint: undefined }), undefined);
  });

  it('keeps the thumbnail empty when the user explicitly cleared it', () => {
    assert.equal(thumbnailToPublish({ selected: undefined, touched: true, midpoint: 'mid' }), undefined);
  });
});
