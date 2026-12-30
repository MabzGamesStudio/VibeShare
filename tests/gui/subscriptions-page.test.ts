// The fixed Subscriptions tab keeps a hidden saved page in settings.pages, so it gets the
// same PageView layouts/filters/Customize header as Videos without adding a second
// left-nav item or appearing in Settings → Pages. These checks pin the idempotent
// migration/preservation rules and the header wiring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { Settings } from '../../src/shared/clientapi.js';
import {
  SUBSCRIPTIONS_PAGE_ID,
  applySettingsPatch,
  defaultSettings,
  normalizeSettings,
  presetPage,
  subscriptionsPage,
} from '../../src/shared/clientdefaults.js';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const subscriptions = read('gui/src/pages/Subscriptions.tsx');
const pageView = read('gui/src/components/feed/PageView.tsx');
const pageEditor = read('gui/src/components/feed/PageEditor.tsx');
const settings = read('gui/src/pages/Settings.tsx');
const app = read('gui/src/App.tsx');

function customizedSettings(): Settings {
  const source = structuredClone(defaultSettings()) as Settings;
  const page = source.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
  page.title = 'My feed';
  page.layout = 'list';
  page.filters.formats = ['video'];
  page.fields = ['title', 'duration'];
  page.options = { ...page.options, columns: 2, size: 'small' };
  page.sidebar = true;
  (page as { source: string }).source = 'search';
  return source;
}

