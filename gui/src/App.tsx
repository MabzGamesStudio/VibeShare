import { BookMarked, ChevronLeft, ChevronRight, Coins, Compass, History, Lock, Menu, Network, Plus, Search as SearchIcon, Server, Settings as SettingsIcon, Sparkles, Upload, Users } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { NodeEntry, SearchHistoryItem } from '../../src/shared/clientapi';
import { SUBSCRIPTIONS_PAGE_ID, newPageId, presetPage } from '../../src/shared/clientdefaults';
import { api, traceAction, traceChange, userActionsTraced } from './api';
import { PageIconView } from './components/feed/icons';
import { PageEditor } from './components/feed/PageEditor';
import { PageView } from './components/feed/PageView';
import { ShareProvider } from './components/Share';
import { CookieConsent } from './components/CookieConsent';
import { ToastArea } from './components/toasts';
import { Empty, StatusDot } from './components/ui';
import { CreatorPage } from './pages/Creator';
import { GroupPage } from './pages/Group';
import { TopicPage } from './pages/Topic';
import { DevDataPage } from './pages/DevData';
import { EarnPage } from './pages/Earn';
import { HistoryPage } from './pages/History';
import { LibraryPage } from './pages/Library';
import { NodesPage } from './pages/Nodes';
import { PublishPage } from './pages/Publish';
import { SearchPage } from './pages/Search';
import { SettingsPage } from './pages/Settings';
import { SubscriptionsPage } from './pages/Subscriptions';
import { AllSubscriptionsPage } from './pages/SubscriptionsAll';
import { WalletPage } from './pages/Wallet';
import { WatchPage } from './pages/Watch';
import { useApp } from './state';
import {
  legacyRoute,
  pagePath,
  pastedWatchId,
  routeKey,
  routeKeyOf,
  searchPath,
  viewPath,
  watchPath,
} from './util';

function NavItem({ to, icon, label, count }: { to: string; icon: React.ReactNode; label: string; count?: number }) {
  const location = useLocation();
  const active = routeKeyOf(to) === routeKey(location.search);
  return (
    <Link to={to} className={`nav-link ${active ? 'active' : ''}`} aria-current={active ? 'page' : undefined}>
      {icon}
      {label}
      {count !== undefined && <span className="nav-count">{count}</span>}
    </Link>
  );
}

