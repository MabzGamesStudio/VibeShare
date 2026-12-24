// Subscriptions tools: a wide modal opened from the description's info button.
// Tab 1 gathers deduplicated page URLs from recent subscriber content by walking the
// subscriptions feed until the requested count is reached or the feed ends. Tab 2 is the
// algorithm-node auto-uploader form (see SubscriptionAutoUpload).
import { AlertTriangle, Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FeedResponse } from '../../../src/shared/clientapi';
import { contentDownloadUrl, hasNativeContentId } from '../../../src/shared/contentUrls';
import { api, errorMessage } from '../api';
import { useApp } from '../state';
import { CopyButton, Modal, Spinner } from './ui';
import { SubscriptionAutoUpload } from './SubscriptionAutoUpload';

/** Safety cap for following the subscriptions feed; the UI says when it was reached. */
const MAX_GATHER_PAGES = 50;

type StopReason = 'enough' | 'exhausted' | 'page-cap' | 'cursor-loop';

interface GatherResult {
  key: string;
  urls: string[];
  note: string;
  feedErrors: string[];
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function RecentUrlsPanel() {
  const { state } = useApp();
  const subscriptions = state?.subscriptions ?? [];
  const [count, setCount] = useState(10);
  const [skipNative, setSkipNative] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GatherResult | null>(null);
  const runRef = useRef(0);

  // Closing the modal (or switching away) should not let a slow feed walk write state
  // into a gone component. The run id also makes a second Gather ignore the first.
  useEffect(
    () => () => {
      runRef.current += 1;
    },
    []
  );

  const resultKey = `${count}|${skipNative}`;
  const shown = result?.key === resultKey ? result : null;
  const urls = shown?.urls ?? [];

  const changeCount = (raw: string) => {
    const next = Math.floor(Number(raw) || 0);
    setCount(Math.min(100, Math.max(1, next || 1)));
  };

  const gather = async () => {
    if (loading) return;
    const runId = ++runRef.current;
    const target = Math.min(100, Math.max(1, Math.floor(count) || 10));
    const skip = skipNative;
    const keyAtStart = `${target}|${skip}`;
    setLoading(true);
    setError(null);
    setResult(null);
    const found: string[] = [];
    const seenUrls = new Set<string>();
    const seenCursors = new Set<string>();
    const feedErrors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    let scanned = 0;
    let skippedNative = 0;
    let skippedNoUrl = 0;
    let stop: StopReason = 'page-cap';
    try {
      while (found.length < target && pages < MAX_GATHER_PAGES) {
        // The first page is requested without a cursor; each following page passes the
        // cursor the previous page returned. Paging stops on enough URLs, no/repeated
        // cursor, or the page cap (all handled below).
        const response = await api<FeedResponse>('/api/subscriptions/feed', { body: cursor ? { cursor } : {} });
        if (runId !== runRef.current) return;
        pages++;
        const items = Array.isArray(response?.items) ? response.items : [];
        for (const item of items) {
          scanned++;
          if (skip && hasNativeContentId(item)) {
            skippedNative++;
            continue;
          }
          const url = contentDownloadUrl(item);
          if (!url) {
            skippedNoUrl++;
            continue;
          }
          if (seenUrls.has(url)) continue;
          seenUrls.add(url);
          found.push(url);
          if (found.length >= target) break;
        }
        const issues = Array.isArray(response?.errors) ? response.errors : [];
        for (const issue of issues) {
          const node = issue.name || issue.node || 'algorithm node';
          feedErrors.add(`${node}: ${issue.error}`);
        }
        if (found.length >= target) {
          stop = 'enough';
          break;
        }
        const nextCursor = typeof response?.cursor === 'string' ? response.cursor.trim() : '';
        if (!nextCursor) {
          stop = 'exhausted';
          break;
        }
        if (nextCursor === cursor || seenCursors.has(nextCursor)) {
          stop = 'cursor-loop';
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        if (pages >= MAX_GATHER_PAGES) {
          stop = 'page-cap';
          break;
        }
      }
      if (runId !== runRef.current) return;
      if (found.length >= target) stop = 'enough';

      const parts: string[] = [
        `Found ${plural(found.length, 'URL')} from ${plural(scanned, 'feed item')} across ${plural(pages, 'page')}.`,
      ];
      if (skippedNative > 0) parts.push(`Skipped ${plural(skippedNative, 'item')} with a VibeShare native cid.`);
      if (skippedNoUrl > 0) parts.push(`Skipped ${plural(skippedNoUrl, 'item')} without an http(s) download URL.`);
      if (stop === 'exhausted' && found.length < target) parts.push('The subscriptions feed ended before the requested count was reached.');
      if (stop === 'page-cap' && found.length < target) parts.push(`Stopped at the ${MAX_GATHER_PAGES}-page safety cap.`);
      if (stop === 'cursor-loop' && found.length < target) parts.push('Stopped because the feed returned a repeated cursor.');
      setResult({ key: keyAtStart, urls: found, note: parts.join(' '), feedErrors: [...feedErrors] });
    } catch (caught) {
      if (runId !== runRef.current) return;
      setError(errorMessage(caught));
      if (found.length > 0) {
        setResult({
          key: keyAtStart,
          urls: found,
          note: `Gathering stopped after an error; found ${plural(found.length, 'URL')} before it failed.`,
          feedErrors: [...feedErrors],
        });
      }
    } finally {
      if (runId === runRef.current) setLoading(false);
    }
  };

  return (
    <div className="form-stack subscriptions-tools-recent">
      <p className="small muted">
        Gather page URLs from the newest subscriber content. The feed is followed to older pages until the requested number of eligible URLs
        is collected or the feed is exhausted; duplicates are removed.
      </p>
      {subscriptions.length === 0 && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>You are not following any creators yet. Add subscriptions first; the subscriptions feed has nothing to gather.</div>
        </div>
      )}
      <div className="form-grid">
        <label className="field">
          Number of URLs
          <input
            type="number"
            min={1}
            max={100}
            step={1}
            value={count}
            disabled={loading}
            onChange={(e) => changeCount(e.target.value)}
          />
          <span className="hint">1–100. Paging continues while fewer eligible URLs have been found, within a 50-page safety cap.</span>
        </label>
      </div>
      <label className="subscriptions-tools-inline-check">
        <input type="checkbox" checked={skipNative} disabled={loading} onChange={(e) => setSkipNative(e.target.checked)} />
        <span>Don't redownload if content already has a VibeShare native cid</span>
      </label>
      <span className="hint">
        When on, items already published on VibeShare are skipped and gathering continues through older pages toward the requested count.
      </span>
      <div className="row">
        <button type="button" className="primary" disabled={loading || subscriptions.length === 0} onClick={() => void gather()}>
          {loading ? <Spinner /> : <Download size={16} />} {loading ? 'Gathering…' : 'Gather URLs'}
        </button>
        <span className="hint">Uses the subscriptions feed; your algorithm nodes may charge their normal feed fees.</span>
      </div>
      {error && (
        <div className="banner danger small">
          <AlertTriangle size={16} />
          <div>{error}</div>
        </div>
      )}
      {shown && shown.feedErrors.length > 0 && (
        <div className="banner warn small">
          <AlertTriangle size={16} />
          <div>
            Some algorithm nodes could not be read: {shown.feedErrors.slice(0, 4).join('; ')}
            {shown.feedErrors.length > 4 ? `; and ${shown.feedErrors.length - 4} more` : ''}.
          </div>
        </div>
      )}
      {shown && (
        <div className="hint" role="status">
          {shown.note}
        </div>
      )}
      <div className="subscriptions-tools-urls-row">
        <label className="field subscriptions-tools-urls-field">
          URLs
          <textarea
            readOnly
            rows={7}
            className="subscriptions-tools-urls"
            aria-label="Recent subscriber content URLs"
            placeholder="Gather URLs to see the comma-separated list here."
            value={urls.join(', ')}
          />
        </label>
        <div className="subscriptions-tools-urls-copy">
          <CopyButton text={urls.join(', ')} label="Copy URLs" />
        </div>
      </div>
      <span className="hint">The list is comma-separated in feed order. Page URLs are preferred; media or normal links are the fallback.</span>
    </div>
  );
}

export function SubscriptionsDownloadModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'urls' | 'auto'>('urls');
  return (
    <Modal title="Subscriptions tools" onClose={onClose} wide>
      <div className="tabs subscriptions-tools-tabs" role="tablist" aria-label="Subscriptions tools">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'urls'}
          className={`tab ${tab === 'urls' ? 'on' : ''}`}
          onClick={() => setTab('urls')}
        >
          Recent URLs
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'auto'}
          className={`tab ${tab === 'auto' ? 'on' : ''}`}
          onClick={() => setTab('auto')}
        >
          Auto uploader
        </button>
      </div>
      <div className="subscriptions-tools-panel" hidden={tab !== 'urls'}>
        <RecentUrlsPanel />
      </div>
      <div className="subscriptions-tools-panel" hidden={tab !== 'auto'}>
        <SubscriptionAutoUpload active={tab === 'auto'} />
      </div>
    </Modal>
  );
}
