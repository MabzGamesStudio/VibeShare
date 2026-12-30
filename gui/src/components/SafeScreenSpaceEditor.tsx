// The full-screen editor for the global "safe screen space" (Settings → Feed). It reuses
// the original drag UX: the whole viewport is the screen, the box is the safe area, the X
// divides it into four edge regions, and shading marks the padding outside the box.
// Drag, scroll (wheel/trackpad) or use the arrow keys to move an edge. Every change is
// saved to localStorage immediately; Cancel restores the value from when it was opened.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { createPortal } from 'react-dom';
import type { SafeViewArea } from '../../../src/shared/clientapi';
import {
  DEFAULT_SAFE_SCREEN_SPACE,
  normalizeSafeScreenSpace,
  readSafeScreenSpace,
  safeScreenSpaceToSafeViewArea,
  safeViewAreaToSafeScreenSpace,
  writeSafeScreenSpace,
  type SafeScreenSpace,
} from '../safeScreenSpace';
import {
  SAFE_VIEW_EDGE_STEP,
  SAFE_VIEW_REGIONS,
  applySafeViewDelta,
  safeViewScrollDelta,
  type SafeViewRegion,
} from './feed/safeViewArea';

const SAFE_SCREEN_SPACE_REGION_LABELS: Record<SafeViewRegion, string> = { top: 'Top', right: 'Right', bottom: 'Bottom', left: 'Left' };

