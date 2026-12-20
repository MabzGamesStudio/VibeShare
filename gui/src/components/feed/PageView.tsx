import { AlertTriangle, Compass, RefreshCw, Settings2, Sparkles, Users } from 'lucide-react';
import { useLayoutEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { FeedResponse, PageConfig } from '../../../../src/shared/clientapi';
import { stickyHeaderEnabled } from '../../../../src/shared/clientdefaults';
import { FORMAT_LABELS, type Format } from '../../../../src/shared/taxonomy';
import { api } from '../../api';
import { useApp } from '../../state';
import { viewPath } from '../../util';
import { AddNodes } from '../AddNodes';
import { Chips, Empty, Spinner } from '../ui';
import { GridLayout, ListLayout, MasonryLayout } from './Cards';
import { PageIconView } from './icons';
import { emptyStateVisible, mixToken } from './feedLoad';
import { PageEditor } from './PageEditor';
import { ShortsLayout } from './Shorts';
import { StreamLayout } from './Stream';
import { usePaged, useFeedScroll, useSentinel } from './usePaged';

const QUICK: Format[] = ['video', 'short-video', 'music', 'podcast', 'image', 'article', 'game'];

function Welcome() {
  const { providers, algorithms } = useApp();
  return (
    <div className="page page-narrow">
      <Empty icon={<Sparkles size={46} />} title="Welcome to VibeShare">
        <p>
          VibeShare has no central server. You choose an <strong>algorithm node</strong> that decides what to show you, and{' '}
          <strong>content provider nodes</strong> that send you the content. Paste the references of the nodes you want to use.
        </p>
      </Empty>
      <div className="card">
        <h3>Add nodes</h3>
        <p className="small" style={{ marginBottom: 14 }}>
          You have {providers.length} provider and {algorithms.length} algorithm node{algorithms.length === 1 ? '' : 's'}. Node operators
          share their references on their node's web page.
        </p>
        <AddNodes />
      </div>
    </div>
  );
}

export function PageView({ page, embedded }: { page: PageConfig; embedded?: boolean }) {
  const { state, algorithms, providers } = useApp();
  const [format, setFormat] = useState<Format | null>(null);
  const [seed, setSeed] = useState(() => Math.random().toString(36).slice(2));
  // Counts refreshes: even if the new seed were to repeat, the refresh count makes the
  // mix a new key, so the button always asks the nodes for a fresh mix and never reuses
  // a kept list (a refresh is never answered from memory).
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState(false);
  const newMix = () => {
    setSeed(Math.random().toString(36).slice(2));
    setRefresh((count) => count + 1);
  };

  const settings = state?.settings;
  // While the customize modal is open the feed keeps showing what it already loaded —
  // the auto-saved edits only take effect (one reload) once the modal closes.
  const [snapshot, setSnapshot] = useState<PageConfig | null>(null);
  const feedPage = editing && snapshot ? snapshot : page;
  const openEditor = () => {
    setSnapshot(page);
    setEditing(true);
  };
  const closeEditor = () => {
    setEditing(false);
    setSnapshot(null);
  };
  // "Image" means image lists too — they are images packaged in one content. The node
  // filter stays exact, so both formats travel together.
  const imageFormats = (formats: typeof feedPage.filters.formats) =>
    formats.includes('image') && !formats.includes('image-list') ? [...formats, 'image-list'] : formats;
  const filters = format
    ? { ...feedPage.filters, formats: format === 'image' ? ['image', 'image-list'] : [format] }
    : { ...feedPage.filters, formats: imageFormats(feedPage.filters.formats) };
  const enabled = algorithms.filter((node) => node.enabled);
  const subscriptions = state?.subscriptions ?? [];
  const key = JSON.stringify([
    feedPage.source,
    feedPage.query,
    filters,
    mixToken(seed, refresh),
    settings?.preferences,
    settings?.feedMode,
    enabled.map((node) => node.id),
    page.source === 'subscriptions' ? subscriptions.map((s) => s.id) : null,
  ]);
  const paged = usePaged(
    (cursor) =>
      api<FeedResponse>('/api/browse', { body: { source: feedPage.source, query: feedPage.query, filters, sort: feedPage.filters.sort, cursor, seed } }),
    key,
    settings?.loadPauseMs ?? 1500
  );
  const sentinel = useSentinel(paged.loadMore, !paged.done && page.layout !== 'shorts', paged.items.length);
  // Coming back to a page returns to where the reader left it: the items are kept and
  // the scroll position with them.
  useFeedScroll(page.id, paged.items.length > 0);

  // The page header sticks just under the site bar, which is itself sticky on wide
  // screens (and scrolls away on a phone, so the header then sticks to the top edge).
  const [topbarInset, setTopbarInset] = useState(0);
  useLayoutEffect(() => {
    const measure = () => {
      const topbar = document.querySelector<HTMLElement>('.topbar');
      const inset = topbar && getComputedStyle(topbar).position === 'sticky' ? Math.round(topbar.getBoundingClientRect().height) : 0;
      setTopbarInset((current) => (current === inset ? current : inset));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  if (!state || !settings) return null;
  if (!algorithms.length) return <Welcome />;

  const ipfsGateway = settings.ipfsGateway;
  const stickyHeader = stickyHeaderEnabled(page.options);
  const stickyStyle = { '--page-sticky-top': `${topbarInset}px` } as CSSProperties;
  const headerClass = `page-header${stickyHeader ? ' is-sticky' : ''}`;
  const quick = page.filters.formats.length === 0 && page.layout !== 'shorts';

  const empty: ReactNode =
    page.source === 'subscriptions' && subscriptions.length === 0 ? (
      <Empty icon={<Users size={42} />} title="No subscriptions yet">
        <p>Open any content or creator page and press Subscribe.</p>
      </Empty>
    ) : (
      <Empty icon={<Compass size={42} />} title="Nothing here yet">
        <p>Your algorithm nodes returned nothing for this page. Try other filters, or add algorithm nodes that list more.</p>
        <button onClick={openEditor}>
          <Settings2 size={16} /> Customize this page
        </button>
      </Empty>
    );

  const actions = (
    <div className="row">
      {page.source === 'feed' && (
        <button className="ghost icon" title="New mix" aria-label="New mix" onClick={newMix}>
          <RefreshCw size={17} />
        </button>
      )}
      <button onClick={openEditor}>
        <Settings2 size={16} /> Customize
      </button>
    </div>
  );

  const errors =
    paged.errors.length > 0 ? (
      <div className="banner warn">
        <AlertTriangle size={18} />
        <div className="small">
          {paged.errors.map((error) => (
            <div key={error.node + error.error}>
              <strong>{error.name}</strong>: {error.error}
            </div>
          ))}
        </div>
      </div>
    ) : null;

  const editor = editing && <PageEditor page={page} onClose={closeEditor} />;
  // "Nothing here yet" is only true once the first request for this mix has settled;
  // while a page (or a refresh) is loading, the reader sees the loading state instead.
  const showEmpty = emptyStateVisible({ loaded: paged.loaded, loading: paged.loading, items: paged.items.length, failure: paged.failure });

  if (page.layout === 'shorts') {
    // The same wrapper the Videos and Images pages use: its padding and header spacing
    // are the page padding, so the shorts page sits in the page exactly like they do.
    return (
      <div className="page page-shorts" style={stickyStyle}>
        {/* The same header the Videos and Images pages use: the title on the left and
            the refresh and Customize buttons on the right of one normal page row. */}
        {!embedded && (
          <div className={headerClass}>
            <div>
              <h1 className="row" style={{ gap: 10 }}>
                <PageIconView icon={page.icon} size={24} /> {page.title}
              </h1>
            </div>
            {actions}
          </div>
        )}
        <ShortsLayout
          paged={paged}
          page={page}
          ipfsGateway={ipfsGateway}
          empty={paged.failure ? <div className="banner danger">{paged.failure}</div> : showEmpty ? empty : null}
        />
        {editor}
      </div>
    );
  }

  const Layout = page.layout === 'list' ? ListLayout : page.layout === 'masonry' ? MasonryLayout : page.layout === 'stream' ? null : GridLayout;

  return (
    <div className={`page ${page.layout === 'stream' ? 'page-stream' : ''}`} style={stickyStyle}>
      {!embedded && (
        <div className={headerClass}>
          <div>
            <h1 className="row" style={{ gap: 10 }}>
              <PageIconView icon={page.icon} size={24} /> {page.title}
            </h1>
          </div>
          {actions}
        </div>
      )}
      {page.id === 'home' && !providers.length && (
        <div className="banner info">
          <Sparkles size={18} />
          <div className="small">
            Content from other platforms plays from them; add a <Link to={viewPath('nodes')} className="link">content provider node</Link> to watch
            content published on VibeShare.
          </div>
        </div>
      )}
      {quick && (
        <div style={{ marginBottom: 22 }}>
          <Chips
            options={['all', ...QUICK] as const}
            selected={[format ?? 'all']}
            labels={{ all: 'All', ...FORMAT_LABELS }}
            onToggle={(value) => setFormat(value === 'all' || value === format ? null : (value as Format))}
          />
        </div>
      )}
      {errors}
      {paged.failure && paged.items.length === 0 ? (
        <div className="banner danger">{paged.failure}</div>
      ) : paged.items.length === 0 ? (
        showEmpty ? (
          empty
        ) : null
      ) : Layout ? (
        <Layout items={paged.items} page={page} inline={embedded} />
      ) : (
        <StreamLayout items={paged.items} page={page} ipfsGateway={ipfsGateway} />
      )}
      <div ref={sentinel} className="sentinel">
        {paged.loading && (
          <span className="row faint small">
            <Spinner /> {paged.loaded ? 'Loading more…' : 'Loading…'}
          </span>
        )}
        {paged.done && paged.items.length > 8 && <span className="faint small">That is everything for now</span>}
      </div>
      {editor}
    </div>
  );
}
