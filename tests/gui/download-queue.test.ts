// The provider Download queue tab and the client manual URL box are wired to the provider
// queue endpoints. These source-level checks pin the contract: the Content menu entry and
// poll interval, the add/order/delete calls, the row fields the operator needs, and the
// compact client hand-off (without a second queue page in Nodes).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const adminApp = read('gui/src/admin/AdminApp.tsx');
const providerTabs = read('gui/src/admin/ProviderTabs.tsx');
const nodes = read('gui/src/pages/Nodes.tsx');
const styles = read('gui/src/styles.css');
const queueSource = providerTabs.slice(providerTabs.indexOf('function DownloadQueue()'), providerTabs.indexOf('export function ProviderTabs'));

describe('provider Download queue admin tab', () => {
  it('sits under the Content menu and highlights the Content tab while open', () => {
    assert.match(adminApp, /setTab\('download-queue'\)/);
    assert.match(adminApp, /tab === 'download-queue'/);
    assert.match(adminApp, /setTab\(['"]download-queue['"]\)/);
    assert.match(providerTabs, /if \(tab === 'download-queue'\) return <DownloadQueue \/>;/);
    assert.ok(providerTabs.includes('<h2>Download queue</h2>'));
  });

  it('uses the admin queue contract for list, add, order and delete', () => {
    assert.match(providerTabs, /admin<ProviderDownloadQueueView>\('\/v1\/admin\/content\/queue'\)/);
    assert.match(providerTabs, /admin<ProviderDownloadQueueAddResponse>\('\/v1\/admin\/content\/queue', \{ body: \{ urls: pendingUrls \} \}\)/);
    assert.match(providerTabs, /admin<ProviderDownloadQueueView>\(`\/v1\/admin\/content\/queue\/\$\{encodeURIComponent\(item\.id\)\}`/);
    assert.ok(providerTabs.includes("method: 'DELETE'"), 'deleting a row uses DELETE');
    // Both the up/down buttons and drag-and-drop persist through one ordered PUT.
    const saveOrder = queueSource.slice(queueSource.indexOf('const saveOrder = async'), queueSource.indexOf('const reorder ='));
    assert.match(saveOrder, /\/v1\/admin\/content\/queue\/order', \{ method: 'PUT', body: \{ ids \} \}/);
    const reorder = queueSource.slice(queueSource.indexOf('const reorder ='), queueSource.indexOf('const reorderFromDrop ='));
    assert.ok(reorder.includes('[ids[index], ids[target]] = [ids[target], ids[index]]'), 'up/down swaps the two positions');
    assert.match(reorder, /void saveOrder\(ids\)/);
    const drop = queueSource.slice(queueSource.indexOf('const reorderFromDrop ='), queueSource.indexOf('const clearDrag ='));
    assert.match(drop, /ids\.splice\(from, 1\)/, 'drag removes the dragged row');
    assert.match(drop, /ids\.splice\(to, 0, moved\)/, 'drag inserts it at the target position');
    assert.match(drop, /void saveOrder\(ids\)/, 'drag uses the same order endpoint');
  });

  it('polls every ~1.8s and keeps the running state visible', () => {
    const poll = Number((providerTabs.match(/const QUEUE_POLL_MS = (\d+)/) ?? [])[1]);
    assert.ok(poll >= 1500 && poll <= 2000, `poll interval ${poll}ms should be about 1.5–2s`);
    assert.match(providerTabs, /setTimeout\(\(\) => void tick\(\), QUEUE_POLL_MS\)/);
    assert.match(providerTabs, /queue\.running \|\| items\.some/);
    assert.match(providerTabs, /<Spinner \/> Running/);
    assert.match(providerTabs, /\$\{total\} item\$\{total === 1 \? '' : 's'\} in queue/);
  });

  it('renders order, URL, type, phase, progress, initiator, completed cid and errors', () => {
    for (const field of ['item.order', 'item.url', 'QUEUE_TYPE_LABEL[item.type]', 'QUEUE_STATUS_LABEL[item.status]', 'percent(item.progress)', 'item.initiator', 'item.cid', 'item.error']) {
      assert.ok(providerTabs.includes(field), `queue row should render ${field}`);
    }
    for (const label of ['Operator', 'Client account', 'Auto-upload', 'algorithm', 'user', 'Completed', 'Failed', 'cid', 'Queued', 'Downloading', 'Storing']) {
      assert.ok(providerTabs.includes(label), `queue should label ${label}`);
    }
    assert.match(providerTabs, /role="progressbar"/);
    assert.match(providerTabs, /queue\.latestCompletedId/);
    assert.match(providerTabs, /const statusLabel = item\.status === 'completed' && !completesLatest \? 'Stored'/);
    assert.match(providerTabs, /className="queue-index"/);
    assert.match(providerTabs, /aria-label=\{`Move \$\{item\.name \?\? item\.url\} up`\}/);
    assert.match(providerTabs, /aria-label=\{`Remove \$\{item\.name \?\? item\.url\} from the queue`\}/);
  });

  it('accepts comma-separated or line-separated URLs and reports added/skipped', () => {
    assert.match(providerTabs, /function queueUrlsFromText\(text: string\): string\[\]/);
    assert.ok(providerTabs.includes('.split(/[\\n,]+/)'), 'URLs split on commas and newlines');
    assert.match(providerTabs, /setAddResult\(\{ added: addedUrls\.length, skipped: skippedUrls \}\)/);
    assert.match(providerTabs, /Skipped \{addResult\.skipped\.length\}/);
    assert.match(providerTabs, /Added \{addResult\.added\} URL/);
    assert.match(providerTabs, /const \{ added, skipped, \.\.\.view \} = response;/);
  });

  it('keeps the queue usable on narrow screens', () => {
    for (const selector of ['.queue-row', '.queue-list', '.queue-progress-line', '.queue-head', '.queue-url', '.queue-add-row']) {
      assert.ok(styles.includes(selector), `missing ${selector} styles`);
    }
    assert.match(styles, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.queue-row\s*\{[\s\S]*?grid-template-columns: auto minmax\(0, 1fr\)/);
  });
});

describe('download queue drag handle', () => {
  it('makes only the three-line grip draggable; rows and links are not draggable', () => {
    // Positive draggable attributes only: the comment and the link's draggable={false} are excluded.
    const positive = [...queueSource.matchAll(/\sdraggable(?=[\s>])/g)];
    assert.equal(positive.length, 1, 'exactly one element starts a reorder drag');
    assert.equal([...queueSource.matchAll(/\sdraggable=\{false\}/g)].length, 1, 'the URL link opts out of browser link dragging');

    const gripStart = queueSource.indexOf('className="queue-grip"');
    assert.ok(gripStart > 0, 'the row renders a grip');
    const grip = queueSource.slice(queueSource.lastIndexOf('<span', gripStart), queueSource.indexOf('</span>', gripStart));
    assert.ok(grip.includes('draggable'), 'the grip is the draggable element');
    assert.ok(grip.includes('title="Drag to reorder"'));
    assert.ok(grip.includes('onDragStart'));
    assert.ok(grip.includes('onDragEnd'));
    assert.match(providerTabs, /import \{[^}]*\bMenu\b[^}]*\} from 'lucide-react'/);
    assert.ok(grip.includes('<Menu size={16} />'), 'the grip uses lucide Menu (three horizontal lines)');

    const keyAt = queueSource.indexOf('key={item.id}');
    const rowOpen = queueSource.slice(queueSource.lastIndexOf('<div', keyAt), queueSource.indexOf('>', keyAt) + 1);
    assert.ok(rowOpen.includes('queue-row'), 'the row itself is the drop target');
    assert.equal(/\bdraggable\b/.test(rowOpen), false, 'the row must not be draggable');
    const link = queueSource.slice(queueSource.indexOf('<a className="queue-url"'), queueSource.indexOf('</a>', queueSource.indexOf('<a className="queue-url"')));
    assert.ok(link.includes('draggable={false}'), 'URL/title text cannot start a link drag');
    assert.equal([...queueSource.matchAll(/\bonDragStart=/g)].length, 1, 'only the grip starts a drag');
  });

  it('keeps row text selectable and only disables selection on the grip', () => {
    const blockStart = styles.indexOf('queue drag handle + API robots UI');
    assert.ok(blockStart > 0, 'the drag-handle CSS block is present');
    const block = styles.slice(blockStart);
    assert.match(block, /\.queue-row\s*\{[^}]*user-select:\s*text/);
    assert.match(block, /\.queue-row\s*\{[^}]*(-webkit-user-select:\s*text)/);
    assert.match(block, /\.queue-grip\s*\{[^}]*cursor:\s*grab/);
    assert.match(block, /\.queue-grip\s*\{[^}]*user-select:\s*none/);
    assert.match(block, /\.queue-grip\s*\{[^}]*(-webkit-user-select:\s*none)/);
    assert.equal(/\.queue-row\s*\{[^}]*user-select:\s*none/.test(block), false, 'the row must not disable text selection');
    assert.match(block, /\.queue-url\s*\{[^}]*(-webkit-user-drag:\s*none)/);
  });

  it('handles drag start/over/leave/drop/end and clears its state', () => {
    for (const handler of ['onDragStart', 'onDragEnd', 'onDragOver', 'onDragLeave', 'onDrop']) {
      assert.ok(queueSource.includes(`${handler}=`), `missing ${handler}`);
    }
    // Start: only a move drag, remembers the dragged id, and does nothing while an order save runs.
    assert.match(queueSource, /if \(actionBusy\) \{\s*event\.preventDefault\(\);\s*return;\s*\}\s*event\.stopPropagation\(\);\s*event\.dataTransfer\.effectAllowed = 'move';\s*event\.dataTransfer\.setData\('text\/plain', item\.id\);\s*setDragId\(item\.id\);\s*setDropTargetId\(null\);/);
    // Over: prevent the browser default, show move, highlight only a different target row.
    assert.match(queueSource, /onDragOver=\{\(event\) => \{\s*if \(!dragId\) return;\s*event\.preventDefault\(\);\s*event\.dataTransfer\.dropEffect = 'move';\s*setDropTargetId\(\(current\) => \(current === item\.id \|\| dragId === item\.id \? null : item\.id\)\);/);
    // Leave: only clear when the pointer really left the row (moving onto a child keeps it).
    assert.match(queueSource, /onDragLeave=\{\(event\) => \{\s*if \(event\.currentTarget\.contains\(event\.relatedTarget as Node \| null\)\) return;/);
    // Drop: clear state, ignore drops on the dragged row itself, otherwise persist.
    assert.match(queueSource, /onDrop=\{\(event\) => \{\s*event\.preventDefault\(\);\s*const sourceId = dragId;\s*clearDrag\(\);\s*if \(!sourceId \|\| sourceId === item\.id\) return;\s*void reorderFromDrop\(sourceId, item\.id\);/);
    assert.match(queueSource, /const clearDrag = \(\) => \{\s*setDragId\(null\);\s*setDropTargetId\(null\);\s*\};/);
    assert.match(queueSource, /onDragEnd=\{clearDrag\}/);
    // The drop helper itself also ignores a self-drop if called directly.
    assert.match(queueSource, /const reorderFromDrop = \(sourceId: string, targetId: string\) => \{\s*if \(actionBusy \|\| sourceId === targetId\) return;/);
    // Up/down buttons remain available for keyboard and pointer users.
    assert.match(queueSource, /onClick=\{\(\) => void reorder\(index, -1\)\}/);
    assert.match(queueSource, /onClick=\{\(\) => void reorder\(index, 1\)\}/);
  });

  it('highlights the dragged row and valid drop target without changing latestCompletedId or polling', () => {
    assert.match(queueSource, /dragId === item\.id \? 'dragging' : ''/);
    assert.match(queueSource, /dropTargetId === item\.id \? 'drop-target' : ''/);
    assert.match(styles, /\.queue-row\.dragging\s*\{[^}]*opacity/);
    assert.match(styles, /\.queue-row\.drop-target\s*\{[^}]*border-color:\s*var\(--accent\)/);
    // Existing completion and polling logic stay intact.
    assert.match(queueSource, /queue\.latestCompletedId/);
    assert.match(queueSource, /setTimeout\(\(\) => void tick\(\), QUEUE_POLL_MS\)/);
  });
});

describe('client manual URL submission in Content providers', () => {
  it('submits URLs to the selected provider through the queue proxy', () => {
    assert.match(nodes, /api<ProviderDownloadQueueAddResponse>\(`\/api\/nodes\/\$\{node\.id\}\/content-queue`, \{ body: \{ urls: list \} \}\)/);
    assert.match(nodes, /function NodeQueueSubmit\(\{ node \}: \{ node: NodeEntry \}\)/);
    assert.match(nodes, /node\.type === 'provider' && node\.enabled && <NodeQueueSubmit node=\{node\} \/>/);
    assert.ok(nodes.includes('.split(/[\\n,]+/)'), 'URLs split on commas and newlines');
    assert.ok(nodes.includes('Add to queue'));
    assert.ok(nodes.includes('Add URLs to this provider’s download queue'));
  });

  it('shows added/skipped feedback and leaves rejected URLs for correction', () => {
    assert.match(nodes, /const added = result\.added \?\? \[\]/);
    assert.match(nodes, /const skipped = result\.skipped \?\? \[\]/);
    assert.match(nodes, /skipped\.map\(\(entry\) => `\$\{entry\.url\} \(\$\{entry\.reason\}\)`\)/);
    assert.match(nodes, /setUrls\(skipped\.map\(\(entry\) => entry\.url\)\.join\(', '\)\)/);
    assert.match(nodes, /aria-live="polite"/);
  });

  it('does not add a queue page or queue polling to the client Nodes page', () => {
    assert.equal(nodes.includes('<DownloadQueue'), false, 'Nodes has no queue page component');
    assert.equal(nodes.includes('ProviderDownloadQueueView'), false, 'Nodes does not render or poll the queue');
    assert.ok(!nodes.includes('/v1/admin/content/queue'));
    assert.equal(/setInterval|setTimeout/.test(nodes), false, 'the client box is a one-shot submit, not a queue view');
  });

  it('styles the provider-card form and its narrow layout', () => {
    assert.ok(styles.includes('.node-queue-submit'));
    assert.ok(styles.includes('.node-queue-line'));
    assert.match(styles, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.node-queue-line\s*\{[\s\S]*?flex-direction: column/);
  });
});
