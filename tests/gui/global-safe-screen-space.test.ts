// Independent checks for the global safe screen space: localStorage shape/clamping,
// the conversion to the layouts' SafeViewArea, the same-tab/cross-tab update path,
// the Settings card + full-screen adjuster, and the removal of per-page safe controls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_SAFE_SCREEN_SPACE,
  SAFE_SCREEN_SPACE_EVENT,
  SAFE_SCREEN_SPACE_KEY,
  clampSafeScreenSpace,
  normalizeSafeScreenSpace,
  safeScreenSpaceToSafeViewArea,
  safeViewAreaToSafeScreenSpace,
  subscribeSafeScreenSpace,
  writeSafeScreenSpace,
  readSafeScreenSpace,
  type SafeScreenSpace,
} from '../../gui/src/safeScreenSpace.js';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const compact = (text: string): string => text.replace(/\s+/g, ' ');
const settings = read('gui/src/pages/Settings.tsx');
const editor = read('gui/src/components/SafeScreenSpaceEditor.tsx');
const pageEditor = read('gui/src/components/feed/PageEditor.tsx');
const shorts = read('gui/src/components/feed/Shorts.tsx');
const stream = read('gui/src/components/feed/Stream.tsx');
const moduleSource = read('gui/src/safeScreenSpace.ts');
const hookSource = read('gui/src/useSafeScreenSpace.ts');

class FakeStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

type Listener = (event: { type: string; key?: string | null }) => void;

class FakeWindow {
  readonly listeners = new Map<string, Set<Listener>>();
  constructor(readonly localStorage = new FakeStorage()) {}
  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: { type: string; key?: string | null }): boolean {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
    return true;
  }
}

function withWindow(run: (fake: FakeWindow) => void): void {
  const globals = globalThis as unknown as { window?: unknown };
  const previous = globals.window;
  const fake = new FakeWindow();
  globals.window = fake;
  try {
    run(fake);
  } finally {
    if (previous === undefined) delete globals.window;
    else globals.window = previous;
  }
}

describe('global safe screen space storage and clamping', () => {
  it('uses localStorage.safeScreenSpace with four percentage paddings', () => {
    assert.equal(SAFE_SCREEN_SPACE_KEY, 'safeScreenSpace');
    assert.deepEqual(DEFAULT_SAFE_SCREEN_SPACE, { top: 0, right: 0, bottom: 0, left: 0 });
    assert.equal(Object.isFrozen(DEFAULT_SAFE_SCREEN_SPACE), true);
    assert.equal(moduleSource.includes('localStorage'), true);
    // The value is a browser preference, not a client setting that gets sent to nodes.
    assert.equal(moduleSource.includes("from '../../src/shared/clientdefaults.js'"), true);
    assert.equal(moduleSource.includes('safeScreenSpace:'), false);
  });

  it('normalizes whole percentages 0–100, rounded, with malformed values as zero', () => {
    assert.deepEqual(normalizeSafeScreenSpace({ top: 12.6, right: '7.4', bottom: -5, left: 100 }), {
      top: 13,
      right: 0,
      bottom: 0,
      left: 90,
    });
    assert.equal(normalizeSafeScreenSpace({ right: '7.4' }).right, 7);
    assert.deepEqual(normalizeSafeScreenSpace(undefined), DEFAULT_SAFE_SCREEN_SPACE);
    assert.deepEqual(normalizeSafeScreenSpace(null), DEFAULT_SAFE_SCREEN_SPACE);
    assert.deepEqual(normalizeSafeScreenSpace([]), DEFAULT_SAFE_SCREEN_SPACE);
    assert.deepEqual(normalizeSafeScreenSpace('yikes'), DEFAULT_SAFE_SCREEN_SPACE);
    assert.deepEqual(normalizeSafeScreenSpace({ top: 'nope', right: Number.NaN, bottom: Number.POSITIVE_INFINITY, left: -10 }), {
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });
  });

  it('keeps at least a 10% span: the first edge (top/left) wins over its opposite', () => {
    assert.deepEqual(normalizeSafeScreenSpace({ top: 90, bottom: 50, left: 60, right: 50 }), {
      top: 90,
      right: 30,
      bottom: 0,
      left: 60,
    });
    // The clamp is idempotent and shared with the layouts' previous safe-area limits.
    const once = clampSafeScreenSpace({ top: 45, bottom: 60, left: 20, right: 90 });
    assert.deepEqual(once, { top: 45, right: 70, bottom: 45, left: 20 });
    assert.deepEqual(clampSafeScreenSpace(once), once);
    assert.deepEqual(normalizeSafeScreenSpace({ top: 100, bottom: 0 }), { top: 90, right: 0, bottom: 0, left: 0 });
  });

  it('maps the four paddings to/from the layouts’ start/end SafeViewArea', () => {
    assert.deepEqual(safeScreenSpaceToSafeViewArea({ top: 10, right: 20, bottom: 30, left: 40 }), {
      startWidth: 40,
      endWidth: 80,
      startHeight: 10,
      endHeight: 70,
    });
    assert.deepEqual(safeViewAreaToSafeScreenSpace({ startWidth: 40, endWidth: 80, startHeight: 10, endHeight: 70 }), {
      top: 10,
      right: 20,
      bottom: 30,
      left: 40,
    });
    const roundTrip = safeViewAreaToSafeScreenSpace(safeScreenSpaceToSafeViewArea({ top: 5, right: 15, bottom: 25, left: 35 }));
    assert.deepEqual(roundTrip, { top: 5, right: 15, bottom: 25, left: 35 });
    assert.deepEqual(safeScreenSpaceToSafeViewArea({ top: 99, bottom: 99 }), { startWidth: 0, endWidth: 100, startHeight: 90, endHeight: 100 });
  });
});

