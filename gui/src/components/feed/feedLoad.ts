import type { FeedItem } from '../../../../src/shared/clientapi';

/** What a listed feed kept for the session contains. */
export type PagedSnapshot = { items: FeedItem[]; cursor?: string; done: boolean; empty: number; finished: boolean };

/**
 * The mix a feed was listed with: the seed picks the order, and the refresh count makes
 * every refresh a new mix even when the seed repeats. Both are part of the feed's
 * identity, so pressing refresh can never be answered from a kept snapshot.
 */
export function mixToken(seed: string, refresh: number): string {
  return `${refresh}:${seed}`;
}

/**
 * A kept feed is reused only when it has items. An empty response is never a mix worth
 * showing again: the nodes may have had nothing ready at that moment, so the next visit
 * asks again instead of repeating "Nothing here yet", and the empty list is not kept.
 */
export function reusableSnapshot(saved: PagedSnapshot | undefined): PagedSnapshot | undefined {
  return saved && saved.items.length > 0 ? saved : undefined;
}

/**
 * The snapshot a visit should restore. A fresh visit never reuses one, so the page asks
 * the nodes again (the Subscriptions tab uses this to trigger/collect the refresh job).
 */
export function snapshotForVisit(saved: PagedSnapshot | undefined, fresh: boolean): PagedSnapshot | undefined {
  return fresh ? undefined : reusableSnapshot(saved);
}

/**
 * Whether "Nothing here yet" describes a finished request rather than a load still under
 * way: before the first response (or after a refresh), the reader must not be told the
 * page is empty.
 */
export function emptyStateVisible(load: { loaded: boolean; loading: boolean; items: number; failure: string | null }): boolean {
  return load.loaded && !load.loading && load.items === 0 && !load.failure;
}
