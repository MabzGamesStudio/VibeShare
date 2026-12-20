// What to show or play for a content item: native content streams through the client
// backend; discovered content plays from the platform's own media file, or its embed.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FeedItem } from '../../src/shared/clientapi';
import { embedFor, parseContentId, sourceSchemeOf } from '../../src/shared/sources';
import { needsResolving, resolveStream, resolveStreamSource, streamUrl } from './api';
import { embedsAllowed, loadConsent, onConsentChange, platformKeyOf, type ConsentRecord } from './consent';
import { parseNodeThumbnailUrl, startNodeThumbnailLoad, type ThumbnailLoadedState, type ThumbnailLoadOptions } from './thumbnails';

export interface Playable {
  kind: 'video' | 'audio' | 'image' | 'iframe' | 'none';
  src: string;
  /** What to try when this fails (native content no provider has, a dead media link). */
  fallback?: Playable;
  /** Page of the content on its platform. */
  page?: string;
}

export interface PlayOptions {
  autoplay?: boolean;
  muted?: boolean;
  loop?: boolean;
  ipfsGateway?: string;
}

const AUDIO_FORMATS = new Set(['music', 'audio', 'podcast']);

/**
 * When on, no external content is embedded or previewed: only content hosted on the
 * network (its cid) plays and only its metadata shows, with a lovely placeholder in
 * place of the platform's picture or player.
 */
let blockExternal = false;
let contentPreviews = true;
// The consent record at most once per change: item rendering asks per item, and each
// platform's own answer decides whether its embeds, players and previews may load.
let consent: ConsentRecord | null = null;
onConsentChange(() => {
  consent = loadConsent();
});

/** Whether this item's platform may load its third-party content right now. */
function platformAllowed(id: string): boolean {
  return embedsAllowed(consent ?? (consent = loadConsent()), platformKeyOf(id));
}

export function setBlockExternalEmbeds(blocked: boolean): void {
  blockExternal = blocked;
}

/** Applies immediately, including to feed pages loaded before the setting changed. */
export function setContentPreviews(show: boolean): void {
  contentPreviews = show;
}

export function previewsEnabled(): boolean {
  return contentPreviews;
}

/** True when external content is turned off (settings or the cookie choice). */
export function embedsBlocked(): boolean {
  return blockExternal;
}

/** True when this item is external (no cid) and its platform's content is disabled. */
export function placeholderFor(item: Pick<FeedItem, 'id'>): boolean {
  return (blockExternal || !platformAllowed(item.id)) && !parseContentId(item.id)?.native;
}

export function embedPlayable(item: Pick<FeedItem, 'id'>, options: PlayOptions = {}): Playable {
  if (blockExternal || !platformAllowed(item.id)) return { kind: 'none', src: '' };
  const source = parseContentId(item.id)?.sources[0];
  if (!source) return { kind: 'none', src: '' };
  const embed = embedFor(source, { ...options, parentHost: location.hostname });
  if (embed.kind === 'link') return { kind: 'none', src: '', page: embed.page };
  return { kind: embed.kind, src: embed.src, page: embed.page };
}

export function playableFor(item: Pick<FeedItem, 'id' | 'format' | 'media' | 'pageUrl'>, options: PlayOptions = {}): Playable {
  const parsed = parseContentId(item.id);
  const embed = embedPlayable(item, options);
  if (parsed?.native) {
    const kind = item.format === 'image' ? 'image' : AUDIO_FORMATS.has(item.format) ? 'audio' : 'video';
    return { kind, src: streamUrl(parsed.base), fallback: embed.kind !== 'none' ? embed : undefined };
  }
  if (blockExternal || !platformAllowed(item.id)) return { kind: 'none', src: '', page: item.pageUrl };
  if (item.media && /^https?:\/\//.test(item.media.url)) {
    return { kind: item.media.type, src: item.media.url, page: item.pageUrl ?? embed.page, fallback: embed.kind !== 'none' ? embed : undefined };
  }
  // A scheme that serves its own stills (an Internet Archive image) shows as the image
  // itself — the feed renders it right away instead of an embedded player with a play button.
  const source = parsed?.sources[0];
  const still = source && sourceSchemeOf(source.scheme)?.imageFor?.(source.value);
  if (item.format === 'image' && still) {
    return { kind: 'image', src: still, page: item.pageUrl ?? embed.page };
  }
  return { ...embed, page: item.pageUrl ?? embed.page };
}

/**
 * The preview image the algorithm node keeps of the content on its own disk, served
 * through our own node. It is first-party, so it still shows when cookies are off and
 * nothing may be fetched from the platform the content was discovered on.
 */
export function nodePreviewOf(item: Pick<FeedItem, 'format' | 'thumbnail' | 'thumbnailUrl'>): string | undefined {
  if (!contentPreviews) return undefined;
  // An image is its own content (the full picture loads from its platform): only a
  // video's preview stands in from the node's copy.
  if (item.format === 'image') return undefined;
  return item.thumbnail?.startsWith('/v1/thumbnails/') ? item.thumbnailUrl : undefined;
}

