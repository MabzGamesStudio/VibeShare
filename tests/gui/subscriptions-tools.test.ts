// The client Subscriptions tools modal is wired to the subscriptions feed and the
// algorithm-node auto-uploader API. These source-level checks pin the contract: the info
// button opens a wide tabbed modal, Recent URLs pages the feed into a comma list, the
// auto-uploader form defaults and validation payloads are present, and the job CRUD
// routes and responsive CSS stay in place.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const page = read('gui/src/pages/Subscriptions.tsx');
const modal = read('gui/src/components/SubscriptionsDownloadModal.tsx');
const auto = read('gui/src/components/SubscriptionAutoUpload.tsx');
const styles = read('gui/src/styles.css');
const toolsCss = styles.slice(styles.indexOf('.subscriptions-tools-heading'));

describe('Subscriptions tools modal entry point', () => {
  it('puts the info button in the PageView header and opens the wide modal', () => {
    // The fixed Subscriptions tab now renders through PageView; its description and
    // trailing info icon are header props rather than a bespoke page-header block.
    assert.match(page, /<PageView[\s\S]*?page=\{page\}[\s\S]*?description=\{<p>The newest content from the creators you follow[\s\S]*?<\/p>\}/);
    assert.match(page, /headerTools=\{[\s\S]*?<button[\s\S]*?className="ghost icon subscriptions-tools-info"/);
    assert.ok(page.includes('Subscription tools: recent URLs and auto uploader'), 'the info button has an accessible label');
    assert.ok(page.includes('title="Subscription tools"'));
    assert.match(page, /onClick=\{\(\) => setToolsOpen\(true\)\}/);
    assert.match(page, /\{toolsOpen && <SubscriptionsDownloadModal onClose=\{\(\) => setToolsOpen\(false\)\} \/>\}/);
    // The info icon is fixed-size in the header action row and sits beside Customize.
    assert.match(toolsCss, /\.subscriptions-tools-info\s*\{[\s\S]*?flex:\s*none;/);
    const pageView = read('gui/src/components/feed/PageView.tsx');
    assert.match(pageView, /\{headerTools\}/, 'PageView renders the header tools beside the Customize button');
    assert.match(pageView, /<Settings2 size=\{16\} \/> Customize/, 'the shared header keeps the Customize button');
  });

  it('offers Recent URLs and Auto uploader tabs with hidden panels and active state', () => {
    assert.match(modal, /<Modal title="Subscriptions tools" onClose=\{onClose\} wide>/);
    assert.match(modal, /role="tablist"[\s\S]*?aria-label="Subscriptions tools"/);
    assert.ok(modal.includes('Recent URLs'));
    assert.ok(modal.includes('Auto uploader'));
    assert.match(modal, /role="tab"[\s\S]*?aria-selected=\{tab === 'urls'\}/);
    assert.match(modal, /role="tab"[\s\S]*?aria-selected=\{tab === 'auto'\}/);
    assert.match(modal, /<div className="subscriptions-tools-panel" hidden=\{tab !== 'urls'\}>[\s\S]*?<RecentUrlsPanel \/>/);
    assert.match(modal, /<div className="subscriptions-tools-panel" hidden=\{tab !== 'auto'\}>[\s\S]*?<SubscriptionAutoUpload active=\{tab === 'auto'\} \/>/);
    assert.match(modal, /const \[tab, setTab\] = useState<'urls' \| 'auto'>\('urls'\);/);
    assert.ok(toolsCss.includes('.subscriptions-tools-panel[hidden]'));
    assert.match(toolsCss, /\.subscriptions-tools-panel\[hidden\]\s*\{[\s\S]*?display:\s*none;/);
  });
});

describe('Recent URLs gatherer', () => {
  it('starts with count 10, skips native cids by default and uses the content URL helpers', () => {
    assert.match(modal, /import \{ contentDownloadUrl, hasNativeContentId \} from '\.\.\/\.\.\/\.\.\/src\/shared\/contentUrls';/);
    assert.match(modal, /const \[count, setCount\] = useState\(10\);/);
    assert.match(modal, /const \[skipNative, setSkipNative\] = useState\(true\);/);
    assert.match(modal, /Number of URLs/);
    assert.match(modal, /min=\{1\}[\s\S]*?max=\{100\}[\s\S]*?value=\{count\}/);
    assert.match(modal, /checked=\{skipNative\}[\s\S]*?onChange=\{\(e\) => setSkipNative\(e\.target\.checked\)\}/);
    assert.ok(modal.includes("Don't redownload if content already has a VibeShare native cid"));
    assert.match(modal, /if \(skip && hasNativeContentId\(item\)\) \{[\s\S]*?skippedNative\+\+;[\s\S]*?continue;/);
    assert.match(modal, /const url = contentDownloadUrl\(item\);/);
    assert.match(modal, /if \(!url\) \{[\s\S]*?skippedNoUrl\+\+;/);
  });

  it('pages the subscriptions feed with a cursor until enough URLs or exhaustion and caps runaway paging', () => {
    assert.match(modal, /const MAX_GATHER_PAGES = 50;/);
    assert.match(modal, /while \(found\.length < target && pages < MAX_GATHER_PAGES\)/);
    assert.match(modal, /await api<FeedResponse>\('\/api\/subscriptions\/feed', \{ body: cursor \? \{ cursor \} : \{\} \}\)/);
    assert.match(modal, /const nextCursor = typeof response\?\.cursor === 'string'/);
    assert.match(modal, /if \(!nextCursor\) \{[\s\S]*?stop = 'exhausted';[\s\S]*?break;/);
    assert.match(modal, /if \(nextCursor === cursor \|\| seenCursors\.has\(nextCursor\)\) \{[\s\S]*?stop = 'cursor-loop';/);
    assert.match(modal, /if \(found\.length >= target\) \{[\s\S]*?stop = 'enough';[\s\S]*?break;/);
    assert.match(modal, /if \(pages >= MAX_GATHER_PAGES\) \{[\s\S]*?stop = 'page-cap';/);
    assert.match(modal, /The feed is followed to older pages until the requested number of eligible URLs/);
    assert.ok(modal.includes('Stopped at the ${MAX_GATHER_PAGES}-page safety cap.'));
    assert.ok(modal.includes('The subscriptions feed ended before the requested count was reached.'));
  });

  it('renders the gathered URLs as a comma-separated read-only list with Copy URL support', () => {
    assert.match(modal, /import \{ CopyButton, Modal, Spinner \} from '\.\/ui';/);
    assert.match(modal, /<textarea[\s\S]*?readOnly[\s\S]*?aria-label="Recent subscriber content URLs"[\s\S]*?value=\{urls\.join\(', '\)\}/);
    assert.match(modal, /<CopyButton text=\{urls\.join\(', '\)\} label="Copy URLs" \/>/);
    assert.match(modal, /The list is comma-separated in feed order/);
    assert.ok(modal.includes('Gather URLs'));
    assert.ok(modal.includes("Gather URLs to see the comma-separated list here."));
  });
});

describe('Auto uploader form', () => {
  it('has the authorization acknowledgement, default hourly schedule, platform choice and node selects', () => {
    assert.match(auto, /const \[authorized, setAuthorized\] = useState\(false\);/);
    assert.ok(auto.includes('I am authorized to download this subscriber content'));
    assert.match(auto, /checked=\{authorized\} onChange=\{\(e\) => setAuthorized\(e\.target\.checked\)\}/);
    assert.match(auto, /!authorized &&/);
    assert.ok(auto.includes('Tick the authorization acknowledgement.'));
    assert.match(auto, /authorized &&/);
    assert.match(auto, /const \[allPlatforms, setAllPlatforms\] = useState\(true\);/);
    assert.ok(auto.includes('All platforms'));
    assert.match(auto, /const changeAllPlatforms = \(next: boolean\) =>/);
    assert.match(auto, /const \[platforms, setPlatforms\] = useState<string\[\]>\(\[\]\);/);
    assert.match(auto, /!allPlatforms &&/);
    assert.match(auto, /<Chips options=\{PLATFORM_KEYS\} selected=\{platforms\}/);
    assert.match(auto, /PLATFORM_KEYS = SOURCE_CATALOG\.map\(\(source\) => source\.key\)/);
    assert.match(auto, /const \[intervalHours, setIntervalHours\] = useState\(1\);/);
    assert.match(auto, /Interval \(hours\)/);
    assert.match(auto, /min=\{1\} step=\{1\} value=\{intervalHours\}/);
    assert.ok(auto.includes('Default is every 1 hour.'));
    assert.match(auto, /<select value=\{algorithmNodeId\}/);
    assert.match(auto, /<select value=\{providerNodeId\}/);
    assert.ok(auto.includes('Algorithm node'));
    assert.ok(auto.includes('Provider node'));
    assert.match(auto, /const enabledAlgorithms = useMemo\(\(\) => algorithms\.filter\(\(node\) => node\.enabled\), \[algorithms\]\);/);
    assert.match(auto, /const eligibleProviders = useMemo\(\(\) => enabledProviders\.filter\(\(node\) => node\.auth !== 'anonymous'\), \[enabledProviders\]\);/);
    assert.match(auto, /providerKeyBased/);
  });

  it('ships a commented transformer example with function transform(input) and validates it through the API', () => {
    assert.ok(auto.includes('function transform(input)'), 'the example defines transform(input)');
    assert.ok(auto.includes('// Optional: turn a content page URL into the direct download URL for the provider.'));
    assert.ok(auto.includes('// Comments are allowed.'));
    assert.ok(auto.includes('Must define <code>function transform(input)</code>. Comments are allowed.'));
    assert.match(auto, /const \[transformer, setTransformer\] = useState\(TRANSFORMER_EXAMPLE\);/);
    assert.match(auto, /const validateTransformer = async \(kind: ValidationKind\)/);
    assert.match(auto, /api<\{ ok\?: boolean; output\?: string; error\?: string \}>\('\/api\/auto-upload\/validate', \{ body \}\)/);
    assert.match(auto, /if \(kind === 'test'\) body\.input = \{ url: testUrl\.trim\(\) \};/);
    assert.ok(auto.includes("onClick={() => void validateTransformer('syntax')}"));
    assert.ok(auto.includes("onClick={() => void validateTransformer('test')}"));
    assert.ok(auto.includes('Check syntax'));
    assert.ok(auto.includes('Test input URL'));
    assert.ok(auto.includes('Test output'));
    assert.ok(auto.includes('Test passed'));
    assert.ok(auto.includes('subscriptions-tools-output'));
  });

  it('shows the job fee from the algorithm pricing.autoUpload and keeps provider costs separate', () => {
    assert.match(auto, /function autoUploadFee\(algorithm: NodeEntry \| undefined\): number/);
    assert.match(auto, /algorithm\?\.info\?\.pricing as \{ autoUpload\?: number \} \| undefined\)\?\.autoUpload \?\? 10/);
    assert.match(auto, /const fee = autoUploadFee\(selectedAlgorithm\);/);
    assert.ok(auto.includes('Algorithm job fee:'));
    assert.ok(auto.includes('Create job · ${fee.toLocaleString()} credit${fee === 1 ? \'\' : \'s\'}'));
    assert.ok(auto.includes('Updating an existing job for the same provider'));
    assert.ok(auto.includes('Provider cost note:'));
    assert.ok(auto.includes('not part of the algorithm node’s job fee'));
    assert.ok(auto.includes('Save changes (no fee)'));
  });

  it('uses the auto-upload job routes for list, create, update, run-now and delete', () => {
    assert.match(auto, /api<\{ jobs\?: AutoUploadJob\[\] \} \| AutoUploadJob\[\]>\(/);
    assert.ok(auto.includes('`/api/auto-upload/jobs?algorithmNodeId=${encodeURIComponent(algorithmId)}`'));
    assert.ok(auto.includes("'/api/auto-upload/jobs'"));
    assert.match(auto, /api<\{ job: AutoUploadJob; charged\?: number \}>\('\/api\/auto-upload\/jobs', \{[\s\S]*?method: 'POST'/);
    assert.ok(auto.includes("body: {\n            algorithmNodeId,\n            providerNodeId: selectedProvider.id,"));
    assert.ok(auto.includes("`/api/auto-upload/jobs/${encodeURIComponent(existing.id)}`, { method: 'PATCH', body: patch }"));
    assert.ok(auto.includes("`/api/auto-upload/jobs/${encodeURIComponent(job.id)}/run`"));
    assert.ok(auto.includes("method: 'POST',\n        body: { algorithmNodeId }"));
    assert.ok(auto.includes("`/api/auto-upload/jobs/${encodeURIComponent(job.id)}?algorithmNodeId=${encodeURIComponent(algorithmNodeId)}`"));
    assert.ok(auto.includes("method: 'DELETE'"));
    assert.ok(auto.includes('Auto-uploader job updated (no job fee)'));
    assert.ok(auto.includes('Auto-uploader run requested'));
    assert.ok(auto.includes('Auto-uploader job stopped'));
  });

  it('lists active jobs with schedule, counts, run-now and stop controls', () => {
    assert.match(auto, /const \[jobs, setJobs\] = useState<AutoUploadJob\[\]>\(\[\]\);/);
    assert.ok(auto.includes('<h3>Active jobs</h3>'));
    assert.match(auto, /jobs\.map\(\(job\) => \(/);
    assert.ok(auto.includes('className="subscriptions-tools-job-list"'));
    assert.ok(auto.includes('className="subscriptions-tools-job"'));
    assert.ok(auto.includes('No auto-uploader jobs exist on'));
    assert.ok(auto.includes('Run now'));
    assert.ok(auto.includes('Stop'));
    assert.ok(auto.includes('Last run:'));
    assert.ok(auto.includes('Next run:'));
    assert.ok(auto.includes('Last submitted:'));
    assert.ok(auto.includes('job.lastError'));
    assert.ok(auto.includes('Every {job.intervalHours} hour'));
    assert.ok(auto.includes('{job.count} piece'));
    assert.ok(auto.includes('skip native cid'));
  });
});

describe('Subscriptions tools responsive CSS', () => {
  it('styles the modal controls and keeps the tools usable on narrow screens', () => {
    for (const selector of [
      '.subscriptions-tools-heading',
      '.subscriptions-tools-description',
      '.subscriptions-tools-info',
      '.subscriptions-tools-tabs',
      '.subscriptions-tools-panel[hidden]',
      '.subscriptions-tools-section',
      '.subscriptions-tools-check',
      '.subscriptions-tools-inline-check',
      '.subscriptions-tools-platforms',
      '.subscriptions-tools-urls-row',
      '.subscriptions-tools-urls-field',
      '.subscriptions-tools-urls-copy',
      '.subscriptions-tools-urls',
      '.subscriptions-tools-transformer',
      '.subscriptions-tools-transform-actions',
      '.subscriptions-tools-validation-ok',
      '.subscriptions-tools-output',
      '.subscriptions-tools-cost',
      '.subscriptions-tools-job-list',
      '.subscriptions-tools-job',
      '.subscriptions-tools-job-head',
      '.subscriptions-tools-job-meta',
      '.subscriptions-tools-job-times',
    ]) {
      assert.ok(toolsCss.includes(selector), `missing ${selector} styles`);
    }
    assert.match(toolsCss, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.subscriptions-tools-urls-row\s*\{[\s\S]*?flex-direction:\s*column/);
    assert.match(toolsCss, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.subscriptions-tools-urls-copy\s*\{[\s\S]*?align-self:\s*flex-start/);
    assert.match(toolsCss, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.subscriptions-tools-platforms \.chips\s*\{[\s\S]*?max-height:\s*220px/);
    assert.match(toolsCss, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.subscriptions-tools-job-head\s*\{[\s\S]*?flex-direction:\s*column/);
  });
});
