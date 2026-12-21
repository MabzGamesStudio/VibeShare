// All video players now use the square, viewport-relative VibeShare buttons and icons,
// with play+time on the left and the other buttons on the right. These checks pin the
// shared sizing, the single non-wrapping row, and the left/right grouping in both the
// VVSH and ordinary-video players.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const players = [
  ['VVSH player', 'gui/src/components/VvshPlayer.tsx'],
  ['native video player', 'gui/src/components/NativeVideoPlayer.tsx'],
] as const;

describe('VibeShare square control layout on every video format', () => {
  for (const [label, file] of players) {
    const source = read(file);
    it(`${label}: one non-wrapping row of equally scaling square buttons`, () => {
      assert.match(source, /const ctl = 'min\(36px, 7vw\)'/, 'one viewport-relative size shared by the whole row');
      assert.match(source, /width: ctl,\s*\n?\s*height: ctl/, 'each button uses the same width and height');
      assert.match(source, /const ctlIcon = '0\.58em'/, 'icons are sized in em so they shrink with the button');
      assert.doesNotMatch(source, /flexWrap: ios \? 'wrap' : 'nowrap'/, 'the row must not wrap to a second line');
      assert.ok(source.includes("flexWrap: 'nowrap'"), 'the row stays on one line');
      assert.ok(source.includes("flex: '0 0 auto'"), 'buttons do not shrink out of square');
    });

    it(`${label}: play+time stay left, the other controls stay right with the space between`, () => {
      assert.ok(source.includes('className="row between"'), 'the control row uses justify-content: space-between');
      assert.ok(source.includes("flex: '0 1 auto'"), 'the play+time group can shrink the time, not the buttons');
      // The left group owns play and time; the right group starts with the speed control.
      const left = source.indexOf("flex: '0 1 auto'");
      const right = source.indexOf("flex: '0 0 auto'", left);
      const titleSpeed = source.indexOf('title="Playback speed"', left);
      assert.ok(left >= 0 && right > left, 'left group is followed by the right group');
      assert.ok(titleSpeed > right, 'speed is in the right-hand group');
      const leftBlock = source.slice(left, right);
      assert.ok(leftBlock.includes('title={playing ? \'Pause\' : \'Play\'}'), 'play is in the left group');
      assert.ok(leftBlock.includes('formatPlayerTime') || leftBlock.includes('fmt(seconds)'), 'time is in the left group');
    });
  }

  it('VVSH uses the square quality button + panel on every format (no desktop select)', () => {
    const source = read('gui/src/components/VvshPlayer.tsx');
    assert.match(source, /panel === 'quality'/, 'a quality panel lists the encodings');
    assert.match(source, /<Layers size=\{ctlIcon\} \/>/, 'the quality button has an icon like the other buttons');
    assert.doesNotMatch(source, /<select\b[^>]*title="Encoding"/, 'the old desktop encoding select is gone');
    assert.match(source, /bottom: panelBottom/, 'panels open above the square row');
  });
});
