// Frame timing for the VVSH thumbnail picker: the default midpoint frame, one-frame
// steps at the measured rate, and what gets published when a thumbnail is not set.
// Kept free of DOM and React so these rules can be tested on their own.
export const DEFAULT_VIDEO_FPS = 30;

/** The measured rate when it is usable, otherwise the 30 fps fallback. */
export function thumbnailFps(fps?: number | null): number {
  return typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_VIDEO_FPS;
}

/** A usable clip duration; missing, negative or non-finite lengths count as unknown. */
export function clipSeconds(duration?: number | null): number {
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/** The default thumbnail position: the midpoint of the clip, or 0 when there is no length. */
export function midpointSeconds(duration?: number | null): number {
  const total = clipSeconds(duration);
  return total > 0 ? total / 2 : 0;
}

/** Keeps a time inside the clip. A missing time starts at 0, and the end is the duration. */
export function clampFrameTime(time: number, duration?: number | null): number {
  const total = clipSeconds(duration);
  if (!(total > 0)) return 0;
  if (!Number.isFinite(time)) return 0;
  return Math.min(total, Math.max(0, time));
}

/** The length of one frame at the measured rate, defaulting to 30 fps. */
export function frameStepSeconds(fps?: number | null): number {
  return 1 / thumbnailFps(fps);
}

/** Steps one frame right (+1) or left (-1), clamped at the clip's start and end. */
export function stepFrame(time: number, direction: -1 | 1, duration?: number | null, fps?: number | null): number {
  const total = clipSeconds(duration);
  if (!(total > 0)) return 0;
  return clampFrameTime(clampFrameTime(time, total) + direction * frameStepSeconds(fps), total);
}

/**
 * Decides which thumbnail to publish. A thumbnail already showing (user-picked or
 * default) always wins; if the user explicitly cleared it, keep it empty; otherwise
 * fall back to the midpoint frame, e.g. for a resumed job whose source is in IndexedDB.
 */
export function thumbnailToPublish(input: {
  selected: string | undefined;
  touched: boolean;
  midpoint: string | undefined;
}): string | undefined {
  if (input.selected) return input.selected;
  if (input.touched) return undefined;
  return input.midpoint;
}
