// Choosing how a chunked WebM stream reaches the <video> element.
//
// Classic MediaSource comes first wherever it can play the stream, so desktop playback
// and AirPlay stay on exactly the path they had before. ManagedMediaSource is the
// fallback for browsers that cannot play WebM through classic MSE (iPhone Safari 17.4+
// and other WebKit builds), where buffering is driven by the browser's startstreaming /
// endstreaming events. The chosen kind also decides what may happen if the sparse path
// gets stuck: a classic MediaSource may be rescued with the assembled file, while a
// ManagedMediaSource must never quietly download every chunk instead.
//
// This module is deliberately free of DOM types: the tests compile with the Node
// tsconfig, which does not include lib.dom. The player casts the selected constructor
// to its DOM types.
import { vvshCodecsAreAudioOnly } from '../../../src/shared/vvsh.js';
/** The availability rule behind the managed path, for logs and error messages. */
export const VVSH_MANAGED_MEDIA_SOURCE_NOTE =
  'ManagedMediaSource needs Safari/WebKit 17.1+, and WebM media-segment playback through it needs iPhone/iPadOS 17.4+';

export type VvshMediaSourceKind = 'classic' | 'managed';

/** What may happen when media segments cannot continue. */
export type VvshFallback = 'assembled' | 'error';

export interface VvshMediaSourceConstructor {
  new (): unknown;
  isTypeSupported(type: string): boolean;
}

/** The globals the selection reads; tests pass a plain object standing in for window. */
export interface VvshMediaSourceScope {
  MediaSource?: unknown;
  ManagedMediaSource?: unknown;
}

export interface VvshSourceSelection {
  ok: true;
  kind: VvshMediaSourceKind;
  mime: string;
  ctor: VvshMediaSourceConstructor;
  fallback: VvshFallback;
  /** A human-readable account of why this source won, for the debug log. */
  reason: string;
  /** What the browser said about both constructors, even when classic MSE won. */
  probe: string;
}

export interface VvshSourceUnavailable {
  ok: false;
  mime: string;
  /** Why neither source can play the stream, for the debug log. */
  reason: string;
  /** What the browser said about both constructors; reported even for streams that
   *  cannot use MSE at all, so a device log still shows whether MMS exists. */
  probe: string;
}

export type VvshMediaSourceChoice = VvshSourceSelection | VvshSourceUnavailable;

/**
 * The MSE MIME type for a WebM stream, or '' when the metadata declares no codecs.
 * Audio-only streams (no video codec in the list, e.g. `opus`) use `audio/webm`, which is
 * what MediaSource expects for a SourceBuffer that carries only audio. The <video>
 * element can play it; it just has no picture.
 */
export function vvshMseMime(codecs: string | undefined | null): string {
  const value = (codecs ?? '').trim();
  if (!value) return '';
  return `${vvshCodecsAreAudioOnly(value) ? 'audio' : 'video'}/webm; codecs="${value}"`;
}

/**
 * The codec list a MediaSource for one rendition needs. Audio-only rows are Opus only
 * (even when the file's global `codecs` names the video codecs of its video rows); video
 * rows use the file's video codec list.
 */
export function vvshRenditionCodecs(
  globalCodecs: string | undefined | null,
  rendition: { audioOnly?: boolean } | undefined
): string | undefined {
  if (rendition?.audioOnly) return 'opus';
  const value = (globalCodecs ?? '').trim();
  return value || undefined;
}

function resolve(value: unknown): VvshMediaSourceConstructor | string {
  if (value === undefined || value === null) return 'is not available';
  if (typeof value !== 'function') return 'is not a constructor';
  if (typeof (value as { isTypeSupported?: unknown }).isTypeSupported !== 'function') return 'has no isTypeSupported method';
  return value as VvshMediaSourceConstructor;
}

function probe(ctor: VvshMediaSourceConstructor, mime: string): { ok: true } | { ok: false; reason: string } {
  try {
    return ctor.isTypeSupported(mime) ? { ok: true } : { ok: false, reason: `isTypeSupported(${mime}) returned false` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `isTypeSupported(${mime}) threw: ${message}` };
  }
}

function describe(
  name: string,
  resolved: VvshMediaSourceConstructor | string,
  mime: string
): { ctor?: VvshMediaSourceConstructor; note: string } {
  if (typeof resolved === 'string') return { note: `${name}: ${resolved}` };
  if (!mime) return { note: `${name}: available; isTypeSupported not called (the stream declares no WebM codecs)` };
  const result = probe(resolved, mime);
  if (result.ok) return { ctor: resolved, note: `${name}: available; isTypeSupported(${mime}) returned true` };
  return { note: `${name}: available; ${result.reason}` };
}

/**
 * Pick the MSE constructor for a stream. Classic MediaSource is preferred whenever
 * isTypeSupported passes; ManagedMediaSource is only considered when classic MSE cannot
 * play the stream and its own isTypeSupported passes. Nothing is ever constructed here.
 */
export function selectVvshMediaSource(
  segmented: boolean,
  codecs: string | undefined | null,
  scope?: VvshMediaSourceScope
): VvshMediaSourceChoice {
  const mime = vvshMseMime(codecs);
  const globals = scope ?? (globalThis as unknown as VvshMediaSourceScope);
  // Both sources are probed even when classic MSE wins, and even for a stream that turns
  // out not to be chunked WebM: the debug log must say why the managed path was not
  // taken, and on a real iPhone the two probes are the evidence. isTypeSupported is only
  // called with a real MIME type — a blank codec list would test the wrong thing.
  const classic = describe('MediaSource', resolve(globals.MediaSource), mime);
  const managed = describe('ManagedMediaSource', resolve(globals.ManagedMediaSource), mime);
  const probe = `${classic.note}; ${managed.note}`;
  if (!segmented) return { ok: false, mime, reason: 'the stream is not chunked WebM', probe };
  if (!mime) return { ok: false, mime, reason: 'the stream metadata does not declare WebM codecs', probe };

  if (classic.ctor) {
    return {
      ok: true,
      kind: 'classic',
      mime,
      ctor: classic.ctor,
      fallback: 'assembled',
      reason: `classic MediaSource preferred; ${probe}`,
      probe,
    };
  }
  if (managed.ctor) {
    return {
      ok: true,
      kind: 'managed',
      mime,
      ctor: managed.ctor,
      fallback: 'error',
      reason: `classic MediaSource unusable; ${probe}`,
      probe,
    };
  }

  return { ok: false, mime, reason: probe, probe };
}

/** The part of an open MediaSource the seek path needs to decide whether it can resume. */
export interface VvshResumableSource {
  initHash: string;
  ready: boolean;
  /** The SourceBuffer MIME the source was opened with, when known. */
  mime?: string;
}

/**
 * Whether a seek must open a fresh MediaSource. A matching init hash is not enough: a
 * source whose first append or first chunk failed is not ready, and sourceopen has already
 * passed, so resuming it would wait for a window it can never request. Switching between
 * a video row and an audio-only row also needs a new SourceBuffer type (video/webm vs
 * audio/webm), so the MIME must match too when both sides know it. Reopening leaves the
 * old source's listeners and loops behind: they ignore it once the player points at the new one.
 */
export function vvshSourceNeedsReopen(source: VvshResumableSource | null, initHash: string, mime?: string): boolean {
  if (!source || source.initHash !== initHash || !source.ready) return true;
  return mime !== undefined && source.mime !== undefined && source.mime !== mime;
}
