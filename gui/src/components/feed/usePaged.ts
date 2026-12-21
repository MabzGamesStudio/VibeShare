import { useCallback, useEffect, useRef, useState } from 'react';
import type { FeedItem, FeedResponse } from '../../../../src/shared/clientapi';
import { errorMessage } from '../../api';
import { snapshotForVisit, type PagedSnapshot } from './feedLoad';

export interface Paged {
  items: FeedItem[];
  errors: FeedResponse['errors'];
  loading: boolean;
  done: boolean;
  failure: string | null;
  /**
   * Whether the current key has finished its first request (or was restored from a kept
   * feed). Until then the list is still unknown: an empty page is not "nothing here yet".
   */
  loaded: boolean;
  loadMore: () => void;
  reload: () => void;
}

export interface PagedOptions {
  /**
   * Keep this listing in the session snapshot cache (default true), so coming back shows
   * it at once. Pass false for a page that must ask the nodes again on every visit
   * (Subscriptions: the request also triggers and collects the creator refresh job).
   */
  cache?: boolean;
}

/**
 * Items of a page, fetched a page at a time. `key` identifies what is being listed:
 * when it changes, everything starts over. Every page after the first waits `pauseMs`
 * first: friction, so racing through a list does not spend credits on unseen content.
 */
export function usePaged(load: (cursor?: string) => Promise<FeedResponse>, key: string, pauseMs = 0, options: PagedOptions = {}): Paged {
  const cache = options.cache !== false;
  const [items, setItems] = useState<FeedItem[]>([]);
  const itemsRef = useRef<FeedItem[]>([]);
  const [errors, setErrors] = useState<FeedResponse['errors']>([]);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The key whose first request has settled; compared with `key` so a new key can never
  // inherit "loaded" from the list it replaces.
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const cursor = useRef<string | undefined>(undefined);
  const generation = useRef(0);
  const busy = useRef(false);
  const finished = useRef(false);
  // Pages in a row that brought nothing new: nodes that keep returning a cursor with
  // nothing behind it must not make the page ask forever.
  const empty = useRef(0);
  const loader = useRef(load);
  loader.current = load;
  const pause = useRef(pauseMs);
  pause.current = pauseMs;
  const keyRef = useRef(key);
  keyRef.current = key;
  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  const save = useCallback((at: string) => {
    if (!cacheRef.current || at !== keyRef.current) return;
    snapshots.set(at, {
      items: itemsRef.current,
      cursor: cursor.current,
      done: finished.current,
      empty: empty.current,
      finished: finished.current,
    });
  }, []);

  const fetchPage = useCallback(async (first: boolean) => {
    if (busy.current && !first) return;
    // The key at the start of the request: a response that arrives after the reader has
    // moved to another page or mix must not be applied to it or kept for it.
    const at = keyRef.current;
    const mine = first ? ++generation.current : generation.current;
    busy.current = true;
    setLoading(true);
    try {
      const page = await loader.current(first ? undefined : cursor.current);
      if (mine !== generation.current || at !== keyRef.current) return;
      cursor.current = page.cursor;
      setErrors(page.errors);
      setFailure(null);
      const known = new Set((first ? [] : itemsRef.current).map((item) => item.id.split('~')[0]));
      const fresh: FeedItem[] = [];
      for (const item of page.items) {
        const base = item.id.split('~')[0];
        if (!known.has(base)) {
          known.add(base);
          fresh.push(item);
        }
      }
      empty.current = fresh.length ? 0 : empty.current + 1;
      finished.current = !page.cursor || empty.current >= 3;
      setDone(finished.current);
      itemsRef.current = first ? fresh : [...itemsRef.current, ...fresh];
      setItems(itemsRef.current);
      save(at);
      setLoadedKey(at);
    } catch (error) {
      if (mine === generation.current && at === keyRef.current) {
        setFailure(errorMessage(error));
        finished.current = true;
        setDone(true);
        // A failed first request is a result the reader should see (the error banner),
        // not a load that never ends; an empty failure is never kept as a snapshot.
        setLoadedKey(at);
      }
    } finally {
      if (mine === generation.current && at === keyRef.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    // This effect owns the switch to a new key. Bumping the generation first retires every
    // response still in flight for the previous list, and clearing busy lets the new list
    // load more even if the old request never settles.
    generation.current += 1;
    busy.current = false;
    // A feed already seen this session is kept: coming back to it shows the same items
    // at once (and the scroll position with them) instead of refetching from the start.
    // An empty response is not kept: it may have been a moment when the nodes had nothing
    // ready, so the next visit (or refresh) asks again rather than repeating the message.
    const saved = snapshotForVisit(snapshots.get(key), !cache);
    if (!saved) snapshots.delete(key);
    itemsRef.current = saved ? [...saved.items] : [];
    setItems(itemsRef.current);
    cursor.current = saved?.cursor;
    empty.current = saved?.empty ?? 0;
    finished.current = saved?.finished ?? false;
    setDone(saved?.done ?? false);
    setErrors([]);
    setFailure(null);
    if (saved) {
      setLoading(false);
      setLoadedKey(key);
      return;
    }
    setLoadedKey(null);
    void fetchPage(true);
  }, [key, fetchPage, cache]);

  const loadMore = useCallback(() => {
    if (finished.current || busy.current) return;
    if (pause.current <= 0) return void fetchPage(false);
    busy.current = true;
    setLoading(true);
    const mine = generation.current;
    setTimeout(() => {
      if (mine !== generation.current) return;
      busy.current = false;
      void fetchPage(false);
    }, pause.current);
  }, [fetchPage]);

  /** Throw the kept list away and request it again from the first page. */
  const reload = useCallback(() => {
    const at = keyRef.current;
    snapshots.delete(at);
    generation.current += 1;
    busy.current = false;
    itemsRef.current = [];
    setItems([]);
    cursor.current = undefined;
    empty.current = 0;
    finished.current = false;
    setDone(false);
    setErrors([]);
    setFailure(null);
    setLoadedKey(null);
    void fetchPage(true);
  }, [fetchPage]);

  return { items, errors, loading, done, failure, loaded: loadedKey === key, loadMore, reload };
}

/**
 * Calls `onVisible` whenever the returned element scrolls into (or near) view: endless
 * scrolling. Change `version` after each load so a sentinel that is still in view (a
 * short page) asks for more.
 */
export function useSentinel(onVisible: () => void, enabled: boolean, version: unknown) {
  const ref = useRef<HTMLDivElement | null>(null);
  const callback = useRef(onVisible);
  callback.current = onVisible;
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) return;
    // Only once the end is (nearly) on screen: nothing is fetched ahead of the reader.
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && callback.current(), {
      rootMargin: '100px 0px',
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, version]);
  return ref;
}

/** Whether an element is (mostly) on screen. */
export function useInView<T extends Element>(threshold = 0.6): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1].isIntersecting), { threshold });
    observer.observe(element);
    return () => observer.disconnect();
  }, [threshold]);
  return [ref, visible];
}

/** One listed feed kept for the session: going back to it shows the same content at once. */
const snapshots = new Map<string, PagedSnapshot>();
const feedScroll = new Map<string, number>();

/**
 * Keeps the scroll position of a feed across visits: leaving stores where the reader
 * was, and coming back (with the items already in memory) returns there at once, so
 * opening something and going back never loses the place in the feed.
 */
export function useFeedScroll(key: string, ready: boolean): void {
  useEffect(() => {
    const at = key;
    return () => {
      feedScroll.set(at, window.scrollY);
    };
  }, [key]);
  useEffect(() => {
    if (!ready) return;
    const saved = feedScroll.get(key);
    if (saved === undefined) return;
    feedScroll.delete(key);
    window.scrollTo({ top: saved, behavior: 'auto' });
  }, [key, ready]);
}
