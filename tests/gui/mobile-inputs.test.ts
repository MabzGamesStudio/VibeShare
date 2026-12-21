// Mobile Safari zooms an input under 16px and programmatic focus can scroll the page.
// These source-level checks keep the CSS override, the matching JS breakpoint, the
// entry-point import order and the desktop-only autofocus guards in step.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  MOBILE_VIEWPORT_MAX_WIDTH,
  MOBILE_VIEWPORT_QUERY,
  isMobileViewport,
  isMobileWidth,
} from '../../gui/src/mobileViewport.js';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');

const TEXT_INPUT_TYPES = ['text', 'search', 'tel', 'url', 'email', 'password', 'number', 'date', 'month', 'week', 'time', 'datetime-local'];

describe('mobile input zoom and focus guards', () => {
  it('pins every text-entry control to 16px inside the phone layout', () => {
    const css = read('gui/src/mobileInputs.css');
    assert.match(css, /@media\s*\(max-width:\s*820px\)/);
    assert.match(css, /font-size:\s*16px\s*!important/);
    assert.ok(css.includes('input:not([type])'), 'bare inputs default to text');
    assert.ok(css.includes("input[type='']"), 'empty type also defaults to text');
    for (const type of TEXT_INPUT_TYPES) {
      assert.ok(css.includes(`input[type='${type}']`), `missing input[type='${type}']`);
    }
    assert.match(css, /\bselect\s*,/);
    assert.match(css, /\btextarea\s*,/);
    assert.match(css, /\[contenteditable\]:not\(\[contenteditable='false'\]\)/);
    for (const type of ['checkbox', 'radio', 'range', 'file']) {
      assert.equal(css.includes(`input[type='${type}']`), false, `${type} is not a text-entry control`);
    }
  });

  it('loads the mobile override after the base stylesheet in both GUI entries', () => {
    for (const [file, baseImport, mobileImport] of [
      ['gui/src/main.tsx', "import './styles.css';", "import './mobileInputs.css';"],
      ['gui/src/admin/main.tsx', "import '../styles.css';", "import '../mobileInputs.css';"],
    ]) {
      const source = read(file);
      const baseAt = source.indexOf(baseImport);
      const mobileAt = source.indexOf(mobileImport);
      assert.ok(baseAt >= 0 && mobileAt > baseAt, `${file} must import mobileInputs.css after styles.css`);
    }
  });

  it('keeps every client and admin autofocus off the mobile layout', () => {
    for (const file of [
      'gui/src/pages/Settings.tsx',
      'gui/src/pages/Creator.tsx',
      'gui/src/admin/AdminApp.tsx',
      'gui/src/admin/AlgorithmTabs.tsx',
    ]) {
      const source = read(file);
      const all = [...source.matchAll(/\bautoFocus\b/g)].length;
      const gated = [...source.matchAll(/autoFocus=\{!isMobileViewport\(\)\}/g)].length;
      assert.ok(all > 0, `${file} should have autofocus fields to guard`);
      assert.equal(gated, all, `${file} has an unguarded autoFocus`);
    }
  });

  it('uses the same 820px boundary in the CSS and the JS guard', () => {
    const css = read('gui/src/mobileInputs.css');
    assert.ok(css.includes(`(max-width: ${MOBILE_VIEWPORT_MAX_WIDTH}px)`));
    assert.equal(MOBILE_VIEWPORT_QUERY, '(max-width: 820px)');
    assert.equal(isMobileWidth(820), true);
    assert.equal(isMobileWidth(821), false);
    assert.equal(isMobileWidth(Number.NaN), false);
  });

  it('checks the live viewport through matchMedia, with innerWidth as a fallback', () => {
    const globals = globalThis as unknown as { window?: unknown };
    const previous = globals.window;
    try {
      globals.window = { matchMedia: (query: string) => ({ matches: query === MOBILE_VIEWPORT_QUERY }) };
      assert.equal(isMobileViewport(), true);
      globals.window = { matchMedia: () => ({ matches: false }) };
      assert.equal(isMobileViewport(), false);
      globals.window = { innerWidth: 800 };
      assert.equal(isMobileViewport(), true);
      globals.window = { innerWidth: 900 };
      assert.equal(isMobileViewport(), false);
    } finally {
      if (previous === undefined) delete globals.window;
      else globals.window = previous;
    }
  });

  it('focuses the mobile search without asking the browser to scroll it into view', () => {
    const source = read('gui/src/App.tsx');
    assert.match(source, /inputRef\.current\?\.focus\(\{\s*preventScroll:\s*true\s*\}\)/);
  });
});
