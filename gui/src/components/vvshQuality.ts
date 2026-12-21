// Auto quality for a chunked VVSH stream. Once the prefetch batch gives us a real
// aggregate download rate, pick the highest encoding whose bitrate fits that rate at the
// current playback speed; only ever step down (the viewer can still pick a quality by
// hand, which turns auto off).
export interface VvshQualityOption {
  id: string;
  kbps: number;
  /** Audio-only row: auto quality only steps among rows of the same kind as the active one. */
  audioOnly?: boolean;
}

/** Headroom kept between the measured download rate and the encoding we choose. */
export const VVSH_QUALITY_SAFETY = 0.85;

/**
 * A lower rendition to switch to, or null when the current one already fits or there is
 * no lower one. `playbackRate` matters: at 2× the same encoding consumes twice the
 * bandwidth per wall-clock second.
 */
export function chooseLowerVvshQuality(
  bitrates: readonly VvshQualityOption[],
  activeId: string,
  bytesPerSecond: number,
  playbackRate = 1,
  safety = VVSH_QUALITY_SAFETY
): string | null {
  if (!(bytesPerSecond > 0) || !Number.isFinite(bytesPerSecond)) return null;
  const valid = bitrates.filter((entry) => Number.isFinite(entry.kbps) && entry.kbps > 0).sort((a, b) => b.kbps - a.kbps);
  const current = valid.find((entry) => entry.id === activeId);
  if (!current) return null;
  // A video row never turns into an audio-only track (or back): switching between those
  // is an explicit viewer choice. Auto quality only steps within the active row's kind.
  const options = valid.filter((entry) => (entry.audioOnly === true) === (current.audioOnly === true));
  const rate = Math.max(0.25, Number.isFinite(playbackRate) ? playbackRate : 1);
  const availableKbps = ((bytesPerSecond * 8) / 1000) * Math.max(0.1, Math.min(1, safety));
  // The current encoding is affordable: stay on it. (No upgrades here; auto starts at
  // the default/highest and only moves down when the network cannot carry it.)
  if (current.kbps * rate <= availableKbps) return null;
  const lower = options.filter((entry) => entry.kbps < current.kbps);
  if (!lower.length) return null;
  return (lower.find((entry) => entry.kbps * rate <= availableKbps) ?? lower[lower.length - 1]).id;
}
