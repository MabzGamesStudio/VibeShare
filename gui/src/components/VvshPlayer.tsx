// Playing a .vvsh verifiable video stream on its content page. Scrubbing the slider
// shows the preview image of that section straight from the metadata (no chunk needed);
// letting go fetches just the chunks up to that point (each one verified against the
// merkle tree, each one charged by the provider) and plays the video from there. The
// decoded stream is the exact uploaded video, so the controls behave like a normal
// player while the bytes still arrive chunk by chunk.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Download, FileDown, Gauge, Maximize2, Minimize2, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { chunkAt, pathToChunk, previewAt, serializeVvshFile, type VvshFile } from '../../../src/shared/vvsh.js';
import { readClusterTimecode, webmClusters, webmStandaloneInit } from '../../../src/shared/webm';
import { assembleVvshWebm, decodeVvshChunk, decodeVvshFrames, exportVvshStream, playableVvshWebmChunk } from '../../../src/shared/vvsh-encode.js';
import { fromBase64url, base64url } from '../../../src/shared/encoding.js';
import { api, errorMessage, streamUrl } from '../api';
import { debugLog, setDebugLogs } from '../log';
import { useApp } from '../state';
import { selectVvshMediaSource, VVSH_MANAGED_MEDIA_SOURCE_NOTE, vvshSourceNeedsReopen } from './vvshMediaSource';

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|avi|wav|mp3|m4a|ogg)$/i;
const EXT_BY_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/ogg': '.ogv',
  'video/x-msvideo': '.avi',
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

async function fetchChunk(nodeId: string, file: VvshFile, index: number, rendition: string): Promise<Uint8Array> {
  const key = `${nodeId}:${file.root}:${index}:${rendition}`;
  const running = inflight.get(key);
  if (running) return running;
  const task = fetchChunkOnce(nodeId, file, index, rendition);
  inflight.set(key, task);
  void task
    .catch(() => undefined)
    .then(() => inflight.delete(key));
  return task;
}

async function fetchChunkOnce(nodeId: string, file: VvshFile, index: number, rendition: string): Promise<Uint8Array> {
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
  });
  walked.set(file.root, { index, path: answer.path, base: answer.pathDepth ?? 0 });
  const raw = fromBase64url(answer.data);
  debugLog(
    'chunk',
    `chunk ${index} (${rendition})${from ? ` from branch ${from.hash.slice(0, 10)}… depth ${from.depth}` : ' from root'} → ${raw.length} bytes · ${
      answer.path.length
    } steps · ${Math.round(performance.now() - started)}ms`
  );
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

