// Thumbnail crop geometry for the VVSH video frame picker. A crop is a zoom factor and
// a centre in normalized frame coordinates. Both normalized dimensions are 1 / zoom,
// so the cutout always keeps the video frame's aspect ratio; its pixel size is derived
// from the frame size. Kept free of DOM and React so it can be tested on its own.
export const MAX_CROP_ZOOM = 8;
export const MIN_CROP_SOURCE_PIXELS = 32;

export interface CropState {
  /** 1 is the full frame; larger values make a smaller, more detailed cutout. */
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

/** The whole frame, centred: the pre-crop default and the Reset state. */
export function fullFrameCrop(): CropState {
  return { zoom: 1, centerX: 0.5, centerY: 0.5 };
}

/**
 * The highest usable zoom for this frame: never more than MAX_CROP_ZOOM, and never so
 * far in that the shorter side of the cutout drops below MIN_CROP_SOURCE_PIXELS. A
 * frame without usable dimensions cannot be cropped (zoom stays at 1).
 */
export function maxCropZoom(frameWidth: number, frameHeight: number): number {
  const width = usable(frameWidth);
  const height = usable(frameHeight);
  if (!(width > 0) || !(height > 0)) return 1;
  return Math.max(1, Math.min(MAX_CROP_ZOOM, Math.min(width, height) / MIN_CROP_SOURCE_PIXELS));
}

/** Keeps the zoom and centre valid for this frame, so the box always stays inside it. */
export function clampCropState(state: CropState, frameWidth: number, frameHeight: number): CropState {
  const maxZoom = maxCropZoom(frameWidth, frameHeight);
  const zoom = clamp(finiteOr(state.zoom, 1), 1, maxZoom);
  const half = 0.5 / zoom;
  return {
    zoom,
    centerX: clamp(finiteOr(state.centerX, 0.5), half, 1 - half),
    centerY: clamp(finiteOr(state.centerY, 0.5), half, 1 - half),
  };
}

/** The crop box as fractions of the frame (for the on-screen overlay). */
export function normalizedCropRect(state: CropState): NormalizedCropRect {
  const zoom = Math.max(1, finiteOr(state.zoom, 1));
  const width = 1 / zoom;
  const half = width / 2;
  const centerX = clamp(finiteOr(state.centerX, 0.5), half, 1 - half);
  const centerY = clamp(finiteOr(state.centerY, 0.5), half, 1 - half);
  return { x: centerX - half, y: centerY - half, width, height: width };
}

/** The cutout in source pixels; undefined when the frame size is unknown. */
export function cropPixels(state: CropState, frameWidth: number, frameHeight: number): PixelCropRect | undefined {
  const width = usable(frameWidth);
  const height = usable(frameHeight);
  if (!(width > 0) || !(height > 0)) return undefined;
  const rect = normalizedCropRect(clampCropState(state, width, height));
  return {
    x: rect.x * width,
    y: rect.y * height,
    width: rect.width * width,
    height: rect.height * height,
  };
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