/** The best still image of an item: the image itself for images, otherwise its thumbnail. */
export function imageFor(item: Pick<FeedItem, 'id' | 'format' | 'media' | 'thumbnail' | 'thumbnailUrl' | 'gallery'>): string | undefined {
  if (item.gallery?.length) return item.gallery[0].url;
  if (!contentPreviews) return undefined;
  const parsed = parseContentId(item.id);
  // With cookies off, the platform's picture may not load — but the preview the
  // algorithm node keeps of the content is ours, and stands in for a video's preview.
  if (placeholderFor(item)) return nodePreviewOf(item);
  if (item.format === 'image') {
    if (parsed?.native) return streamUrl(parsed.base);
    if (item.media?.type === 'image') return item.media.url;
    // A scheme that serves its own stills is its own picture (see the registry).
    const source = parsed?.sources[0];
    const still = source && sourceSchemeOf(source.scheme)?.imageFor?.(source.value);
    if (still) return still;
  }
  return item.thumbnailUrl;
}

/** Width / height of an item when known (for vertical layouts). */
export function aspectOf(item: Pick<FeedItem, 'media' | 'format'>): number | undefined {
  if (item.media?.width && item.media.height) return item.media.width / item.media.height;
  if (item.format === 'short-video') return 9 / 16;
  return undefined;
}

export type EmbedCommand = 'play' | 'pause' | 'mute' | 'unmute';

/**
 * Sends a command to an embedded player that accepts commands by message (YouTube with
 * its JS API enabled, Vimeo). Returns false for players that cannot be controlled.
 */
export function controlEmbed(frame: HTMLIFrameElement | null, src: string, command: EmbedCommand): boolean {
  const target = frame?.contentWindow;
  if (!target) return false;
  if (/^https:\/\/www\.youtube(-nocookie)?\.com\/embed\/.*enablejsapi=1/.test(src)) {
    const func = { play: 'playVideo', pause: 'pauseVideo', mute: 'mute', unmute: 'unMute' }[command];
    target.postMessage(JSON.stringify({ event: 'command', func, args: [] }), new URL(src).origin);
    return true;
  }
  if (src.startsWith('https://player.vimeo.com/')) {
    const message = command === 'play' || command === 'pause' ? { method: command } : { method: 'setVolume', value: command === 'mute' ? 0 : 1 };
    target.postMessage(JSON.stringify(message), 'https://player.vimeo.com');
    return true;
  }
  return false;
}

/** The URL to give a media element, with enough state to show a placeholder. */
export interface ResolvedSource {
  src: string | undefined;
  loading: boolean;
  failed: boolean;
}

/**
 * Resolves stream URLs the way a media element needs them, reporting whether the
 * work is still in flight and whether it failed so the caller can show a skeleton
 * or a placeholder instead of an empty element.
 */
export function useMediaSource(src: string | undefined): ResolvedSource {
  const needs = Boolean(src && needsResolving(src));
  const [state, setState] = useState<{ src: string | undefined; resolved: string | undefined; failed: boolean }>({ src, resolved: undefined, failed: false });
  useEffect(() => {
    if (!needs || !src) {
      setState({ src, resolved: src ? resolveStreamSource(src) : undefined, failed: false });
      return;
    }
    let cancelled = false;
    setState({ src, resolved: undefined, failed: false });
    resolveStream(src)
      .then((url) => !cancelled && setState({ src, resolved: url, failed: false }))
      .catch(() => !cancelled && setState({ src, resolved: undefined, failed: true }));
    return () => {
      cancelled = true;
    };
  }, [src, needs]);
  if (!src) return { src: undefined, loading: false, failed: false };
  if (!needs) return { src: resolveStreamSource(src), loading: false, failed: false };
  if (state.src !== src) return { src: undefined, loading: true, failed: false };
  return { src: state.resolved, loading: state.resolved === undefined && !state.failed, failed: state.failed };
}

/**
 * The URL to give a media element. Stream URLs work as they are, except in the web
 * client without a service worker, where they become blob URLs (undefined until ready).
 */
export function useMediaSrc(src: string | undefined): string | undefined {
  return useMediaSource(src).src;
}

/**
 * Loads a node thumbnail through the encrypted NodeClient protocol and returns a
 * blob URL for <img>. External, data and blob URLs pass straight through. The object
 * URL belongs to this hook and is revoked when the URL changes or the component
 * unmounts; a late answer after unmount is dropped without ever being displayed.
 */
export function useThumbnailSrc(src: string | undefined, options?: ThumbnailLoadOptions): ResolvedSource {
  const target = useMemo(() => (src ? parseNodeThumbnailUrl(src) : undefined), [src]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [state, setState] = useState<ThumbnailLoadedState>({ src, resolved: undefined, failed: false });
  useEffect(() => {
    if (!src || !target) {
      setState({ src, resolved: src, failed: false });
      return;
    }
    setState({ src, resolved: undefined, failed: false });
    // The helper owns the blob URL and the cancellation rules, so cleanup revokes
    // an URL already shown and drops one that arrives after unmount or a src change.
    return startNodeThumbnailLoad(src, target, optionsRef.current, setState);
  }, [src, target]);
  if (!src) return { src: undefined, loading: false, failed: false };
  if (!target) return { src, loading: false, failed: false };
  if (state.src !== src) return { src: undefined, loading: true, failed: false };
  return { src: state.resolved, loading: state.resolved === undefined && !state.failed, failed: state.failed };
}

/**
 * The full display pipeline for an image: first resolve a content stream (when
 * needed), then load any node thumbnail through encryption. Used by every place
 * that shows an item's still image.
 */
export function useDisplaySrc(src: string | undefined): ResolvedSource {
  const media = useMediaSource(src);
  const image = useThumbnailSrc(media.src);
  return {
    src: image.src,
    loading: (media.loading && !media.failed) || image.loading,
    failed: media.failed || image.failed,
  };
}
