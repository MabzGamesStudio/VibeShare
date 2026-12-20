/**
 * Pure decisions for the Watch page's ordinary video player: which speed choices it
 * offers, when the VibeShare controls may fade away, how time and downloaded file names
 * are written, and the box shape a video gets. Free of React and DOM types so the unit
 * tests can run in Node.
 */

/** The playback speeds the speed control offers, matching the VVSH player. */
export const NATIVE_VIDEO_SPEEDS: number[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3];

/** How long the VibeShare controls stay up after the last interaction. */
export const NATIVE_CONTROLS_HIDE_MS = 2600;

export interface NativeControlsHold {
  /** Only a playing video hides its controls; a paused one keeps them up. */
  playing: boolean;
  /** iPhone/iPad shows the controls in normal flow, always visible below the video. */
  ios: boolean;
  /** A drag of the seek bar is in progress. */
  scrubbing: boolean;
  /** A speed or sound panel is open. */
  panelOpen: boolean;
  /** The pointer is resting on the controls. */
  overControls: boolean;
  /** A pointer button is held down (on any part of the page). */
  pressing: boolean;
}

/**
 * Whether the controls may now fade away. Scrolling or any interaction keeps them up:
 * the caller resets the hide timer on scroll/wheel/touch/pointer/click/panel events and
 * consults this when the timer fires.
 */
export function nativeControlsMayHide(state: NativeControlsHold): boolean {
  return state.playing && !state.ios && !state.scrubbing && !state.panelOpen && !state.overControls && !state.pressing;
}

/** `m:ss` for a player's current time or duration; unusable values read as zero. */
export function formatPlayerTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|avi)$/i;
const EXT_BY_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/ogg': '.ogv',
  'video/x-msvideo': '.avi',
};

/** The name a downloaded video file gets: add the extension when the name lacks one. */
export function nativeVideoDownloadName(name: string, mime?: string): string {
  const base = name.trim() || 'video';
  return VIDEO_EXT.test(base) ? base : `${base}${EXT_BY_MIME[mime ?? ''] ?? '.mp4'}`;
}

/** A ratio usable for the video box: finite, and no wider than 4:1 or taller than 1:4. */
export function clampVideoRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 16 / 9;
  return Math.min(4, Math.max(0.25, ratio));
}
