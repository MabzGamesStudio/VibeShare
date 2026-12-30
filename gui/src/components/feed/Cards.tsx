import { useEffect, useMemo, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { FeedItem, PageConfig } from '../../../../src/shared/clientapi';
import { usePreviewSeen } from '../../bloom';
import { aspectOf, imageFor, previewsEnabled } from '../../media';
import { useApp } from '../../state';
import { formatDuration, watchPath } from '../../util';
import {
  WATCH_POSITION_EVENT,
  WATCH_PROGRESS_VIDEO_FORMATS as VIDEO_FORMATS,
  loadWatchPositions,
  previewWatchProgressOf,
  watchPositionsKey,
  type SavedWatchPositionMap,
  type WatchPositionSettings,
} from '../../watchPosition';
import { ShareButton } from '../Share';
import { PostDownload } from '../Download';
import { SaveCidButton } from '../SaveCid';
import { WatchedBadge } from '../ui';
import { Fields } from './Fields';
import { ImageLightbox } from './ImageFeed';
import { MediaView, Poster } from './Player';

/** A preview image that never costs credits: thumbnails, or a platform's own image. */
function previewOf(item: FeedItem): string | undefined {
  if (!previewsEnabled()) return undefined;
  if (item.thumbnailUrl) return item.thumbnailUrl;
  if (item.media?.type === 'image') return item.media.url;
  return undefined;
}

/**
 * Saved positions for the active profile. Re-reads when the profile, the saving setting,
 * the lifetime or the stored map changes: players dispatch WATCH_POSITION_EVENT in this
 * tab, while the storage event covers another tab changing this profile's map.
 */
function useWatchPreview(): { positions: SavedWatchPositionMap; settings: WatchPositionSettings | undefined } {
  const { state } = useApp();
  const settings = state?.settings;
  const profileId = state?.activeProfile ?? '';
  const enabled = settings?.saveVideoPositions !== false;
  const lifetime = settings?.videoPositionLifetimeHours;
  const contextKey = `${profileId}|${enabled ? 'on' : 'off'}|${lifetime ?? ''}`;
  const [loaded, setLoaded] = useState<{ key: string; positions: SavedWatchPositionMap }>({ key: '', positions: {} });
  useEffect(() => {
    if (!settings || !enabled) {
      setLoaded({ key: contextKey, positions: {} });
      return;
    }
    const refresh = () => setLoaded({ key: contextKey, positions: loadWatchPositions(profileId, settings) });
    refresh();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === watchPositionsKey(profileId)) refresh();
    };
    window.addEventListener(WATCH_POSITION_EVENT, refresh);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(WATCH_POSITION_EVENT, refresh);
      window.removeEventListener('storage', onStorage);
    };
  }, [contextKey, enabled, profileId, settings]);
  // Never show a previous profile's/setting's progress for even one frame.
  return { positions: enabled && loaded.key === contextKey ? loaded.positions : {}, settings };
}

/**
 * The bottom-of-preview progress bar for a saved playback position. Rendered only for
 * video previews and only when saving is on and the saved position and duration are
 * known; the card's duration label stays in the overlay above it.
 */
