// Pure arithmetic of the full-screen safe-viewing-area editor: moving one edge of the
// box by a drag, a wheel tick or an arrow key. Kept outside the component so the rules
// (order of edges, minimum span, direction) can be unit-tested in Node.
import type { SafeViewArea } from '../../../../src/shared/clientapi.js';
import { SAFE_VIEW_MIN_SPAN, clampSafeView } from '../../../../src/shared/clientdefaults.js';

export type SafeViewRegion = 'top' | 'right' | 'bottom' | 'left';
export const SAFE_VIEW_REGIONS: SafeViewRegion[] = ['top', 'right', 'bottom', 'left'];
/** How far one wheel tick or arrow key moves the chosen edge, in percent of the screen. */
export const SAFE_VIEW_EDGE_STEP = 2;

function limit(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * The area after moving one edge by a percentage of the screen. Only that edge moves:
 * dragging Top changes the top edge and keeps the bottom where it was (and so on). The
 * edge stops at the screen edge and at SAFE_VIEW_MIN_SPAN from its opposite edge, so the
 * box can never collapse. Directions are natural: +x is right, +y is down.
 */
export function applySafeViewDelta(area: SafeViewArea, region: SafeViewRegion, dxPercent: number, dyPercent: number): SafeViewArea {
  const dx = Number.isFinite(dxPercent) ? dxPercent : 0;
  const dy = Number.isFinite(dyPercent) ? dyPercent : 0;
  const next: SafeViewArea = { ...area };
  switch (region) {
    case 'top':
      next.startHeight = limit(area.startHeight + dy, 0, area.endHeight - SAFE_VIEW_MIN_SPAN);
      break;
    case 'bottom':
      next.endHeight = limit(area.endHeight + dy, area.startHeight + SAFE_VIEW_MIN_SPAN, 100);
      break;
    case 'left':
      next.startWidth = limit(area.startWidth + dx, 0, area.endWidth - SAFE_VIEW_MIN_SPAN);
      break;
    case 'right':
      next.endWidth = limit(area.endWidth + dx, area.startWidth + SAFE_VIEW_MIN_SPAN, 100);
      break;
  }
  return clampSafeView(next);
}

/**
 * Which way a wheel/trackpad scroll moves the selected edge: positive is right/down, so
 * scrolling down lowers Top/Bottom and pushes Left/Right to the right. Left/Right prefer
 * a horizontal scroll when the device sends one (trackpads) and fall back to the wheel.
 */
export function safeViewScrollDelta(region: SafeViewRegion, deltaX: number, deltaY: number, step = SAFE_VIEW_EDGE_STEP): number {
  const horizontal = region === 'left' || region === 'right';
  const raw = horizontal ? (deltaX !== 0 ? deltaX : deltaY) : deltaY;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  return Math.sign(raw) * step;
}
