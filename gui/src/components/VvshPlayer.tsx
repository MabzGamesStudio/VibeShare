// Playing a .vvsh verifiable video stream on its content page. Scrubbing the slider
// shows the preview image of that section straight from the metadata (no chunk needed);
// letting go fetches just the chunks up to that point (each one verified against the
// merkle tree, each one charged by the provider) and plays the video from there. The
// decoded stream is the exact uploaded video, so the controls behave like a normal
// player while the bytes still arrive chunk by chunk.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Download, FileDown, Gauge, Layers, Maximize2, Minimize2, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { chunkAt, pathToChunk, previewAt, serializeVvshFile, type VvshFile, type VvshRendition } from '../../../src/shared/vvsh.js';
import { readClusterTimecode, webmClusters, webmStandaloneInit } from '../../../src/shared/webm';
import { assembleVvshWebm, decodeVvshChunk, decodeVvshFrames, exportVvshStream, playableVvshWebmChunk } from '../../../src/shared/vvsh-encode.js';
import { fromBase64url, base64url } from '../../../src/shared/encoding.js';
import { api, errorMessage, streamUrl } from '../api';
import { debugLog, setDebugLogs } from '../log';
import { useApp } from '../state';
import { selectVvshMediaSource, VVSH_MANAGED_MEDIA_SOURCE_NOTE, vvshRenditionCodecs, vvshSourceNeedsReopen } from './vvshMediaSource';
import { vvshIsIOS, vvshIOSFullscreenAction, vvshMetadataSeek, type VvshIOSFullscreenVideo } from './vvshPlayback';
import { nativeControlsMayHide } from './nativeVideoPlayback';
import { createVvshWindowScheduler, type VvshWindowRequest } from './vvshWindow';
import { chooseLowerVvshQuality } from './vvshQuality';
import {
  WATCH_POSITION_MIN_RESUME_SECONDS,
  WATCH_POSITION_SAVE_INTERVAL_MS,
  clearWatchPosition,
  isWatchPositionResumable,
  readWatchPosition,
  writeWatchPosition,
  type WatchPositionSettings,
} from '../watchPosition';

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|avi|wav|mp3|m4a|ogg)$/i;
const EXT_BY_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/ogg': '.ogv',
  'video/x-msvideo': '.avi',
  'audio/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
};

/**
 * ManagedMediaSource extends MediaSource on WebKit (Safari 17.1+, WebM 17.4+) with the
 * two events that drive buffering. TypeScript's lib.dom does not know it yet, so the
 * player keeps the small extra shape here and listens for its events.
 */
interface ManagedMediaSourceLike {
  readonly streaming?: boolean;
  addEventListener(type: 'startstreaming' | 'endstreaming', listener: () => void): void;
}

/** WebKit's video fullscreen methods are not part of TypeScript's lib.dom yet. */
type IosVideoElement = HTMLVideoElement & VvshIOSFullscreenVideo;

/** The name the downloaded file gets: `video.vvsh` → `video.mp4`, never `video.mp4.mp4`. */
export function downloadName(name: string, mime?: string): string {
  const base = name.replace(/\.vvsh$/i, '');
  return VIDEO_EXT.test(base) ? base : `${base}${EXT_BY_MIME[mime ?? ''] ?? '.mp4'}`;
}

/** One verified chunk: the request only names where to look — the tree root (or a branch
 *  already verified), the chunk index and the encoding — and the answer is the merkle
 *  path walked plus the leaf bytes. No metadata travels with it. */
const walked = new Map<string, { index: number; path: string[]; base: number }>();
// One fetch per chunk at a time: the prefetch and the player may both ask, and paying
// twice for the same chunk helps nobody.
const inflight = new Map<string, Promise<Uint8Array>>();

async function fetchChunk(
  nodeId: string,
  file: VvshFile,
  index: number,
  rendition: string,
  stillCurrent?: () => boolean,
  signal?: AbortSignal,
  /** A seek target starts its own fetch so aborting an old window cannot kill it. */
  fresh = false
): Promise<Uint8Array> {
  const key = `${nodeId}:${file.root}:${index}:${rendition}`;
  if (!fresh) {
    const running = inflight.get(key);
    if (running) return running;
  }
  const task = fetchChunkOnce(nodeId, file, index, rendition, stillCurrent, signal);
  if (fresh) return task;
  inflight.set(key, task);
  void task
    .catch(() => undefined)
    .then(() => inflight.delete(key));
  return task;
}

async function fetchChunkOnce(
  nodeId: string,
  file: VvshFile,
  index: number,
  rendition: string,
  stillCurrent?: () => boolean,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const started = performance.now();
  // A branch already verified for a nearby chunk shortens the walk: the answer's path
  // says which branch sits above which chunks (its first hash is at `pathDepth`).
  const previous = walked.get(file.root);
  let from: { hash: string; depth: number } | undefined;
  if (previous) {
    const before = pathToChunk(file.meta.chunkCount, previous.index);
    const want = pathToChunk(file.meta.chunkCount, index);
    let shared = 0;
    while (shared < before.length && shared < want.length && before[shared] === want[shared]) shared++;
    // The deepest branch the paths share that the earlier answer actually named.
    const deepest = Math.min(shared, previous.base + previous.path.length - 2);
    if (deepest > 0 && deepest >= previous.base) from = { hash: previous.path[deepest - previous.base], depth: deepest };
  }
  const answer = await api<{ data: string; path: string[]; pathDepth: number }>('/api/vvsh/chunk', {
    body: { nodeId, root: file.root, chunkCount: file.meta.chunkCount, index, rendition, ...(from ? { from } : {}) },
    ...(signal ? { signal } : {}),
  });
  // A request that finished after its window was invalidated is not part of the new
  // playhead's sequence: do not advance the shared walk hint or print it as if it were
  // requested now. (Its bytes are still returned if a still-current target joined it.)
  const live = !stillCurrent || stillCurrent();
  if (live) {
    walked.set(file.root, { index, path: answer.path, base: answer.pathDepth ?? 0 });
  }
  const raw = fromBase64url(answer.data);
  if (live) {
    debugLog(
      'chunk',
      `chunk ${index} (${rendition})${from ? ` from branch ${from.hash.slice(0, 10)}… depth ${from.depth}` : ' from root'} → ${raw.length} bytes · ${
        answer.path.length
      } steps · ${Math.round(performance.now() - started)}ms`
    );
  }
  if (file.meta.codec === 'vvsh-webm/1') return playableVvshWebmChunk(raw, index, file.meta.chunkSeconds);
  const blocks = decodeVvshFrames(decodeVvshChunk(raw));
  const out = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0));
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  return out;
}

/** One content-addressed object by its hash (an encoding's init part, a tree record…). */
async function fetchObject(nodeId: string, hash: string): Promise<Uint8Array> {
  const answer = await api<{ data: string }>('/api/vvsh/object', { method: 'POST', body: { nodeId, hash } });
  return fromBase64url(answer.data);
}

