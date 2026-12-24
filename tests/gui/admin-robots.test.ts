// Per-API-key robots.txt controls in Sources → Platform APIs. The node rejects a bypass
// (ignoreRobots) without an acknowledgement (robotsAcknowledged), so these source-level
// checks keep the checkbox labels, key names, disabling rule and paired saves in step.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const sources = read('gui/src/admin/SourcesTabs.tsx');
const styles = read('gui/src/styles.css');
const apiCard = sources.slice(sources.indexOf('function ApiCard('), sources.indexOf('export function ApiKeys()'));

describe('API key robots.txt acknowledgement and bypass controls', () => {
  it('renders both checkboxes for each API adapter with the exact acknowledgement and toggle labels', () => {
    assert.ok(apiCard.includes('I confirm I am only accessing my own data or data covered by fair use.'));
    assert.ok(apiCard.includes('Ignore robots.txt recommendations for requests made with this API key'));
    assert.ok(apiCard.includes('className="api-robots"'), 'controls live in one per-adapter block');
    assert.match(apiCard, /type="checkbox" checked=\{robotsAcknowledged\}/);
    assert.match(apiCard, /type="checkbox"\s+checked=\{ignoreRobots\}\s+disabled=\{!robotsAcknowledged\}/);
    assert.match(apiCard, /onChange=\{\(e\) => toggleRobotsAcknowledged\(e\.target\.checked\)\}/);
    assert.match(apiCard, /onChange=\{\(e\) => toggleIgnoreRobots\(e\.target\.checked\)\}/);
    assert.ok(apiCard.includes("bypasses robots.txt for feed/page fetching with this adapter's key"));
    assert.ok(apiCard.includes('archiving your own channel'));
    assert.ok(apiCard.includes('fair-use access'));
    // One ApiCard is rendered per filtered API adapter (nothing shared across adapters).
    assert.match(sources, /adapters\.map\(\(adapter\) => \(\s*<ApiCard key=\{adapter\.id\} adapter=\{adapter\} settings=\{settings\[adapter\.id\] \?\? \{\}\} save=\{save\(adapter\.id\)\} \/>/);
  });

  it('uses the exact config keys and disables the bypass until acknowledged', () => {
    assert.match(apiCard, /settings\.robotsAcknowledged === true/);
    assert.match(apiCard, /settings\.ignoreRobots === true/);
    assert.match(apiCard, /disabled=\{!robotsAcknowledged\}/);
    assert.match(apiCard, /if \(checked && !robotsAcknowledged\) return;/);
    for (const key of ['robotsAcknowledged', 'ignoreRobots']) {
      assert.ok(apiCard.includes(`${key}: true`), `saves ${key}: true`);
      assert.ok(apiCard.includes(`${key}: false`), `saves ${key}: false`);
    }
  });

  it('syncs its local state whenever the settings props reload', () => {
    assert.match(apiCard, /const \[robotsAcknowledged, setRobotsAcknowledged\] = useState\(settings\.robotsAcknowledged === true\)/);
    assert.match(apiCard, /const \[ignoreRobots, setIgnoreRobots\] = useState\(settings\.robotsAcknowledged === true && settings\.ignoreRobots === true\)/);
    assert.match(
      apiCard,
      /useEffect\(\(\) => \{\s*const acknowledged = settings\.robotsAcknowledged === true;\s*setRobotsAcknowledged\(acknowledged\);\s*setIgnoreRobots\(acknowledged && settings\.ignoreRobots === true\);\s*\}, \[settings\.robotsAcknowledged, settings\.ignoreRobots\]\);/
    );
  });

  it('saves both flags when the bypass is turned on and clears both when acknowledgement is withdrawn', () => {
    // Acknowledging alone saves only the acknowledgement; withdrawing it also drops the bypass.
    assert.match(apiCard, /if \(checked\) \{\s*save\(\{ robotsAcknowledged: true \}\);\s*return;\s*\}/);
    assert.match(apiCard, /setIgnoreRobots\(false\);\s*save\(\{ robotsAcknowledged: false, ignoreRobots: false \}\);/);
    // Turning the bypass on always saves both true; turning it off saves only the bypass flag.
    assert.match(apiCard, /save\(checked \? \{ robotsAcknowledged: true, ignoreRobots: true \} : \{ ignoreRobots: false \}\);/);
    // Uses the existing save prop that patches crawler.adapters[id] (no second write path).
    assert.equal(apiCard.includes('saveCrawler'), false, 'ApiCard saves through its existing save prop');
    assert.ok(apiCard.indexOf('save({ robotsAcknowledged: false, ignoreRobots: false })') > apiCard.indexOf('setIgnoreRobots(false);'));
  });

  it('styles the checkbox block consistently and marks the disabled bypass row', () => {
    const blockStart = styles.indexOf('queue drag handle + API robots UI');
    assert.ok(blockStart > 0, 'the robots CSS block is present');
    const block = styles.slice(blockStart);
    assert.match(block, /\.api-robots\s*\{/);
    assert.match(block, /\.api-robots label\.field\.switch-row\s*\{/);
    assert.match(block, /\.api-robots label\.field\.switch-row\.disabled\s*\{[^}]*opacity/);
    assert.match(block, /\.api-robots input\[type='checkbox'\]\s*\{/);
    assert.match(block, /\.api-robots \.hint\s*\{/);
    assert.match(apiCard, /className=\{`field switch-row \$\{robotsAcknowledged \? '' : 'disabled'\}`\}/);
  });
});
