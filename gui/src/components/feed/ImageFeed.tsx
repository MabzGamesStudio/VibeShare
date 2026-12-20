// The image feed: full-resolution pictures, a skeleton until each is in, every frame one
// height (the picture keeps its own ratio inside it and is never cut — corners included),
// and a click opens it fullscreen right there, so the feed keeps its place behind it.
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FeedItem } from '../../../../src/shared/clientapi';
import { parseContentId } from '../../../../src/shared/sources';
import { ImageListView, UnverifiedImage, useVerified } from '../ImageList';
import { imageFor, useDisplaySrc } from '../../media';

/** One image filling the screen: click outside or press Escape to come back. */
export function ImageLightbox({ item, src, onClose }: { item: FeedItem; src?: string; onClose: () => void }) {
  const media = useDisplaySrc(src ?? imageFor(item));
  const image = media.src;
  const [observed, setObserved] = useState<{ src: string; state: 'loaded' | 'failed' } | null>(null);
  const loadState = image && observed?.src === image ? observed.state : 'loading';
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    // Hiding the scrollbar keeps the page exactly where it was while the image is open.
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);
  return (
    <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={item.title} onClick={onClose}>
      {(media.loading || (image && loadState === 'loading')) && <span className="image-skeleton" />}
      {image && loadState !== 'failed' && (
        <img
          className="image-lightbox-img"
          src={image}
          alt={item.title}
          onLoad={() => setObserved({ src: image, state: 'loaded' })}
          onError={() => setObserved({ src: image, state: 'failed' })}
        />
      )}
      {(!image && !media.loading) || loadState === 'failed' ? (
        <span className="small" style={{ position: 'relative', zIndex: 1, color: 'rgba(255,255,255,0.75)' }}>
          {item.title} could not be loaded
        </span>
      ) : null}
    </div>
  );
}

/** One picture filling its frame; a click opens it fullscreen. */
function ImageFrame({ src, alt, onOpen }: { src?: string; alt: string; onOpen: (src: string) => void }) {
  const media = useDisplaySrc(src);
  const image = media.src;
  const [observed, setObserved] = useState<{ src: string; state: 'loaded' | 'failed' } | null>(null);
  const loadState = image && observed?.src === image ? observed.state : 'loading';
  const loaded = loadState === 'loaded';
  const failed = media.failed || loadState === 'failed';
  return (
    // The lightbox gets the original URL and resolves its own object URL; this frame's
    // copy is revoked when the frame unmounts, so it must not escape upward.
    <button type="button" className="image-frame" onClick={() => image && !failed && src && onOpen(src)} aria-label={`View ${alt} fullscreen`}>
      {(media.loading || (image && loadState === 'loading')) && <span className="image-skeleton" />}
      {image && loadState !== 'failed' ? (
        <img
          className="image-full"
          src={image}
          alt={alt}
          loading="lazy"
          style={{ opacity: loaded ? 1 : 0 }}
          onLoad={() => setObserved({ src: image, state: 'loaded' })}
          onError={() => setObserved({ src: image, state: 'failed' })}
        />
      ) : null}
      {failed || (!image && !media.loading) ? <span className="image-full image-missing small faint">{alt}</span> : null}
    </button>
  );
}

/**
 * One feed image: a plain picture, or an image list — one container the viewer pages
 * through with arrows beside the picture. Nothing loads before the algorithm nodes
 * vouch for the content. Clicking a picture opens it on screen fullscreen.
 */
export function FeedImage({ item, onOpen }: { item: FeedItem; onOpen: (src: string) => void }) {
  // A list of images is one packaged content: the viewer scrolls through its pictures.
  if (item.format === 'image-list') return <ImageListView id={item.contentId ?? item.id} title={item.title} />;
  return <VerifiedFeedImage item={item} onOpen={onOpen} />;
}

function VerifiedFeedImage({ item, onOpen }: { item: FeedItem; onOpen: (src: string) => void }) {
  // The gate stands in front of the bytes: an image no algorithm node has listed never
  // loads here, even when its bytes are fetchable.
  const verified = useVerified(parseContentId(item.id)?.base ?? item.id);
  const gallery = item.gallery?.map((media) => media.url).filter(Boolean) ?? [];
  const single = imageFor(item);
  const list = gallery.length ? gallery : single ? [single] : [];
  const [index, setIndex] = useState(0);
  if (verified === false) return <UnverifiedImage />;
  return (
    <div className="image-frame-wrap">
      {verified === null ? (
        <div className="image-frame">
          <span className="image-skeleton" />
        </div>
      ) : (
        <ImageFrame src={list[Math.min(index, Math.max(0, list.length - 1))]} alt={item.title} onOpen={onOpen} />
      )}
      {list.length > 1 && (
        <div className="image-arrows">
          <button type="button" className="round icon" aria-label="Previous image" onClick={() => setIndex((at) => (at - 1 + list.length) % list.length)}>
            <ChevronLeft size={18} />
          </button>
          <span className="tiny">{`${index + 1} / ${list.length}`}</span>
          <button type="button" className="round icon" aria-label="Next image" onClick={() => setIndex((at) => (at + 1) % list.length)}>
            <ChevronRight size={18} />
          </button>
        </div>
      )}
    </div>
  );
}