export function SafeScreenSpaceEditor({ initial, onClose }: { initial?: SafeScreenSpace; onClose: () => void }) {
  const openedWith = useRef<SafeScreenSpace>({ ...DEFAULT_SAFE_SCREEN_SPACE });
  const [space, setSpace] = useState<SafeScreenSpace>(() => {
    const start = normalizeSafeScreenSpace(initial ?? readSafeScreenSpace());
    openedWith.current = start;
    return start;
  });
  const [region, setRegion] = useState<SafeViewRegion | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{
    region: SafeViewRegion;
    pointerId: number;
    startX: number;
    startY: number;
    base: SafeViewArea;
    target: HTMLElement;
  } | null>(null);

  const area = safeScreenSpaceToSafeViewArea(space);

  const applyArea = (nextArea: SafeViewArea): void => {
    const next = safeViewAreaToSafeScreenSpace(nextArea);
    setSpace(next);
    writeSafeScreenSpace(next);
  };
  const reset = () => {
    const next = normalizeSafeScreenSpace(DEFAULT_SAFE_SCREEN_SPACE);
    setSpace(next);
    writeSafeScreenSpace(next);
  };
  const cancel = () => {
    writeSafeScreenSpace(openedWith.current);
    onClose();
  };
  const done = () => onClose();

  useEffect(() => {
    document.body.classList.add('safe-view-open');
    return () => document.body.classList.remove('safe-view-open');
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose]);

  // Wheel over the overlay must never scroll the page behind it (React's wheel listener
  // is passive, so the non-passive blocker is installed here).
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const block = (event: WheelEvent) => event.preventDefault();
    element.addEventListener('wheel', block, { passive: false });
    return () => element.removeEventListener('wheel', block);
  }, []);

  useEffect(() => {
    stage.current?.focus({ preventScroll: true });
  }, []);

  // A drag that ends outside the region (or loses the pointer) must not stay armed.
  useEffect(() => {
    const end = () => {
      drag.current = null;
    };
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      window.removeEventListener('blur', end);
    };
  }, []);

  const beginDrag = (selected: SafeViewRegion, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    setRegion(selected);
    drag.current = {
      region: selected,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      base: area,
      target: event.currentTarget,
    };
    // Capture so the drag keeps working when the pointer leaves the region or the box.
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is an optimisation; the handlers still receive moves while over.
    }
  };

  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const rect = stage.current?.getBoundingClientRect();
    if (!rect) return;
    const dx = ((event.clientX - current.startX) / Math.max(1, rect.width)) * 100;
    const dy = ((event.clientY - current.startY) / Math.max(1, rect.height)) * 100;
    applyArea(applySafeViewDelta(current.base, current.region, dx, dy));
  };

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    try {
      if (current.target.hasPointerCapture(event.pointerId)) current.target.releasePointerCapture(event.pointerId);
    } catch {
      // The browser already released it (pointercancel).
    }
  };

  const stepEdge = (selected: SafeViewRegion, event: ReactKeyboardEvent<HTMLElement>) => {
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -SAFE_VIEW_EDGE_STEP;
    else if (event.key === 'ArrowRight') dx = SAFE_VIEW_EDGE_STEP;
    else if (event.key === 'ArrowUp') dy = -SAFE_VIEW_EDGE_STEP;
    else if (event.key === 'ArrowDown') dy = SAFE_VIEW_EDGE_STEP;
    else return;
    event.preventDefault();
    event.stopPropagation();
    setRegion(selected);
    applyArea(applySafeViewDelta(area, selected, dx, dy));
  };

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest('.safe-view-toolbar, .safe-view-hint')) return;
    const element = target.closest<HTMLElement>('[data-safe-region]');
    const active = (element?.dataset.safeRegion as SafeViewRegion | undefined) ?? region;
    if (!active) return;
    if (element) setRegion(active);
    const delta = safeViewScrollDelta(active, event.deltaX, event.deltaY);
    if (!delta) return;
    const horizontal = active === 'left' || active === 'right';
    applyArea(applySafeViewDelta(area, active, horizontal ? delta : 0, horizontal ? 0 : delta));
  };

  const width = area.endWidth - area.startWidth;
  const height = area.endHeight - area.startHeight;
  const compact = width < 18 || height < 18;

  return createPortal(
    <div
      ref={stage}
      className="safe-view-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Safe screen space"
      tabIndex={-1}
      onWheel={onWheel}
    >
      {/* The parts of the screen outside the safe box are shaded. */}
      <div className="safe-view-shade safe-view-shade-top" style={{ height: `${area.startHeight}%` }} />
      <div className="safe-view-shade safe-view-shade-bottom" style={{ height: `${100 - area.endHeight}%` }} />
      <div
        className="safe-view-shade safe-view-shade-left"
        style={{ top: `${area.startHeight}%`, bottom: `${100 - area.endHeight}%`, width: `${area.startWidth}%` }}
      />
      <div
        className="safe-view-shade safe-view-shade-right"
        style={{ top: `${area.startHeight}%`, bottom: `${100 - area.endHeight}%`, width: `${100 - area.endWidth}%` }}
      />

      <div
        className={`safe-view-box${compact ? ' safe-view-compact' : ''}`}
        style={{ left: `${area.startWidth}%`, top: `${area.startHeight}%`, width: `${width}%`, height: `${height}%` }}
      >
        <svg className="safe-view-x" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" y1="0" x2="100" y2="100" />
          <line x1="100" y1="0" x2="0" y2="100" />
        </svg>
        {SAFE_VIEW_REGIONS.map((side) => (
          <button
            key={side}
            type="button"
            className={`safe-view-region safe-view-region-${side}${region === side ? ' selected' : ''}`}
            data-safe-region={side}
            aria-label={`${SAFE_SCREEN_SPACE_REGION_LABELS[side]} region. Drag, scroll or use the arrow keys to move this edge.`}
            aria-pressed={region === side}
            onClick={() => setRegion(side)}
            onFocus={() => setRegion(side)}
            onKeyDown={(event) => stepEdge(side, event)}
            onPointerDown={(event) => beginDrag(side, event)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <span className="safe-view-region-label">{SAFE_SCREEN_SPACE_REGION_LABELS[side]}</span>
          </button>
        ))}
        {SAFE_VIEW_REGIONS.map((side) => (
          <button
            key={`handle-${side}`}
            type="button"
            tabIndex={-1}
            className={`safe-view-handle safe-view-handle-${side}${region === side ? ' selected' : ''}`}
            data-safe-region={side}
            aria-label={`Move the ${SAFE_SCREEN_SPACE_REGION_LABELS[side].toLowerCase()} edge`}
            onFocus={() => setRegion(side)}
            onKeyDown={(event) => stepEdge(side, event)}
            onPointerDown={(event) => beginDrag(side, event)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          />
        ))}
      </div>

      <div className="safe-view-toolbar">
        <div className="safe-view-heading">
          <strong>Safe screen space</strong>
          <span>Keep the site's content inside the box; the shaded screen stays clear on every page.</span>
        </div>
        <div className="safe-view-actions">
          <button type="button" className="safe-view-button" onClick={reset}>
            Reset
          </button>
          <button type="button" className="safe-view-button" onClick={cancel}>
            Cancel
          </button>
          <button type="button" className="safe-view-button primary" onClick={done}>
            Done
          </button>
        </div>
      </div>

      <div className="safe-view-hint">
        <span className="safe-view-hint-text">
          {region
            ? `${SAFE_SCREEN_SPACE_REGION_LABELS[region]} selected — drag, scroll or use the arrow keys to move that edge.`
            : 'Pick a side of the box, then drag, scroll or use the arrow keys to move that edge.'}
        </span>
        <span className="safe-view-values">
          Top {space.top}% · Right {space.right}% · Bottom {space.bottom}% · Left {space.left}%
        </span>
      </div>
    </div>,
    document.body
  );
}

export default SafeScreenSpaceEditor;
