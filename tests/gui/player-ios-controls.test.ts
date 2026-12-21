// The iPhone/iPad player rows are one line and every row button is a square that shrinks
// with the viewport. These checks pin the two structural decisions and the em-sized icons
// in both the VVSH and ordinary-video players (desktop keeps its old controls).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const players = [
  ['VVSH player', 'gui/src/components/VvshPlayer.tsx'],
  ['native video player', 'gui/src/components/NativeVideoPlayer.tsx'],
] as const;

describe('iPhone/iPad VibeShare control layout', () => {
  for (const [label, file] of players) {
    const source = read(file);
    it(`${label}: one non-wrapping row of equally scaling square buttons`, () => {
      assert.match(source, /const ctl = 'min\(36px, 7vw\)'/, 'one viewport-relative size shared by the whole row');
      assert.match(source, /width: ctl,\s*\n?\s*height: ctl/, 'each button uses the same width and height');
      assert.match(source, /const ctlIcon = ios \? '0\.58em' : 16/, 'icons are sized in em so they shrink with the button');
      assert.doesNotMatch(source, /flexWrap: ios \? 'wrap' : 'nowrap'/, 'the iOS row must not wrap to a second line');
      assert.ok(source.includes("flexWrap: 'nowrap'"), 'the row stays on one line');
      assert.ok(source.includes("flex: '0 0 auto'"), 'buttons do not shrink out of square');
    });
  }

  it('VVSH iOS replaces the encoding select with a square quality button + panel', () => {
    const source = read('gui/src/components/VvshPlayer.tsx');
    assert.match(source, /panel === 'quality'/, 'a quality panel lists the encodings');
    assert.match(source, /<Layers size=\{ctlIcon\} \/>/, 'the quality button has an icon like the other buttons');
    assert.match(source, /\{!ios && \(/, 'the speed rate label is only shown on desktop, keeping its iOS button square');
    assert.match(source, /bottom: panelBottom/, 'iOS panels open above the square row');
  });
});
