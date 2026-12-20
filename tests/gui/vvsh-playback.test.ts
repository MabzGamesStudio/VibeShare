import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  vvshIsIOS,
  vvshIOSFullscreenAction,
  vvshMetadataSeek,
  type VvshIOSFullscreenVideo,
} from '../../gui/src/components/vvshPlayback.js';

describe('VVSH iPhone/iPad detection', () => {
  it('recognises iPhone, iPad and iPod user agents', () => {
    assert.equal(
      vvshIsIOS({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
      }),
      true
    );
    assert.equal(vvshIsIOS({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X)', platform: 'iPad' }), true);
    assert.equal(vvshIsIOS({ userAgent: 'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)' }), true);
  });

  it('recognises iPadOS, which reports a Mac platform with touch points', () => {
    assert.equal(
      vvshIsIOS({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      }),
      true
    );
  });

  it('keeps Macs, Android and unknown browsers on the desktop player', () => {
    assert.equal(vvshIsIOS({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }), false);
    assert.equal(vvshIsIOS({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)', platform: 'Linux armv8l', maxTouchPoints: 5 }), false);
    assert.equal(vvshIsIOS({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), false);
    assert.equal(vvshIsIOS(null), false);
    assert.equal(vvshIsIOS(undefined), false);
    assert.equal(vvshIsIOS({}), false);
  });
});

describe('VVSH iOS video fullscreen path', () => {
  it('prefers the video element WebKit enter/exit methods', () => {
    const video: VvshIOSFullscreenVideo = {
      webkitEnterFullscreen: () => undefined,
      webkitExitFullscreen: () => undefined,
      webkitSetPresentationMode: () => undefined,
    };
    assert.equal(vvshIOSFullscreenAction(video, false), 'webkitEnterFullscreen');
    assert.equal(vvshIOSFullscreenAction(video, true), 'webkitExitFullscreen');
  });

  it('falls back to presentation mode when the dedicated methods are missing', () => {
    const video: VvshIOSFullscreenVideo = {
      webkitSetPresentationMode: () => undefined,
      webkitSupportsPresentationMode: () => true,
    };
    assert.equal(vvshIOSFullscreenAction(video, false), 'webkitSetPresentationMode:fullscreen');
    assert.equal(vvshIOSFullscreenAction(video, true), 'webkitSetPresentationMode:inline');
  });

  it('honours presentation mode support and reports unavailable APIs', () => {
    const inlineOnly: VvshIOSFullscreenVideo = {
      webkitSetPresentationMode: () => undefined,
      webkitSupportsPresentationMode: (mode) => mode === 'inline',
    };
    assert.equal(vvshIOSFullscreenAction(inlineOnly, false), 'unavailable');
    assert.equal(vvshIOSFullscreenAction(inlineOnly, true), 'webkitSetPresentationMode:inline');
    assert.equal(vvshIOSFullscreenAction({ webkitSupportsPresentationMode: () => true }, false), 'unavailable');
    assert.equal(vvshIOSFullscreenAction(null, false), 'unavailable');
    assert.equal(vvshIOSFullscreenAction(undefined, true), 'unavailable');
  });

  it('uses presentation mode to exit when only the enter method exists', () => {
    const video: VvshIOSFullscreenVideo = {
      webkitEnterFullscreen: () => undefined,
      webkitSetPresentationMode: () => undefined,
      webkitSupportsPresentationMode: () => true,
    };
    assert.equal(vvshIOSFullscreenAction(video, false), 'webkitEnterFullscreen');
    assert.equal(vvshIOSFullscreenAction(video, true), 'webkitSetPresentationMode:inline');
  });
});

describe('VVSH loadedmetadata seek decision', () => {
  it('never applies a seek or play for the initial open', () => {
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: null, chunkStreaming: false, scrubbing: false, playIntent: false }), {
      seekTo: null,
      play: false,
    });
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: null, chunkStreaming: false, scrubbing: false, playIntent: true }), {
      seekTo: null,
      play: false,
    });
  });

  it('applies an explicit pending seek on metadata, playing only while the viewer wants playback', () => {
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: 12.5, chunkStreaming: false, scrubbing: false, playIntent: false }), {
      seekTo: 12.5,
      play: false,
    });
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: 12.5, chunkStreaming: false, scrubbing: false, playIntent: true }), {
      seekTo: 12.5,
      play: true,
    });
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: 0, chunkStreaming: false, scrubbing: false, playIntent: true }), {
      seekTo: 0,
      play: true,
    });
  });

  it('lets a MediaSource position itself after its target chunk instead of seeking on metadata', () => {
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: 40, chunkStreaming: true, scrubbing: false, playIntent: true }), {
      seekTo: null,
      play: false,
    });
  });

  it('does not seek or play while the viewer is dragging the scrubber', () => {
    assert.deepEqual(vvshMetadataSeek({ pendingSeek: 40, chunkStreaming: false, scrubbing: true, playIntent: true }), {
      seekTo: null,
      play: false,
    });
  });
});
