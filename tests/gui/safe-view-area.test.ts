import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FULL_SAFE_VIEW } from '../../src/shared/clientdefaults.js';
import {
  SAFE_VIEW_EDGE_STEP,
  SAFE_VIEW_REGIONS,
  applySafeViewDelta,
  safeViewScrollDelta,
} from '../../gui/src/components/feed/safeViewArea.js';

const area = (patch: Partial<typeof FULL_SAFE_VIEW>) => ({ ...FULL_SAFE_VIEW, ...patch });

describe('safe viewing area edge dragging', () => {
  it('moves only the chosen edge and keeps its opposite edge fixed', () => {
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'top', 0, 25), area({ startHeight: 25 }));
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'bottom', 0, -20), area({ endHeight: 80 }));
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'left', 15, 0), area({ startWidth: 15 }));
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'right', -30, 0), area({ endWidth: 70 }));
  });

  it('moves edges in the drag direction (right/down is positive)', () => {
    const box = area({ startWidth: 20, endWidth: 80, startHeight: 10, endHeight: 90 });
    // Dragging the top edge down or the bottom edge up shrinks the box.
    assert.equal(applySafeViewDelta(box, 'top', 0, 10).startHeight, 20);
    assert.equal(applySafeViewDelta(box, 'bottom', 0, -10).endHeight, 80);
    // Dragging the left edge right or the right edge left shrinks it.
    assert.equal(applySafeViewDelta(box, 'left', 10, 0).startWidth, 30);
    assert.equal(applySafeViewDelta(box, 'right', -10, 0).endWidth, 70);
    // The other axis is ignored for an edge.
    assert.deepEqual(applySafeViewDelta(box, 'top', 999, 0), box);
    assert.deepEqual(applySafeViewDelta(box, 'left', 0, 999), box);
  });

  it('stops at the screen edge', () => {
    assert.equal(applySafeViewDelta(area({ startWidth: 20 }), 'left', -50, 0).startWidth, 0);
    assert.equal(applySafeViewDelta(area({ endWidth: 80 }), 'right', 50, 0).endWidth, 100);
    assert.equal(applySafeViewDelta(area({ startHeight: 20 }), 'top', 0, -50).startHeight, 0);
    assert.equal(applySafeViewDelta(area({ endHeight: 80 }), 'bottom', 0, 50).endHeight, 100);
  });

  it('never lets an edge cross its opposite one: the box stays at least 10% wide and tall', () => {
    const narrow = area({ startWidth: 20, endWidth: 40, startHeight: 10, endHeight: 40 });
    assert.deepEqual(applySafeViewDelta(narrow, 'left', 80, 0), area({ startWidth: 30, endWidth: 40, startHeight: 10, endHeight: 40 }));
    assert.deepEqual(applySafeViewDelta(narrow, 'right', -80, 0), area({ startWidth: 20, endWidth: 30, startHeight: 10, endHeight: 40 }));
    assert.equal(applySafeViewDelta(narrow, 'top', 0, 80).startHeight, 30);
    assert.equal(applySafeViewDelta(narrow, 'bottom', 0, -80).endHeight, 20);
    // A very small drag that would leave less than the minimum stops at the minimum.
    const almost = area({ startWidth: 0, endWidth: 10, startHeight: 0, endHeight: 10 });
    assert.equal(applySafeViewDelta(almost, 'left', 5, 0).startWidth, 0);
    assert.equal(applySafeViewDelta(almost, 'top', 0, -5).startHeight, 0);
    assert.equal(applySafeViewDelta(almost, 'right', -5, 0).endWidth, 10);
    assert.equal(applySafeViewDelta(almost, 'bottom', 0, -5).endHeight, 10);
  });

  it('rounds to whole percentages, like the saved safe area', () => {
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'left', 12.6, 0), area({ startWidth: 13 }));
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'bottom', 0, -12.6), area({ endHeight: 87 }));
    assert.deepEqual(applySafeViewDelta(FULL_SAFE_VIEW, 'right', Number.NaN, 0), FULL_SAFE_VIEW);
  });
});

describe('safe viewing area scroll and key steps', () => {
  it('offers all four edge regions', () => {
    assert.deepEqual(SAFE_VIEW_REGIONS, ['top', 'right', 'bottom', 'left']);
    assert.equal(SAFE_VIEW_EDGE_STEP, 2);
  });

  it('uses the vertical wheel for top and bottom, and horizontal first for left and right', () => {
    assert.equal(safeViewScrollDelta('top', 0, 100), SAFE_VIEW_EDGE_STEP);
    assert.equal(safeViewScrollDelta('bottom', 0, -100), -SAFE_VIEW_EDGE_STEP);
    assert.equal(safeViewScrollDelta('top', 50, 0), 0, 'a sideways swipe does not move a horizontal edge');
    assert.equal(safeViewScrollDelta('right', 100, 12), SAFE_VIEW_EDGE_STEP);
    assert.equal(safeViewScrollDelta('right', -100, 12), -SAFE_VIEW_EDGE_STEP);
    assert.equal(safeViewScrollDelta('left', 0, 100), SAFE_VIEW_EDGE_STEP, 'a plain mouse wheel still moves a side edge');
    assert.equal(safeViewScrollDelta('left', 0, -100), -SAFE_VIEW_EDGE_STEP);
    assert.equal(safeViewScrollDelta('top', 0, 0), 0);
    assert.equal(safeViewScrollDelta('left', 0, 0), 0);
  });

  it('lets the caller choose a finer or coarser step', () => {
    assert.equal(safeViewScrollDelta('top', 0, 100, 5), 5);
    assert.equal(safeViewScrollDelta('bottom', 0, -100, 5), -5);
  });
});
