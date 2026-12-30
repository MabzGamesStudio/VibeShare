import { ChevronDown, ChevronUp, Info, MessageCircle, Pause, ThumbsDown, ThumbsUp, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { DEFAULT_SHORT_BUTTONS, SHORT_BUTTON_LABELS, type FeedItem, type PageConfig, type ShortButton } from '../../../../src/shared/clientapi';
import { safeScreenSpaceToSafeViewArea } from '../../safeScreenSpace';
import { useSafeScreenSpace } from '../../useSafeScreenSpace';
import { api, errorMessage } from '../../api';
import { markPreviewed, useTrackingPreviews } from '../../bloom';
import { useApp } from '../../state';
import { watchPath } from '../../util';
import { Comments, useCommentsResize } from '../Comments';
import { ShareButton } from '../Share';
import { Spinner } from '../ui';
import { compact, Fields } from './Fields';
import { MediaView, Poster } from './Player';
import type { Paged } from './usePaged';

/** Votes without asking the node for each short's vote first (no request per swipe). */
export function VoteButton({ item, value }: { item: FeedItem; value: 1 | -1 }) {
  const { toast, refresh } = useApp();
  const [vote, setVote] = useState(0);
  const [likes, setLikes] = useState(item.stats.likes);
  const [dislikes, setDislikes] = useState(item.stats.dislikes);
  const count = value === 1 ? likes || item.stats.platformLikes : dislikes;
  const Icon = value === 1 ? ThumbsUp : ThumbsDown;
  return (
    <button
      type="button"
      className={`rail-button ${vote === value ? 'on' : ''}`}
      aria-pressed={vote === value}
      aria-label={value === 1 ? 'Like' : 'Dislike'}
      onClick={async () => {
        const next = vote === value ? 0 : value;
        try {
          const result = await api<{ likes: number; dislikes: number; credited: number }>('/api/vote', {
            body: { nodeId: item.via, id: item.id, vote: next },
          });
          setVote(next);
          setLikes(result.likes);
          setDislikes(result.dislikes);
          if (result.credited) {
            toast(`+${result.credited} credits on ${item.viaName} for voting`, 'success');
            void refresh();
          }
        } catch (error) {
          toast(errorMessage(error), 'error');
        }
      }}
    >
      <Icon size={22} />
      <span>{count ? compact(count) : value === 1 ? 'Like' : 'Dislike'}</span>
    </button>
  );
}

function Short({
  item,
  page,
  active,
  near,
  muted,
  paused,
  ipfsGateway,
  onToggleMute,
  onTogglePause,
}: {
  item: FeedItem;
  page: PageConfig;
  active: boolean;
  near: boolean;
  muted: boolean;
  paused: boolean;
  ipfsGateway: string;
  onToggleMute: () => void;
  onTogglePause: () => void;
}) {
  const [comments, setComments] = useState(false);
  const shown = new Set<ShortButton>(page.options.shortButtons ?? DEFAULT_SHORT_BUTTONS);
  const mode = page.options.shortsComments === 'shrink' ? 'shrink' : 'cover';
  const share = Math.min(90, Math.max(10, Number(page.options.shortsCommentsSize) || 50));
  const panel = useCommentsResize(() => setComments(false));
  return (
    <div
      className={`short-stage ${comments ? `comments-${mode}` : ''}`}
      style={comments ? ({ '--comments-share': panel.share(share) } as React.CSSProperties) : undefined}
      onClickCapture={(event) => {
        // Clicks in the comments panel and on the rail beside it are their own business.
        if ((event.target as HTMLElement).closest('.short-comments, .short-rail, a')) return;
        // A click on the video while the panel is open closes it and stops there: the
        // short must not also toggle play/pause underneath.
        if (comments) {
          event.stopPropagation();
          setComments(false);
        }
      }}
    >
      <div className="short-main">
        <div className="short-frame">
          {near ? (
            <MediaView
              item={item}
              active={active && page.options.autoplay}
              paused={paused}
              muted={muted}
              loop={page.options.shortsLoop !== false}
              fit="contain"
              ipfsGateway={ipfsGateway}
            />
          ) : (
            <Poster item={item} />
          )}
          {/* Catches swipes and taps over embedded players, which would otherwise swallow them. */}
          <div className="short-shield" onClick={onTogglePause} />
          {active && paused && (
            <div className="short-paused">
              <Pause size={34} />
            </div>
          )}
          {page.fields.length > 0 && (
            <div className="short-info">
              <Fields item={item} fields={page.fields} variant="overlay" />
            </div>
          )}
        </div>
        {comments && (
          <div className="short-comments">
            <div className="comments-handle" role="separator" aria-label="Resize comments" {...panel.handle} />
            <div className="comments-scroll">
              <Comments contentId={item.contentId ?? item.id} />
            </div>
          </div>
        )}
      </div>
      <div className={`short-rail rail-${page.options.shortsButtonSize ?? 'medium'}`}>
        {shown.has('like') && <VoteButton item={item} value={1} />}
        {shown.has('dislike') && <VoteButton item={item} value={-1} />}
        {shown.has('comments') && (
          <button
            type="button"
            className={`rail-button ${comments ? 'on' : ''}`}
            aria-pressed={comments}
            aria-label="Comments"
            onClick={() => setComments((open) => !open)}
          >
            <MessageCircle size={22} />
            <span>Comments</span>
          </button>
        )}
        {shown.has('share') && <ShareButton target={{ id: item.id, title: item.title }} className="rail-button" label="Share" />}
        {shown.has('sound') && (
          <button type="button" className="rail-button" onClick={onToggleMute} aria-label={muted ? 'Unmute' : 'Mute'}>
            {muted ? <VolumeX size={22} /> : <Volume2 size={22} />}
            <span>{muted ? 'Sound' : 'Mute'}</span>
          </button>
        )}
        {shown.has('details') && (
          <Link to={watchPath(item.id)} className="rail-button" aria-label="Details">
            <Info size={22} />
            <span>Details</span>
          </Link>
        )}
      </div>
    </div>
  );
}

/**
 * One short at a time, filling the screen. Swipe (or scroll, or use the arrow keys) up
 * and down; the short in view plays, the others stop. More load as you go.
 */
export function ShortsLayout({ paged, page, ipfsGateway, empty, fullscreen = false }: { paged: Paged; page: PageConfig; ipfsGateway: string; empty: ReactNode; fullscreen?: boolean }) {
  const { items, loading, done, loadMore } = paged;
  const container = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | undefined>();
  const [active, setActive] = useState(0);
  const safe = safeScreenSpaceToSafeViewArea(useSafeScreenSpace());
  // Shorts always start with their sound on; the speaker button mutes them again.
  const [muted, setMuted] = useState(false);
  const [paused, setPaused] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;

  // Fill the window below the top bar — and stop at the page wrapper's bottom padding,
  // so the cover plus that padding end exactly at the window bottom. On a phone the
  // outer page is not allowed to scroll at all; only the inner .shorts list swipes.
  // `fullscreen` matters because the page header and top bar are hidden then: the same
  // fit, run again after entering or leaving, measures the new space exactly.
  useLayoutEffect(() => {
    const fit = () => {
      const element = container.current;
      if (!element) return;
      const top = element.getBoundingClientRect().top + window.scrollY;
      const bottom = Number.parseFloat(getComputedStyle(element.parentElement ?? element).paddingBottom) || 0;
      // A smaller floor on phones keeps even landscape windows from spilling a scrollbar;
      // on a desktop window the old 360px floor is unchanged.
      const floor = window.matchMedia('(max-width: 820px)').matches ? 160 : 360;
      setHeight(Math.max(floor, Math.floor(window.innerHeight - top - bottom)));
    };
    window.scrollTo(0, 0);
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [fullscreen]);

  // Back to the top when the list starts over (another page, other filters).
  useEffect(() => {
    if (items.length === 0) {
      setActive(0);
      container.current?.scrollTo({ top: 0 });
    }
  }, [items.length]);

  useEffect(() => {
    if (items.length && active >= items.length - 3 && !done) loadMore();
  }, [active, items.length, done, loadMore]);

  // Remember what was watched (after a moment, not while swiping past).
  const current = items[active];
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(
      () => void api('/api/history', { body: { id: current.id, title: current.title, contentId: current.contentId, link: current.link } }).catch(() => undefined),
      2500
    );
    return () => clearTimeout(timer);
  }, [current]);

  // The preview is on screen the moment the short shows: the seen-content filters record it.
  const tracking = useTrackingPreviews();
  useEffect(() => {
    if (current) markPreviewed(current, tracking);
  }, [current?.id, tracking]);

  const onScroll = () => {
    const element = container.current;
    if (!element || !element.clientHeight) return;
    const index = Math.round(element.scrollTop / element.clientHeight);
    if (index !== activeRef.current) {
      setActive(index);
      setPaused(false);
    }
  };

  const go = useCallback(
    (delta: number) => {
      const element = container.current;
      if (!element) return;
      const last = Math.max(0, items.length - 1 + (done ? 1 : 0));
      const next = Math.min(last, Math.max(0, activeRef.current + delta));
      element.scrollTo({ top: next * element.clientHeight, behavior: 'smooth' });
    },
    [items.length, done]
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (target?.closest('input, textarea, select, [contenteditable="true"], .modal-backdrop, .safe-view-overlay')) return;
      if (['ArrowDown', 'PageDown', 'j'].includes(event.key)) go(1);
      else if (['ArrowUp', 'PageUp', 'k'].includes(event.key)) go(-1);
      else if (event.key === 'm') setMuted((value) => !value);
      else if (event.key === ' ' && !target?.closest('button, a')) setPaused((value) => !value);
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go]);

  return (
    <div
      className="shorts-wrap"
      style={
        {
          height,
          '--safe-start-w': safe.startWidth,
          '--safe-end-w': safe.endWidth,
          '--safe-start-h': safe.startHeight,
          '--safe-end-h': safe.endHeight,
        } as React.CSSProperties
      }
    >
      <div className="shorts" ref={container} onScroll={onScroll} tabIndex={-1}>
        {items.map((item, index) => {
          const distance = Math.abs(index - active);
          return (
            <section key={item.id} className="short" aria-label={item.title} aria-current={index === active}>
              {distance <= 3 && (
                <Short
                  item={item}
                  page={page}
                  active={index === active}
                  near={distance <= 1}
                  muted={muted}
                  paused={paused}
                  ipfsGateway={ipfsGateway}
                  onToggleMute={() => setMuted((value) => !value)}
                  onTogglePause={() => setPaused((value) => !value)}
                />
              )}
            </section>
          );
        })}
        {items.length === 0 && !paged.loaded && (
          <section className="short short-message">
            <Spinner />
          </section>
        )}
        {items.length === 0 && paged.loaded && !loading && empty && <section className="short short-message">{empty}</section>}
        {loading && items.length > 0 && (
          <section className="short short-message">
            <Spinner />
          </section>
        )}
        {done && items.length > 0 && (
          <section className="short short-message">
            <div>
              <h2>You are all caught up</h2>
              <p className="muted">Your algorithm nodes have no more shorts for this page right now.</p>
              <button style={{ marginTop: 16 }} onClick={() => paged.reload()}>
                Start over
              </button>
            </div>
          </section>
        )}
      </div>
      <div className="shorts-nav">
        <button className="round icon" onClick={() => go(-1)} disabled={active === 0} aria-label="Previous">
          <ChevronUp size={22} />
        </button>
        <button className="round icon" onClick={() => go(1)} disabled={active >= items.length - 1 && (done || !items.length)} aria-label="Next">
          <ChevronDown size={22} />
        </button>
      </div>
    </div>
  );
}
