// Picking the URL an uploader hands to a provider, and telling whether content is
// already published on VibeShare. Both helpers are browser-safe and shared by the
// Subscriptions auto-uploader and the client.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { contentDownloadUrl, hasNativeContentId } from '../../src/shared/contentUrls.js';

const NATIVE = `vs1${'a'.repeat(52)}`;

describe('content download URLs', () => {
  it('prefers the page URL, then the direct media URL, then the http link', () => {
    const item = {
      id: 'yt:video1',
      pageUrl: 'https://example.org/watch?v=video1',
      media: { url: 'https://cdn.example.org/video1.mp4', type: 'video' as const },
      link: 'https://example.org/fallback',
    };
    assert.equal(contentDownloadUrl(item), item.pageUrl, 'the page URL wins when it is http(s)');
    assert.equal(contentDownloadUrl({ ...item, pageUrl: undefined }), item.media.url, 'the direct media URL is next');
    assert.equal(contentDownloadUrl({ ...item, pageUrl: undefined, media: undefined }), item.link, 'a plain http link is the fallback');
    assert.equal(contentDownloadUrl({ id: 'yt:video1', pageUrl: item.pageUrl }), item.pageUrl);
    assert.equal(contentDownloadUrl({ id: 'yt:video1', media: item.media }), item.media.url);
    assert.equal(contentDownloadUrl({ id: 'yt:video1', link: item.link }), item.link);
  });

  it('skips page and media URLs that are not http(s) instead of giving up', () => {
    const item = {
      id: 'yt:video1',
      pageUrl: 'ftp://example.org/watch?v=video1',
      media: { url: 'data:video/mp4;base64,AAAA', type: 'video' as const },
      link: 'https://example.org/fallback',
    };
    assert.equal(contentDownloadUrl(item), item.link, 'ftp and data URLs are not handed to an uploader');
    assert.equal(
      contentDownloadUrl({ ...item, media: { url: 'https://cdn.example.org/video1.mp4', type: 'video' } }),
      'https://cdn.example.org/video1.mp4',
      'an http media URL is used after an unusable page URL'
    );
    for (const pageUrl of ['javascript:alert(1)', 'file:///tmp/video.mp4', '/watch/video1', 'not a url']) {
      assert.equal(
        contentDownloadUrl({ id: 'yt:video1', pageUrl, link: 'https://example.org/fallback' }),
        'https://example.org/fallback',
        `unusable pageUrl ${JSON.stringify(pageUrl)}`
      );
    }
  });

  it('ignores non-http links and returns nothing when no usable URL exists', () => {
    for (const link of ['javascript:alert(1)', 'ftp://example.org/video.mp4', 'data:text/plain,hi', '/relative/link', 'not a url']) {
      assert.equal(contentDownloadUrl({ id: 'yt:video1', link }), undefined, `link ${JSON.stringify(link)}`);
    }
    assert.equal(contentDownloadUrl({ id: 'yt:video1' }), undefined);
    assert.equal(contentDownloadUrl({ id: 'yt:video1', pageUrl: '', media: { url: '', type: 'video' }, link: '' }), undefined);
  });

  it('returns http URLs in their normal parsed form', () => {
    assert.equal(contentDownloadUrl({ id: 'x', pageUrl: 'https://example.org' }), 'https://example.org/');
    assert.equal(contentDownloadUrl({ id: 'x', pageUrl: 'HTTP://Example.org/A B' }), 'http://example.org/A%20B');
  });
});

describe('native content ids', () => {
  it('recognises a vs1 base id, with or without fallback sources', () => {
    assert.equal(hasNativeContentId({ id: NATIVE }), true);
    assert.equal(hasNativeContentId({ id: `${NATIVE}~yt:dQw4w9WgXcQ~ia:movie` }), true, 'fallback sources after ~ do not hide the vs1 base');
    assert.equal(hasNativeContentId({ id: NATIVE, contentId: undefined }), true);
  });

  it('recognises a contentId, even when the link id is an external id', () => {
    assert.equal(hasNativeContentId({ id: 'yt:video1', contentId: NATIVE }), true);
    assert.equal(hasNativeContentId({ id: 'https://example.org/watch?v=video1', contentId: NATIVE }), true);
    assert.equal(hasNativeContentId({ id: 'yt:video1', contentId: '' }), false, 'an empty contentId is not a native id');
    assert.equal(hasNativeContentId({ id: 'yt:video1', contentId: undefined }), false);
  });

  it('does not mistake external content or ids that only appear in a source suffix for native content', () => {
    assert.equal(hasNativeContentId({ id: 'yt:video1' }), false);
    assert.equal(hasNativeContentId({ id: 'https://example.org/watch?v=video1' }), false);
    assert.equal(hasNativeContentId({ id: '' }), false);
    assert.equal(hasNativeContentId({ id: 'vs1short' }), false, 'the vs1 id must have its full hash');
    assert.equal(hasNativeContentId({ id: `yt:video1~${NATIVE}` }), false, 'a vs1 id in a fallback source is not the content base');
  });
});
