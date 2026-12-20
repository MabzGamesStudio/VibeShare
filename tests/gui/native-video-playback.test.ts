import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  NATIVE_CONTROLS_HIDE_MS,
  NATIVE_VIDEO_SPEEDS,
  clampVideoRatio,
  formatPlayerTime,
  nativeControlsMayHide,
  nativeVideoDownloadName,
} from '../../gui/src/components/nativeVideoPlayback.js';

describe('native video controls hide policy', () => {
  const base = { playing: true, ios: false, scrubbing: false, panelOpen: false, overControls: false, pressing: false };

  it('fades only a playing desktop video that nothing is holding on screen', () => {
    assert.equal(nativeControlsMayHide(base), true);
    assert.equal(NATIVE_CONTROLS_HIDE_MS, 2600, 'the controls linger long enough to be reached');
  });

  it('keeps the controls up while paused, on iPhone/iPad, scrubbing, hovering, pressing or when a panel is open', () => {
    for (const hold of ['scrubbing', 'panelOpen', 'overControls', 'pressing'] as const) {
      assert.equal(nativeControlsMayHide({ ...base, [hold]: true }), false, `${hold} holds the controls on screen`);
    }
    assert.equal(nativeControlsMayHide({ ...base, playing: false }), false, 'a paused video keeps its controls visible');
    assert.equal(nativeControlsMayHide({ ...base, ios: true }), false, 'the in-flow iPhone/iPad panel is always visible');
  });

  it('offers the same speed range as the VVSH player', () => {
    assert.deepEqual(NATIVE_VIDEO_SPEEDS, [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3]);
  });
});

describe('native video player formatting', () => {
  it('writes times as m:ss and treats unusable values as zero', () => {
    assert.equal(formatPlayerTime(0), '0:00');
    assert.equal(formatPlayerTime(5.9), '0:05');
    assert.equal(formatPlayerTime(65), '1:05');
    assert.equal(formatPlayerTime(3599.9), '59:59');
    assert.equal(formatPlayerTime(3600), '60:00');
    assert.equal(formatPlayerTime(-4), '0:00');
    assert.equal(formatPlayerTime(Number.NaN), '0:00');
    assert.equal(formatPlayerTime(Number.POSITIVE_INFINITY), '0:00');
  });

  it('downloads with the name the content already has, adding the video extension otherwise', () => {
    assert.equal(nativeVideoDownloadName('clip.mp4', 'video/mp4'), 'clip.mp4');
    assert.equal(nativeVideoDownloadName('clip.MOV', 'video/quicktime'), 'clip.MOV');
    assert.equal(nativeVideoDownloadName('clip', 'video/webm'), 'clip.webm');
    assert.equal(nativeVideoDownloadName('clip', 'video/quicktime'), 'clip.mov');
    assert.equal(nativeVideoDownloadName('clip', 'video/x-matroska'), 'clip.mkv');
    assert.equal(nativeVideoDownloadName('clip', 'video/unknown'), 'clip.mp4');
    assert.equal(nativeVideoDownloadName('  ', 'video/mp4'), 'video.mp4');
  });

  it('clamps the picture box to a usable shape', () => {
    assert.equal(clampVideoRatio(16 / 9), 16 / 9);
    assert.equal(clampVideoRatio(9 / 16), 9 / 16);
    assert.equal(clampVideoRatio(100), 4);
    assert.equal(clampVideoRatio(0.01), 0.25);
    assert.equal(clampVideoRatio(0), 16 / 9);
    assert.equal(clampVideoRatio(Number.NaN), 16 / 9);
  });
});
