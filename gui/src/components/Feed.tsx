import { AlertTriangle, Compass } from 'lucide-react';
import type { ReactNode } from 'react';
import type { FeedResponse, PageConfig } from '../../../src/shared/clientapi';
import { presetPage } from '../../../src/shared/clientdefaults';
import { useApp } from '../state';
import { GridLayout } from './feed/Cards';
import { emptyStateVisible } from './feed/feedLoad';
import { usePaged, useSentinel } from './feed/usePaged';
import { Empty, Spinner } from './ui';

/** How cards look outside configurable pages (search, subscriptions, creators). */
export const CARD_PAGE: PageConfig = {
  ...presetPage('videos'),
  id: 'cards',
  preset: undefined,
  filters: { ...presetPage('videos').filters, formats: [] },
  fields: ['title', 'creator', 'published'],
};

/**
 * A grid of content from algorithm nodes that loads more as you scroll, with per-node
 * errors. `fresh` asks the nodes again on every mount instead of showing this session's
 * kept copy (the Subscriptions tab uses it so each visit triggers and sees the refresh).
 */
export function Feed({
  load,
  deps,
  empty,
  fresh = false,
}: {
  load: (cursor?: string) => Promise<FeedResponse>;
  deps: unknown[];
  empty?: ReactNode;
  fresh?: boolean;
}) {
  const { state } = useApp();
  const paged = usePaged(load, JSON.stringify(deps), state?.settings.loadPauseMs ?? 1500, { cache: !fresh });
  const sentinel = useSentinel(paged.loadMore, !paged.done, paged.items.length);
  return (
    <>
      {paged.errors.length > 0 && (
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
      )}
      {paged.failure && !paged.items.length ? (
        <div className="banner danger">{paged.failure}</div>
      ) : emptyStateVisible({ loaded: paged.loaded, loading: paged.loading, items: paged.items.length, failure: paged.failure }) ? (
        (empty ?? (
          <Empty icon={<Compass size={42} />} title="Nothing here yet">
            <p>Your algorithm nodes returned no content for these filters.</p>
          </Empty>
        ))
      ) : paged.items.length > 0 ? (
        <GridLayout items={paged.items} page={CARD_PAGE} />
      ) : null}
      <div ref={sentinel} className="sentinel">
        {paged.loading && (
          <span className="row faint small">
            <Spinner /> {paged.loaded ? 'Loading more…' : 'Loading…'}
          </span>
        )}
      </div>
    </>
  );
}
