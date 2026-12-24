import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ClientState, NodeEntry, Settings } from '../../src/shared/clientapi';
import { useLocation } from 'react-router-dom';
import { api, errorMessage, onNodesChanged, setTraceSettings } from './api';
import { setBlockExternalEmbeds, setContentPreviews } from './media';
import { postToast, setToastSaving } from './components/toasts';
import { embedsAllowed, loadConsent, onConsentChange } from './consent';

interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error' | 'success';
}

/** How often the GUI asks the daemon to check due URL-tracker records while enabled. */
const URL_TRACKER_CHECK_MS = 5 * 60 * 1000;

interface AppContext {
  state: ClientState | null;
  error: string | null;
  refresh: () => Promise<void>;
  /** Saves settings; false (after showing why) when the client refused them. */
  updateSettings: (patch: Partial<Settings>) => Promise<boolean>;
  toast: (message: string, kind?: Toast['kind']) => void;
  providers: NodeEntry[];
  algorithms: NodeEntry[];
}

const Context = createContext<AppContext | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ClientState | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** When `/api/state` was last read — automatic re-reads are spaced at least this far. */
  const lastRefresh = useRef(0);
  /** One URL-tracker check at a time, whether started by the timer or a settings change. */
  const urlTrackerCheckInFlight = useRef(false);

  const refresh = useCallback(async () => {
    lastRefresh.current = Date.now();
    try {
      setState(await api<ClientState>('/api/state'));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  // Every message pops up at the bottom right and stays in the Messages history (the
  // bell button) — the same system as the content and search nodes' consoles. The client
  // keeps a copy of them only while the user has that on in Settings → History.
  const toast = useCallback((message: string, kind: Toast['kind'] = 'info') => {
    postToast(message, kind);
  }, []);
  useEffect(() => setToastSaving(Boolean(state?.settings.toastHistory)), [state?.settings.toastHistory]);

  const updateSettings = useCallback(
    async (patch: Partial<Settings>) => {
      try {
        const settings = await api<Settings>('/api/settings', { method: 'PATCH', body: patch });
        setState((current) => (current ? { ...current, settings } : current));
        return true;
      } catch (e) {
        toast(errorMessage(e), 'error');
        return false;
      }
    },
    [toast]
  );

  // The state is read once when the app opens. After that the GUI re-reads it (always from
  // the client, never from the nodes) only as often as `stateRefreshSeconds` allows — 0,
  // the default, means not at all: credits and node status stay live over the events
  // stream and the app re-reads after its own changes anyway. Only settings, pages or
  // nodes changed elsewhere (another window, the daemon) need the automatic read.
  const location = useLocation();
  const settingsRef = useRef(state?.settings);
  settingsRef.current = state?.settings;
  const maybeRefresh = useCallback(() => {
    const every = (settingsRef.current?.stateRefreshSeconds ?? 0) * 1000;
    if (every <= 0 || Date.now() - lastRefresh.current < every) return;
    void refresh();
  }, [refresh]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    maybeRefresh();
  }, [maybeRefresh, location.pathname, location.search]);
  // Credits and node status arrive live from the client as answers from nodes change them.
  useEffect(() => onNodesChanged((nodes) => setState((current) => (current ? { ...current, nodes } : current))), []);
  useEffect(() => {
    const onFocus = () => maybeRefresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [maybeRefresh]);

  // Ethereum URL tracker: while the client setting is on, ask the daemon to check due
  // records once after state loads and then every few minutes. The daemon has its own
  // timer; this also covers the static web client and a long-lived GUI. Checks use
  // force:false, skip while one is in flight, and always refresh state after success so
  // updated node URLs and cache entries appear. The effect only depends on the enabled
  // boolean (not the whole state), so that refresh cannot retrigger it in a loop.
  const urlTrackerEnabled = state?.settings.urlTracker?.enabled === true;
  useEffect(() => {
    if (!urlTrackerEnabled) return;
    let cancelled = false;
    let timer: number | undefined;
    const check = async () => {
      if (cancelled || urlTrackerCheckInFlight.current) return;
      urlTrackerCheckInFlight.current = true;
      try {
        await api<unknown>('/api/url-tracker/check', { method: 'POST', body: { force: false } });
        if (!cancelled) await refresh();
      } catch {
        // A background check must not disturb the page. The cache's last error and the
        // next interval (or the daemon's own timer) will surface the problem.
      } finally {
        urlTrackerCheckInFlight.current = false;
      }
    };
    void check();
    timer = window.setInterval(() => void check(), URL_TRACKER_CHECK_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [urlTrackerEnabled, refresh]);

  useEffect(() => {
    const theme = state?.settings.theme ?? 'system';
    document.documentElement.dataset.theme = theme === 'system' ? '' : theme;
  }, [state?.settings.theme]);

  // External embeds are off until the person allows third-party cookies: both the
  // consent choice and the setting have to say yes before anything from another
  // platform loads, and a consent change applies at once.
  useEffect(() => {
    const apply = () => setBlockExternalEmbeds(Boolean(state?.settings.blockExternalEmbeds) || !embedsAllowed(loadConsent()));
    apply();
    return onConsentChange(apply);
  }, [state?.settings.blockExternalEmbeds]);

  useEffect(() => {
    setContentPreviews(state?.settings.showContentPreviews !== false);
  }, [state?.settings.showContentPreviews]);

  // Trace logs (Settings → Logging): the GUI records its user actions into the daemon's
  // trace log only while the user has that on, with the detailed level picked.
  useEffect(() => setTraceSettings(state?.settings.tracing ?? null), [state?.settings.tracing]);

  const value = useMemo<AppContext>(
    () => ({
      state,
      error,
      refresh,
      updateSettings,
      toast,
      providers: state?.nodes.filter((node) => node.type === 'provider') ?? [],
      algorithms: state?.nodes.filter((node) => node.type === 'algorithm') ?? [],
    }),
    [state, error, refresh, updateSettings, toast]
  );

  return (
    <Context.Provider value={value}>
      {children}
    </Context.Provider>
  );
}

export function useApp(): AppContext {
  const context = useContext(Context);
  if (!context) throw new Error('useApp outside AppProvider');
  return context;
}