describe('global safe screen space browser updates', () => {
  it('reads the stored key, tolerates absent/corrupt storage and writes the normalized shape', () => {
    withWindow((fake) => {
      assert.deepEqual(readSafeScreenSpace(), DEFAULT_SAFE_SCREEN_SPACE);
      fake.localStorage.items.set(SAFE_SCREEN_SPACE_KEY, JSON.stringify({ top: 8, right: 4, bottom: 8, left: 4 }));
      assert.deepEqual(readSafeScreenSpace(), { top: 8, right: 4, bottom: 8, left: 4 });
      fake.localStorage.items.set(SAFE_SCREEN_SPACE_KEY, 'not json');
      assert.deepEqual(readSafeScreenSpace(), DEFAULT_SAFE_SCREEN_SPACE);
      const seen: { type?: string; detail?: unknown }[] = [];
      fake.addEventListener(SAFE_SCREEN_SPACE_EVENT, (event) => seen.push(event));
      const saved = writeSafeScreenSpace({ top: 12, right: 3, bottom: 99, left: 4 });
      assert.deepEqual(saved, { top: 12, right: 3, bottom: 78, left: 4 });
      assert.deepEqual(JSON.parse(fake.localStorage.getItem(SAFE_SCREEN_SPACE_KEY) ?? 'null'), saved);
      assert.equal(seen.at(-1)?.type, SAFE_SCREEN_SPACE_EVENT);
    });
  });

  it('notifies this tab via a custom event and other tabs via storage, ignoring other keys', () => {
    withWindow((fake) => {
      const seen: SafeScreenSpace[] = [];
      const unsubscribe = subscribeSafeScreenSpace((space) => seen.push(space));
      try {
        writeSafeScreenSpace({ top: 10, right: 0, bottom: 0, left: 0 });
        assert.deepEqual(seen.at(-1), { top: 10, right: 0, bottom: 0, left: 0 });
        const before = seen.length;
        fake.dispatchEvent({ type: 'storage', key: 'someOtherKey' });
        assert.equal(seen.length, before, 'unrelated storage changes are ignored');
        fake.localStorage.setItem(SAFE_SCREEN_SPACE_KEY, JSON.stringify({ top: 20, right: 0, bottom: 0, left: 0 }));
        fake.dispatchEvent({ type: 'storage', key: SAFE_SCREEN_SPACE_KEY });
        assert.deepEqual(seen.at(-1), { top: 20, right: 0, bottom: 0, left: 0 });
        fake.localStorage.setItem(SAFE_SCREEN_SPACE_KEY, JSON.stringify({ top: 30, right: 0, bottom: 0, left: 0 }));
        fake.dispatchEvent({ type: 'storage', key: null });
        assert.deepEqual(seen.at(-1), { top: 30, right: 0, bottom: 0, left: 0 }, 'cleared storage reloads the defaults/current value');
      } finally {
        unsubscribe();
      }
      const afterUnsubscribe = seen.length;
      writeSafeScreenSpace({ top: 40, right: 0, bottom: 0, left: 0 });
      assert.equal(seen.length, afterUnsubscribe);
    });
  });

  it('the hook is wired to read and subscribe, and node/SSR use is safe', () => {
    assert.match(hookSource, /export function useSafeScreenSpace\(\): SafeScreenSpace \{[\s\S]*?useState<SafeScreenSpace>\(\(\) => readSafeScreenSpace\(\)\)[\s\S]*?subscribeSafeScreenSpace\(\(next\) => setSpace\(next\)\)/);
    assert.doesNotThrow(() => readSafeScreenSpace());
    assert.doesNotThrow(() => writeSafeScreenSpace({ top: 1 }));
    assert.doesNotThrow(() => subscribeSafeScreenSpace(() => undefined)());
  });
});

describe('safe screen space settings, editor and layout wiring', () => {
  it('shows a Settings card in the Feed tab with the current paddings, adjust and reset', () => {
    assert.ok(settings.includes("import { SafeScreenSpaceEditor } from '../components/SafeScreenSpaceEditor';"));
    assert.ok(settings.includes("import { DEFAULT_SAFE_SCREEN_SPACE, writeSafeScreenSpace } from '../safeScreenSpace';"));
    assert.ok(settings.includes("import { useSafeScreenSpace } from '../useSafeScreenSpace';"));
    assert.ok(settings.includes('function SafeScreenSpaceCard()'));
    assert.ok(settings.includes('<h2>Safe screen space</h2>'));
    assert.ok(compact(settings).includes('Keep Shorts and image streams clear of phone and browser bars.'));
    assert.ok(compact(settings).includes('These paddings apply to every page on this site, are saved in this browser only and are not sent to nodes.'));
    assert.ok(settings.includes('aria-label="Current safe screen space padding"'));
    assert.ok(settings.includes('<Maximize2 size={16} /> Adjust safe screen space'));
    assert.ok(settings.includes('<RotateCcw size={14} /> Reset'));
    assert.ok(settings.includes('{editing && <SafeScreenSpaceEditor onClose={() => setEditing(false)} />}'));
    assert.ok(compact(settings).includes('The adjuster opens full screen: drag an edge, scroll over it, or use the arrow keys. The shaded area is the padding; Done keeps it, Cancel restores the padding from when you opened it.'));
    // Settings opens on the Feed/Pages tab and renders the card right after PagesCard.
    assert.match(settings, /tab === 'feed' && \(\s*<>\s*<PagesCard \/>\s*<SafeScreenSpaceCard \/>/);
  });

  it('the full-screen adjuster has the four regions, reset/cancel/done, Escape, wheel blocking and immediate saves', () => {
    assert.ok(editor.includes('role="dialog"'));
    assert.ok(editor.includes('aria-modal="true"'));
    assert.ok(editor.includes('aria-label="Safe screen space"'));
    assert.ok(editor.includes("<strong>Safe screen space</strong>"));
    assert.ok(compact(editor).includes("Keep the site's content inside the box; the shaded screen stays clear on every page."));
    assert.ok(editor.includes("const SAFE_SCREEN_SPACE_REGION_LABELS: Record<SafeViewRegion, string> = { top: 'Top', right: 'Right', bottom: 'Bottom', left: 'Left' };"));
    assert.ok(editor.includes('SAFE_VIEW_REGIONS.map'));
    assert.ok(editor.includes("event.key !== 'Escape'"));
    assert.ok(editor.includes('cancel();'));
    assert.ok(compact(editor).includes('> Reset </button>'));
    assert.ok(compact(editor).includes('> Cancel </button>'));
    assert.ok(compact(editor).includes('> Done </button>'));
    assert.ok(editor.includes('writeSafeScreenSpace(next)'));
    assert.ok(editor.includes('writeSafeScreenSpace(openedWith.current)'));
    assert.ok(editor.includes("element.addEventListener('wheel', block, { passive: false })"));
    assert.ok(editor.includes('Top {space.top}% · Right {space.right}% · Bottom {space.bottom}% · Left {space.left}%'));
  });

  it('removes the per-page safe viewing-area editor and page options from Customize', () => {
    assert.equal(pageEditor.includes('SafeViewOverlay'), false);
    assert.equal(pageEditor.includes('safeViewOf'), false);
    assert.equal(pageEditor.includes('safeStartWidth'), false);
    assert.equal(pageEditor.includes('safeEndWidth'), false);
    assert.equal(pageEditor.includes('safeStartHeight'), false);
    assert.equal(pageEditor.includes('safeEndHeight'), false);
    assert.equal(pageEditor.includes('Safe viewing area'), false);
    assert.equal(pageEditor.includes('safe-view-overlay'), false);
    assert.equal(pageEditor.includes('safe-view-region'), false);
  });

  it('applies the global safe space to Shorts and image streams, not the saved page options', () => {
    assert.ok(shorts.includes("import { safeScreenSpaceToSafeViewArea } from '../../safeScreenSpace';"));
    assert.ok(shorts.includes("import { useSafeScreenSpace } from '../../useSafeScreenSpace';"));
    assert.ok(shorts.includes('const safe = safeScreenSpaceToSafeViewArea(useSafeScreenSpace());'));
    assert.equal(shorts.includes('safeViewOf(page.options)'), false);
    assert.ok(stream.includes("import { safeScreenSpaceToSafeViewArea } from '../../safeScreenSpace';"));
    assert.ok(stream.includes("import { useSafeScreenSpace } from '../../useSafeScreenSpace';"));
    assert.equal(stream.includes('safeViewOf(page.options)'), false);
    assert.ok(stream.includes('safeScreenSpaceToSafeViewArea(useSafeScreenSpace())'));
    assert.ok(shorts.includes("'--safe-start-w': safe.startWidth"));
    assert.ok(stream.includes("'--safe-start-w': safe.startWidth"));
  });

  it('keeps the pure editor arithmetic module for the adjuster and tests', () => {
    assert.ok(editor.includes("from './feed/safeViewArea'"));
    assert.ok(editor.includes('applySafeViewDelta'));
    assert.ok(editor.includes('safeViewScrollDelta'));
  });
});
