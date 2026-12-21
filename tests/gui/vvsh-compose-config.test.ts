import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

// Loaded dynamically like the other browser-module tests: these GUI modules use DOM and
// extensionless imports, while the test tsconfig targets Node. No DOM is touched at import.
interface Row {
  id: string;
  height: number;
  width?: number;
  fit?: 'crop' | 'squish';
  fps: number;
  kbps: number;
  audioOnly?: boolean;
}
const transcode = (await import(pathToFileURL(resolve(import.meta.dirname, '../../gui/src/media/transcode.ts')).href)) as {
  DEFAULT_ROWS: Row[];
  audioEncodeRow: (kbps: number) => Row;
  estimateBytes: (row: Row, seconds: number) => number;
};
const { restoreJobRows } = (await import(pathToFileURL(resolve(import.meta.dirname, '../../gui/src/media/vvshjobs.ts')).href)) as {
  restoreJobRows: (job: { rows?: Row[]; audioOnly?: boolean; audioKbps?: number }) => Row[] | null;
};
const { DEFAULT_ROWS, audioEncodeRow, estimateBytes } = transcode;

describe('VVSH publish defaults and job restore', () => {
  it('starts with exactly one video encoding on page load', () => {
    assert.equal(DEFAULT_ROWS.length, 1, 'page load has one encoding, not a 1080p+480p pair');
    const [row] = DEFAULT_ROWS;
    assert.equal(row.audioOnly, undefined);
    assert.equal(row.height, 1080);
    assert.equal(row.fps, 30);
    assert.ok(row.width && row.height && row.kbps > 0);
  });

  it('migrates an older top-level audio-only job to one audio-only row', () => {
    const legacyRows = [{ id: '1080p30', height: 1080, width: 1920, fit: 'crop' as const, fps: 30, kbps: 5000 }];
    const withBitrate = restoreJobRows({ rows: legacyRows, audioOnly: true, audioKbps: 96 });
    assert.deepEqual(
      withBitrate?.map((row) => ({ id: row.id, audioOnly: row.audioOnly === true, kbps: row.kbps, height: row.height, width: row.width, fps: row.fps })),
      [{ id: 'audio', audioOnly: true, kbps: 96, height: 720, width: 1280, fps: 30 }]
    );
    const defaulted = restoreJobRows({ rows: legacyRows, audioOnly: true });
    assert.equal(defaulted?.length, 1);
    assert.equal(defaulted?.[0]?.audioOnly, true);
    assert.equal(defaulted?.[0]?.kbps, 128);
  });

  it('keeps per-row audio flags and video rows in current jobs, and fills old optional fields', () => {
    const rows = [
      { id: '720p30', height: 720, width: 1280, fit: 'crop' as const, fps: 30, kbps: 2500 },
      { id: 'audio-128', height: 720, width: 1280, fit: 'crop' as const, fps: 30, kbps: 128, audioOnly: true },
    ];
    const restored = restoreJobRows({ rows });
    assert.ok(restored);
    assert.deepEqual(restored.map((row) => ({ id: row.id, audioOnly: row.audioOnly === true })), [
      { id: '720p30', audioOnly: false },
      { id: 'audio-128', audioOnly: true },
    ]);
    const old = restoreJobRows({ rows: [{ id: '480p30', height: 480, fps: 30, kbps: 1200 }] });
    assert.deepEqual({ width: old?.[0]?.width, fit: old?.[0]?.fit }, { width: 0, fit: 'crop' });
    assert.equal(restoreJobRows({ rows: [] }), null);
  });

  it('estimates an audio-only row from its own bitrate only', () => {
    assert.equal(estimateBytes(audioEncodeRow(128), 10), 160_000);
    assert.ok(estimateBytes(audioEncodeRow(64), 10) < estimateBytes(audioEncodeRow(128), 10));
  });
});
