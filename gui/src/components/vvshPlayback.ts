/**
 * Pure decisions for the VvshPlayer's iPhone/iPad layout, WebKit fullscreen path, and
 * metadata handling. Kept outside the component and free of DOM types so the unit tests
 * can run in Node.
 */

export interface VvshNavigatorLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}

/**
 * iPhone and iPad, including iPadOS 13+ Safari, which reports a Mac platform with touch
 * points. Macs have no touch screen, so they stay on the desktop player.
 */
export function vvshIsIOS(nav: VvshNavigatorLike | null | undefined): boolean {
  if (!nav) return false;
  if (/iPhone|iPad|iPod/i.test(nav.userAgent ?? '')) return true;
  return /Mac/i.test(nav.platform ?? '') && (nav.maxTouchPoints ?? 0) > 1;
}

/** The WebKit fullscreen part of HTMLVideoElement, which TypeScript's lib.dom lacks. */
export interface VvshIOSFullscreenVideo {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitSetPresentationMode?: (mode: 'fullscreen' | 'inline' | 'picture-in-picture') => void;
  webkitSupportsPresentationMode?: (mode: 'fullscreen' | 'inline' | 'picture-in-picture') => boolean;
  webkitDisplayingFullscreen?: boolean;
}

export type VvshIOSFullscreenAction =
  | 'webkitExitFullscreen'
  | 'webkitSetPresentationMode:inline'
  | 'webkitEnterFullscreen'
  | 'webkitSetPresentationMode:fullscreen'
  | 'unavailable';

/**
 * Which WebKit call makes the video fullscreen (or leaves it). iPhone Safari rejects
 * Element.requestFullscreen(), so the video element's own API is the supported path:
 * prefer webkitEnterFullscreen/webkitExitFullscreen, then presentation mode.
 */
export function vvshIOSFullscreenAction(
  video: VvshIOSFullscreenVideo | null | undefined,
  fullscreen: boolean
): VvshIOSFullscreenAction {
  if (!video) return 'unavailable';
  const presentation = (mode: 'fullscreen' | 'inline'): boolean =>
    typeof video.webkitSetPresentationMode === 'function' &&
    (typeof video.webkitSupportsPresentationMode !== 'function' || video.webkitSupportsPresentationMode(mode));
  if (fullscreen) {
    if (typeof video.webkitExitFullscreen === 'function') return 'webkitExitFullscreen';
    if (presentation('inline')) return 'webkitSetPresentationMode:inline';
    return 'unavailable';
  }
  if (typeof video.webkitEnterFullscreen === 'function') return 'webkitEnterFullscreen';
  if (presentation('fullscreen')) return 'webkitSetPresentationMode:fullscreen';
  return 'unavailable';
}

export interface VvshMetadataSeekInput {
  /** The position of an explicit seek or source change; null for the initial open. */
  pendingSeek: number | null;
  /** True while a MediaSource positions itself after its target chunk arrives. */
  chunkStreaming: boolean;
  /** True while the viewer is dragging the scrubber. */
  scrubbing: boolean;
  /** The viewer still wants playback; a pause clears it until play is pressed again. */
  playIntent: boolean;
}

export interface VvshMetadataSeekDecision {
  seekTo: number | null;
  play: boolean;
}

/**
 * What a loadedmetadata event may do. It is deliberately allowed to do nothing: the
 * initial open has no pending seek, a MediaSource must position itself only after its
 * target chunk, and a viewer dragging the scrubber has taken over the position.
 */
export function vvshMetadataSeek(input: VvshMetadataSeekInput): VvshMetadataSeekDecision {
  if (input.pendingSeek === null || input.scrubbing || input.chunkStreaming) {
    return { seekTo: null, play: false };
  }
  return { seekTo: input.pendingSeek, play: input.playIntent };
}
