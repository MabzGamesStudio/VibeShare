// Pure VVSH encoding-row configuration. Kept free of DOM/MediaRecorder imports so Node
// tests (and other non-browser tooling) can import the defaults and migration helpers
// without pulling in a browser-only module graph.
export interface EncodeRow {
  id: string;
  height: number;
  /** Target width; 0 while the field is empty (the form warns that it must be filled). */
  width: number;
  fps: number;
  kbps: number;
  /** How a width×height of another shape than the video treats it. */
  fit: 'crop' | 'squish';
  /** Audio only: no video track; `kbps` is the Opus audio bitrate. */
  audioOnly?: boolean;
  customFps?: boolean;
  customHeight?: boolean;
  customWidth?: boolean;
}

/** The synthetic row an audio-only stream encodes: one Opus track, no video. */
export function audioEncodeRow(kbps: number): EncodeRow {
  return { id: 'audio', height: 0, width: 0, fit: 'crop', fps: 30, kbps, audioOnly: true };
}

export function rowId(height: number, fps: number): string {
  return `${height}p${fps}`;
}

export function defaultKbps(height: number, fps: number): number {
  const atThirty: Record<number, number> = { 360: 800, 480: 1200, 720: 2500, 1080: 5000, 1440: 12_000, 2160: 20_000, 4320: 45_000 };
  return Math.round((atThirty[height] ?? Math.round(height * 8)) * (fps / 30));
}

// One encoding on page load. Picking a video replaces it with a single row shaped like
// the source; more rows (video and/or audio-only) are added by the publisher.
export const DEFAULT_ROWS: EncodeRow[] = [
  { id: rowId(1080, 30), height: 1080, width: 1920, fit: 'crop', fps: 30, kbps: defaultKbps(1080, 30) },
];

export function estimateBytes(row: EncodeRow, seconds: number, audioKbps = 128): number {
  // An audio-only row's kbps already is the audio bitrate (there is no video bitrate).
  return Math.round((((row.audioOnly ? 0 : row.kbps) + (row.audioOnly ? row.kbps : audioKbps)) * 1000 * Math.max(0, seconds)) / 8);
}

/** Structural shape of one saved job row; VvshJob.rows satisfies it. */
export interface JobRowShape {
  id: string;
  height: number;
  width?: number;
  fit?: 'crop' | 'squish';
  fps: number;
  kbps: number;
  audioOnly?: boolean;
  customFps?: boolean;
  customHeight?: boolean;
  customWidth?: boolean;
}

/**
 * Restores a saved job's encoding rows. Older jobs had a top-level audio-only mode plus
 * the (ignored) video rows; migrate those to one audio-only row using the saved bitrate.
 * Current jobs carry per-row audioOnly flags, which are preserved here.
 */
export function restoreJobRows(job: { rows?: JobRowShape[]; audioOnly?: boolean; audioKbps?: number }): EncodeRow[] | null {
  if (job.audioOnly) {
    return [
      {
        id: 'audio',
        height: 720,
        width: 1280,
        fit: 'crop',
        fps: 30,
        kbps: job.audioKbps ?? 128,
        audioOnly: true,
        customFps: false,
        customHeight: false,
        customWidth: false,
      },
    ];
  }
  if (!job.rows?.length) return null;
  return job.rows.map((row) => ({
    ...row,
    width: row.width ?? 0,
    fit: row.fit ?? 'crop',
    customFps: false,
    customHeight: false,
    customWidth: false,
  }));
}