function TopSearch() {
  const navigate = useNavigate();
  const location = useLocation();
  const { state } = useApp();
  const [query, setQuery] = useState('');
  const [past, setPast] = useState<SearchHistoryItem[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // On a phone the search starts as a magnifying glass: tapping it opens the field over
  // the credit chips, and the past searches below it take up most of the screen.
  const [mobileOpen, setMobileOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // Opening the phone search is an explicit choice to type, but focusing its field
    // must not scroll the page (or pull the top bar off-screen) while the keyboard opens.
    if (mobileOpen) inputRef.current?.focus({ preventScroll: true });
  }, [mobileOpen]);
  // On a phone the search closes again when a tap lands outside it: the search goes
  // back to the icon button and the provider and algorithm credits reappear.
  useEffect(() => {
    if (!mobileOpen) return;
    const outside = (event: MouseEvent | TouchEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setMobileOpen(false);
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('touchstart', outside);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('touchstart', outside);
    };
  }, [mobileOpen]);
  const suggest = Boolean(state?.settings.searchSuggestions);
  useEffect(() => {
    if (routeKey(location.search) === 'view:search') setQuery(new URLSearchParams(location.search).get('q') ?? '');
  }, [location]);
  useEffect(() => {
    if (!suggest) return setPast([]);
    api<{ items: SearchHistoryItem[] }>('/api/search-history')
      .then((answer) => setPast(answer.items))
      .catch(() => setPast([]));
  }, [location.pathname, location.search, suggest]);

  // Matching past searches under the search box, most relevant first (recent ones lead).
  const needle = query.trim().toLowerCase();
  const shown = (needle ? past.filter((item) => item.query.toLowerCase().includes(needle)) : past).slice(0, 8);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const picked = open && active >= 0 ? shown[active]?.query : undefined;
    const text = (picked ?? query).trim();
    setOpen(false);
    setMobileOpen(false);
    // Pasting a content id or web link opens it directly; anything else searches.
    const target = pastedWatchId(text);
    if (target) navigate(watchPath(target));
    else navigate(searchPath(text));
  };
  return (
    <div ref={wrapRef} className={`searchbox-wrap ${mobileOpen ? 'mobile-open' : ''}`}>
      <button
        type="button"
        className="ghost icon search-toggle"
        aria-label={mobileOpen ? 'Close search' : 'Search'}
        aria-expanded={mobileOpen}
        onClick={() => setMobileOpen((value) => !value)}
      >
        <SearchIcon size={18} />
      </button>
      <form className="searchbox" onSubmit={submit} role="search">
        <SearchIcon size={18} className="faint" />
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          ref={inputRef}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false);
            if (!open || !shown.length) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((at) => (at + 1) % shown.length);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((at) => (at <= 0 ? shown.length - 1 : at - 1));
            }
          }}
          placeholder="Search, or paste a content id"
          aria-label="Search"
        />
        <button type="submit" className="ghost small round">
          Search
        </button>
      </form>
      {suggest && open && shown.length > 0 && (
        <div className="search-suggest" role="listbox" aria-label="Past searches">
          {shown.map((item, index) => (
            <button
              key={item.query}
              type="button"
              role="option"
              aria-selected={index === active}
              className={index === active ? 'active' : ''}
              title={item.query}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery(item.query);
                setOpen(false);
                setMobileOpen(false);
                navigate(searchPath(item.query));
              }}
            >
              <SearchIcon size={13} className="faint" /> {item.query}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Credits on the nodes of one kind: the balance on the first enabled node (the one used
 * first), with every node's balance in the tooltip. Credits never move between nodes.
 */
/** The last change of a balance, shown for a moment next to it. */
function useBalanceDelta(nodeId: string | undefined, balance: number | undefined): { amount: number; key: number } | null {
  const previous = useRef<{ nodeId?: string; balance?: number }>({ nodeId, balance });
  const [delta, setDelta] = useState<{ amount: number; key: number } | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = { nodeId, balance };
    if (before.nodeId !== nodeId || before.balance === undefined || balance === undefined || before.balance === balance) return;
    setDelta({ amount: balance - before.balance, key: Date.now() });
    const timer = setTimeout(() => setDelta(null), 1800);
    return () => clearTimeout(timer);
  }, [nodeId, balance]);
  return delta;
}

function CreditChip({ nodes, label, icon }: { nodes: NodeEntry[]; label: string; icon: React.ReactNode }) {
  const location = useLocation();
  const enabled = nodes.filter((node) => node.enabled);
  const primary = enabled[0];
  const title = enabled.length
    ? `${label} credits\n${enabled.map((node) => `${node.name}: ${node.balance ?? '–'}${node.status.online === false ? ' (offline)' : ''}`).join('\n')}`
    : `No ${label.toLowerCase()} node: add one on the Nodes page`;
  const delta = useBalanceDelta(primary?.id, primary?.balance);
  const to = viewPath(enabled.length ? 'wallet' : 'nodes');
  const active = routeKeyOf(to) === routeKey(location.search);
  return (
    <Link to={to} className={`credit-chip ${active ? 'active' : ''}`} title={title} aria-current={active ? 'page' : undefined}>
      <StatusDot online={primary ? primary.status.online : undefined} enabled={Boolean(primary)} />
      {icon}
      <span className="credit-label">{label}</span>
      <strong className={delta ? (delta.amount < 0 ? 'spent' : 'earned') : undefined}>{primary?.balance ?? '–'}</strong>
      {delta && (
        <span key={delta.key} className={`credit-delta ${delta.amount < 0 ? 'spent' : 'earned'}`} aria-hidden>
          {delta.amount > 0 ? '+' : '−'}
          {Math.abs(delta.amount)}
        </span>
      )}
      {enabled.length > 1 && <span className="credit-more">+{enabled.length - 1}</span>}
    </Link>
  );
}

/** A page of the user's page configuration: the video home page is `/`, the rest `?page=<id>`. */
function PageRoute({ id }: { id: string }) {
  const { state } = useApp();
  if (!state) return null;
  const page = state.settings.pages.find((p) => p.id === id);
  if (!page) {
    return (
      <div className="page">
        <Empty icon={<Compass size={42} />} title="This page does not exist">
          <p>
            It may have been deleted. <Link to={viewPath('settings', { tab: 'pages' })} className="link">Manage your pages</Link>
          </p>
        </Empty>
      </div>
    );
  }
  return <PageView key={page.id} page={page} />;
}

/**
 * The whole client lives at one address. The query string chooses the destination, so no
 * route needs a path below the served folder — static hosts can always serve the app.
 */
function QueryRoute() {
  const location = useLocation();
  const key = routeKey(location.search);
  const colon = key.indexOf(':');
  const kind = key.slice(0, colon);
  const value = key.slice(colon + 1);
  switch (kind) {
    case 'watch':
      return <WatchPage id={value} />;
    case 'creator':
      return <CreatorPage id={value} />;
    case 'group':
      return <GroupPage id={value} />;
    case 'topic':
      return <TopicPage id={value} />;
    case 'page':
      // The video page may still be addressed by its old id.
      return <PageRoute id={value === 'home' ? 'videos' : value} />;
    case 'view':
      switch (value) {
        case 'search':
          return <SearchPage />;
        case 'subscriptions':
          return <SubscriptionsPage />;
        case 'subscriptions-all':
          return <AllSubscriptionsPage />;
        case 'publish':
          return <PublishPage />;
        case 'devdata':
          return <DevDataPage />;
        case 'library':
          return <LibraryPage />;
        case 'history':
          return <HistoryPage />;
        case 'nodes':
          return <NodesPage />;
        case 'wallet':
          return <WalletPage />;
        case 'earn':
          return <EarnPage />;
        case 'settings':
          return <SettingsPage />;
      }
  }
  return <PageRoute id="videos" />;
}

/** An old path or hash address is rewritten to its query-string address. */
function LegacyRedirect() {
  const location = useLocation();
  return <Navigate replace to={legacyRoute(location.pathname, location.search, location.hash)} />;
}

export function App() {
  const { state, error, providers, algorithms } = useApp();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  // The panel slides left when collapsed (desktop); the choice is remembered.
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('vibeshare-sidebar') === 'collapsed';
    } catch {
      return false;
    }
  });
  const collapse = (value: boolean) => {
    setCollapsed(value);
    try {
      localStorage.setItem('vibeshare-sidebar', value ? 'collapsed' : 'open');
    } catch {
      // The choice still applies for this session when storage is unavailable.
    }
  };
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname, location.search]);

  // The local static data host page exists in developer builds only.
  const [devBuild, setDevBuild] = useState(false);
  useEffect(() => {
    api<{ dev: boolean }>('/api/dev/info')
      .then((answer) => setDevBuild(answer.dev))
      .catch(() => setDevBuild(false));
  }, []);

  // User-action tracing (Settings → Logging → Trace logs, off by default): one delegated
  // listener instead of instrumenting hundreds of components — a click or a field change
  // gets its own trace timeline, which the API calls it makes join (x-vs-trace). Every
  // handler starts with the settings check, so with tracing off this costs nothing.
  useEffect(() => {
    const describeClick = (target: EventTarget | null): string | null => {
      const element = target instanceof Element ? target.closest('button, a, [role="button"], summary, input[type="checkbox"], input[type="radio"]') : null;
      if (!element) return null;
      const text = element.getAttribute('aria-label') || element.getAttribute('title') || (element as HTMLElement).innerText || element.tagName.toLowerCase();
      return text.trim().replace(/\s+/g, ' ').slice(0, 60) || element.tagName.toLowerCase();
    };
    const describeField = (target: EventTarget | null): string => {
      // name / placeholder / aria-label — whichever the field is best identified by.
      const field = target as { name?: string; placeholder?: string; type?: string; id?: string; tagName?: string; getAttribute?: (name: string) => string | null } | null;
      if (!field?.tagName) return 'field';
      return String(field.name || field.placeholder || field.getAttribute?.('aria-label') || field.id || field.type || field.tagName.toLowerCase()).slice(0, 60);
    };
    const onClick = (event: Event) => {
      if (!userActionsTraced()) return;
      const label = describeClick(event.target);
      if (label) traceAction(`click:${label}`);
    };
    const onChange = (event: Event) => {
      if (!userActionsTraced()) return;
      traceChange(`change:${describeField(event.target)}`);
    };
    const onInput = (event: Event) => {
      if (!userActionsTraced()) return;
      // Typing is one action, not one per keystroke: only discrete controls report here.
      const field = event.target as HTMLInputElement | null;
      if (field?.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'color'].includes(field.type)) return;
      traceChange(`change:${describeField(event.target)}`);
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('change', onChange, true);
    document.addEventListener('input', onInput, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('change', onChange, true);
      document.removeEventListener('input', onInput, true);
    };
  }, []);

  // The fixed Subscriptions tab owns a hidden page config; it never adds a second nav item.
  const pages = state?.settings.pages.filter((page) => page.sidebar && page.id !== SUBSCRIPTIONS_PAGE_ID) ?? [];

  return (
    <ShareProvider>
      <CookieConsent />
      <div className={`app ${collapsed ? 'collapsed' : ''}`}>
        <aside className={`sidebar ${open ? 'open' : ''}`}>
          <div className="brand">
            <div className="brand-logo">
              <Sparkles size={18} />
            </div>
            VibeShare
            <button className="ghost icon sidebar-collapse" title="Hide the panel" aria-label="Hide the panel" onClick={() => (window.matchMedia('(max-width: 820px)').matches ? setOpen(false) : collapse(true))}>
              <ChevronLeft size={16} />
            </button>
          </div>
          <div className="nav-section">Content mediums</div>
          {pages.map((page) => (
            <NavItem key={page.id} to={pagePath(page.id)} icon={<PageIconView icon={page.icon} />} label={page.title} />
          ))}
          <button className="nav-link nav-add" onClick={() => setCreating(true)}>
            <Plus size={19} /> New page
          </button>
          <div className="nav-divider" />
          <div className="nav-section">Content management</div>
          <NavItem to={viewPath('search')} icon={<Compass size={19} />} label="Explore" />
          <NavItem to={viewPath('subscriptions')} icon={<Users size={19} />} label="Subscriptions" count={state?.subscriptions.length} />
          <NavItem to={viewPath('library')} icon={<BookMarked size={19} />} label="Library" />
          <NavItem to={viewPath('history')} icon={<History size={19} />} label="History" />
          <NavItem to={viewPath('publish')} icon={<Upload size={19} />} label="Publish" />
          {devBuild && <NavItem to={viewPath('devdata')} icon={<Server size={19} />} label="Dev data" />}
          <div className="nav-section">Network</div>
          <NavItem to={viewPath('nodes')} icon={<Network size={19} />} label="Nodes" count={state?.nodes.length} />
          <NavItem to={viewPath('wallet')} icon={<Coins size={19} />} label="Credits" />
          <NavItem to={viewPath('earn')} icon={<Sparkles size={19} />} label="Earn" />
          <div className="nav-section">More</div>
          <NavItem to={viewPath('settings')} icon={<SettingsIcon size={19} />} label="Settings" />
          <div className="sidebar-footer">
            {state ? (
              <>
                <div>{state.version}</div>
                <div className="mono" title={state.identity.id}>
                  {state.identity.id.slice(0, 14)}…
                </div>
              </>
            ) : null}
          </div>
        </aside>
        {open && <div className="sidebar-scrim" onClick={() => setOpen(false)} />}
        <div className="main">
          <header className="topbar">
            {collapsed && (
              <button className="ghost icon sidebar-expand" title="Show the panel" aria-label="Show the panel" onClick={() => collapse(false)}>
                <ChevronRight size={16} />
              </button>
            )}
            <button className="ghost icon menu-button" onClick={() => setOpen(!open)} aria-label="Menu">
              <Menu size={20} />
            </button>
            <TopSearch />
            <div className="credit-chips">
              <CreditChip nodes={providers} label="Provider" icon={<Server size={15} />} />
              <CreditChip nodes={algorithms} label="Search" icon={<SearchIcon size={15} />} />
            </div>
          </header>
          {error && !state ? (
            <div className="page">
              <div className="banner danger">
                Cannot reach the VibeShare client daemon: {error}. Open the GUI from the address the client printed when it started.
              </div>
            </div>
          ) : (
            <>
              {state?.locked && (
                <div className="banner warn" style={{ margin: '12px 16px 0' }}>
                  <Lock size={18} />
                  <div>
                    <strong>A hidden profile is locked.</strong>{' '}
                    <span className="small">
                      Its data is encrypted on this device — unlock it in{' '}
                      <Link className="link" to={viewPath('settings', { tab: 'profiles' })}>
                        Settings → Profiles
                      </Link>{' '}
                      with its username and password.
                    </span>
                  </div>
                </div>
              )}
              <Routes>
                <Route path="/" element={<QueryRoute />} />
                <Route path="*" element={<LegacyRedirect />} />
              </Routes>
            </>
          )}
        </div>
        {creating && (
          <PageEditor
            isNew
            page={{ ...presetPage('videos'), filters: { ...presetPage('videos').filters, formats: [] }, id: newPageId(), preset: undefined, title: 'My page', icon: 'star' }}
            onClose={() => setCreating(false)}
          />
        )}
      </div>
      <ToastArea saving={Boolean(state?.settings.toastHistory)} showIcon={state?.settings.toastIcon !== false} />
    </ShareProvider>
  );
}