function ThumbProgress({ item }: { item: FeedItem }) {
  const { positions, settings } = useWatchPreview();
  const progress = previewWatchProgressOf(item, positions[item.id], settings);
  if (!progress) return null;
  const percent = Math.round(progress.percent);
  const label = `Saved at ${formatDuration(progress.position)} of ${formatDuration(progress.duration)} (${percent}%)`;
  return (
    <div
      className="thumb-progress"
      role="progressbar"
      aria-label={`Saved playback position for ${item.title}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={label}
      title={label}
    >
      <div style={{ width: `${progress.percent}%` }} />
    </div>
  );
}

/**
 * The picture of an item. In inline mode clicking a video starts playing it in place
 * instead of opening its content page. When the preview comes on screen, the client
 * records the content as seen by the bloom filters that keep track of that.
 */
export function ItemThumb({ item, share = true, inline = false }: { item: FeedItem; share?: boolean; inline?: boolean }) {
  const video = inline && VIDEO_FORMATS.has(item.format);
  const [playing, setPlaying] = useState(false);
  const [full, setFull] = useState(false);
  const seen = usePreviewSeen(item);
  const still = !video && item.format === 'image';
  if (video) {
    return (
      <div className="thumb" ref={seen}>
        <button type="button" className="thumb-link" aria-label={playing ? `Pause ${item.title}` : `Play ${item.title}`} onClick={() => setPlaying((on) => !on)}>
          {playing ? (
            <MediaView item={item} active paused={false} muted controls loop={false} />
          ) : (
            <>
              <Poster item={item} src={previewOf(item)} />
              <span className="thumb-overlay">
                <span className="play-badge">
                  <Play size={22} fill="currentColor" />
                </span>
                {item.durationSeconds ? <span className="thumb-label">{formatDuration(item.durationSeconds)}</span> : null}
              </span>
            </>
          )}
          <ThumbProgress item={item} />
        </button>
        {share && (
          <span className="thumb-actions">
            <SaveCidButton id={item.id} title={item.title} className="overlay-button" compact />
            <PostDownload item={item} />
            <ShareButton target={{ id: item.id, title: item.title }} className="overlay-button" />
          </span>
        )}
      </div>
    );
  }
  if (still) {
    // The full-resolution picture from the start (no low-res step), no play badge over
    // it, and a click opens it fullscreen in place.
    return (
      <div className="thumb thumb-image" ref={seen}>
        <button type="button" className="thumb-link" aria-label={item.title} onClick={() => setFull(true)}>
          <Poster item={item} src={imageFor(item)} fit="contain" />
          {item.seen ? (
            <span className="thumb-overlay">
              <WatchedBadge className="thumb-label" />
            </span>
          ) : null}
        </button>
        {share && (
          <span className="thumb-actions">
            <SaveCidButton id={item.id} title={item.title} className="overlay-button" compact />
            <PostDownload item={item} />
            <ShareButton target={{ id: item.id, title: item.title }} className="overlay-button" />
          </span>
        )}
        {full && <ImageLightbox item={item} onClose={() => setFull(false)} />}
      </div>
    );
  }
  return (
    <div className="thumb" ref={seen}>
      {/* Just the picture and its length: format and age rating are metadata fields a page can show. */}
      <Link to={watchPath(item.id)} className="thumb-link" aria-label={item.title}>
        <Poster item={item} src={previewOf(item)} />
        {item.durationSeconds ? (
          <span className="thumb-overlay">
            <span className="thumb-label">{formatDuration(item.durationSeconds)}</span>
          </span>
        ) : null}
        {VIDEO_FORMATS.has(item.format) ? <ThumbProgress item={item} /> : null}
      </Link>
      {share && (
        <span className="thumb-actions">
          <SaveCidButton id={item.id} title={item.title} className="overlay-button" compact />
          <PostDownload item={item} />
          <ShareButton target={{ id: item.id, title: item.title }} className="overlay-button" />
        </span>
      )}
    </div>
  );
}

// Big previews: fewer items per screen, and fewer fetched at once.
const MIN_WIDTH = { small: 240, medium: 340, large: 440 };

function GridCard({ item, page, inline }: { item: FeedItem; page: PageConfig; inline: boolean }) {
  const seen = usePreviewSeen(item);
  return (
    <div className={`content-card ${page.thumbnail ? '' : 'text-only'}`} ref={seen}>
      {page.thumbnail && <ItemThumb item={item} inline={inline} />}
      <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', gap: 4 }}>
        <Fields item={item} fields={page.fields} variant="card" />
        {!page.thumbnail && <ShareButton target={{ id: item.id, title: item.title }} />}
      </div>
    </div>
  );
}

export function GridLayout({ items, page, inline = false }: { items: FeedItem[]; page: PageConfig; inline?: boolean }) {
  const { columns, size } = page.options;
  // The preferred width is a floor for "auto-fill", but never wider than the grid itself:
  // a "large" card on a phone takes the whole row instead of pushing the page sideways.
  const style = {
    gridTemplateColumns: columns ? `repeat(${columns}, minmax(0, 1fr))` : `repeat(auto-fill, minmax(min(100%, ${MIN_WIDTH[size]}px), 1fr))`,
  };
  return (
    <div className="grid" style={style}>
      {items.map((item) => (
        <GridCard key={item.id} item={item} page={page} inline={inline} />
      ))}
    </div>
  );
}

function ListRow({ item, page, inline }: { item: FeedItem; page: PageConfig; inline: boolean }) {
  const seen = usePreviewSeen(item);
  return (
    <div className="list-row" ref={seen}>
      {page.thumbnail && <ItemThumb item={item} share={false} inline={inline} />}
      <Fields item={item} fields={page.fields} variant="compact" />
      <ShareButton target={{ id: item.id, title: item.title }} />
    </div>
  );
}

export function ListLayout({ items, page, inline = false }: { items: FeedItem[]; page: PageConfig; inline?: boolean }) {
  return (
    <div className={`list list-${page.options.size}`}>
      {items.map((item) => (
        <ListRow key={item.id} item={item} page={page} inline={inline} />
      ))}
    </div>
  );
}

const MASONRY_WIDTH = { small: 220, medium: 300, large: 440 };
const GAP = 14;

/** The media of a masonry tile: in inline mode a video plays in place. */
function TileMedia({ item, inline, src }: { item: FeedItem; inline: boolean; src?: string }) {
  const video = inline && VIDEO_FORMATS.has(item.format);
  const [playing, setPlaying] = useState(false);
  if (video) {
    return (
      <button type="button" className="thumb-link" onClick={() => setPlaying((on) => !on)} aria-label={playing ? `Pause ${item.title}` : `Play ${item.title}`}>
        {playing ? <MediaView item={item} active paused={false} muted controls loop={false} /> : <Poster item={item} src={src} />}
        <ThumbProgress item={item} />
      </button>
    );
  }
  return (
    <Link to={watchPath(item.id)} aria-label={item.title}>
      <Poster item={item} src={src} />
      {VIDEO_FORMATS.has(item.format) ? <ThumbProgress item={item} /> : null}
    </Link>
  );
}

function MasonryTile({ item, page, inline }: { item: FeedItem; page: PageConfig; inline: boolean }) {
  const seen = usePreviewSeen(item);
  const aspect = aspectOf(item);
  const src = imageFor(item) ?? previewOf(item);
  return (
    <div className="masonry-tile" ref={seen}>
      <div className="masonry-media" style={aspect ? { aspectRatio: String(aspect) } : undefined}>
        <TileMedia item={item} inline={inline} src={src} />
        {(item.durationSeconds || item.seen) && (
          <span className="thumb-overlay">
            {item.durationSeconds ? <span className="thumb-label">{formatDuration(item.durationSeconds)}</span> : null}
            {item.seen ? <WatchedBadge className="thumb-label" /> : null}
          </span>
        )}
        <span className="thumb-actions">
          <SaveCidButton id={item.id} title={item.title} className="overlay-button" compact />
          <PostDownload item={item} />
          <ShareButton target={{ id: item.id, title: item.title }} className="overlay-button" />
        </span>
      </div>
      {page.fields.length > 0 && <Fields item={item} fields={page.fields} variant="compact" />}
    </div>
  );
}

/** Columns of different heights; new items go to the shortest column, so nothing moves. */
export function MasonryLayout({ items, page, inline = false }: { items: FeedItem[]; page: PageConfig; inline?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);
  const count = page.options.columns || Math.max(1, Math.floor((width + GAP) / (MASONRY_WIDTH[page.options.size] + GAP)));
  const columns = useMemo(() => {
    const lists: FeedItem[][] = Array.from({ length: count }, () => []);
    const heights = new Array<number>(count).fill(0);
    for (const item of items) {
      const shortest = heights.indexOf(Math.min(...heights));
      lists[shortest].push(item);
      const aspect = aspectOf(item) ?? (item.format === 'image' ? 1 : 16 / 9);
      heights[shortest] += 1 / aspect + 0.3;
    }
    return lists;
  }, [items, count]);
  return (
    <div className="masonry" ref={ref}>
      {width > 0 &&
        columns.map((column, i) => (
          <div key={i} className="masonry-column">
            {column.map((item) => (
              <MasonryTile key={item.id} item={item} page={page} inline={inline} />
            ))}
          </div>
        ))}
    </div>
  );
}