describe('hidden Subscriptions page config', () => {
  it('is idempotent: repeated normalization/saves keep one page and its customization', () => {
    const once = normalizeSettings(customizedSettings());
    const hiddenOnce = once.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
    assert.equal(hiddenOnce.title, 'My feed');
    assert.equal(hiddenOnce.layout, 'list');
    assert.deepEqual(hiddenOnce.filters.formats, ['video']);
    assert.deepEqual(hiddenOnce.fields, ['title', 'duration']);
    assert.equal(hiddenOnce.options.columns, 2);
    assert.equal(hiddenOnce.source, 'subscriptions', 'the fixed tab always reads subscriptions');
    assert.equal(hiddenOnce.sidebar, false, 'the fixed tab never joins the left panel');
    assert.equal(once.pages.filter((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID).length, 1);

    const twice = normalizeSettings(once);
    assert.deepEqual(twice.pages, once.pages, 'normalizing twice changes nothing (no duplicate page)');
    const savedAgain = applySettingsPatch(once, { pages: once.pages });
    const hiddenAgain = savedAgain.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
    assert.equal(savedAgain.pages.filter((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID).length, 1);
    assert.equal(hiddenAgain.title, 'My feed');
    assert.deepEqual(hiddenAgain.filters.formats, ['video']);
    assert.equal(hiddenAgain.source, 'subscriptions');
    assert.equal(hiddenAgain.sidebar, false);
  });

  it('is added once to older settings that lack it and keeps unrelated pages', () => {
    const old = structuredClone(defaultSettings()) as Settings;
    old.pages = old.pages
      .filter((entry) => entry.id !== SUBSCRIPTIONS_PAGE_ID)
      .map((entry) => (entry.id === 'images' ? { ...entry, title: 'Pictures' } : entry));
    const restored = normalizeSettings(old);
    assert.deepEqual(
      restored.pages.map((entry) => entry.id),
      ['videos', 'shorts', 'images', SUBSCRIPTIONS_PAGE_ID]
    );
    assert.equal(restored.pages.find((entry) => entry.id === 'images')!.title, 'Pictures');
    assert.equal(restored.pages.filter((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID).length, 1);
    const page = restored.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
    assert.equal(page.source, 'subscriptions');
    assert.equal(page.sidebar, false);
  });

  it('is preserved when a normal page is added or the visible page list is saved', () => {
    const current = normalizeSettings(customizedSettings());
    const extra = { ...presetPage('videos'), id: 'p-extra', preset: undefined, title: 'Extra' };
    const saved = applySettingsPatch(current, { pages: [...current.pages, extra] });
    assert.equal(saved.pages.filter((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID).length, 1);
    const hidden = saved.pages.find((entry) => entry.id === SUBSCRIPTIONS_PAGE_ID)!;
    assert.equal(hidden.title, 'My feed');
    assert.equal(hidden.sidebar, false);
    assert.equal(saved.pages.at(-1)!.id, 'p-extra', 'the new page is still where the settings flow put it');
    assert.equal(subscriptionsPage().title, 'Subscriptions');
  });
});

describe('hidden page wiring and Subscriptions header', () => {
  it('is filtered from the left nav and Settings → Pages while the hidden config is kept', () => {
    assert.match(app, /pages\.filter\(\(page\) => page\.sidebar && page\.id !== SUBSCRIPTIONS_PAGE_ID\)/);
    assert.ok(settings.includes('const pages = allPages.filter((page) => page.id !== SUBSCRIPTIONS_PAGE_ID);'));
    assert.ok(settings.includes('const hiddenPages = allPages.filter((page) => page.id === SUBSCRIPTIONS_PAGE_ID);'));
    assert.ok(settings.includes('const saveVisible = (next: PageConfig[]) => save([...next, ...hiddenPages]);'));
    assert.ok(settings.includes('edited from its <strong>Customize</strong> button'));
  });

  it('renders the fixed tab through PageView with description, info tool, carousel, custom empty state and fresh loads', () => {
    assert.ok(subscriptions.includes("import { PageView } from '../components/feed/PageView';"));
    assert.match(subscriptions, /<PageView[\s\S]*?page=\{page\}[\s\S]*?fresh/);
    assert.ok(subscriptions.includes("description={<p>The newest content from the creators you follow, from every algorithm node you use.</p>}"));
    assert.ok(subscriptions.includes('headerTools={'));
    assert.ok(subscriptions.includes('className="ghost icon subscriptions-tools-info"'));
    assert.ok(subscriptions.includes('aria-label="Subscription tools: recent URLs and auto uploader"'));
    assert.ok(subscriptions.includes('title="Subscription tools"'));
    assert.ok(subscriptions.includes('onClick={() => setToolsOpen(true)}'));
    assert.ok(subscriptions.includes('afterHeader={<SubsCarousel subscriptions={subscriptions} />}'));
    assert.ok(subscriptions.includes('empty={'));
    assert.ok(subscriptions.includes('title="No subscriptions yet"'));
    assert.ok(subscriptions.includes("viewPath('subscriptions-all')"));
    assert.ok(subscriptions.includes('{toolsOpen && <SubscriptionsDownloadModal onClose={() => setToolsOpen(false)} />}'));
    assert.equal(subscriptions.includes('<Feed'), false, 'the subscriptions page is no longer the raw Feed');
    assert.equal(subscriptions.includes('page-header'), false, 'PageView owns the header and Customize');
    // The built-in page-triggered refresh only fires for the regular feed source; the
    // Subscriptions page must not show a "New mix" button.
    assert.match(pageView, /page\.source === 'feed' && \([\s\S]*?New mix/);
  });

  it('PageView adds description/header tools/after-header/empty override while keeping the live Customize editor and fresh feed', () => {
    assert.ok(pageView.includes('description?: ReactNode;'));
    assert.ok(pageView.includes('headerTools?: ReactNode;'));
    assert.ok(pageView.includes('afterHeader?: ReactNode;'));
    assert.ok(pageView.includes('empty?: ReactNode;'));
    assert.ok(pageView.includes('fresh?: boolean;'));
    assert.ok(pageView.includes('{headerTools}'));
    assert.ok(pageView.includes('{description}'));
    assert.ok(pageView.includes('{afterHeader}'));
    assert.ok(pageView.includes('emptyOverride ??'));
    assert.ok(pageView.includes('{ cache: !fresh }'));
    assert.ok(pageView.includes("import { PageEditor } from './PageEditor';"));
    assert.ok(pageView.includes('<Settings2 size={16} /> Customize'));
    assert.ok(pageView.includes('const [editing, setEditing] = useState(false);'));
    assert.ok(pageView.includes('const editor = editing && <PageEditor page={page} onClose={closeEditor} />;'));
    assert.ok(pageView.includes('const closeEditor = () => {'));
  });

  it('the reserved page editor locks the subscriptions source and hides the sidebar switch and delete', () => {
    assert.ok(pageEditor.includes('const reservedPage = page.id === SUBSCRIPTIONS_PAGE_ID;'));
    assert.match(pageEditor, /<select value=\{draft\.source\} disabled=\{reservedPage\}/);
    assert.ok(pageEditor.includes('The Subscriptions page always shows your subscriptions feed; its source is fixed.'));
    assert.ok(pageEditor.includes('{!reservedPage && ('));
    assert.ok(pageEditor.includes('{!isNew && !page.preset && !reservedPage && ('));
    assert.ok(pageEditor.includes("onChange={(e) => set({ title: e.target.value })}"), 'the title remains editable');
    assert.equal(pageEditor.includes('SafeViewOverlay'), false);
    assert.equal(pageEditor.includes('Safe viewing area'), false);
  });
});
