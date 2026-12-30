// Independent checks for the fixed Subscriptions page: its hidden saved page config,
// the rebuilt route through PageView (description, tools, carousel, empty state), the
// Customize header, and the reserved-page limits in the page editor.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { Settings } from '../../src/shared/clientapi.js';
import {
  SUBSCRIPTIONS_PAGE_ID,
  defaultPages,
  defaultSettings,
  normalizeSettings,
  subscriptionsPage,
} from '../../src/shared/clientdefaults.js';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const subscriptions = read('gui/src/pages/Subscriptions.tsx');
const pageView = read('gui/src/components/feed/PageView.tsx');
const pageEditor = read('gui/src/components/feed/PageEditor.tsx');
const settings = read('gui/src/pages/Settings.tsx');
const app = read('gui/src/App.tsx');

describe('fixed Subscriptions page config', () => {
  it('is a hidden, subscriptions-sourced page with defaults included in every fresh settings object', () => {
    assert.equal(SUBSCRIPTIONS_PAGE_ID, 'subscriptions');
    const page = subscriptionsPage();
    assert.equal(page.id, SUBSCRIPTIONS_PAGE_ID);
    assert.equal(page.source, 'subscriptions');
    assert.equal(page.sidebar, false);
    assert.equal(page.title, 'Subscriptions');
    assert.equal(page.layout, 'grid');
    assert.equal(page.thumbnail, true);
    assert.deepEqual(page.fields, ['title', 'creator', 'published']);
    assert.equal(page.preset, undefined);
    assert.ok(defaultPages().some((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID));
    const fresh = defaultSettings();
    assert.ok(fresh.pages.some((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID && entry.sidebar === false && entry.source === 'subscriptions'));
  });

  it('is added to older settings that lack it', () => {
    const fresh = defaultSettings();
    const old = structuredClone(fresh) as Settings;
    old.pages = old.pages.filter((page) => page.id !== SUBSCRIPTIONS_PAGE_ID);
    const restored = normalizeSettings(old);
    const page = restored.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID);
    assert.ok(page, 'older settings gain the fixed Subscriptions page');
    assert.equal(page.source, 'subscriptions');
    assert.equal(page.sidebar, false);
    assert.equal(page.title, 'Subscriptions');
  });

  it('keeps a saved customization but forces its source and hides it from the left panel', () => {
    const fresh = defaultSettings();
    const edited = structuredClone(fresh) as Settings;
    const page = edited.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
    page.title = 'My feed';
    page.layout = 'list';
    page.filters.formats = ['video'];
    page.fields = ['title', 'duration'];
    page.options = { ...page.options, columns: 2, size: 'small' };
    page.sidebar = true;
    (page as { source: string }).source = 'feed';
    const saved = normalizeSettings(edited);
    const kept = saved.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
    assert.equal(kept.title, 'My feed');
    assert.equal(kept.layout, 'list');
    assert.deepEqual(kept.filters.formats, ['video']);
    assert.deepEqual(kept.fields, ['title', 'duration']);
    assert.equal(kept.options.columns, 2);
    assert.equal(kept.options.size, 'small');
    assert.equal(kept.source, 'subscriptions', 'the tabs always read the subscriptions feed');
    assert.equal(kept.sidebar, false, 'the fixed tab never joins the left panel');
  });
});

describe('Subscriptions route through PageView', () => {
  it('reads the saved page config and renders PageView with the Subscriptions extras', () => {
    assert.ok(subscriptions.includes("import { SUBSCRIPTIONS_PAGE_ID, subscriptionsPage } from '../../../src/shared/clientdefaults';"));
    assert.ok(subscriptions.includes("import { PageView } from '../components/feed/PageView';"));
    assert.ok(subscriptions.includes('const page = state.settings.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID) ?? subscriptionsPage();'));
    assert.ok(subscriptions.includes('<PageView'));
    assert.ok(subscriptions.includes('page={page}'));
    assert.ok(subscriptions.includes('fresh'));
    assert.ok(subscriptions.includes("description={<p>The newest content from the creators you follow, from every algorithm node you use.</p>}"));
    assert.ok(subscriptions.includes('headerTools={'));
    assert.ok(subscriptions.includes('aria-label="Subscription tools: recent URLs and auto uploader"'));
    assert.ok(subscriptions.includes('afterHeader={<SubsCarousel subscriptions={subscriptions} />}'));
    assert.ok(subscriptions.includes('empty={'));
    assert.ok(subscriptions.includes('title="No subscriptions yet"'));
    assert.ok(subscriptions.includes('viewPath(\'subscriptions-all\')'));
    assert.ok(subscriptions.includes('{toolsOpen && <SubscriptionsDownloadModal onClose={() => setToolsOpen(false)} />}'));
    assert.equal(subscriptions.includes('<Feed'), false, 'the raw Feed no longer bypasses the page layout');
    assert.equal(subscriptions.includes('page-header'), false, 'PageView owns the header with Customize');
  });

  it('PageView supplies the Customize header and live page editor for any page, including Subscriptions', () => {
    assert.ok(pageView.includes("import { PageEditor } from './PageEditor';"));
    assert.ok(pageView.includes('<Settings2 size={16} /> Customize'));
    assert.ok(pageView.includes('const openEditor = () => {'));
    assert.ok(pageView.includes('const editor = editing && <PageEditor page={page} onClose={closeEditor} />;'));
    assert.ok(pageView.includes('{headerTools}'));
    assert.ok(pageView.includes('{afterHeader}'));
    assert.ok(pageView.includes('{description}'));
    assert.ok(pageView.includes('fresh = false,'));
    assert.ok(pageView.includes('{ cache: !fresh }'));
    assert.ok(pageView.includes('emptyOverride ??'));
  });

  it('keeps a normal header while the editor is open and returns after saving', () => {
    assert.ok(pageView.includes('const closeEditor = () => {'));
    assert.ok(pageView.includes('setEditing(false);'));
    assert.ok(pageView.includes('const [editing, setEditing] = useState(false);'));
  });
});

describe('the fixed page stays out of navigation and Settings → Pages', () => {
  it('keeps Subscriptions out of the left panel even if its saved sidebar flag is true', () => {
    assert.ok(app.includes('state?.settings.pages.filter((page) => page.sidebar && page.id !== SUBSCRIPTIONS_PAGE_ID)'));
    assert.ok(app.includes('const pages = state?.settings.pages.filter((page) => page.sidebar && page.id !== SUBSCRIPTIONS_PAGE_ID) ?? [];'));
  });

  it('lists only the visible pages and preserves the hidden Subscriptions config when saving', () => {
    assert.ok(settings.includes('SUBSCRIPTIONS_PAGE_ID,'));
    assert.ok(settings.includes('const pages = allPages.filter((page) => page.id !== SUBSCRIPTIONS_PAGE_ID);'));
    assert.ok(settings.includes('const hiddenPages = allPages.filter((page) => page.id === SUBSCRIPTIONS_PAGE_ID);'));
    assert.ok(settings.includes('const saveVisible = (next: PageConfig[]) => save([...next, ...hiddenPages]);'));
    // Reorder, duplicate and delete use saveVisible, so the hidden page cannot be lost.
    assert.match(settings, /const move = \(index: number, delta: number\) => \{[\s\S]*?const next = \[\.\.\.pages\];[\s\S]*?saveVisible\(next\);/);
    assert.ok(settings.includes('saveVisible([...pages.slice(0, index + 1), copy, ...pages.slice(index + 1)]);'));
    assert.match(settings, /const remove = \(page: PageConfig\) => \{[\s\S]*?saveVisible\(pages\.filter\(\(p\) => p\.id !== page\.id\)\);/);
    assert.ok(settings.includes('{pages.map((page, index) => ('));
    assert.equal(settings.includes('{allPages.map((page, index) => ('), false);
  });
});

describe('the reserved page editor', () => {
  it('recognises the fixed Subscriptions page and restricts its source, deletion and sidebar switch', () => {
    assert.ok(pageEditor.includes("SUBSCRIPTIONS_PAGE_ID,"));
    assert.ok(pageEditor.includes('const reservedPage = page.id === SUBSCRIPTIONS_PAGE_ID;'));
    assert.ok(pageEditor.includes('{!reservedPage && ('));
    assert.ok(pageEditor.includes('Show in left panel'));
    assert.match(pageEditor, /<select value=\{draft\.source\} disabled=\{reservedPage\}/);
    assert.ok(pageEditor.includes('The Subscriptions page always shows your subscriptions feed; its source is fixed.'));
    assert.ok(pageEditor.includes('{!isNew && !page.preset && !reservedPage && ('));
    assert.ok(pageEditor.includes('Delete page'));
  });

  it('still allows a custom Subscriptions title but has no per-page safe control', () => {
    assert.ok(pageEditor.includes('Title'));
    assert.ok(pageEditor.includes("onChange={(e) => set({ title: e.target.value })}"));
    assert.equal(pageEditor.includes('SafeViewOverlay'), false);
    assert.equal(pageEditor.includes('safeViewOf'), false);
    assert.equal(pageEditor.includes('Safe viewing area'), false);
  });
});
