// Auto quality: projected aggregate chunk throughput × playback speed decides whether a
// lower encoding should be used. Only steps down, and never below the lowest encoding.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chooseLowerVvshQuality, VVSH_QUALITY_SAFETY } from '../../gui/src/components/vvshQuality.js';

const qualities = [
  { id: '1080p', kbps: 5000 },
  { id: '720p', kbps: 2500 },
  { id: '480p', kbps: 1200 },
  { id: '360p', kbps: 800 },
];
const bps = (kbps: number, safety = VVSH_QUALITY_SAFETY) => (kbps * 1000) / 8 / safety;

describe('VVSH auto quality', () => {
  it('keeps the current quality when the measured rate covers it', () => {
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(6000)), null);
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(5000)), null);
  });

  it('steps down to the highest encoding the projected rate can carry', () => {
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(3000)), '720p');
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(1500)), '480p');
    assert.equal(chooseLowerVvshQuality(qualities, '720p', bps(1000)), '360p');
  });

  it('falls back to the lowest encoding when nothing fits', () => {
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', 100), '360p');
  });

  it('accounts for playback speed: 2× needs twice the bandwidth', () => {
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(6000), 1), null);
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(6000), 2), '720p');
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', bps(3000), 2), '480p');
  });

  it('never selects a higher quality or moves below the lowest', () => {
    assert.equal(chooseLowerVvshQuality(qualities, '360p', 10), null);
    assert.equal(chooseLowerVvshQuality(qualities, 'unknown', bps(100)), null);
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', 0), null);
    assert.equal(chooseLowerVvshQuality(qualities, '1080p', Number.NaN), null);
    assert.equal(chooseLowerVvshQuality([], '1080p', bps(100)), null);
  });

  it('never auto-switches between video rows and audio-only rows', () => {
    const mixed = [
      { id: '1080p', kbps: 5000 },
      { id: 'audio-192', kbps: 192, audioOnly: true },
      { id: '720p', kbps: 2500 },
      { id: 'audio-64', kbps: 64, audioOnly: true },
    ];
    // A slow video stream steps to the lower video row, never to audio.
    assert.equal(chooseLowerVvshQuality(mixed, '1080p', bps(100)), '720p');
    // An audio-only row steps only within audio rows.
    assert.equal(chooseLowerVvshQuality(mixed, 'audio-192', bps(100)), 'audio-64');
    assert.equal(chooseLowerVvshQuality(mixed, 'audio-64', bps(100)), null);
    // A playable audio row does not get substituted for a video row, and vice versa.
    assert.equal(chooseLowerVvshQuality(mixed, '720p', bps(3000)), null);
    assert.equal(chooseLowerVvshQuality(mixed, 'audio-192', bps(3000)), null);
  });

  it('exposes the safety factor', () => {
    assert.ok(VVSH_QUALITY_SAFETY > 0 && VVSH_QUALITY_SAFETY < 1);
  });
});
