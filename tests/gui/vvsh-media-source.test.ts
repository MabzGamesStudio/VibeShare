import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  selectVvshMediaSource,
  vvshMseMime,
  vvshRenditionCodecs,
  vvshSourceNeedsReopen,
  VVSH_MANAGED_MEDIA_SOURCE_NOTE,
  type VvshMediaSourceConstructor,
} from '../../gui/src/components/vvshMediaSource.js';

const MIME = 'video/webm; codecs="vp9,opus"';
const AUDIO_MIME = 'audio/webm; codecs="opus"';

interface FakeSource extends VvshMediaSourceConstructor {
  calls: string[];
}

function fakeSource(answer: boolean | ((type: string) => boolean)): FakeSource {
  const calls: string[] = [];
  class Source {
    constructor() {
      // The selection only ever checks the static API; constructing is the player's job.
    }
    static isTypeSupported(type: string): boolean {
      calls.push(type);
      return typeof answer === 'function' ? answer(type) : answer;
    }
  }
  return Object.assign(Source, { calls }) as unknown as FakeSource;
}

describe('VVSH MediaSource selection', () => {
  it('formats the WebM MIME type from the metadata codecs', () => {
    assert.equal(vvshMseMime('vp9,opus'), MIME);
    assert.equal(vvshMseMime(' vp9,opus '), MIME);
    assert.equal(vvshMseMime(''), '');
    assert.equal(vvshMseMime(undefined), '');
    assert.equal(vvshMseMime(null), '');
    // Audio-only codec lists are an audio SourceBuffer, not a video one, even though the
    // same <video> element plays them.
    assert.equal(vvshMseMime('opus'), AUDIO_MIME);
    assert.equal(vvshMseMime(' opus '), AUDIO_MIME);
    assert.equal(vvshMseMime('opus,vorbis'), 'audio/webm; codecs="opus,vorbis"');
    assert.equal(vvshMseMime('opus,vp9'), 'video/webm; codecs="opus,vp9"');
    assert.equal(vvshMseMime('av01.0.04M.08,opus'), 'video/webm; codecs="av01.0.04M.08,opus"');
  });

  it('picks per-rendition codecs: audio-only rows are Opus only, video rows use the file codecs', () => {
    assert.equal(vvshRenditionCodecs('vp9,opus', { audioOnly: true }), 'opus');
    assert.equal(vvshRenditionCodecs('vp9,opus', { audioOnly: false }), 'vp9,opus');
    assert.equal(vvshRenditionCodecs('vp9,opus', {}), 'vp9,opus');
    assert.equal(vvshRenditionCodecs('opus', undefined), 'opus');
    assert.equal(vvshRenditionCodecs(undefined, undefined), undefined);
    // A mixed file's rows resolve to different SourceBuffer MIME types.
    assert.equal(vvshMseMime(vvshRenditionCodecs('vp9,opus', { audioOnly: true })), AUDIO_MIME);
    assert.equal(vvshMseMime(vvshRenditionCodecs('vp9,opus', { audioOnly: false })), MIME);
    const classic = fakeSource(true);
    const managed = fakeSource(true);
    const video = selectVvshMediaSource(true, vvshRenditionCodecs('vp9,opus', { audioOnly: false }), { MediaSource: classic, ManagedMediaSource: managed });
    const audio = selectVvshMediaSource(true, vvshRenditionCodecs('vp9,opus', { audioOnly: true }), { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(video.ok && video.mime, MIME);
    assert.equal(audio.ok && audio.mime, AUDIO_MIME);
    assert.deepEqual(classic.calls, [MIME, AUDIO_MIME], 'each row probes with its own MIME');
  });

  it('probes classic and managed sources with audio/webm for an audio-only stream', () => {
    const classic = fakeSource(true);
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, 'opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.kind, 'classic');
    assert.equal(choice.mime, AUDIO_MIME);
    assert.deepEqual(classic.calls, [AUDIO_MIME]);
    assert.deepEqual(managed.calls, [AUDIO_MIME]);
    assert.match(choice.probe, /isTypeSupported\(audio\/webm; codecs="opus"\) returned true/);

    // The iPhone/MMS path has to be probed with the same audio MIME, not a video one.
    const audioManaged = fakeSource(true);
    const managedOnly = selectVvshMediaSource(true, 'opus', { MediaSource: fakeSource(false), ManagedMediaSource: audioManaged });
    assert.equal(managedOnly.ok, true);
    if (!managedOnly.ok) return;
    assert.equal(managedOnly.kind, 'managed');
    assert.equal(managedOnly.mime, AUDIO_MIME);
    assert.deepEqual(audioManaged.calls, [AUDIO_MIME]);
  });

  it('prefers classic MediaSource when both can play, and records the probe of both', () => {
    const classic = fakeSource(true);
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.kind, 'classic');
    assert.equal(choice.fallback, 'assembled');
    assert.equal(choice.ctor, classic);
    // Both constructors are always asked, even though classic already won: the debug
    // log has to explain why the managed path was not taken.
    assert.deepEqual(classic.calls, [MIME]);
    assert.deepEqual(managed.calls, [MIME]);
    assert.match(choice.probe, /MediaSource: available; isTypeSupported\(video\/webm; codecs="vp9,opus"\) returned true/);
    assert.match(choice.probe, /ManagedMediaSource: available; isTypeSupported\(video\/webm; codecs="vp9,opus"\) returned true/);
    assert.match(choice.reason, /classic MediaSource preferred/);
  });

  it('falls back to ManagedMediaSource when classic MSE returns false', () => {
    const classic = fakeSource(false);
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.kind, 'managed');
    // The managed path has no assembled-file fallback: it reports a failure instead of
    // downloading every chunk.
    assert.equal(choice.fallback, 'error');
    assert.equal(choice.ctor, managed);
    assert.match(choice.probe, /MediaSource: available; isTypeSupported\(video\/webm; codecs="vp9,opus"\) returned false/);
    assert.match(choice.reason, /classic MediaSource unusable/);
  });

  it('falls back to ManagedMediaSource when classic MSE is absent or not a constructor', () => {
    for (const classic of [undefined, null, 'not a function', {}]) {
      const managed = fakeSource(true);
      const choice = selectVvshMediaSource(true, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
      assert.equal(choice.ok, true);
      if (!choice.ok) continue;
      assert.equal(choice.kind, 'managed');
      assert.deepEqual(managed.calls, [MIME]);
      assert.match(choice.probe, /classic MediaSource unusable|MediaSource: (is not available|is not a constructor|has no isTypeSupported method)/);
    }
  });

  it('keeps probing both constructors when one throws', () => {
    const classic = fakeSource(() => {
      throw new Error('classic exploded');
    });
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.kind, 'managed');
    assert.match(choice.probe, /MediaSource: available; isTypeSupported\(.*\) threw: classic exploded/);
    assert.match(choice.probe, /ManagedMediaSource: available; isTypeSupported\(.*\) returned true/);
  });

  it('reports both reasons when neither source can play the stream', () => {
    const classic = fakeSource(false);
    const managed = fakeSource(false);
    const choice = selectVvshMediaSource(true, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, false);
    if (choice.ok) return;
    assert.equal(choice.mime, MIME);
    assert.match(choice.reason, /MediaSource: available; isTypeSupported\(.*\) returned false/);
    assert.match(choice.reason, /ManagedMediaSource: available; isTypeSupported\(.*\) returned false/);
    assert.equal(choice.probe, choice.reason);
  });

  it('reports missing constructors explicitly', () => {
    const choice = selectVvshMediaSource(true, 'vp9,opus', {});
    assert.equal(choice.ok, false);
    if (choice.ok) return;
    assert.match(choice.reason, /MediaSource: is not available/);
    assert.match(choice.reason, /ManagedMediaSource: is not available/);
    // Nothing was probed, but the log still records that the constructors were absent.
    assert.match(choice.probe, /MediaSource: is not available; ManagedMediaSource: is not available/);
  });

  it('rejects a stream without WebM codecs before choosing either source, but still probes availability', () => {
    const classic = fakeSource(true);
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, '', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, false);
    if (choice.ok) return;
    assert.equal(choice.mime, '');
    assert.equal(choice.reason, 'the stream metadata does not declare WebM codecs');
    // A blank codec list must not become isTypeSupported('video/webm; codecs=""') — a
    // meaningless answer that could send the player down the wrong path.
    assert.deepEqual(classic.calls, []);
    assert.deepEqual(managed.calls, []);
    assert.match(choice.probe, /MediaSource: available; isTypeSupported not called/);
    assert.match(choice.probe, /ManagedMediaSource: available; isTypeSupported not called/);
  });

  it('rejects a non-chunked stream, while still logging what the constructors could do', () => {
    const classic = fakeSource(true);
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(false, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, false);
    if (choice.ok) return;
    assert.equal(choice.reason, 'the stream is not chunked WebM');
    assert.equal(choice.mime, MIME);
    assert.deepEqual(classic.calls, [MIME]);
    assert.deepEqual(managed.calls, [MIME]);
    assert.match(choice.probe, /ManagedMediaSource: available/);
  });

  it('treats a constructor without isTypeSupported as unusable instead of throwing', () => {
    class Bare {
      constructor() {}
    }
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, 'vp9,opus', {
      MediaSource: Bare,
      ManagedMediaSource: managed,
    });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.kind, 'managed');
    assert.match(choice.probe, /MediaSource: has no isTypeSupported method/);
  });

  it('uses the explicit scope instead of the globals', () => {
    const classic = fakeSource(true);
    const managed = fakeSource(true);
    const choice = selectVvshMediaSource(true, 'vp9,opus', { MediaSource: classic, ManagedMediaSource: managed });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.ctor, classic);
    assert.deepEqual(classic.calls, [MIME]);
    assert.deepEqual(managed.calls, [MIME]);
  });

  it('names the Safari/WebKit versions a managed fallback needs', () => {
    assert.match(VVSH_MANAGED_MEDIA_SOURCE_NOTE, /17\.1\+/);
    assert.match(VVSH_MANAGED_MEDIA_SOURCE_NOTE, /17\.4\+/);
  });

  it('falls back to ManagedMediaSource when MediaSource is present but has no isTypeSupported', () => {
    const managed = fakeSource(true);
    class NoProbe {
      constructor() {}
    }
    const choice = selectVvshMediaSource(true, 'vp9,opus', {
      MediaSource: NoProbe,
      ManagedMediaSource: managed,
    });
    assert.equal(choice.ok, true);
    if (!choice.ok) return;
    assert.equal(choice.kind, 'managed');
    assert.match(choice.probe, /MediaSource: has no isTypeSupported method/);
    assert.match(choice.probe, /ManagedMediaSource: available; isTypeSupported\(.*\) returned true/);
  });
});