export function VvshPlayer({ nodeId, file, name, contentId }: { nodeId: string; file: VvshFile; name: string; contentId?: string }) {
  const meta = file.meta;
  const { state } = useApp();
  // Chunks keep downloading this far ahead while the video plays (Settings → prefetch).
  const prefetchSeconds = state?.settings?.vvshPrefetchSeconds ?? 60;
  // Where the player starts: 'auto' fits the network, 'highest'/'lowest' pin it (Settings).
  const defaultQuality = String(state?.settings?.vvshDefaultQuality ?? 'auto');
  const video = useRef<HTMLVideoElement | null>(null);
  // The saved-position target: content, profile and settings all travel in one ref so the
  // event handlers below always read the current ones without re-subscribing.
  const positionRef = useRef<{ contentId: string; profileId: string; settings?: WatchPositionSettings }>({
    contentId: contentId ?? '',
    profileId: state?.activeProfile ?? '',
    settings: state?.settings,
  });
  positionRef.current = { contentId: contentId ?? '', profileId: state?.activeProfile ?? '', settings: state?.settings };
  const lastSavedAtRef = useRef(0);
  /**
   * Remember the current spot unless it is before the resume floor. Skipping positions
   * under the floor is deliberate: while a reopened video is still fetching its target
   * chunk its currentTime is 0, and saving that would erase the position being resumed.
   */
  const savePosition = (force = false) => {
    const v = video.current;
    const target = positionRef.current;
    if (!v || !target.contentId || !target.profileId || !target.settings) return;
    if (!Number.isFinite(v.currentTime) || v.currentTime < WATCH_POSITION_MIN_RESUME_SECONDS) return;
    const now = Date.now();
    if (!force && now - lastSavedAtRef.current < WATCH_POSITION_SAVE_INTERVAL_MS) return;
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : meta.totalSeconds;
    if (writeWatchPosition(target.profileId, target.contentId, v.currentTime, duration, target.settings)) {
      lastSavedAtRef.current = now;
    }
  };

  // iPhone/iPad Safari shows native video controls; the custom ones move below the picture
  // there, while Macs and other desktops keep the overlay.
  const ios = vvshIsIOS(typeof navigator === 'undefined' ? undefined : navigator);
  // Playback intent belongs to the viewer: play sets it, a viewer pause clears it. Every
  // v.play() call goes through startPlayback, so late metadata or stream events can never
  // restart a video the viewer paused. A source that is still fetching its first chunk also
  // checks this flag when it becomes ready.
  const playIntent = useRef(false);
  // A position that must be applied when the next source's metadata arrives (an explicit
  // seek or a source change). The initial open deliberately sets none, so a late
  // loadedmetadata can never seek back to 0 after the viewer has already started playing.
  const pendingSeek = useRef<number | null>(null);
  // True once the current source has reported metadata; a direct seek can then resolve a
  // pending position instead of leaving it for a later metadata event.
  const metadataReady = useRef(false);
  // Changing src pauses the element and fires pause. That is not the viewer pausing: the
  // first pause after a source swap is consumed, and scrubbing pauses are ignored while
  // the drag lasts.
  const swappingSource = useRef(false);
  const scrubbingRef = useRef(false);
  // Segmented streams (`vvsh-webm/1`) play through MediaSource: each chunk is a media
  // segment, so the player fetches and appends only what it needs around the playhead —
  // skipping to chunk 70 fetches chunk 70 and plays it, never the 40 chunks in between.
  // Where classic MediaSource cannot play WebM (iPhone Safari 17.4+), ManagedMediaSource
  // takes over: its startstreaming/endstreaming events say when the browser wants more
  // chunks, and a managed stream must never fall back to downloading the whole file. If
  // neither source can play the stream, the player says so rather than fetching it whole.
  const segmented = meta.codec === 'vvsh-webm/1';
  // A frames-mode stream with a known decoded size plays as a plain URL: the browser asks
  // for the byte ranges its seek needs and only those chunks are fetched — skipping to
  // chunk 267 fetches chunk 267 and starts there, never the 266 in between.
  const native = useRef<string | null>(null);
  const nativeFor = (id: string): string | null => {
    const rendition = meta.bitrates.find((entry) => entry.id === id) ?? meta.bitrates[0];
    if (segmented || !rendition.decodedBytes) return null;
    const spec = { n: nodeId, r: file.root, c: meta.chunkCount, q: id, d: rendition.decodedBytes };
    return streamUrl(`vvsh.${base64url(new TextEncoder().encode(JSON.stringify(spec)))}`);
  };
  // Leaving the page stops every in-flight fetch: nothing keeps asking for chunks.
  const alive = useRef(true);
  // One ordered prefetch window at a time per source. Timeupdates, waiting and
  // startstreaming used to start independent window loops; on a deep VVSH tree those
  // parallel chunk walks queued behind each other and the browser's 15s request timeout
  // aborted them as an opaque 500. The scheduler coalesces to the newest playhead and
  // never runs a second window until the active one has appended its chunks in order.
  const windowScheduler = useRef<VvshWindowRequest | null>(null);
  /** Bumped by every explicit seek; stale target fetches do not append or report. */
  const seekEpoch = useRef(0);
  /** The current parallel prefetch batch; aborted on a seek/unmount so old walks stop. */
  const batchAbort = useRef<AbortController | null>(null);
  /** Indices of that batch, released from `requested` if its walk is aborted. */
  const batchIndices = useRef<number[]>([]);
  /** Assigned once switchTo exists; the prefetch loop can ask for a lower encoding. */
  const switchToRef = useRef<((id: string, at: number) => Promise<void>) | null>(null);
  /** Recent prefetch batches' aggregate bytes/elapsed milliseconds (auto quality). */
  const qualitySamples = useRef<{ bytes: number; ms: number }[]>([]);
  const playingRef = useRef(false);
  const panelRef = useRef<'speed' | 'sound' | 'download' | 'quality' | null>(null);
  const overControlsRef = useRef(false);
  const pressingRef = useRef(false);
  /** The only path to video.play(): the viewer must want playback and not be scrubbing. */
  const startPlayback = (v: HTMLVideoElement | null = video.current) => {
    if (!v || !alive.current || !playIntent.current || scrubbingRef.current) return;
    void v.play().catch(() => undefined);
  };
  // The player starts on the highest video encoding (audio-only rows stay selectable in
  // the quality menu). Every row picks its own MSE codec list and MIME type: audio-only
  // rows are `audio/webm; codecs="opus"`, video rows use the file's video codecs. A mixed
  // file therefore uses different SourceBuffer types per rendition, and a switch may need
  // a new MediaSource constructor (classic vs managed) as well.
  const renditionFor = (id: string): VvshRendition => meta.bitrates.find((entry) => entry.id === id) ?? meta.bitrates[0];
  const videoRenditions = meta.bitrates.filter((entry) => entry.audioOnly !== true);
  const defaultRendition = videoRenditions[0] ?? meta.bitrates[0];
  const defaultLowestRendition = videoRenditions.length ? videoRenditions[videoRenditions.length - 1] : meta.bitrates[meta.bitrates.length - 1];
  const renditionCodecs = (entry: VvshRendition) => vvshRenditionCodecs(meta.codecs, entry);
  const choiceFor = (entry: VvshRendition) => selectVvshMediaSource(segmented, renditionCodecs(entry));
  const sourceChoice = choiceFor(defaultRendition);
  const mseOk = meta.bitrates.some((entry) => choiceFor(entry).ok);
  const mseMime = sourceChoice.mime;
  // ManagedMediaSource on the default video row; each source carries its own managed flag.
  const mmsOnly = sourceChoice.ok && sourceChoice.kind === 'managed';
  const mmsStreaming = useRef(false);
  // Each attempt to open a MediaSource gets a number so a slow, failed open can tell
  // whether a newer seek has already replaced the source it was trying to tear down.
  const openAttempt = useRef(0);
  const probeLogged = useRef(false);
  const inits = useRef(new Map<string, Uint8Array>());
  const mse = useRef<{
    source: MediaSource;
    buffer: SourceBuffer | null;
    initHash: string;
    /** The SourceBuffer MIME this source was opened for (video/webm or audio/webm). */
    mime: string;
    /** This source uses ManagedMediaSource (not classic MediaSource). */
    managed: boolean;
    /** This source plays an audio-only row. */
    audioOnly: boolean;
    requested: Set<number>;
    appended: Set<number>;
    /** Downloaded chunks waiting for their turn in timeline order (parallel prefetch). */
    fetched: Map<number, { bytes: Uint8Array; note: string }>;
    /** Next chunk index that may be appended; catches up with already-appended chunks. */
    nextAppend: number;
    queue: { bytes: Uint8Array; note: string; index?: number }[];
    working: boolean;
    /** The last append was rejected; the queue head is still there for a retry. */
    appendFailed: boolean;
    /** The playhead chunk exists: startstreaming may now ask for the window ahead. */
    ready: boolean;
  } | null>(null);

  /** The encoding's init part (its header and tracks), fetched once per encoding. */
  const ensureInit = async (id: string): Promise<Uint8Array> => {
    const have = inits.current.get(id);
    if (have) return have;
    const rendition = meta.bitrates.find((entry) => entry.id === id) ?? meta.bitrates[0];
    if (!segmented) return new Uint8Array(0);
    // The stored init closes its Segment around the tracks; the clusters appended after
    // it belong to the same Segment, so it is opened again here (the download path does
    // the same in assembleVvshWebm).
    const bytes = webmStandaloneInit(await fetchObject(nodeId, rendition.initHash ?? ''));
    inits.current.set(id, bytes);
    return bytes;
  };

  /**
   * Appends queued segments one at a time — a SourceBuffer only takes one at a time.
   * The item stays in the queue until its updateend, so a rejected append is never
   * dropped: a later seek or startstreaming can try the same bytes again.
   */
  const msePump = () => {
    const st = mse.current;
    if (!st || !st.buffer || st.working || st.buffer.updating) return;
    const next = st.queue[0];
    if (!next) return;
    st.working = true;
    try {
      st.buffer.appendBuffer(next.bytes as unknown as BufferSource);
      debugLog('append', `${next.note} · appended`);
    } catch (error) {
      st.working = false;
      st.appendFailed = true;
      // The queue head stays in place, so these bytes are not lost. Neither kind of MSE
      // turns a rejected append into a download of every chunk: the error says what
      // happened and a seek (or startstreaming on a managed source) retries the append.
      debugLog('error', `${st.managed ? 'ManagedMediaSource' : 'MediaSource'} append rejected — ${errorMessage(error)}`);
      setError(
        `A ${st.audioOnly ? 'audio' : 'video'} chunk could not be buffered (${errorMessage(error)}). The video was not downloaded automatically; seek to try again.`
      );
      return;
    }
    st.buffer.onupdateend = () => {
      st.working = false;
      st.appendFailed = false;
      if (st.queue[0] === next) {
        st.queue.shift();
        if (next.index !== undefined) st.appended.add(next.index);
      }
      msePump();
    };
  };
  const mseAppend = (bytes: Uint8Array, note: string, index?: number) => {
    const st = mse.current;
    if (!st) return;
    st.queue.push({ bytes, note, index });
    msePump();
  };

  /** Append downloaded chunks strictly in timeline order (a seek sets the cursor). */
  const mseFlush = (st: NonNullable<typeof mse.current>) => {
    if (!alive.current || mse.current !== st) return;
    while (st.appended.has(st.nextAppend)) st.nextAppend++;
    for (;;) {
      const ready = st.fetched.get(st.nextAppend);
      if (!ready) return;
      st.fetched.delete(st.nextAppend);
      mseAppend(ready.bytes, ready.note, st.nextAppend);
      st.nextAppend++;
    }
  };

  /**
   * Stops the parallel batch from the old playhead. Its rejected chunk walks release the
   * requests that are no longer buffered, so the new playhead's window can fetch them
   * immediately instead of waiting for the aborted walkers to reject first.
   */
  const abortBatch = () => {
    batchAbort.current?.abort();
    batchAbort.current = null;
    const st = mse.current;
    if (st) {
      for (const index of batchIndices.current) {
        if (!st.fetched.has(index) && !st.appended.has(index) && !st.queue.some((entry) => entry.index === index)) {
          st.requested.delete(index);
        }
      }
    }
    batchIndices.current = [];
  };

  /**
   * One chunk a moment needs: fetched (verified against the tree) and buffered for its
   * place in the timeline. `stillCurrent` is false after a newer seek (or invalidation):
   * the bytes are dropped rather than appended behind the new playhead. `priority` is the
   * chunk being sought: it may join a window fetch that is already in flight for the same
   * chunk, even though `requested` already holds the index. Returns the downloaded bytes
   * (for the aggregate throughput estimate; 0 when nothing new was downloaded).
   */
  const mseWant = async (
    index: number,
    id: string,
    stillCurrent?: () => boolean,
    priority = false,
    signal?: AbortSignal
  ): Promise<number> => {
    const st = mse.current;
    if (!alive.current || !st) return 0;
    const live = () => alive.current && mse.current === st && (!stillCurrent || stillCurrent());
    const settled = () => st.appended.has(index) || st.queue.some((entry) => entry.index === index) || st.fetched.has(index);
    if (priority) {
      if (settled()) {
        mseFlush(st);
        return 0;
      }
    } else if (st.requested.has(index)) {
      return 0;
    }
    st.requested.add(index); // before the fetch: nobody fetches the same chunk twice
    try {
      // A seek target bypasses the shared in-flight map: the old window may be aborted
      // at the same moment, and a fresh target fetch must survive that abort.
      const block = await fetchChunk(nodeId, file, index, id, stillCurrent, signal, priority);
      if (!live()) {
        // A seek moved the playhead while this window was fetching: never append a chunk
        // behind it. Keep requested if another current fetch already buffered the index.
        // An aborted batch's indices were already released by abortBatch(); a late
        // resolver must not clear a request the new window has since started for one.
        if (!signal?.aborted && !settled()) st.requested.delete(index);
        debugLog('chunk', `chunk ${index} dropped — the playhead moved before it arrived`);
        return 0;
      }
      // Another path (the seek target) may have buffered/appended this same chunk while
      // this window was joining its in-flight fetch. Never append it twice.
      if (settled()) return 0;
      // The debug log names every segment that reaches the browser: which chunk, how
      // many bytes, and where it sits on the timeline — that is where a stop shows up.
      let at = '?';
      try {
        const first = webmClusters(block)[0];
        if (first) at = String(readClusterTimecode(first));
      } catch {
        // not a WebM segment (a frames-mode stream plays elsewhere)
      }
      st.requested.add(index);
      st.fetched.set(index, { bytes: block, note: `chunk ${index} · ${block.length} bytes · first cluster t=${at}` });
      mseFlush(st);
      return block.length;
    } catch (error) {
      // A failed request is not a buffered chunk: the next window may retry it. Do not
      // erase an index that another still-current fetch already buffered/appended, and
      // let an explicitly aborted batch leave its released indices to the new window.
      if (!signal?.aborted && !settled()) st.requested.delete(index);
      throw error;
    }
  };

  /**
   * One ordered prefetch window for one MediaSource. A batch of chunks is requested in
   * parallel (up to 12 at once, so the default 60 s / 5 s window starts in one burst) while
   * mseFlush still appends them in timeline order. Before every batch the window is
   * recomputed from the live playhead and playback speed, so nothing behind the playhead
   * is requested and steady playback keeps filling proportionally to the playback rate.
   * The scheduler never overlaps two window runs.
   */
  const mseWindowRun = async (st: NonNullable<typeof mse.current>, at: number, id: string, isCurrent: () => boolean) => {
    const live = () => alive.current && mse.current === st && isCurrent();
    if (!live()) return;
    // A managed source tells us when it wants data (startstreaming) and when it has
    // enough (endstreaming); fetching during the quiet stretch would defeat that.
    if (st.managed && (!st.ready || !mmsStreaming.current)) return;
    // 60 s ahead at 1× is 60 s of media, but at 2× the viewer consumes it in 30 s. Scale
    // the window by playbackRate so the buffer covers the same wall-clock time.
    const playbackRate = Math.max(0.25, Number(video.current?.playbackRate) || 1);
    const ahead = Math.max(meta.chunkSeconds, prefetchSeconds * playbackRate);
    let loggedRange = '';
    while (live()) {
      if (st.managed && !mmsStreaming.current) return;
      const v = video.current;
      const playhead = v && Number.isFinite(v.currentTime) ? v.currentTime : at;
      const from = chunkAt(meta, playhead);
      const to = Math.min(meta.chunkCount - 1, chunkAt(meta, playhead + ahead));
      const missing: number[] = [];
      for (let index = from; index <= to; index++) {
        if (!st.requested.has(index)) missing.push(index);
      }
      const range = `${from}–${to}`;
      if (range !== loggedRange) {
        // The count is what is left in the window, before this pass launches its batch.
        debugLog('fetch', `window chunks ${range} for ${id} (${missing.length} missing, up to 12 parallel)`);
        loggedRange = range;
      }
      if (!missing.length) return;
      // Start a burst of chunk walks. Each chunk walk is itself sequential (a Merkle
      // path), but 12 at once is what turns the old serial network timeline into a
      // parallel one; appends remain ordered through st.fetched + mseFlush.
      const batch = missing.slice(0, 12);
      const controller = new AbortController();
      batchAbort.current?.abort();
      batchAbort.current = controller;
      batchIndices.current = batch;
      const startedAt = performance.now();
      const results = await Promise.allSettled(batch.map((index) => mseWant(index, id, isCurrent, false, controller.signal)));
      const elapsed = Math.max(1, performance.now() - startedAt);
      if (batchAbort.current === controller) batchAbort.current = null;
      // A newer seek may already have installed its own batch while this old allSettled
      // was unwinding; only clear the indices if they are still ours.
      if (batchIndices.current === batch) batchIndices.current = [];
      const bytes = results.reduce((total, result) => total + (result.status === 'fulfilled' ? result.value : 0), 0);
      if (live() && bytes > 0) {
        qualitySamples.current.push({ bytes, ms: elapsed });
        if (qualitySamples.current.length > 4) qualitySamples.current.shift();
      }
      const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failure && live()) throw failure.reason;
      if (!live()) return;
      // Auto quality: aggregate bytes per second over the recent parallel batches (not a
      // single chunk's latency) decides whether the next window should step down.
      if (autoRef.current && qualitySamples.current.length) {
        const totalBytes = qualitySamples.current.reduce((total, sample) => total + sample.bytes, 0);
        const totalMs = qualitySamples.current.reduce((total, sample) => total + sample.ms, 0);
        const bytesPerSecond = totalMs > 0 ? totalBytes / (totalMs / 1000) : 0;
        // Auto quality only steps among rows of the active row's kind (chooseLowerVvshQuality
        // keeps video rows and audio-only rows separate), so it never turns a video into audio.
        const lower = chooseLowerVvshQuality(meta.bitrates, active.current, bytesPerSecond, playbackRate);
        const switchQuality = switchToRef.current;
        if (lower && switchQuality) {
          debugLog(
            'quality',
            `auto — ${Math.round(bytesPerSecond / 1024)} KiB/s at ${playbackRate.toFixed(2)}×, ${active.current} → ${lower}`
          );
          void switchQuality(lower, video.current?.currentTime ?? at).catch((error) => {
            // A failed quality change must not become an unhandled rejection; surface it
            // only if this source is still the one being played.
            if (alive.current && mse.current === st) setError(errorMessage(error));
          });
          return;
        }
      }
      // If the window had more missing chunks than one batch, loop and recompute from
      // the (possibly advanced) playhead; already-requested chunks are skipped.
    }
  };

  /** Request a prefetch window: the scheduler keeps only the newest request and runs
      it after the active drain; each window requests its missing chunks in parallel and
      appends them in timeline order. */
  const mseWindow = async (at: number, id: string) => {
    const st = mse.current;
    const scheduler = windowScheduler.current;
    if (!alive.current || !st || !scheduler) return;
    await scheduler(at, id);
  };
  /** A window that fails after its source was replaced must not report over the newer one. */
  const mseWindowFailed = (error: unknown, forSource: typeof mse.current) => {
    if (mse.current === forSource) setError(errorMessage(error));
  };

  /** Opens a MediaSource for one encoding and plays from a moment of the video at once. */
  const mseOpen = async (id: string, at: number) => {
    const rendition = renditionFor(id);
    const choice = choiceFor(rendition);
    if (!choice.ok) {
      setError(`This browser cannot play this encoding in chunks: ${choice.reason}`);
      return;
    }
    const managedMode = choice.kind === 'managed';
    const mime = choice.mime;
    const source = new choice.ctor() as MediaSource;
    const st = {
      source,
      buffer: null as SourceBuffer | null,
      initHash: rendition.initHash ?? '',
      mime,
      managed: managedMode,
      audioOnly: rendition.audioOnly === true,
      requested: new Set<number>(),
      appended: new Set<number>(),
      fetched: new Map<number, { bytes: Uint8Array; note: string }>(),
      nextAppend: chunkAt(meta, at),
      queue: [] as { bytes: Uint8Array; note: string; index?: number }[],
      working: false,
      /** The last append was rejected; the queue head is still there for a retry. */
      appendFailed: false,
      ready: false,
    };
    mse.current = st;
    qualitySamples.current = [];
    // Every window request for this source goes through one ordered scheduler. The old
    // scheduler's in-flight drain sees mse.current !== its source and exits; its pending
    // requests are irrelevant now. On a seek within this source, the newest request
    // replaces older pending ones.
    windowScheduler.current = createVvshWindowScheduler(async (at, id, context) => {
      try {
        await mseWindowRun(st, at, id, context.isCurrent);
      } catch (error) {
        // A seek invalidated this window: its failure (or its bytes) belong to the old
        // playhead and must not flash an error or report over the newer seek.
        if (context.isCurrent() && alive.current && mse.current === st) throw error;
        debugLog('fetch', `ignored stale window failure: ${errorMessage(error)}`);
      }
    });
    mmsStreaming.current = false;
    // The events must be in place before the source is given to the element, or the
    // first startstreaming could be missed. On a managed source there is no fallback
    // to the assembled file: leave the browser without chunks and it must report why.
    const managed = managedMode ? (source as unknown as ManagedMediaSourceLike) : null;
    if (managed) {
      managed.addEventListener('startstreaming', () => {
        if (mse.current !== st || !alive.current) return;
        mmsStreaming.current = true;
        const v = video.current;
        debugLog('stream', `startstreaming — filling the window from ${(v?.currentTime ?? at).toFixed(1)}s`);
        if (!st.ready) return; // the playhead chunk is still on its way; mseOpen asks for the window itself
        msePump(); // retry a chunk whose append was rejected earlier, without fetching it again
        void mseWindow(v?.currentTime ?? at, active.current).catch((error) => mseWindowFailed(error, st));
      });
      managed.addEventListener('endstreaming', () => {
        if (mse.current !== st) return;
        mmsStreaming.current = false;
        debugLog('stream', 'endstreaming — enough buffered, holding further chunk fetches');
      });
    }
    // WebKit only lets ManagedMediaSource stream chunks when AirPlay/remote playback is
    // off; without this the element may take the source but never fetch from it. This
    // must be set on the element before the managed source is loaded into it.
    const element = video.current;
    if (managed && element) {
      element.disableRemotePlayback = true;
      debugLog('play', 'ManagedMediaSource — remote playback disabled so the browser streams chunks');
    }
    swapVideoUrl(URL.createObjectURL(source));
    await new Promise<void>((resolve, reject) => {
      // If the browser never opens the stream, give up quickly. On a classic source the
      // assembled file can take over; a managed source reports the failure instead of
      // downloading every chunk behind the viewer's back. ManagedMediaSource extends
      // MediaSource, but its open event is listened for rather than assigned.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onOpen = () => {
        if (timer !== undefined) clearTimeout(timer);
        source.removeEventListener('sourceopen', onOpen);
        resolve();
      };
      source.addEventListener('sourceopen', onOpen, { once: true });
      timer = setTimeout(() => {
        source.removeEventListener('sourceopen', onOpen);
        reject(new Error('The browser would not open the video stream'));
      }, 4000);
    });
    if (!st || mse.current !== st) return;
    if (managed?.streaming) mmsStreaming.current = true;
    // Attaching the buffer is still part of opening the source; if even that fails the
    // caller tears the source down and a later attempt can open a fresh one.
    source.duration = meta.totalSeconds;
    st.buffer = source.addSourceBuffer(mime);
    st.buffer.onerror = () => {
      if (mse.current !== st) return;
      setError(`The browser rejected a ${st.audioOnly ? 'audio' : 'video'} chunk while buffering it`);
    };
    // From here on the source is open: a failure fetching or appending the first chunks
    // is recoverable (a seek retries it), so keep mse.current instead of tearing the
    // source down — and never turn it into a download of every chunk.
    try {
      const init = Uint8Array.from(await ensureInit(id));
      if (mse.current !== st) return;
      mseAppend(init, 'init segment');
      // The chunk being played goes first, always; it fetches fresh so an aborted old
      // window cannot take the new source's target down with it.
      await mseWant(chunkAt(meta, at), id, undefined, true);
      if (mse.current !== st) return;
      st.ready = true;
      // This source has now positioned itself: the explicit seek is resolved. If the viewer
      // paused while the chunk was in flight, startPlayback keeps it paused.
      if (pendingSeek.current === at) pendingSeek.current = null;
      const v = video.current;
      if (v) {
        v.currentTime = at;
        startPlayback(v);
      }
      void mseWindow(at, id).catch((error) => mseWindowFailed(error, st)); // and then only what runs ahead of it
    } catch (error) {
      // A newer seek has replaced this source: its failure is no longer the player's.
      if (mse.current !== st) return;
      if (pendingSeek.current === at) pendingSeek.current = null;
      debugLog('error', `MediaSource: ${errorMessage(error)}`);
      setError(
        `The video chunks could not play: ${errorMessage(error)}.` +
          (managedMode ? ` ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}. The video was not downloaded automatically; seek to try again.` : ' Seek to try again.')
      );
    }
  };
  // 'auto' (the default) keeps the best encoding the measured download speed can carry.
  // Start on the highest video row when there is one; audio-only rows are chosen explicitly.
  const [rendition, setRendition] = useState<string>(() => {
    if (defaultQuality === 'highest') return defaultRendition.id;
    if (defaultQuality === 'lowest') return defaultLowestRendition.id;
    return 'auto';
  });
  const active = useRef(rendition === 'auto' ? defaultRendition.id : rendition);
  const autoRef = useRef(rendition === 'auto');

  const [seconds, setSeconds] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [fetched, setFetched] = useState(0);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  playingRef.current = playing;
  const [error, setError] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const queue = useRef<Promise<void>>(Promise.resolve()); // (unused now that fetching runs in parallel lanes)
  const shell = useRef<HTMLDivElement | null>(null);
  // The assembled-file fallback, once: when media segments cannot continue (a rejected
  // append, or a chunk border the browser will not cross) the whole stream plays as one
  // file instead — the video goes on rather than stopping at the border.
  const fallback = useRef(false);
  const stallTimer = useRef<number>(0);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const scrubResume = useRef(false);
  const staleUrls = useRef<string[]>([]);
  /** Point the element at a new source; the source load's pause is not the viewer's. */
  const swapVideoUrl = (url: string) => {
    metadataReady.current = false;
    swappingSource.current = true;
    setVideoUrl((old) => {
      if (old) staleUrls.current.push(old);
      return url;
    });
  };
  /** A play/resume continues on the chunks already buffered and asks for the window. */
  const refreshChunkFlow = () => {
    if (!alive.current || native.current || fallback.current) return;
    const st = mse.current;
    if (!st) return;
    if (st.managed) mmsStreaming.current = true;
    msePump();
    if (!st.ready) return;
    const at = video.current?.currentTime ?? seconds;
    void mseWindow(at, active.current).catch((error) => mseWindowFailed(error, st));
  };
  // The prefetch window is proportional to playback speed; when that changes, ask for
  // the window again immediately instead of waiting for the next timeupdate.
  useEffect(() => {
    refreshChunkFlow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rate]);
  const [downloadPct, setDownloadPct] = useState<number | null>(null);
  // One open panel at a time (speed / sound / download): it fades away a second after the
  // pointer leaves it and closes when anything outside is clicked.
  const [panel, setPanel] = useState<'speed' | 'sound' | 'download' | 'quality' | null>(null);
  panelRef.current = panel;
  const panelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlsBox = useRef<HTMLDivElement | null>(null);
  const skipSeconds = state?.settings?.vvshSkipSeconds ?? 10;
  // Leaving the page stops every in-flight fetch: nothing keeps asking for chunks.
  useEffect(() => {
    setDebugLogs(Boolean(state?.settings.debugLogs));
    const url = nativeFor(active.current);
    if (url) {
      native.current = url;
      debugLog('play', 'range streaming on — the browser fetches only the byte ranges a seek needs');
      swapVideoUrl(url);
    }
    // One probe per mount, before any playback starts, so a device log still says which
    // constructors existed and how they answered even when playback fails later.
    if (!probeLogged.current) {
      probeLogged.current = true;
      const chosenPath = url ? 'range streaming (native <video> source)' : sourceChoice.ok ? `${sourceChoice.kind} MediaSource` : 'none';
      const other =
        sourceChoice.ok
          ? sourceChoice.kind === 'classic'
            ? 'ManagedMediaSource not used: classic MediaSource is supported and preferred'
            : 'classic MediaSource rejected: it could not play this stream'
          : 'neither MediaSource nor ManagedMediaSource can play this stream';
      const canPlay = mseMime
        ? `returned "${video.current?.canPlayType(mseMime) ?? ''}"`
        : 'not called (the stream declares no WebM codecs)';
      debugLog(
        'play',
        `media source probe: ${sourceChoice.probe}; <video>.canPlayType(${mseMime || '—'}) ${canPlay}; chosen path: ${chosenPath}; ${other}; ${sourceChoice.reason}` +
          (mmsOnly || !sourceChoice.ok ? `; ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}` : '')
      );
    }
    if (ios) {
      debugLog(
        'play',
        'iPhone/iPad layout — native <video controls> on the picture, VibeShare controls below it; fullscreen via the WebKit video API'
      );
    }
    return () => {
      savePosition(true);
      alive.current = false;
      playIntent.current = false;
      pendingSeek.current = null;
      abortBatch();
      window.clearTimeout(stallTimer.current);
      // Dropping the element is not enough: the browser keeps its media loader (and the
      // range requests behind it) running after the node is gone. Taking the source off
      // stops every byte of it at once — leaving the page fetches nothing further.
      const v = video.current;
      if (v) {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
      mse.current = null;
      windowScheduler.current = null;
      mmsStreaming.current = false;
      metadataReady.current = false;
      swappingSource.current = false;
      for (const url of staleUrls.current) URL.revokeObjectURL(url);
      staleUrls.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // How wide the scrub preview popup shows: the viewer's choice. The images themselves
  // are captured and sized by the publisher — that is recorded in the file.
  const scrubWidth = Math.min(640, Math.max(80, Number(state?.settings?.vvshScrubWidth ?? 220)));

  const keepPanel = useCallback((name: 'speed' | 'sound' | 'download' | 'quality') => {
    if (panelTimer.current) clearTimeout(panelTimer.current);
    setPanel(name);
  }, []);
  const releasePanel = useCallback(() => {
    if (panelTimer.current) clearTimeout(panelTimer.current);
    panelTimer.current = setTimeout(() => setPanel(null), 1000);
  }, []);

  useEffect(() => {
    const onDocumentDown = (event: MouseEvent) => {
      if (panel && controlsBox.current && !controlsBox.current.contains(event.target as Node)) setPanel(null);
    };
    document.addEventListener('mousedown', onDocumentDown);
    return () => document.removeEventListener('mousedown', onDocumentDown);
  }, [panel]);

  // Left/right arrows skip through the video; the skip length is in Settings.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      event.preventDefault();
      const v = video.current;
      if (!v) return;
      const at = Math.max(0, Math.min(meta.totalSeconds, v.currentTime + (event.key === 'ArrowRight' ? skipSeconds : -skipSeconds)));
      setSeconds(at);
      void playFrom(at);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skipSeconds, meta.totalSeconds]);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [full, setFull] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** May the overlay fade now? Only while playing, on a non-iOS layout, and while the
      viewer is not scrubbing, holding a control, hovering the panel or in a menu. */
  const mayHide = useCallback(
    () =>
      nativeControlsMayHide({
        playing: playingRef.current,
        ios,
        scrubbing: scrubbingRef.current,
        panelOpen: panelRef.current !== null,
        overControls: overControlsRef.current,
        pressing: pressingRef.current,
      }),
    [ios]
  );

  /** The controls fade out while playing when the viewer is idle; any interaction wakes
      them and resets the timer. A paused player never hides its controls. */
  const wake = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
    if (!mayHide()) return;
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null;
      if (mayHide()) setControlsVisible(false);
    }, 2600);
  }, [mayHide]);

  useEffect(() => () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
  }, []);

  useEffect(() => {
    wake();
  }, [playing, scrubbing, panel, full, wake]);

  // Scrolling or touching anywhere on the page counts as activity: the VibeShare controls
  // must not vanish under the viewer while they are reading or scrolling the page, and a
  // button press pins them until the pointer is released. Listen in capture so a control
  // that stops propagation cannot swallow the wake-up.
  useEffect(() => {
    const activity = () => wake();
    const press = () => {
      pressingRef.current = true;
      wake();
    };
    const release = () => {
      pressingRef.current = false;
      wake();
    };
    const blur = () => {
      pressingRef.current = false;
      wake();
    };
    window.addEventListener('scroll', activity, { passive: true, capture: true });
    window.addEventListener('wheel', activity, { passive: true, capture: true });
    window.addEventListener('touchstart', activity, { passive: true, capture: true });
    window.addEventListener('touchmove', activity, { passive: true, capture: true });
    window.addEventListener('pointermove', activity, { passive: true, capture: true });
    window.addEventListener('pointerdown', press, { capture: true });
    window.addEventListener('pointerup', release, { capture: true });
    window.addEventListener('pointercancel', release, { capture: true });
    window.addEventListener('click', activity, { capture: true });
    window.addEventListener('keydown', activity);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('scroll', activity, { capture: true } as EventListenerOptions);
      window.removeEventListener('wheel', activity, { capture: true } as EventListenerOptions);
      window.removeEventListener('touchstart', activity, { capture: true } as EventListenerOptions);
      window.removeEventListener('touchmove', activity, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointermove', activity, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointerdown', press, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointerup', release, { capture: true } as EventListenerOptions);
      window.removeEventListener('pointercancel', release, { capture: true } as EventListenerOptions);
      window.removeEventListener('click', activity, { capture: true } as EventListenerOptions);
      window.removeEventListener('keydown', activity);
      window.removeEventListener('blur', blur);
    };
  }, [wake]);

  useEffect(() => {
    const onFull = () => {
      // iPhone/iPad fullscreen is the video element's native player; its own WebKit events
      // below track it, not the page-level fullscreen API.
      if (ios) return;
      const isFull = Boolean(document.fullscreenElement);
      setFull(isFull);
      if (isFull) wake();
    };
    document.addEventListener('fullscreenchange', onFull);
    return () => document.removeEventListener('fullscreenchange', onFull);
  }, [ios, wake]);

  // On iPhone/iPad the fullscreen button asks the video element itself to go fullscreen.
  // Keep the button state in step with that native player, whether it was entered by the
  // button or by the native controls' own fullscreen button.
  useEffect(() => {
    const v = video.current;
    if (!v || !ios) return;
    const onBegin = () => {
      setFull(true);
      wake();
      debugLog('play', 'webkitbeginfullscreen — entered the native iPhone/iPad fullscreen player');
    };
    const onEnd = () => {
      setFull(false);
      debugLog('play', 'webkitendfullscreen — left the native iPhone/iPad fullscreen player');
    };
    v.addEventListener('webkitbeginfullscreen', onBegin);
    v.addEventListener('webkitendfullscreen', onEnd);
    return () => {
      v.removeEventListener('webkitbeginfullscreen', onBegin);
      v.removeEventListener('webkitendfullscreen', onEnd);
    };
  }, [ios, wake]);

  // Streamed chunks only: the browser either range-streams the file or gets media
  // segments appended — and if the segments will not continue past a chunk border, the
  // whole stream plays as one assembled file (the fallback above) rather than stopping.

  /** Moves playback to another encoding without stopping it. */
  const switchTo = useCallback(
    async (id: string, at: number) => {
      if (native.current) {
        // A range stream: quality change is a new URL picked up at the same moment.
        const v = video.current;
        const here = v?.currentTime ?? at;
        active.current = id;
        if (!autoRef.current) setRendition(id);
        const url = nativeFor(id);
        if (url) {
          native.current = url;
          // The new range URL needs its metadata before it can be positioned; keep the
          // intended moment for that event. A viewer pause clears it again.
          pendingSeek.current = here;
          debugLog('play', `quality ${id} — range stream continues at ${here.toFixed(1)}s`);
          swapVideoUrl(url);
        }
        return;
      }
      if (mseOk) {
        // Each row has its own codec list/MIME; refuse a row this browser cannot play
        // instead of opening a SourceBuffer that will reject every chunk.
        const choice = choiceFor(renditionFor(id));
        if (!choice.ok) {
          setError(`This browser cannot play this encoding: ${choice.reason}`);
          return;
        }
        // Segments from the new encoding simply carry on at the playhead; playFrom opens
        // the right SourceBuffer (reopening when init or MIME changes) for this row.
        active.current = id;
        if (!autoRef.current) setRendition(id);
        await playFrom(at);
        return;
      }
      active.current = id;
      if (!autoRef.current) setRendition(id);
      // Streamed chunks only — there is no assembled-file path to fall back to.
      setError('This stream cannot change quality here: it predates chunk streaming. Re-publish or re-convert it.');
    },
    [meta]
  );

  switchToRef.current = switchTo;

  /** From one moment of the video: fetch what is missing up to it, then play there. */
  const playFrom = useCallback(
    async (at: number, initial = false) => {
      // The initial open starts at 0 and sets no pending seek: metadata arriving after the
      // viewer has already started playing must not seek back to the beginning. Explicit
      // seeks (and a quality change) carry their position until it is applied.
      pendingSeek.current = initial ? null : at;
      // An old stall timer must not switch to the whole-file fallback while the new
      // seek target is still being fetched.
      window.clearTimeout(stallTimer.current);
      // Cancel any parallel batch from the previous playhead. The target fetch below is
      // a fresh request, so it cannot be killed by this abort.
      abortBatch();
      if (native.current) {
        debugLog('seek', `seek to ${at.toFixed(1)}s — range streaming: only the bytes this seek needs are fetched`);
        const v = video.current;
        if (v) {
          v.currentTime = at;
          if (metadataReady.current && pendingSeek.current === at) pendingSeek.current = null;
          startPlayback(v);
        }
        return;
      }
      // The row being played decides the MSE codec list and MIME. For a mixed file the
      // default video row may be playable while an audio-only row needs a different
      // SourceBuffer type (or even a different constructor); that is resolved per row.
      const want = renditionFor(active.current);
      const wantChoice = choiceFor(want);
      debugLog(
        'seek',
        `seek to ${at.toFixed(1)}s → chunk ${chunkAt(meta, at)}` +
          (wantChoice.ok
            ? ` · sparse: this chunk plus the ${prefetchSeconds}s window ahead`
            : ` · ${meta.codec} cannot play this encoding in chunks on this browser — it will not be downloaded whole`)
      );
      if (mseOk) {
        if (!wantChoice.ok) {
          pendingSeek.current = null;
          debugLog('play', `no chunk path for ${want.id}: ${wantChoice.reason}`);
          setError(
            `This browser cannot play this encoding in chunks: ${wantChoice.reason}. ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}. It was not downloaded automatically; pick another encoding or re-publish/re-convert it.`
          );
          return;
        }
        // Sparse playback: the chunk that moment needs goes first, and only the window
        // ahead follows — nothing between the old position and the new one is fetched.
        setError(null);
        // Every explicit seek starts a new epoch: any window drain still walking the old
        // playhead sees isCurrent()/still() false and cannot request or append chunks
        // behind the new position.
        const seek = ++seekEpoch.current;
        const still = () => alive.current && seekEpoch.current === seek;
        windowScheduler.current?.invalidate();
        const st = mse.current;
        const playNow = () => {
          const v = video.current;
          if (v) {
            v.currentTime = at;
            if (pendingSeek.current === at) pendingSeek.current = null;
            startPlayback(v);
          }
        };
        // A source whose first chunks never finished opening is not ready: sourceopen has
        // already passed, so resuming it would wait for a window it can never request.
        // Reopen instead; the old source's listeners and loops ignore it once mse.current
        // points at the new source.
        if (vvshSourceNeedsReopen(st, want.initHash ?? '', wantChoice.mime)) {
          const attempt = ++openAttempt.current;
          try {
            await mseOpen(active.current, at);
          } catch (error) {
            // Only opening the source is fatal here (constructor, sourceopen, buffer
            // creation); a later failure inside mseOpen keeps the source for a retry.
            debugLog('error', `MediaSource: ${errorMessage(error)}`);
            // A failed open must not tear down or report over a source a newer seek has
            // already started opening, or after the page was left; only the attempt that
            // still owns the open acts.
            if (!alive.current || openAttempt.current !== attempt) return;
            if (pendingSeek.current === at) pendingSeek.current = null;
            mse.current = null;
            mmsStreaming.current = false;
            setError(
              `The chunks could not play: ${errorMessage(error)}.` +
                (wantChoice.kind === 'managed'
                  ? ` ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}. The video was not downloaded automatically; seek to try again.`
                  : ' Seek to try again.')
            );
            return;
          }
          setFetched(mse.current?.appended.size ?? 0);
          return;
        }
        // The reopen branch above covers a missing source; this keeps the resume on a known one.
        if (!st) return;
        // The seek target becomes the next append position; chunks still buffered behind
        // it stay unappended and any already-appended ones are skipped by mseFlush.
        st.nextAppend = chunkAt(meta, at);
        mseFlush(st);
        try {
          // The seek target is a priority fetch: if an invalidated old window is already
          // fetching this same chunk, join it instead of treating the index as "requested"
          // and leaving the new playhead waiting. A stale old waiter drops its append.
          await mseWant(chunkAt(meta, at), active.current, still, true);
          if (!still() || mse.current !== st) return;
          if (st.managed) {
            // An explicit seek is fresh demand: after endstreaming, fetch the target and
            // the window ahead without waiting for a startstreaming/waiting event. A later
            // endstreaming still turns this off, and mseWindow rechecks the flag per chunk.
            st.ready = true;
            mmsStreaming.current = true;
          }
          playNow();
          msePump(); // a chunk whose append was rejected is retried from the queue, not refetched
          void mseWindow(at, active.current).catch((error) => mseWindowFailed(error, st));
        } catch (error) {
          // A newer seek has replaced this source: its fetch failure is no longer the player's.
          if (!still() || mse.current !== st) return;
          if (pendingSeek.current === at) pendingSeek.current = null;
          // A fetch or resume failure is recoverable: keep the source (and the chunks
          // already buffered) so seeking again resumes instead of opening a new one.
          debugLog('error', `MediaSource: ${errorMessage(error)}`);
          setError(
            `The chunks could not be fetched or resumed: ${errorMessage(error)}.` +
              (st.managed ? ' The video was not downloaded automatically; seek to try again.' : ' Seek to try again.')
          );
          return;
        }
        setFetched(mse.current?.appended.size ?? 0);
        return;
      }
      // Streamed chunks only: if neither range streaming nor media segments can serve
      // this stream on this browser, say so — it is never downloaded whole instead.
      pendingSeek.current = null;
      const noChoice = choiceFor(renditionFor(active.current));
      debugLog('play', `no chunk path: ${noChoice.reason}`);
      setError(
        `This browser cannot play this stream in chunks: ${noChoice.reason}. ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}. It was not downloaded automatically; re-publish or re-convert the video to make it streamable.`
      );
    },
    [meta, mseOk, prefetchSeconds]
  );

  /**
   * The fallback when media segments will not continue: every chunk of the current
   * encoding is fetched (each one verified) and patched into one plain WebM file here,
   * which plays from the moment that was reached. The cause goes to the debug log so a
   * report can name why the sparse path gave up.
   */
  const playAssembled = async (at: number, cause: string) => {
    if (fallback.current || !alive.current) return;
    // Defence in depth: a managed source must never turn into an all-chunks download,
    // and neither kind of MSE does so after a rejected append (the chunk is retried).
    const activeSource = mse.current;
    if (activeSource?.managed || activeSource?.appendFailed || (!activeSource && mmsOnly)) {
      debugLog('fallback', `refusing assembled file (${cause}): chunk streaming owns this stream`);
      setError(
        `The video could not continue from the chunks (${cause}). The video was not downloaded automatically; seek to try again.`
      );
      return;
    }
    fallback.current = true;
    window.clearTimeout(stallTimer.current);
    debugLog('fallback', `media segments stopped (${cause}) — continuing with the assembled file`);
    try {
      const chosen = meta.bitrates.find((entry) => entry.id === active.current) ?? meta.bitrates[0];
      const pieces: Uint8Array[] = [];
      for (let index = 0; index < meta.chunkCount; index++) {
        if (!alive.current) return;
        const answer = await api<{ data: string }>('/api/vvsh/chunk', {
          body: { nodeId, root: file.root, chunkCount: meta.chunkCount, index, rendition: chosen.id },
        });
        pieces.push(fromBase64url(answer.data));
        debugLog('fallback', `chunk ${index} + ${pieces[pieces.length - 1].length} bytes`);
      }
      const whole =
        meta.codec === 'vvsh-webm/1'
          ? assembleVvshWebm(await fetchObject(nodeId, chosen.initHash ?? ''), pieces, {
              chunkSeconds: meta.chunkSeconds,
              durationSeconds: meta.totalSeconds,
            })
          : exportVvshStream(pieces);
      const url = URL.createObjectURL(new Blob([Uint8Array.from(whole)], { type: meta.codec === 'vvsh-webm/1' ? (chosen.audioOnly ? 'audio/webm' : 'video/webm') : (meta.sourceMime ?? 'video/mp4') }));
      // Position the assembled file at the moment that was reached once its metadata is
      // known; whether it plays is still the viewer's intent (a pause clears that).
      pendingSeek.current = at;
      swapVideoUrl(url);
    } catch (error) {
      setError(`This video could not keep playing: ${errorMessage(error)}`);
    }
  };

  useEffect(() => {
    // Once, on open: resume the remembered position for this content/profile when it is
    // still resumable against this stream's real length. A nonzero start is handled as a
    // normal pending seek for the range-stream path and as a target for MSE.
    const target = positionRef.current;
    let resume = 0;
    if (target.contentId && target.profileId && target.settings) {
      const saved = readWatchPosition(target.profileId, target.contentId, target.settings);
      if (saved && isWatchPositionResumable(saved.position, meta.totalSeconds)) resume = saved.position;
    }
    void playFrom(resume, resume === 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the position when the page is hidden (mobile browsers may skip unmount cleanup).
  useEffect(() => {
    const onPageHide = () => savePosition(true);
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Changing encoding keeps the video playing — every encoding's buffer is kept. */
  const changeRendition = (value: string) => {
    const v = video.current;
    const at = v?.currentTime ?? seconds;
    if (value === 'auto') {
      autoRef.current = true;
      setRendition('auto');
      // 'auto' returns to the best video encoding the stream carries; audio-only rows are
      // selected explicitly, never switched to by Auto.
      const pick = defaultRendition.id;
      if (pick !== active.current) void switchTo(pick, at);
      return;
    }
    autoRef.current = false;
    void switchTo(value, at);
  };

  /** The viewer pressed play: keep the buffered chunks and start; onPlay refreshes demand. */
  const playPlayback = () => {
    playIntent.current = true;
    startPlayback();
  };
  /** The viewer pressed pause (or tapped the desktop video): this intent survives until play. */
  const pausePlayback = () => {
    playIntent.current = false;
    pendingSeek.current = null;
    scrubResume.current = false;
    video.current?.pause();
  };
  const togglePlayback = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused) playPlayback();
    else pausePlayback();
  };
  /** Release of the scrubber: seek to the chosen moment, resuming only if the drag held it. */
  const finishScrub = () => {
    const resume = scrubResume.current;
    scrubbingRef.current = false;
    setScrubbing(false);
    if (resume) playIntent.current = true;
    scrubResume.current = false;
    void playFrom(seconds);
  };
  const toggleFullscreen = () => {
    const v = video.current;
    if (ios) {
      if (!v) return;
      // Element.requestFullscreen() is rejected on iPhone; the video element's WebKit
      // fullscreen API is the supported path and uses the native player.
      const element = v as IosVideoElement;
      const action = vvshIOSFullscreenAction(element, full || element.webkitDisplayingFullscreen === true);
      if (action === 'unavailable') {
        debugLog('error', 'fullscreen: this WebKit build exposes neither webkitEnterFullscreen nor webkitSetPresentationMode');
        return;
      }
      debugLog('play', `fullscreen — ${action}`);
      try {
        if (action === 'webkitEnterFullscreen') element.webkitEnterFullscreen?.();
        else if (action === 'webkitExitFullscreen') element.webkitExitFullscreen?.();
        else if (action === 'webkitSetPresentationMode:fullscreen') element.webkitSetPresentationMode?.('fullscreen');
        else element.webkitSetPresentationMode?.('inline');
      } catch (error) {
        debugLog('error', `fullscreen: ${errorMessage(error)}`);
      }
      return;
    }
    if (full) void document.exitFullscreen();
    else void shell.current?.requestFullscreen();
  };

  const fmt = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const iconBtn: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: 'rgba(255,255,255,0.14)',
    color: '#fff',
    border: 'none',
    borderRadius: 6,
    padding: '5px 8px',
    cursor: 'pointer',
  };
  // On iPhone/iPad every row button is a square and the whole row stays on one line.
  // The size is a viewport-relative min(): it is 36px on a wide tablet and shrinks
  // proportionally as the screen narrows, with its Lucide icon sized in em.
  // All player formats use the same square, viewport-relative buttons/icons as the iOS
  // VibeShare row. Only the placement differs: overlay on desktop, in-flow below on iOS.
  const ctl = 'min(36px, 7vw)';
  const ctlBtn: CSSProperties = { ...iconBtn, width: ctl, height: ctl, minWidth: 0, padding: 0, gap: 0, justifyContent: 'center', flex: '0 0 auto', fontSize: ctl };
  const ctlIcon = '0.58em';
  const ctlGap = `calc(${ctl} * 0.22)`;
  const ctlInnerGap = `calc(${ctl} * 0.16)`;
  const panelBottom = `calc(${ctl} + 8px)`;
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3];
  const setSpeed = (value: number) => {
    setRate(value);
    if (video.current) video.current.playbackRate = value;
  };
  const toggleMute = () => {
    const v = video.current;
    if (!v) return;
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) v.volume = 0.6;
    setVolume(v.muted ? 0 : v.volume);
  };
  const downloadVideo = async (pick?: string) => {
    const chosen = pick ?? rendition;
    const chosenRendition = meta.bitrates.find((entry) => entry.id === chosen) ?? meta.bitrates[0];
    try {
      setError(null);
      setDownloadPct(0);
      // Fetch every chunk of the chosen encoding — each verified — and patch them
      // together here, with progress, instead of trusting one assembled response.
      const pieces: Uint8Array[] = [];
      for (let index = 0; index < meta.chunkCount; index++) {
        const answer = await api<{ data: string }>('/api/vvsh/chunk', {
          body: { nodeId, root: file.root, chunkCount: meta.chunkCount, index, rendition: chosenRendition.id },
        });
        pieces.push(fromBase64url(answer.data));
        setDownloadPct(Math.round(((index + 1) / meta.chunkCount) * 100));
      }
      const whole = file.meta.codec === 'vvsh-webm/1'
        ? assembleVvshWebm(await fetchObject(nodeId, chosenRendition.initHash ?? ''), pieces, { chunkSeconds: meta.chunkSeconds })
        : exportVvshStream(pieces);
      // Segmented output is WebM (audio/webm for an audio-only row); frames-mode keeps
      // the original source mime. The extension follows the row actually downloaded.
      const outputMime = meta.codec === 'vvsh-webm/1' ? (chosenRendition.audioOnly ? 'audio/webm' : 'video/webm') : (meta.sourceMime ?? 'video/mp4');
      const url = URL.createObjectURL(new Blob([Uint8Array.from(whole)], { type: outputMime }));
      const link = document.createElement('a');
      link.href = url;
      link.download = downloadName(name, outputMime);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDownloadPct(null);
    }
  };
  const downloadVvsh = () => {
    const url = URL.createObjectURL(new Blob([Uint8Array.from(serializeVvshFile(file))], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name.replace(/\.vvsh$/i, '')}.vvsh`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  // On iPhone/iPad the VibeShare controls sit in normal flow below the picture so the
  // native <video controls> are never covered; desktop keeps the overlay panel.
  const shellFull = full && !ios;
  const shellStyle: CSSProperties = shellFull
    ? {
        width: '100vw',
        height: '100vh',
        background: '#000',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        overflow: 'hidden',
        // The cursor only vanishes once the controls do, and only in fullscreen.
        cursor: !controlsVisible ? 'none' : 'auto',
      }
    : {
        position: 'relative',
        background: '#000',
        borderRadius: 8,
        overflow: 'hidden',
        cursor: ios || controlsVisible ? 'auto' : 'none',
        ...(ios ? { display: 'flex', flexDirection: 'column' as const } : {}),
      };
  const videoStyle: CSSProperties = {
    width: '100%',
    maxHeight: shellFull ? '100vh' : '80vh',
    objectFit: 'contain',
    display: 'block',
    backgroundColor: '#000',
    borderRadius: shellFull ? 0 : ios ? '8px 8px 0 0' : 8,
  };
  const controlsStyle: CSSProperties = ios
    ? {
        position: 'relative',
        padding: '10px 12px',
        background: '#151515',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        opacity: 1,
        pointerEvents: 'auto',
      }
    : {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        padding: '30px 12px 10px',
        background: 'linear-gradient(transparent, rgba(0,0,0,0.85))',
        opacity: controlsVisible ? 1 : 0,
        transition: 'opacity 0.25s',
        pointerEvents: controlsVisible ? 'auto' : 'none',
      };

  return (
    <div className="form-stack">
      <div ref={shell} onMouseMove={wake} onTouchStart={wake} style={shellStyle}>
        <video
          ref={video}
          src={videoUrl || undefined}
          poster={meta.previews?.images[0]}
          playsInline
          controls={ios}
          style={videoStyle}
          onClick={ios ? undefined : togglePlayback}
          onPlay={() => {
            playIntent.current = true;
            swappingSource.current = false;
            setPlaying(true);
            // Native controls bypass the VibeShare play button: a play here must refresh
            // managed-source demand too, so resuming continues from the buffered chunks.
            refreshChunkFlow();
            debugLog('play', 'play — playback intent set; buffered chunks continue and the chunk window is requested');
          }}
          onPlaying={() => {
            // Frames are moving again: whatever buffering was, it passed.
            window.clearTimeout(stallTimer.current);
            setPlaying(true);
          }}
          onWaiting={() => {
            const st = mse.current;
            if (!st || fallback.current) return;
            window.clearTimeout(stallTimer.current);
            if (st.managed) {
              // A managed source fetches only while it is "streaming": waiting means it
              // wants more of the window now. Treat that as demand and try again — the
              // queue head may be a chunk whose append was rejected earlier. It must
              // never be answered by downloading every chunk in its place.
              mmsStreaming.current = true;
              const v = video.current;
              const at = v?.currentTime ?? 0;
              debugLog('stream', `waiting — a managed source wants more data at ${at.toFixed(1)}s`);
              msePump();
              if (st.ready) {
                void mseWindow(at, active.current).catch((error) => mseWindowFailed(error, st));
              }
              return;
            }
            // Buffering is normal at the edges of what has been fetched; if playback does
            // not resume shortly while the video is not over, the sparse path is stuck at
            // a chunk border — continue with the assembled file instead of stopping there.
            // If the stall was a rejected append, retry the queued chunk instead: the
            // assembled file is only for a classic source that genuinely stalled.
            stallTimer.current = window.setTimeout(() => {
              const v = video.current;
              const current = mse.current;
              if (!v || !current || v.ended || v.paused || fallback.current) return;
              if (current.appendFailed) {
                debugLog('stream', 'waiting — retrying a chunk whose append was rejected');
                msePump();
                return;
              }
              if (pendingSeek.current !== null) {
                // A seek target (and possibly a reopen) is still on its way. Waiting
                // during that fetch is normal, not a chunk-border stall.
                debugLog('stream', 'waiting — a seek target is still being fetched, not falling back');
                return;
              }
              if (windowScheduler.current?.pending()) {
                // A slow chunk walk is a network wait, not a broken chunk border. Do
                // not switch to the all-chunk assembled fallback while a window is still
                // fetching; it will append and playback resumes.
                debugLog('stream', 'waiting — an ordered chunk window is still fetching, not falling back');
                return;
              }
              void playAssembled(v.currentTime, 'playback stalled at a chunk border');
            }, 4000);
          }}
          onPause={() => {
            setPlaying(false);
            window.clearTimeout(stallTimer.current);
            if (scrubbingRef.current) return; // the scrubber is holding playback still
            if (swappingSource.current) {
              // Loading a new source pauses the old one. That is not the viewer pausing:
              // let the pending play intent carry over to the new source.
              swappingSource.current = false;
              return;
            }
            // A pause from the viewer is absolute: no late metadata, managed-source event
            // or in-flight first chunk may call play() again until play is pressed.
            playIntent.current = false;
            pendingSeek.current = null;
            scrubResume.current = false;
            savePosition(true);
            debugLog('play', 'pause — playback intent cleared; late metadata or stream events cannot restart playback');
          }}
          onError={() => {
            // Streamed chunks only: there is no whole-file path to fall back to here.
            if (native.current || mse.current) return;
            setError('This stream could not play here. Re-publish or re-convert it to make it streamable.');
          }}
          onLoadedMetadata={() => {
            metadataReady.current = true;
            // A source-load pause event precedes metadata, so the swap flag has done its
            // job by now; clearing it here also covers loads that never fired that pause.
            swappingSource.current = false;
            for (const url of staleUrls.current) URL.revokeObjectURL(url);
            staleUrls.current = [];
            const v = video.current;
            if (!v) return;
            // Only an explicit seek/source change positions a non-MSE source here. The
            // initial open has no pending seek, and MSE positions itself after its target
            // chunk, so a late metadata event can never jump back to 0 or replay a pause.
            const decision = vvshMetadataSeek({
              pendingSeek: pendingSeek.current,
              chunkStreaming: mseOk && !fallback.current,
              scrubbing: scrubbingRef.current,
              playIntent: playIntent.current,
            });
            if (decision.seekTo === null) return;
            pendingSeek.current = null;
            v.currentTime = Math.min(decision.seekTo, v.duration || decision.seekTo);
            if (decision.play) startPlayback(v);
          }}
          onEnded={() => {
            // A streamed stream simply ends where its last chunk does. Nothing may start it
            // again until the viewer presses play; a native play button still sets intent.
            playIntent.current = false;
            setPlaying(false);
            const target = positionRef.current;
            if (target.contentId && target.profileId) clearWatchPosition(target.profileId, target.contentId);
            lastSavedAtRef.current = Date.now();
          }}
          onSeeked={() => savePosition(true)}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            window.clearTimeout(stallTimer.current);
            // The thumb follows the video only while the user is not holding it.
            if (!scrubbingRef.current) setSeconds(v.currentTime);
            savePosition();
            if (native.current) return; // the browser's readahead handles what comes next
            if (mseOk) {
              // Segmented: keep only the window around what is playing filled — the
              // chunks that hold it plus a configurable distance ahead, nothing else.
              // A managed source has said endstreaming: do not fetch until it asks again.
              const st = mse.current;
              if (!st?.managed || mmsStreaming.current) {
                void mseWindow(v.currentTime, active.current).catch((error) => mseWindowFailed(error, st));
              }
            }
          }}
        />
        {/* On desktop these rows overlay the picture; on iPhone/iPad they are a normal-flow
            panel below it, leaving the native video controls unobstructed. */}
        <div
          ref={controlsBox}
          onMouseMove={wake}
          onMouseEnter={() => {
            overControlsRef.current = true;
            wake();
          }}
          onMouseLeave={() => {
            overControlsRef.current = false;
            wake();
          }}
          style={controlsStyle}
        >
          {downloadPct !== null && (
            <div
              style={{ position: 'absolute', top: ios ? 2 : 22, left: 12, right: 12, height: 3, borderRadius: 2, background: 'rgba(255,255,255,0.22)' }}
              title={`Downloading… ${downloadPct}%`}
            >
              <div style={{ width: `${downloadPct}%`, height: '100%', borderRadius: 2, background: '#fff', transition: 'width 0.2s' }} />
            </div>
          )}
          <div style={{ position: 'relative', display: 'flex', alignItems: 'center', marginBottom: 6 }}>
            {scrubbing && previewAt(meta, seconds) && (
              <img
                src={previewAt(meta, seconds)}
                alt="Preview at this point"
                style={{
                  position: 'absolute',
                  bottom: 26,
                  left: `clamp(${Math.round(scrubWidth / 2)}px, ${(seconds / Math.max(1, meta.totalSeconds)) * 100}%, calc(100% - ${Math.round(scrubWidth / 2)}px))`,
                  transform: 'translateX(-50%)',
                  width: scrubWidth,
                  borderRadius: 6,
                  boxShadow: '0 2px 10px rgba(0,0,0,0.5)',
                  pointerEvents: 'none',
                  zIndex: 2,
                }}
              />
            )}
            <input
              type="range"
              min={0}
              max={meta.totalSeconds}
              step={0.1}
              value={seconds}
              aria-label="Seek"
              style={{ width: '100%', margin: 0, height: 26 }}
              onChange={(e) => {
                // Hold the video still while the knob is down; it resumes on release.
                if (!scrubbingRef.current) {
                  scrubResume.current = Boolean(video.current && !video.current.paused && playIntent.current);
                  // The drag supersedes any pending metadata position.
                  pendingSeek.current = null;
                  scrubbingRef.current = true;
                  setScrubbing(true);
                  video.current?.pause();
                }
                setSeconds(Number(e.target.value));
              }}
              onPointerUp={finishScrub}
              onPointerCancel={finishScrub}
              onKeyUp={finishScrub}
            />
          </div>
          <div className="row between" style={{ gap: ctlGap, alignItems: 'center', flexWrap: 'nowrap', width: '100%' }}>
            {/* Play + time stay together on the left; the rest are right-aligned after the
                available space. Extra/short width goes between these two groups. */}
            <div className="row" style={{ gap: ctlInnerGap, alignItems: 'center', flexWrap: 'nowrap', flex: '0 1 auto', minWidth: 0 }}>
              <button style={ctlBtn} title={playing ? 'Pause' : 'Play'} onClick={togglePlayback}>
                {playing ? <Pause size={ctlIcon} /> : <Play size={ctlIcon} />}
              </button>
              <span
                style={{
                  color: '#fff',
                  fontSize: 'clamp(10px, 2.8vw, 12px)',
                  fontVariantNumeric: 'tabular-nums',
                  opacity: 0.9,
                  whiteSpace: 'nowrap',
                  flexShrink: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {fmt(seconds)} / {fmt(video.current?.duration || meta.totalSeconds)}
              </span>
            </div>
            <div className="row" style={{ gap: ctlInnerGap, alignItems: 'center', flexWrap: 'nowrap', flex: '0 0 auto' }}>
              <div style={{ position: 'relative' }} onMouseEnter={() => keepPanel('speed')} onMouseLeave={releasePanel}>
                <button style={ctlBtn} title="Playback speed" onClick={() => setPanel((open) => (open === 'speed' ? null : 'speed'))}>
                  <Gauge size={ctlIcon} />
                </button>
                {panel === 'speed' && (
                  <div
                    style={{ position: 'absolute', bottom: panelBottom, right: 0, background: 'rgba(18,18,18,0.95)', borderRadius: 8, padding: 10, width: 150, zIndex: 4 }}
                    onMouseEnter={() => keepPanel('speed')}
                    onMouseLeave={releasePanel}
                  >
                    <input
                      type="range"
                      min={0}
                      max={SPEEDS.length - 1}
                      step={1}
                      value={Math.max(0, SPEEDS.indexOf(rate))}
                      aria-label="Playback speed"
                      style={{ width: '100%' }}
                      onChange={(e) => setSpeed(SPEEDS[Number(e.target.value)])}
                    />
                    <div style={{ color: '#fff', textAlign: 'center', fontSize: 11 }}>{rate}× · 0.25 – 3</div>
                  </div>
                )}
              </div>
              <div style={{ position: 'relative' }} onMouseEnter={() => keepPanel('sound')} onMouseLeave={releasePanel}>
                <button style={ctlBtn} title={volume > 0 && !video.current?.muted ? 'Mute' : 'Unmute'} onClick={toggleMute}>
                  {volume > 0 && !video.current?.muted ? <Volume2 size={ctlIcon} /> : <VolumeX size={ctlIcon} />}
                </button>
                {panel === 'sound' && (
                  <div
                    style={{
                      position: 'absolute',
                      bottom: panelBottom,
                      left: '50%',
                      transform: 'translateX(-50%)',
                      background: 'rgba(18,18,18,0.95)',
                      borderRadius: 8,
                      padding: '10px 8px',
                      zIndex: 4,
                    }}
                    onMouseEnter={() => keepPanel('sound')}
                    onMouseLeave={releasePanel}
                  >
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={volume}
                      aria-label="Sound"
                      style={{ writingMode: 'vertical-lr', direction: 'rtl', height: 88, width: 22 }}
                      onChange={(e) => {
                        const next = Number(e.target.value);
                        setVolume(next);
                        if (video.current) {
                          video.current.volume = next;
                          video.current.muted = next === 0;
                        }
                      }}
                    />
                  </div>
                )}
              </div>
              <div style={{ position: 'relative' }} onMouseEnter={() => keepPanel('quality')} onMouseLeave={releasePanel}>
                <button style={ctlBtn} title="Encoding" onClick={() => setPanel((open) => (open === 'quality' ? null : 'quality'))}>
                  <Layers size={ctlIcon} />
                </button>
                {panel === 'quality' && (
                  <div
                    style={{
                      position: 'absolute',
                      bottom: panelBottom,
                      right: 0,
                      background: 'rgba(18,18,18,0.95)',
                      borderRadius: 8,
                      padding: 6,
                      minWidth: 150,
                      zIndex: 4,
                    }}
                    onMouseEnter={() => keepPanel('quality')}
                    onMouseLeave={releasePanel}
                  >
                    <button
                      style={{ ...iconBtn, width: '100%', justifyContent: 'space-between', background: 'transparent' }}
                      onClick={() => {
                        setPanel(null);
                        changeRendition('auto');
                      }}
                    >
                      <span>Auto</span>
                      {rendition === 'auto' && <span style={{ fontSize: 11, opacity: 0.7 }}>current</span>}
                    </button>
                    {meta.bitrates.map((entry) => (
                      <button
                        key={entry.id}
                        style={{ ...iconBtn, width: '100%', justifyContent: 'space-between', background: 'transparent' }}
                        onClick={() => {
                          setPanel(null);
                          changeRendition(entry.id);
                        }}
                      >
                        <span>{entry.label}</span>
                        {rendition === entry.id && <span style={{ fontSize: 11, opacity: 0.7 }}>current</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div style={{ position: 'relative' }} onMouseEnter={() => keepPanel('download')} onMouseLeave={releasePanel}>
                <button style={ctlBtn} title="Download" onClick={() => setPanel((open) => (open === 'download' ? null : 'download'))}>
                  <Download size={ctlIcon} />
                </button>
                {panel === 'download' && (
                  <div
                    style={{
                      position: 'absolute',
                      bottom: panelBottom,
                      right: 0,
                      background: 'rgba(18,18,18,0.95)',
                      borderRadius: 8,
                      padding: 6,
                      minWidth: 168,
                      zIndex: 4,
                    }}
                    onMouseEnter={() => keepPanel('download')}
                    onMouseLeave={releasePanel}
                  >
                    {meta.bitrates.map((entry) => (
                      <button
                        key={entry.id}
                        style={{ ...iconBtn, width: '100%', justifyContent: 'space-between', background: 'transparent' }}
                        onClick={() => {
                          setPanel(null);
                          void downloadVideo(entry.id);
                        }}
                      >
                        <span>{entry.label}</span>
                        <span style={{ fontSize: 11, opacity: 0.7 }}>{entry.bytes ? `${(entry.bytes / (1024 * 1024)).toFixed(1)} MB` : ''}</span>
                      </button>
                    ))}
                    <button
                      style={{ ...iconBtn, width: '100%', justifyContent: 'space-between', background: 'transparent' }}
                      onClick={() => {
                        setPanel(null);
                        downloadVvsh();
                      }}
                    >
                      <span>.vvsh file</span>
                      <FileDown size={14} />
                    </button>
                  </div>
                )}
              </div>
              <button style={ctlBtn} title={full ? 'Leave full screen' : 'Full screen'} onClick={toggleFullscreen}>
                {full ? <Minimize2 size={ctlIcon} /> : <Maximize2 size={ctlIcon} />}
              </button>
            </div>
          </div>
        </div>
      </div>
      {error && <div className="banner danger small">{error}</div>}
    </div>
  );
}