// Thumbnail crop geometry for the VVSH video frame picker. Published thumbnails are
// always 16:9, so the crop is the largest 16:9 rectangle that fits the video frame at
// zoom 1, shrunk by the zoom factor and moved by a centre in normalized frame
// coordinates. Kept free of DOM and React so it can be tested on its own.
export const THUMBNAIL_ASPECT_RATIO = 16 / 9;
export const MAX_CROP_ZOOM = 8;
export const MIN_CROP_SOURCE_PIXELS = 32;

export interface CropState {
  /** 1 is the base 16:9 crop; larger values make a smaller, more detailed cutout. */
  zoom: number;
  /** Crop centre as a fraction of the frame width / height. */
  centerX: number;
  centerY: number;
}

/** Fractions of the frame (0..1), used to place the crop box over the preview. */
export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The cutout in the video's own pixels, ready for a canvas drawImage source rect. */
export interface PixelCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function usable(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** The largest 16:9 rectangle that fits this frame; callers pass usable dimensions. */
function baseSize(frameWidth: number, frameHeight: number): { width: number; height: number } {
  const width = Math.min(frameWidth, frameHeight * THUMBNAIL_ASPECT_RATIO);
  // The min also absorbs a possible rounding epsilon at the frame edge.
  const height = Math.min(frameHeight, width / THUMBNAIL_ASPECT_RATIO);
  return { width, height };
}

/**
 * The base crop at zoom 1: the largest 16:9 rectangle that fits the frame, centred.
 * The name is kept for compatibility, but for non-16:9 footage this is not the whole
 * frame (a portrait video gets a horizontal band, an ultrawide one a vertical band).
 */
export function fullFrameCrop(): CropState {
  return { zoom: 1, centerX: 0.5, centerY: 0.5 };
}

/**
 * The highest usable zoom for this frame: never more than MAX_CROP_ZOOM, and never so
 * far in that the shorter side of the 16:9 cutout drops below MIN_CROP_SOURCE_PIXELS.
 * The shorter side is always the cutout's height. A frame without usable dimensions
 * cannot be cropped (zoom stays at 1).
 */
export function maxCropZoom(frameWidth: number, frameHeight: number): number {
  const width = usable(frameWidth);
  const height = usable(frameHeight);
  if (!(width > 0) || !(height > 0)) return 1;
  const base = baseSize(width, height);
  return Math.max(1, Math.min(MAX_CROP_ZOOM, base.height / MIN_CROP_SOURCE_PIXELS));
}

/** Keeps the zoom and centre valid for this frame, so the box always stays inside it. */
export function clampCropState(state: CropState, frameWidth: number, frameHeight: number): CropState {
  const width = usable(frameWidth);
  const height = usable(frameHeight);
  if (!(width > 0) || !(height > 0)) return fullFrameCrop();
  const maxZoom = maxCropZoom(width, height);
  const zoom = clamp(finiteOr(state.zoom, 1), 1, maxZoom);
  const base = baseSize(width, height);
  const halfWidth = base.width / width / zoom / 2;
  const halfHeight = base.height / height / zoom / 2;
  return {
    zoom,
    centerX: clamp(finiteOr(state.centerX, 0.5), halfWidth, 1 - halfWidth),
    centerY: clamp(finiteOr(state.centerY, 0.5), halfHeight, 1 - halfHeight),
  };
}

/** The crop box as fractions of the frame, or undefined when the frame has no size. */
export function normalizedCropRect(
  state: CropState,
  frameWidth: number,
  frameHeight: number
): NormalizedCropRect | undefined {
  const width = usable(frameWidth);
  const height = usable(frameHeight);
  if (!(width > 0) || !(height > 0)) return undefined;
  const safe = clampCropState(state, width, height);
  const base = baseSize(width, height);
  const cropWidth = base.width / width / safe.zoom;
  const cropHeight = base.height / height / safe.zoom;
  return {
    x: safe.centerX - cropWidth / 2,
    y: safe.centerY - cropHeight / 2,
    width: cropWidth,
    height: cropHeight,
  };
}

/** The 16:9 cutout in source pixels; undefined when the frame size is unknown. */
export function cropPixels(state: CropState, frameWidth: number, frameHeight: number): PixelCropRect | undefined {
  const width = usable(frameWidth);
  const height = usable(frameHeight);
  if (!(width > 0) || !(height > 0)) return undefined;
  const rect = normalizedCropRect(state, width, height);
  if (!rect) return undefined;
  return {
    x: rect.x * width,
    y: rect.y * height,
    width: rect.width * width,
    height: rect.height * height,
  };
}

/** True while the crop can still be moved in at least one direction inside the frame. */
export function canPanCrop(state: CropState, frameWidth: number, frameHeight: number): boolean {
  const rect = normalizedCropRect(state, frameWidth, frameHeight);
  return Boolean(rect && (rect.width < 1 - 1e-9 || rect.height < 1 - 1e-9));
}

/** True at the centred base 16:9 crop (zoom 1): what Reset crop returns to. */
export function isDefaultCrop(state: CropState): boolean {
  return (
    Math.abs(finiteOr(state.zoom, 1) - 1) < 1e-9 &&
    Math.abs(finiteOr(state.centerX, 0.5) - 0.5) < 1e-9 &&
    Math.abs(finiteOr(state.centerY, 0.5) - 0.5) < 1e-9
  );
}

/** Moves the crop centre by normalized offsets (fractions of the full frame). */
export function moveCropState(
  state: CropState,
  dx: number,
  dy: number,
  frameWidth: number,
  frameHeight: number
): CropState {
  const safe = clampCropState(state, frameWidth, frameHeight);
  return clampCropState(
    { ...safe, centerX: safe.centerX + finiteOr(dx, 0), centerY: safe.centerY + finiteOr(dy, 0) },
    frameWidth,
    frameHeight
  );
}

/** Changes the zoom while keeping the crop centre where the user left it. */
export function zoomCropState(state: CropState, zoom: number, frameWidth: number, frameHeight: number): CropState {
  const safe = clampCropState(state, frameWidth, frameHeight);
  return clampCropState({ ...safe, zoom: finiteOr(zoom, safe.zoom) }, frameWidth, frameHeight);
}
