// One place for turning a content item into the URL an uploader should hand to a provider,
// and for deciding whether the content already has a VibeShare-native content id.
import { isNativeId } from './sources.js';
import type { ContentItem } from './protocol.js';

type UrlSource = Pick<ContentItem, 'pageUrl' | 'link' | 'media' | 'id' | 'contentId'>;

const httpUrl = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The page URL is preferred (the transformers users write usually map a content page to
 * its downloadable file). A direct media URL is the fallback for platforms that have no
 * page, and a normal http(s) link is the last resort.
 */
export function contentDownloadUrl(item: UrlSource): string | undefined {
  return httpUrl(item.pageUrl) ?? httpUrl(item.media?.url) ?? httpUrl(item.link);
}

/** True when the content is already published on VibeShare (has a `vs1…` id/content id). */
export function hasNativeContentId(item: Pick<ContentItem, 'id' | 'contentId'>): boolean {
  if (item.contentId) return true;
  return isNativeId(String(item.id ?? '').split('~')[0] ?? '');
}