export function VvshPlayer({ nodeId, file, name }: { nodeId: string; file: VvshFile; name: string }) {
  const meta = file.meta;
  const { state } = useApp();
  // Chunks keep downloading this far ahead while the video plays (Settings → prefetch).
  const prefetchSeconds = state?.settings?.vvshPrefetchSeconds ?? 60;
  // Where the player starts: 'auto' fits the network, 'highest'/'lowest' pin it (Settings).
  const defaultQuality = String(state?.settings?.vvshDefaultQuality ?? 'auto');
  const video = useRef<HTMLVideoElement | null>(null);

  const wantTime = useRef(0);
  const wantPlay = useRef(false);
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
  const sourceChoice = selectVvshMediaSource(segmented, meta.codecs);
  const mseOk = sourceChoice.ok;
  const mseMime = sourceChoice.mime;
  // ManagedMediaSource (only after classic MediaSource could not play this stream) drives
  // buffering with startstreaming/endstreaming, and must never auto-download every chunk.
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
    requested: Set<number>;
    appended: Set<number>;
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
      debugLog('error', `${mmsOnly ? 'ManagedMediaSource' : 'MediaSource'} append rejected — ${errorMessage(error)}`);
      setError(
        `A video chunk could not be buffered (${errorMessage(error)}). The video was not downloaded automatically; seek to try again.`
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

  /** One chunk a moment needs: fetched (verified against the tree) and appended alone. */
  const mseWant = async (index: number, id: string) => {
    const st = mse.current;
    if (!alive.current || !st || st.requested.has(index)) return;
    st.requested.add(index); // before the fetch: nobody fetches the same chunk twice
    try {
      const block = await fetchChunk(nodeId, file, index, id);
      if (mse.current !== st) return;
      // The debug log names every segment that reaches the browser: which chunk, how
      // many bytes, and where it sits on the timeline — that is where a stop shows up.
      let at = '?';
      try {
        const first = webmClusters(block)[0];
        if (first) at = String(readClusterTimecode(first));
      } catch {
        // not a WebM segment (a frames-mode stream plays elsewhere)
      }
      mseAppend(block, `chunk ${index} · ${block.length} bytes · first cluster t=${at}`, index);
    } catch (error) {
      // A failed request is not an appended chunk: the next window may retry it.
      st.requested.delete(index);
      throw error;
    }
  };

  /** Only the window from what is playing to a minute ahead — never the chunks behind. */
  const mseWindow = async (at: number, id: string) => {
    const st = mse.current;
    if (!alive.current || !st) return;
    // A managed source tells us when it wants data (startstreaming) and when it has
    // enough (endstreaming); fetching during the quiet stretch would defeat that.
    if (mmsOnly && (!st.ready || !mmsStreaming.current)) return;
    const ahead = Math.max(meta.chunkSeconds, prefetchSeconds);
    const from = chunkAt(meta, at);
    const to = Math.min(meta.chunkCount - 1, chunkAt(meta, at + ahead));
    const missing: number[] = [];
    for (let index = from; index <= to; index++) if (!st.requested.has(index)) missing.push(index);
    debugLog('fetch', `window chunks ${from}–${to} for ${id} (${missing.length} missing)`);
    // Fetch and append in timeline order. Parallel responses used to reach SourceBuffer
    // in completion order, which could put later WebM chunks ahead of their dependencies.
    for (const index of missing) {
      if (!alive.current || mse.current !== st) return; // the page was left: stop fetching
      if (mmsOnly && !mmsStreaming.current) return; // the browser has enough for now
      await mseWant(index, id);
    }
  };
  /** A window that fails after its source was replaced must not report over the newer one. */
  const mseWindowFailed = (error: unknown, forSource: typeof mse.current) => {
    if (mse.current === forSource) setError(errorMessage(error));
  };

  /** Opens a MediaSource for one encoding and plays from a moment of the video at once. */
  const mseOpen = async (id: string, at: number, play: boolean) => {
    if (!sourceChoice.ok) {
      setError('This browser cannot play this stream in chunks.');
      return;
    }
    const rendition = meta.bitrates.find((entry) => entry.id === id) ?? meta.bitrates[0];
    const source = new sourceChoice.ctor() as MediaSource;
    const st = {
      source,
      buffer: null as SourceBuffer | null,
      initHash: rendition.initHash ?? '',
      requested: new Set<number>(),
      appended: new Set<number>(),
      queue: [] as { bytes: Uint8Array; note: string; index?: number }[],
      working: false,
      /** The last append was rejected; the queue head is still there for a retry. */
      appendFailed: false,
      ready: false,
    };
    mse.current = st;
    mmsStreaming.current = false;
    // The events must be in place before the source is given to the element, or the
    // first startstreaming could be missed. On a managed source there is no fallback
    // to the assembled file: leave the browser without chunks and it must report why.
    const managed = mmsOnly ? (source as unknown as ManagedMediaSourceLike) : null;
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
    wantTime.current = at;
    wantPlay.current = play;
    const url = URL.createObjectURL(source);
    setVideoUrl((old) => {
      if (old) staleUrls.current.push(old);
      return url;
    });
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
    st.buffer = source.addSourceBuffer(mseMime);
    st.buffer.onerror = () => {
      if (mse.current !== st) return;
      setError('The browser rejected a video chunk while buffering it');
    };
    // From here on the source is open: a failure fetching or appending the first chunks
    // is recoverable (a seek retries it), so keep mse.current instead of tearing the
    // source down — and never turn it into a download of every chunk.
    try {
      const init = Uint8Array.from(await ensureInit(id));
      if (mse.current !== st) return;
      mseAppend(init, 'init segment');
      await mseWant(chunkAt(meta, at), id); // the chunk being played goes first, always
      if (mse.current !== st) return;
      st.ready = true;
      const v = video.current;
      if (v) {
        v.currentTime = at;
        if (play) void v.play().catch(() => undefined);
      }
      void mseWindow(at, id).catch((error) => mseWindowFailed(error, st)); // and then only what runs ahead of it
    } catch (error) {
      // A newer seek has replaced this source: its failure is no longer the player's.
      if (mse.current !== st) return;
      debugLog('error', `MediaSource: ${errorMessage(error)}`);
      setError(
        `The video chunks could not play: ${errorMessage(error)}.` +
          (mmsOnly ? ` ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}. The video was not downloaded automatically; seek to try again.` : ' Seek to try again.')
      );
    }
  };
  // 'auto' (the default) keeps the best encoding the measured download speed can carry.
  const [rendition, setRendition] = useState<string>(() => {
    if (defaultQuality === 'highest') return meta.bitrates[0].id;
    if (defaultQuality === 'lowest') return meta.bitrates[meta.bitrates.length - 1].id;
    return 'auto';
  });
  const active = useRef(rendition === 'auto' ? meta.bitrates[0].id : rendition);
  const autoRef = useRef(rendition === 'auto');

  const scrubbingRef = useRef(false);
  const [seconds, setSeconds] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [fetched, setFetched] = useState(0);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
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
  const [downloadPct, setDownloadPct] = useState<number | null>(null);
  // One open panel at a time (speed / sound / download): it fades away a second after the
  // pointer leaves it and closes when anything outside is clicked.
  const [panel, setPanel] = useState<'speed' | 'sound' | 'download' | null>(null);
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
      setVideoUrl(url);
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
    return () => {
      alive.current = false;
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
      mmsStreaming.current = false;
      for (const url of staleUrls.current) URL.revokeObjectURL(url);
      staleUrls.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // How wide the scrub preview popup shows: the viewer's choice. The images themselves
  // are captured and sized by the publisher — that is recorded in the file.
  const scrubWidth = Math.min(640, Math.max(80, Number(state?.settings?.vvshScrubWidth ?? 220)));

  const keepPanel = useCallback((name: 'speed' | 'sound' | 'download') => {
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
      void playFrom(at, !v.paused);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skipSeconds, meta.totalSeconds]);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [full, setFull] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** The controls fade out when the mouse rests, and back on when it moves — like most players. */
  const wake = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setControlsVisible(false), 2600);
  }, []);

  useEffect(() => () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
  }, []);

  useEffect(() => {
    if (!playing) setControlsVisible(true);
  }, [playing]);

  useEffect(() => {
    const onFull = () => {
      const isFull = Boolean(document.fullscreenElement);
      setFull(isFull);
      if (isFull) wake();
    };
    document.addEventListener('fullscreenchange', onFull);
    return () => document.removeEventListener('fullscreenchange', onFull);
  }, [wake]);

  // Streamed chunks only: the browser either range-streams the file or gets media
  // segments appended — and if the segments will not continue past a chunk border, the
  // whole stream plays as one assembled file (the fallback above) rather than stopping.

  /** Moves playback to another encoding without stopping it. */
  const switchTo = useCallback(
    async (id: string, at: number, play: boolean) => {
      if (native.current) {
        // A range stream: quality change is a new URL picked up at the same moment.
        const v = video.current;
        const here = v?.currentTime ?? at;
        active.current = id;
        if (!autoRef.current) setRendition(id);
        const url = nativeFor(id);
        if (url) {
          native.current = url;
          wantTime.current = here;
          wantPlay.current = play;
          debugLog('play', `quality ${id} — range stream continues at ${here.toFixed(1)}s`);
          setVideoUrl((old) => {
            if (old) staleUrls.current.push(old);
            return url;
          });
        }
        return;
      }
      if (mseOk) {
        // Segments from the new encoding simply carry on at the playhead.
        active.current = id;
        if (!autoRef.current) setRendition(id);
        await playFrom(at, play);
        return;
      }
      active.current = id;
      if (!autoRef.current) setRendition(id);
      // Streamed chunks only — there is no assembled-file path to fall back to.
      setError('This stream cannot change quality here: it predates chunk streaming. Re-publish or re-convert it.');
    },
    [meta]
  );

  /** From one moment of the video: fetch what is missing up to it, then play there. */
  const playFrom = useCallback(
    async (at: number, play = true) => {
      if (native.current) {
        debugLog('seek', `seek to ${at.toFixed(1)}s — range streaming: only the bytes this seek needs are fetched`);
        const v = video.current;
        if (v) {
          v.currentTime = at;
          if (play) void v.play().catch(() => undefined);
        }
        return;
      }
      debugLog(
        'seek',
        `seek to ${at.toFixed(1)}s → chunk ${chunkAt(meta, at)}` +
          (mseOk
            ? ` · sparse: this chunk plus the ${prefetchSeconds}s window ahead`
            : ` · ${meta.codec} cannot play in chunks on this browser — it will not be downloaded whole`)
      );
      if (mseOk) {
        // Sparse playback: the chunk that moment needs goes first, and only the window
        // ahead follows — nothing between the old position and the new one is fetched.
        setError(null);
        const want = meta.bitrates.find((entry) => entry.id === active.current) ?? meta.bitrates[0];
        const st = mse.current;
        const playNow = () => {
          const v = video.current;
          if (v) {
            v.currentTime = at;
            if (play) void v.play().catch(() => undefined);
          }
        };
        // A source whose first chunks never finished opening is not ready: sourceopen has
        // already passed, so resuming it would wait for a window it can never request.
        // Reopen instead; the old source's listeners and loops ignore it once mse.current
        // points at the new source.
        if (vvshSourceNeedsReopen(st, want.initHash ?? '')) {
          const attempt = ++openAttempt.current;
          try {
            await mseOpen(active.current, at, play);
          } catch (error) {
            // Only opening the source is fatal here (constructor, sourceopen, buffer
            // creation); a later failure inside mseOpen keeps the source for a retry.
            debugLog('error', `MediaSource: ${errorMessage(error)}`);
            // A failed open must not tear down or report over a source a newer seek has
            // already started opening, or after the page was left; only the attempt that
            // still owns the open acts.
            if (!alive.current || openAttempt.current !== attempt) return;
            mse.current = null;
            mmsStreaming.current = false;
            setError(
              `The video chunks could not play: ${errorMessage(error)}.` +
                (mmsOnly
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
        try {
          await mseWant(chunkAt(meta, at), active.current);
          if (mse.current !== st) return;
          if (mmsOnly) {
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
          if (mse.current !== st) return;
          // A fetch or resume failure is recoverable: keep the source (and the chunks
          // already buffered) so seeking again resumes instead of opening a new one.
          debugLog('error', `MediaSource: ${errorMessage(error)}`);
          setError(
            `The video chunks could not be fetched or resumed: ${errorMessage(error)}.` +
              (mmsOnly ? ' The video was not downloaded automatically; seek to try again.' : ' Seek to try again.')
          );
          return;
        }
        setFetched(mse.current?.appended.size ?? 0);
        return;
      }
      // Streamed chunks only: if neither range streaming nor media segments can serve
      // this stream on this browser, say so — it is never downloaded whole instead.
      debugLog('play', `no chunk path: ${sourceChoice.reason}`);
      setError(
        `This browser cannot play this stream in chunks: ${sourceChoice.reason}. ${VVSH_MANAGED_MEDIA_SOURCE_NOTE}. It was not downloaded automatically; re-publish or re-convert the video to make it streamable.`
      );
    },
    [meta, mseOk, mmsOnly, prefetchSeconds, sourceChoice.reason]
  );

  /**
   * The fallback when media segments will not continue: every chunk of the current
   * encoding is fetched (each one verified) and patched into one plain WebM file here,
   * which plays from the moment that was reached. The cause goes to the debug log so a
   * report can name why the sparse path gave up.
   */
  const playAssembled = async (at: number, play: boolean, cause: string) => {
    if (fallback.current || !alive.current) return;
    // Defence in depth: a managed source must never turn into an all-chunks download,
    // and neither kind of MSE does so after a rejected append (the chunk is retried).
    if (mmsOnly || mse.current?.appendFailed) {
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
      const url = URL.createObjectURL(new Blob([Uint8Array.from(whole)], { type: meta.codec === 'vvsh-webm/1' ? 'video/webm' : (meta.sourceMime ?? 'video/mp4') }));
      wantTime.current = at;
      wantPlay.current = play;
      setVideoUrl((old) => {
        if (old) staleUrls.current.push(old);
        return url;
      });
    } catch (error) {
      setError(`This video could not keep playing: ${errorMessage(error)}`);
    }
  };

  useEffect(() => {
    // Once, on open: whatever stream this is, it opens on its own streaming path.
    void playFrom(0, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Changing encoding keeps the video playing — every encoding's buffer is kept. */
  const changeRendition = (value: string) => {
    const v = video.current;
    const at = v?.currentTime ?? seconds;
    const keepPlaying = Boolean(v && !v.paused);
    if (value === 'auto') {
      autoRef.current = true;
      setRendition('auto');
      // 'auto' takes the best encoding the stream carries; streamed chunks switch freely.
      const pick = meta.bitrates[0].id;
      if (pick !== active.current) void switchTo(pick, at, keepPlaying);
      return;
    }
    autoRef.current = false;
    void switchTo(value, at, keepPlaying);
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
      const url = URL.createObjectURL(new Blob([Uint8Array.from(whole)], { type: meta.sourceMime ?? 'video/mp4' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = downloadName(name, meta.sourceMime);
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

  return (
    <div className="form-stack">
      <div
        ref={shell}
        onMouseMove={wake}
        onTouchStart={wake}
        style={
          full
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
        cursor: full && !controlsVisible ? 'none' : 'auto',
              }
            : { position: 'relative', background: '#000', borderRadius: 8, overflow: 'hidden', cursor: controlsVisible ? 'auto' : 'none' }
        }
      >
        <video
          ref={video}
          src={videoUrl || undefined}
          poster={meta.previews?.images[0]}
          playsInline
          style={{ width: '100%', maxHeight: full ? '100vh' : '80vh', objectFit: 'contain', display: 'block', borderRadius: full ? 0 : 8 }}
          onClick={() => {
            const v = video.current;
            if (!v) return;
            if (v.paused) void v.play().catch(() => undefined);
            else v.pause();
          }}
          onPlay={() => setPlaying(true)}
          onPlaying={() => {
            // Frames are moving again: whatever buffering was, it passed.
            window.clearTimeout(stallTimer.current);
            setPlaying(true);
          }}
          onWaiting={() => {
            const st = mse.current;
            if (!st || fallback.current) return;
            window.clearTimeout(stallTimer.current);
            if (mmsOnly) {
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
              if (!v || !current || v.ended || fallback.current) return;
              if (current.appendFailed) {
                debugLog('stream', 'waiting — retrying a chunk whose append was rejected');
                msePump();
                return;
              }
              void playAssembled(v.currentTime, !v.paused, 'playback stalled at a chunk border');
            }, 4000);
          }}
          onPause={() => setPlaying(false)}
          onError={() => {
            // Streamed chunks only: there is no whole-file path to fall back to here.
            if (native.current || mse.current) return;
            setError('This stream could not play here. Re-publish or re-convert it to make it streamable.');
          }}
          onLoadedMetadata={() => {
            for (const url of staleUrls.current) URL.revokeObjectURL(url);
            staleUrls.current = [];
            const v = video.current;
            if (!v) return;
            v.currentTime = Math.min(wantTime.current, v.duration || wantTime.current);
            if (wantPlay.current) void v.play().catch(() => undefined);
          }}
          onEnded={() => {
            // A streamed stream simply ends where its last chunk does.
          }}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            window.clearTimeout(stallTimer.current);
            // The thumb follows the video only while the user is not holding it.
            if (!scrubbingRef.current) setSeconds(v.currentTime);
            if (native.current) return; // the browser's readahead handles what comes next
            if (mseOk) {
              // Segmented: keep only the window around what is playing filled — the
              // chunks that hold it plus a configurable distance ahead, nothing else.
              // A managed source has said endstreaming: do not fetch until it asks again.
              if (!mmsOnly || mmsStreaming.current) {
                const st = mse.current;
                void mseWindow(v.currentTime, active.current).catch((error) => mseWindowFailed(error, st));
              }
            }
          }}
        />
        {/* Two rows over the picture: the scrub on top (its preview floats above it while
            the knob is held), then play on the left and everything else on the right. */}
        <div
          ref={controlsBox}
          onMouseMove={wake}
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            padding: '30px 12px 10px',
            background: 'linear-gradient(transparent, rgba(0,0,0,0.85))',
            opacity: controlsVisible ? 1 : 0,
            transition: 'opacity 0.25s',
            pointerEvents: controlsVisible ? 'auto' : 'none',
          }}
        >
          {downloadPct !== null && (
            <div
              style={{ position: 'absolute', top: 22, left: 12, right: 12, height: 3, borderRadius: 2, background: 'rgba(255,255,255,0.22)' }}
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
                  scrubResume.current = Boolean(video.current && !video.current.paused);
                  video.current?.pause();
                }
                scrubbingRef.current = true;
                setScrubbing(true);
                setSeconds(Number(e.target.value));
              }}
              onPointerUp={() => {
                scrubbingRef.current = false;
                setScrubbing(false);
                void playFrom(seconds, scrubResume.current);
                scrubResume.current = false;
              }}
              onKeyUp={() => {
                scrubbingRef.current = false;
                setScrubbing(false);
                void playFrom(seconds, scrubResume.current);
                scrubResume.current = false;
              }}
            />
          </div>
          <div className="row between" style={{ gap: 8, alignItems: 'center', flexWrap: 'nowrap' }}>
            <button style={iconBtn} title={playing ? 'Pause' : 'Play'} onClick={() => (playing ? video.current?.pause() : void video.current?.play().catch(() => undefined))}>
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'nowrap' }}>
            <span style={{ color: '#fff', fontSize: 12, fontVariantNumeric: 'tabular-nums', opacity: 0.9, whiteSpace: 'nowrap' }}>
              {fmt(seconds)} / {fmt(video.current?.duration || meta.totalSeconds)}
            </span>
            <div style={{ position: 'relative' }} onMouseEnter={() => keepPanel('speed')} onMouseLeave={releasePanel}>
              <button style={iconBtn} title="Playback speed" onClick={() => setPanel((open) => (open === 'speed' ? null : 'speed'))}>
                <Gauge size={16} />
                <span style={{ fontSize: 11, width: 38, textAlign: 'center', display: 'inline-block', fontVariantNumeric: 'tabular-nums' }}>{rate}×</span>
              </button>
              {panel === 'speed' && (
                <div
                  style={{ position: 'absolute', bottom: 34, right: 0, background: 'rgba(18,18,18,0.95)', borderRadius: 8, padding: 10, width: 150, zIndex: 4 }}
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
              <button style={iconBtn} title={volume > 0 && !video.current?.muted ? 'Mute' : 'Unmute'} onClick={toggleMute}>
                {volume > 0 && !video.current?.muted ? <Volume2 size={16} /> : <VolumeX size={16} />}
              </button>
              {panel === 'sound' && (
                <div
                  style={{
                    position: 'absolute',
                    bottom: 34,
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
            <select
              value={rendition}
              onChange={(e) => changeRendition(e.target.value)}
              title="Encoding"
              style={{ ...iconBtn, padding: '4px 5px', appearance: 'auto', maxWidth: 110 }}
            >
              <option value="auto">Auto</option>
              {meta.bitrates.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
            </select>
            <div style={{ position: 'relative' }} onMouseEnter={() => keepPanel('download')} onMouseLeave={releasePanel}>
              <button style={iconBtn} title="Download" onClick={() => setPanel((open) => (open === 'download' ? null : 'download'))}>
                <Download size={16} />
              </button>
              {panel === 'download' && (
                <div
                  style={{ position: 'absolute', bottom: 34, right: 0, background: 'rgba(18,18,18,0.95)', borderRadius: 8, padding: 6, minWidth: 168, zIndex: 4 }}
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
            <button
              style={iconBtn}
              title={full ? 'Leave full screen' : 'Full screen'}
              onClick={() => (full ? void document.exitFullscreen() : void shell.current?.requestFullscreen())}
            >
              {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
            </div>
          </div>
        </div>
      </div>
      {error && <div className="banner danger small">{error}</div>}
    </div>
  );
}