describe('VVSH MediaSource resume', () => {
  it('reopens when the row changes SourceBuffer MIME (video ↔ audio-only), even with a ready source', () => {
    assert.equal(vvshSourceNeedsReopen({ initHash: 'a', ready: true, mime: MIME }, 'a', MIME), false);
    assert.equal(vvshSourceNeedsReopen({ initHash: 'a', ready: true, mime: MIME }, 'a', AUDIO_MIME), true);
    assert.equal(vvshSourceNeedsReopen({ initHash: 'b', ready: true, mime: MIME }, 'a', MIME), true);
    // Old callers/tests without a MIME keep the init-hash-only behaviour.
    assert.equal(vvshSourceNeedsReopen({ initHash: 'a', ready: true, mime: MIME }, 'a'), false);
  });

  it('reopens a source whose open or first chunks never finished', () => {
    assert.equal(vvshSourceNeedsReopen(null, 'init-a'), true);
    assert.equal(vvshSourceNeedsReopen({ initHash: 'init-a', ready: false }, 'init-a'), true);
  });

  it('resumes only a ready source opened for the same init segment', () => {
    assert.equal(vvshSourceNeedsReopen({ initHash: 'init-a', ready: true }, 'init-a'), false);
    assert.equal(vvshSourceNeedsReopen({ initHash: 'init-a', ready: true }, 'init-b'), true);
  });
});
