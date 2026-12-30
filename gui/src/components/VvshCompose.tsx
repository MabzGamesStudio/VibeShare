// Building a .vvsh verifiable video stream from a video the user picks: the metadata
// configuration lives here — which bitrate encodings to store, how long each chunk is
// (the total number of chunks follows), and how many image previews the video splits
// into. The stream can be calculated here and published, or the provider can calculate
// it from just the video (it names its price from the metadata, length and encodings).
import { useEffect, useMemo, useRef, useState } from 'react';
import { UploadCloud } from 'lucide-react';
import type { NodeEntry } from '../../../src/shared/clientapi';
import type { Manifest, ManifestMeta } from '../../../src/shared/content.js';
import type { ProviderInfo } from '../../../src/shared/protocol';
import type { VvshRendition } from '../../../src/shared/vvsh.js';
import { AUDIO_ONLY, buildVvsh, vvshConfigProblem, vvshPlan } from '../../../src/shared/vvsh-encode.js';
import { base64url } from '../../../src/shared/encoding.js';
import { api, errorMessage } from '../api';
import { ContentDataFields, emptyMeta, MetaFields, mergeTopics, NodePicker, describeAlgorithm, describeProvider, SignCard, ThumbPicker, videoFrameThumbnail, type MetaState } from './PublishFields';
import { useApp } from '../state';
import { splitList } from '../util';
import {
  DEFAULT_ROWS,
  defaultKbps,
  estimateBytes,
  fitReport,
  FRAME_RATES,
  HEIGHT_TO_WIDTH,
  packSegments,
  PREVIEW_WIDTHS,
  RESOLUTIONS,
  rowId,
  transcodeSegments,
  unpackSegments,
  WIDTHS,
  WIDTH_TO_HEIGHT,
  type EncodeRow,
} from '../media/transcode';
import {
  clampVvshRetries,
  clearJob,
  DEFAULT_VVSH_RETRIES,
  getBlob,
  getStoredFile,
  isVvshJobActive,
  loadJob,
  loadVvshJob,
  markVvshJobActive,
  newJobId,
  putBlob,
  restoreJobRows,
  saveJob,
  type VvshJob,
} from '../media/vvshjobs';
import { vvshProgressView } from './vvshProgress';
import { Switch } from './ui';
import { VideoFramePicker } from './VideoFramePicker';
import { midpointSeconds, thumbnailToPublish } from './videoFrames';

/** The video's length as hours:minutes:seconds.milliseconds, as the form shows it. */
function formatClock(seconds: number): string {
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ms = Math.min(99, Math.floor((seconds - whole) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(2, '0')}`;
}

/** Browsers report the measured rate noisily (29.7 for a 30 fps video). Snapping to the
 *  nearest standard rate keeps a matching encoding from warning about being "above". */
function snapFps(measured: number): number {
  if (!measured) return 0;
  for (const rate of [24, 25, 30, 50, 60]) {
    if (Math.abs(measured - rate) <= rate * 0.1) return rate;
  }
  return Math.round(measured);
}

/** Opens the picked video once to read its length, shape and preview thumbnails.
 *  Size and JPEG quality come from the settings below. It can also capture the
 *  midpoint frame as the default thumbnail, within imageThumbnail's size budget. */
async function probeVideo(
  file: Blob,
  splits: number,
  width = 320,
  quality = 0.72,
  captureThumbnail = false
): Promise<{ seconds: number; previews: string[]; width: number; height: number; fps: number; thumbnail?: string }> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('This file did not open as a video (timed out)')), 30_000);
      video.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error('This file did not open as a video'));
      };
      video.load();
    });
    const seconds = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const sourceWidth = video.videoWidth || 0;
    const sourceHeight = video.videoHeight || 0;
    // The frame rate the file really carries, measured over a moment of playing.
    let fps = 0;
    try {
      video.muted = true;
      video.currentTime = 0;
      await video.play();
      const startedAt = performance.now();
      const frames0 = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 600));
      const frames1 = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      if (frames1 > frames0) fps = Math.round(((frames1 - frames0) * 1000) / (performance.now() - startedAt));
      video.pause();
    } catch {
      fps = 0;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.max(90, Math.round(((video.videoHeight || 180) / (video.videoWidth || 320)) * width));
    const previews: string[] = [];
    for (let index = 0; index < Math.max(0, splits); index++) {
      const at = ((index + 0.5) * seconds) / splits;
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
        video.currentTime = Math.min(at, Math.max(0, (video.duration || seconds) - 0.05));
      });
      video.onseeked = null;
      canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      previews.push(canvas.toDataURL('image/jpeg', quality));
    }
    const thumbnail =
      captureThumbnail && seconds > 0 ? await videoFrameThumbnail(video, midpointSeconds(seconds)) : undefined;
    return { seconds, previews, width: sourceWidth, height: sourceHeight, fps, thumbnail };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function VvshCompose() {
  const { providers, algorithms, toast } = useApp();
  const enabledProviders = providers.filter((n) => n.enabled && (n.info as ProviderInfo | undefined)?.pricing.upload.mode !== 'closed');
  const enabledAlgorithms = algorithms.filter((n) => n.enabled);
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [seconds, setSeconds] = useState(0);
  // The metadata the stream is published with: links to copies elsewhere, and everything
  // the algorithm nodes are told about it.
  const [meta, setMeta] = useState<MetaState>(emptyMeta);
  const [links, setLinks] = useState('');
  // Free-form content data: optional short key/value pairs kept on the content.
  const [pairs, setPairs] = useState<Record<string, string>>({});
  const [thumbnail, setThumbnail] = useState<string | undefined>();
  const [sign, setSign] = useState(true);
  // The nodes to upload to, picked one by one in the column on the right.
  const [chosenProviders, setChosenProviders] = useState<string[]>([]);
  const [chosenAlgorithms, setChosenAlgorithms] = useState<string[]>([]);

  useEffect(() => {
    if (!chosenProviders.length && enabledProviders.length) setChosenProviders([enabledProviders[0].id]);
    if (!chosenAlgorithms.length && enabledAlgorithms.length) setChosenAlgorithms(enabledAlgorithms.map((n) => n.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers.length, algorithms.length]);
  const [rows, setRows] = useState<EncodeRow[]>(DEFAULT_ROWS);
  const [chunkSeconds, setChunkSeconds] = useState('5');
  const [previews, setPreviews] = useState('100');
  const [job, setJob] = useState<VvshJob | null>(null);
  const jobRef = useRef<VvshJob | null>(null);
  /** A failed attempt waiting to retry automatically in this mounted workspace. */
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** True once this workspace starts (or auto-resumes) its current job, so form changes
   *  during an automatic-retry wait cannot trigger a second, duplicate start. */
  const autoStarted = useRef(false);
  /** False after this workspace unmounts; an in-flight run still saves its progress, but
   *  must not schedule a new automatic attempt into a dead component. */
  const alive = useRef(true);
  /** Synchronous single-flight guard: React's working-state effect runs after this is set. */
  const running = useRef(false);
  const [passPct, setPassPct] = useState<number | null>(null);
  /** Provider-side processing percent while a conversion runs there. */
  const [processPct, setProcessPct] = useState<number | null>(null);
  const [result, setResult] = useState<string | null>(null);
  // The source of a resumed job lives in IndexedDB; keep it once loaded so the frame
  // picker can show that video even though the file picker is empty after a refresh.
  const [resumeSource, setResumeSource] = useState<Blob | null>(null);
  const [framePickerOpen, setFramePickerOpen] = useState(false);
  // Thumbnail ownership: a user's explicit pick or removal must survive a resumed
  // publish, while a missing thumbnail on a resumed job gets the midpoint default.
  const thumbnailRef = useRef<string | undefined>(undefined);
  const thumbnailTouched = useRef(false);
  // Ignore a slow probe from a video the user has already replaced or cleared.
  const chooseSequence = useRef(0);

  const changeThumbnail = (value: string | undefined, byUser: boolean) => {
    thumbnailTouched.current = byUser;
    thumbnailRef.current = value;
    setThumbnail(value);
  };

  const publishableThumbnail = (midpoint: string | undefined): string | undefined => {
    const selected = thumbnailRef.current;
    const touched = thumbnailTouched.current;
    const chosen = thumbnailToPublish({ selected, touched, midpoint });
    if (!selected && !touched && chosen) {
      // Show the automatic default in the picker while it is being published. It
      // stays a default (not a user choice), so a later explicit pick still wins.
      thumbnailRef.current = chosen;
      setThumbnail(chosen);
    }
    return chosen;
  };

  // Stop a pending automatic retry when this tab unmounts. The job itself stays saved as
  // "working" in IndexedDB, so coming back to Video stream resumes it from where it was.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (retryTimer.current !== null) clearTimeout(retryTimer.current);
      retryTimer.current = null;
    };
  }, []);

  // A job left over from an earlier visit (the page closed mid-publish) is picked up here.
  // The whole configuration comes back with it — chunk length, providers, metadata and
  // thumbnail included — so a resumed or retried job keeps its timeline and targets and
  // needs neither the video file nor any form fields picked again.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const saved = await loadJob();
        if (!active || !saved || saved.status === 'done') return;
        jobRef.current = saved;
        setJob(saved);
        const restoredRows = restoreJobRows(saved);
        if (restoredRows) setRows(restoredRows);
        if (saved.chunkSeconds > 0) setChunkSeconds(String(saved.chunkSeconds));
        if (saved.previewSplits > 0) setPreviews(String(saved.previewSplits));
        if (saved.totalSeconds > 0) setSeconds(saved.totalSeconds);
        if (saved.providerIds !== undefined) setChosenProviders(saved.providerIds);
        if (saved.algorithmIds !== undefined) setChosenAlgorithms(saved.algorithmIds);
        if (saved.meta) setMeta({ ...emptyMeta(), ...saved.meta });
        if (saved.links !== undefined) setLinks(saved.links);
        if (saved.pairs) setPairs(saved.pairs);
        if (typeof saved.sign === 'boolean') setSign(saved.sign);
        if (saved.thumbnail) changeThumbnail(saved.thumbnail, true);
        if (typeof saved.previewWidth === 'number') setPreviewWidth(String(saved.previewWidth));
        if (typeof saved.previewQuality === 'number') setPreviewQuality(String(saved.previewQuality));
        // The picker is empty after a refresh, so bring the stored source back for
        // the frame picker too. Publishing still reads it itself if this has not
        // finished yet; this copy only drives the thumbnail UI.
        const stored = await getStoredFile(`${saved.id}:source`).catch(() => null);
        if (active && stored) setResumeSource(stored);
      } catch {
        // IndexedDB is unavailable or the saved job could not be read; the form still works.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const persist = async (patch: Partial<VvshJob>) => {
    if (!jobRef.current) return;
    const merged = { ...jobRef.current, ...patch };
    jobRef.current = merged;
    setJob(merged);
    await saveJob(merged);
  };

  // Empty fields are fine while typing — the numbers are only read when they are filled.
  const chunkSecondsValue = Number(chunkSeconds) || 0;
  const previewSplits = Number(previews) || 0;
  // The preview capture size and JPEG quality are the publisher's choice — they go into
  // the .vvsh metadata so every player knows how the images were made. (Viewers only pick
  // how wide the scrub popup shows them.)
  const [previewWidth, setPreviewWidth] = useState('256');
  const [previewWidthCustom, setPreviewWidthCustom] = useState(false);
  const [previewQuality, setPreviewQuality] = useState('0.5');
  // What the picked video really is: its size and frame rate — an encoding above them
  // only adds bytes, so the form says so.
  const [source, setSource] = useState<{ width: number; height: number; fps: number } | null>(null);
  const previewWidthValue = Math.min(1280, Math.max(80, Number(previewWidth) || 320));
  const previewQualityValue = Math.min(1, Math.max(0.1, Number(previewQuality) || 0.72));
  // Rough JPEG weight at this width and quality, times how many previews there are.
  const previewEstimateMb =
    (Math.max(0, previewSplits) * previewWidthValue * Math.round((previewWidthValue * 9) / 16) * 0.3 * previewQualityValue) / 1_048_576;
  // An encoding strictly above what the video really carries only adds bytes (an exact
  // match — 480p on a 480p file, 30 fps on a 30 fps file — is right and never warns), and
  // two of the same add nothing at all — the form points both out.
  const overSource = (row: { height: number; width?: number; fps: number }) =>
    Boolean(
      source &&
        (row.height > source.height || (row.width ?? 0) > source.width || (source.fps > 0 && row.fps > source.fps))
    );
  const seenConfigs = new Map<string, number>();
  for (const row of rows) if (!row.audioOnly) seenConfigs.set(rowId(row.height, row.fps), (seenConfigs.get(rowId(row.height, row.fps)) ?? 0) + 1);
  const duplicates = [...seenConfigs.entries()].filter(([, count]) => count > 1).map(([id]) => id);
  /** Every row becomes one rendition; audio-only rows carry just their Opus bitrate. */
  const bitrates: VvshRendition[] = rows.map((row) =>
    row.audioOnly
      ? { id: row.id, label: `Audio only (${row.kbps} kbps)`, kbps: row.kbps, audioOnly: true }
      : {
          id: row.id,
          label: `${row.height}p${row.fps}`,
          height: row.height,
          width: row.width > 0 ? row.width : undefined,
          fit: row.fit,
          kbps: row.kbps,
          fps: row.fps,
        }
  );
  const allAudioOnly = rows.length > 0 && rows.every((row) => row.audioOnly === true);
  const config = { bitrates, chunkSeconds: chunkSecondsValue, previewSplits };
  /** Clear problem with the audio-only rows (e.g. bitrate out of range or an id clash). Video keeps its own row checks. */
  const configProblem = vvshConfigProblem(config);
  const plan = useMemo(
    () =>
      seconds > 0 && chunkSecondsValue > 0 && bitrates.length && !configProblem
        ? vvshPlan(seconds, { bitrates, chunkSeconds: chunkSecondsValue, previewSplits })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, chunkSecondsValue, previewSplits, seconds]
  );

  const updateRow = (index: number, patch: Partial<EncodeRow>) => {
    setRows((current) =>
      current.map((row, i) => {
        if (i !== index) return row;
        const merged = { ...row, ...patch };
        merged.id = rowId(merged.height, merged.fps);
        merged.kbps = defaultKbps(merged.height, merged.fps);
        return merged;
      })
    );
  };

  /** A unique id for an audio-only row (its bitrate plus a suffix when that is taken). */
  const audioRowId = (kbps: number, current: EncodeRow[], ignoreIndex = -1): string => {
    const base = `audio-${Number.isFinite(kbps) ? kbps : 0}`;
    const taken = new Set(current.filter((_, i) => i !== ignoreIndex).map((row) => row.id));
    if (!taken.has(base)) return base;
    let suffix = 2;
    while (taken.has(`${base}-${suffix}`)) suffix++;
    return `${base}-${suffix}`;
  };

  /** Toggle one row between a video encoding and an audio-only track. */
  const setRowAudioOnly = (index: number, on: boolean) => {
    setRows((current) =>
      current.map((row, i) => {
        if (i !== index) return row;
        if (on) {
          const kbps = row.audioOnly ? row.kbps : AUDIO_ONLY.defaultKbps;
          return { ...row, audioOnly: true, kbps, id: audioRowId(kbps, current, i) };
        }
        // The row's shape is kept while it is audio-only, so turning the toggle off
        // restores a usable video row (added audio rows start at 720p/30).
        const height = row.height > 0 ? row.height : 720;
        const width = row.width > 0 ? row.width : (HEIGHT_TO_WIDTH[height] ?? 1280);
        const fps = row.fps > 0 ? row.fps : 30;
        return { ...row, audioOnly: false, height, width, fps, kbps: defaultKbps(height, fps), id: rowId(height, fps) };
      })
    );
  };

  const updateAudioRow = (index: number, value: string) => {
    setRows((current) =>
      current.map((row, i) => {
        if (i !== index) return row;
        const kbps = Number(value);
        return { ...row, kbps, id: audioRowId(kbps, current, i) };
      })
    );
  };

  const addAudioRow = () => {
    setRows((current) => {
      const kbps = AUDIO_ONLY.defaultKbps;
      return [
        ...current,
        { id: audioRowId(kbps, current), height: 720, width: 1280, fit: 'crop', fps: 30, kbps, audioOnly: true },
      ];
    });
  };

  const choose = async (picked: File) => {
    const sequence = ++chooseSequence.current;
    setFile(picked);
    setSeconds(0);
    setSource(null);
    // The previous video's thumbnail must not stay attached to the new one. This is
    // still a default (not a user pick), so the new midpoint may replace it once read.
    changeThumbnail(undefined, false);
    try {
      // The length and the shape come from the video itself — no typing needed. The
      // midpoint frame is captured in the same pass, to be the thumbnail by default.
      const probe = await probeVideo(picked, 0, previewWidthValue, previewQualityValue, true);
      if (sequence !== chooseSequence.current) return;
      if (probe.seconds > 0) setSeconds(probe.seconds);
      setSource({ width: probe.width, height: probe.height, fps: snapFps(probe.fps) });
      // The video's own encoding is the only encoding to start: its exact size and frame
      // rate, so publishing the file as it is takes no editing at all.
      const fps = snapFps(probe.fps) || 30;
      if (probe.width > 0 && probe.height > 0) {
        setRows([
          {
            id: rowId(probe.height, fps),
            height: probe.height,
            width: probe.width,
            fit: 'crop',
            fps,
            kbps: defaultKbps(probe.height, fps),
          },
        ]);
      }
      // Sensible defaults, filled in for the user: 5-second chunks and one preview every
      // ten seconds of video — never fewer than 10 (a short video is as easy to seek
      // through as a long one), never more than 100 — small and light images.
      setChunkSeconds('5');
      setPreviews(String(Math.min(100, Math.max(10, Math.ceil(probe.seconds / 10)))));
      setPreviewWidth('256');
      setPreviewQuality('0.5');
      if (!thumbnailTouched.current) {
        if (probe.thumbnail) changeThumbnail(probe.thumbnail, false);
        else if (probe.seconds > 0) {
          toast('The video opened, but its midpoint frame could not be captured. Use “Select thumbnail from video” to try another frame.', 'info');
        }
      }
    } catch {
      // Not something the browser can open; the run will say so clearly.
    }
  };

  /** The metadata the stream carries: what every algorithm node receives about it. */
  const buildMeta = (totalSeconds: number, name: string): ManifestMeta => ({
    title: meta.title.trim() || name.replace(/\.vvsh$/i, '') || 'video',
    description: meta.description.trim() || undefined,
    format: allAudioOnly ? 'audio' : 'video',
    rating: meta.rating,
    topics: mergeTopics(meta),
    language: meta.language.trim() || undefined,
    durationSeconds: totalSeconds,
    data: Object.keys(pairs).length ? pairs : undefined,
  });

  /** Piece uploads get one explicit retry. The finish runs the rest as a background job
   *  that is polled below — it retries itself once with a warning on a total failure. */
  const uploadVideo = async (
    mode: 'publish' | 'convert',
    node: NodeEntry,
    source: Blob,
    name: string,
    totalSeconds: number,
    previewImages: string[],
    thumbnailImage: string | undefined,
    onProgress: (percent: number) => void,
    onProcessing?: (percent: number | null) => void,
    /** Algorithm nodes to put the finished content id in front of (the first run only). */
    submitTo: string[] = [],
    /** One stamp per publish keeps the content id the same on every provider. */
    stamp?: string
  ): Promise<{ cid: string; warnings?: string[] }> => {
    const session = await api<{ jobId: string }>('/api/vvsh/session', {
      body: {
        mode,
        nodeId: node.id,
        name,
        totalSeconds,
        config,
        sourceMime: allAudioOnly ? 'audio/webm' : source.type || 'video/mp4',
        previews: previewImages,
        encoder: mode === 'publish' ? 'ffmpeg' : undefined,
        meta: buildMeta(totalSeconds, name),
        sources: splitList(links),
        algorithms: submitTo,
        sign,
        thumbnail: thumbnailImage,
        createdAt: stamp,
      },
    });
    const pieceSize = 2 * 1024 * 1024;
    for (let at = 0; at < source.size; at += pieceSize) {
      const slice = new Uint8Array(await source.slice(at, at + pieceSize).arrayBuffer());
      const path = `/api/vvsh/session/${session.jobId}/piece`;
      try {
        await api(path, { body: { data: base64url(slice), index: Math.floor(at / pieceSize) } });
      } catch (error) {
        toast(`Warning: uploading piece ${Math.floor(at / pieceSize) + 1} failed (${errorMessage(error)}). Retrying once.`, 'info');
        await new Promise((resolve) => setTimeout(resolve, 250));
        await api(path, { body: { data: base64url(slice), index: Math.floor(at / pieceSize) } });
      }
      onProgress(Math.min(99, Math.round(((at + slice.length) / source.size) * 100)));
    }
    // Finishing answers at once and the work runs as a job: poll it instead of holding
    // one request open for a large upload. Warnings of the job's automatic retry arrive
    // before the retry runs; a total failure arrives as the job's error.
    let state = await api<{ status: 'running' | 'done' | 'error'; warnings?: string[]; cid?: string; error?: string; progress?: number }>(
      `/api/vvsh/session/${session.jobId}/finish`,
      { body: {} }
    );
    // The provider answers "running" at 0% while it starts the encoder; show that this is
    // provider processing now instead of leaving the upload percentage on screen until
    // the first slow poll comes back.
    if (state.status === 'running') onProcessing?.(state.progress ?? 0);
    const warned = new Set<string>();
    const showWarnings = () => {
      for (const warning of state.warnings ?? []) {
        if (warned.has(warning)) continue;
        warned.add(warning);
        toast(`Warning: ${warning}`, 'info');
      }
    };
    showWarnings();
    while (state.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      state = await api(`/api/vvsh/session/${session.jobId}`);
      onProcessing?.(state.progress ?? null);
      showWarnings();
    }
    onProcessing?.(null);
    if (state.status === 'error') throw new Error(state.error || 'The upload failed');
    return { cid: state.cid ?? '', warnings: state.warnings };
  };

  /** Publishes in stages — encode each quality, upload object by object, commit — and
   *  every finished step is recorded, so it can be picked back up after any interruption. */
  const run = async (existing?: VvshJob | null) => {
    // Only upload to nodes that are still enabled and accepting uploads; a saved history
    // job may name a node that was disabled or removed since it started.
    const targets = enabledProviders.filter((n) => chosenProviders.includes(n.id));
    // Drop node ids that are no longer available (a saved history job can outlive a node).
    const submitAlgorithms = chosenAlgorithms.filter((id) => enabledAlgorithms.some((node) => node.id === id));
    const resuming = existing && existing.status !== 'done' ? existing : null;
    // Starting a run sets job.status to "working", which is also the auto-resume
    // effect's trigger. Claim the run synchronously so that effect (or a quick second
    // click) cannot encode and commit a second manifest with a different createdAt/CID.
    if (!targets.length || running.current) return;
    // If another mounted VvshCompose is already running this exact job (for example after
    // navigating away and back), let it finish instead of starting a duplicate upload.
    if (resuming && isVvshJobActive(resuming.id)) return;
    running.current = true;
    autoStarted.current = true;
    let ownedActiveId: string | null = null;
    let createdId: string | null = null;
    try {
      setResult(null);
      if (configProblem) throw new Error(configProblem);
      // After a reload the picker is empty — the video itself is kept in IndexedDB for
      // exactly this, so a resumed job does not need the file to be chosen again.
      const source: Blob | null = file ?? (resuming ? await getStoredFile(`${resuming.id}:source`) : null);
      if (!source) throw new Error('Pick the video file first');
      // A resumed job has no file and may have no thumbnail yet. Capture its midpoint
      // in the same probe pass unless the user has already picked or cleared one.
      const needsDefaultThumbnail = !thumbnailRef.current && !thumbnailTouched.current;
      const probed = await probeVideo(source, previewSplits, previewWidthValue, previewQualityValue, needsDefaultThumbnail);
      const totalSeconds = probed.seconds || seconds;
      if (!(totalSeconds > 0)) throw new Error('Could not read a length from this video');
      if (!(chunkSecondsValue > 0)) throw new Error('Time per chunk must be 1 or more');
      if (rows.some((row) => !row.audioOnly && (!(row.width > 0) || !(row.height > 0)))) throw new Error('Every video encoding needs a width and a height');
      if (probed.seconds) setSeconds(Math.round(probed.seconds));
      // A resumed job may not have measured the source yet; this also gives the frame
      // picker the measured frame rate (it defaults to 30 fps until this is known).
      if (!file) setSource({ width: probed.width, height: probed.height, fps: snapFps(probed.fps) });
      const publishThumbnail = publishableThumbnail(probed.thumbnail);
      if (needsDefaultThumbnail && !publishThumbnail && !thumbnailRef.current && !thumbnailTouched.current) {
        toast('The video opened, but its midpoint frame could not be captured. It will be published without a thumbnail unless you pick one.', 'info');
      }
      const id = resuming?.id ?? newJobId();
      const attempt = (resuming?.attempts ?? 0) + 1;
      const retryBudget = clampVvshRetries(resuming?.retries ?? DEFAULT_VVSH_RETRIES);
      const fresh: VvshJob = {
        ...resuming,
        id,
        name: (meta.title.trim() || (file?.name ?? resuming?.name ?? 'video').replace(/\.vvsh$/i, '').replace(/\.[^.]+$/, '') || 'video') + '.vvsh',
        totalSeconds,
        rows,
        chunkSeconds: chunkSecondsValue,
        previewSplits,
        sourceMime: allAudioOnly ? 'audio/webm' : 'video/webm',
        status: 'working',
        stage: 'Encoding',
        pct: 0,
        encoded: resuming?.encoded ?? [],
        uploaded: resuming?.uploaded ?? [],
        updatedAt: Date.now(),
        // A history retry starts without the video picker; these are the choices that let
        // the run target the same providers/listing nodes and publish the same metadata.
        providerIds: [...chosenProviders],
        algorithmIds: [...chosenAlgorithms],
        meta: { ...meta },
        sign,
        thumbnail: publishThumbnail,
        links,
        pairs: { ...pairs },
        previewWidth: previewWidthValue,
        previewQuality: previewQualityValue,
        retries: retryBudget,
        attempts: attempt,
        startedAt: resuming?.startedAt ?? Date.now(),
        finishedAt: undefined,
        error: undefined,
      };
      ownedActiveId = id;
      markVvshJobActive(id, true);
      createdId = id;
      jobRef.current = fresh;
      setJob(fresh);
      await saveJob(fresh);
      await putBlob(`${id}:source`, source);
      const encoder = await api<{ backend: 'ffmpeg' | 'mediarecorder'; warning?: string }>('/api/vvsh/encoder');
      if (encoder.backend === 'ffmpeg') {
        await persist({ stage: 'Uploading to the local FFmpeg encoder', pct: 0 });
        const stamp = new Date().toISOString();
        let cid = '';
        // The finished content id goes to the selected algorithm nodes — once, from the
        // first provider that takes it.
        let submitTo = submitAlgorithms;
        for (const node of targets) {
          const published = await uploadVideo('publish', node, source, fresh.name, totalSeconds, probed.previews, publishThumbnail, (pct) => void persist({ pct }), undefined, submitTo, stamp);
          submitTo = [];
          cid = published.cid;
        }
        await persist({ status: 'done', stage: 'Done (FFmpeg)', pct: 100, cid });
        setResult(cid);
        toast('Published with FFmpeg', 'success');
        return;
      }
      if (encoder.warning) toast(`Warning: ${encoder.warning}`, 'info');
      // 1) Each quality is encoded once and kept — a resumed job does not redo them.
      // One WebM recording per chunk, so every chunk plays on its own (sparse playback).
      const webm: Record<string, Uint8Array[]> = {};
      // Every row (video and/or audio-only) is encoded once and kept in the same .vvsh.
      const encodingRows = rows;
      for (const row of encodingRows) {
        // The cache key carries the whole encode configuration: chunks recorded for a
        // different chunk length or size are never spliced into this timeline (that is
        // how a resumed job used to break playback — its old chunks sat in the wrong
        // time slots and the video played only the first seconds). Audio chunks are
        // keyed by their Opus bitrate and kept apart from video cache entries.
        const key = row.audioOnly
          ? `${id}:enc-audio:${row.id}:${chunkSecondsValue}:${row.kbps}`
          : `${id}:enc3:${row.id}:${chunkSecondsValue}:${row.width}x${row.height}`;
        const done = await getBlob(key);
        if (done) {
          webm[row.id] = unpackSegments(done);
          continue;
        }
        await persist({ stage: row.audioOnly ? `Encoding audio only (${row.kbps} kbps)` : `Encoding ${row.height}p ${row.fps}fps`, pct: 0 });
        const chunks = await transcodeSegments(source, row, config.chunkSeconds, (fraction) => void persist({ pct: Math.round(fraction * 99) }), totalSeconds);
        await putBlob(key, packSegments(chunks));
        webm[row.id] = chunks;
        await persist({ encoded: [...(jobRef.current?.encoded ?? []), row.id] });
      }
      // 2) Build and upload object by object; every hash is recorded, so a resume skips it.
      await persist({ stage: 'Uploading', pct: 0 });
      const estimate = Math.max(1, (plan?.chunkCount ?? 1) * (encodingRows.length + 1) + 64);
      const { file: vvsh } = await buildVvsh(
        new Uint8Array(0),
        {
          totalSeconds,
          config,
          previews: probed.previews,
          previewWidth: previewWidthValue,
          previewQuality: previewQualityValue,
          sourceMime: allAudioOnly ? 'audio/webm' : 'video/webm',
          webm,
        },
        async (hash, data) => {
          if (jobRef.current?.uploaded.includes(hash)) return;
          for (const node of targets) {
            await api('/api/vvsh/object', { method: 'PUT', body: { nodeId: node.id, hash, data: base64url(data) } });
          }
          const uploaded = [...(jobRef.current?.uploaded ?? []), hash];
          await persist({ uploaded, pct: Math.min(98, Math.round((uploaded.length / estimate) * 98)) });
        }
      );
      // 3) Commit the file (its metadata and root) and put it in front of the search nodes.
      await persist({ stage: 'Publishing', pct: 99 });
      const manifest: Manifest = {
        v: 1,
        name: fresh.name,
        mime: 'video/x-vvsh',
        size: 0,
        chunkSize: 1024 * 1024,
        chunks: [],
        createdAt: new Date().toISOString(),
        vvsh,
        meta: buildMeta(totalSeconds, fresh.name),
      };
      const fallback = splitList(links);
      if (fallback.length) manifest.sources = fallback;
      let cid = '';
      // The finished content id goes to the selected algorithm nodes — once, from the
      // first provider that commits the stream.
      let submitTo = submitAlgorithms;
      for (const node of targets) {
        const committed = await api<{ cid: string; listed: number }>('/api/vvsh/manifest', {
          body: { nodeId: node.id, manifest, algorithms: submitTo, sign, thumbnail: publishThumbnail },
        });
        submitTo = [];
        cid = committed.cid;
      }
      await persist({ status: 'done', stage: 'Done', pct: 100, cid });
      setResult(cid);
      toast('Published', 'success');
    } catch (e) {
      const message = errorMessage(e);
      const current = jobRef.current;
      const maxRetries = clampVvshRetries(current?.retries ?? DEFAULT_VVSH_RETRIES);
      const attempts = current?.attempts ?? 0;
      // Only retry a run that actually created its saved job: a configuration or source
      // validation failure before that point cannot be fixed by trying again.
      if (alive.current && createdId && current?.id === createdId && current.status === 'working' && attempts <= maxRetries) {
        const nextAttempt = attempts + 1;
        await persist({
          status: 'working',
          stage: `Retrying after failure (attempt ${nextAttempt} of ${maxRetries + 1})`,
          pct: 0,
          error: undefined,
        });
        toast(`Publishing failed: ${message}. Retrying automatically (attempt ${nextAttempt} of ${maxRetries + 1})…`, 'info');
        if (retryTimer.current !== null) clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => {
          retryTimer.current = null;
          void run(jobRef.current);
        }, 1500);
      } else {
        await persist({ status: 'error', stage: 'Stopped', error: message });
        toast(message, 'error');
      }
    } finally {
      if (ownedActiveId) markVvshJobActive(ownedActiveId, false);
      running.current = false;
    }
  };

  /** Upload the source for provider-side conversion and polled completion. */
  const runPassthrough = async () => {
    const targets = enabledProviders.filter((n) => chosenProviders.includes(n.id));
    if (!targets.length) return;
    if (configProblem) {
      toast(configProblem, 'error');
      return;
    }
    if (rows.some((row) => !row.audioOnly && (!(row.width > 0) || !(row.height > 0)))) {
      toast('Every video encoding needs a width and a height', 'error');
      return;
    }
    try {
      setResult(null);
      setPassPct(0);
      setProcessPct(null);
      // After a reload the picker is empty — the video itself is kept in IndexedDB, so an
      // unfinished job's source is picked back up from there.
      const source: Blob | null = file ?? (job && job.status !== 'done' ? await getStoredFile(`${job.id}:source`) : null);
      if (!source) throw new Error('Pick the video file first');
      const needsDefaultThumbnail = !thumbnailRef.current && !thumbnailTouched.current;
      const probed = await probeVideo(source, previewSplits, previewWidthValue, previewQualityValue, needsDefaultThumbnail);
      const totalSeconds = probed.seconds || seconds;
      if (!file) setSource({ width: probed.width, height: probed.height, fps: snapFps(probed.fps) });
      const publishThumbnail = publishableThumbnail(probed.thumbnail);
      if (needsDefaultThumbnail && !publishThumbnail && !thumbnailRef.current && !thumbnailTouched.current) {
        toast('The video opened, but its midpoint frame could not be captured. It will be published without a thumbnail unless you pick one.', 'info');
      }
      const name = (meta.title.trim() || file?.name?.replace(/\.[^.]+$/, '') || job?.name?.replace(/\.vvsh$/i, '') || 'video') + '.vvsh';
      const stamp = new Date().toISOString();
      let cid = '';
      // The finished content id goes to the selected algorithm nodes — once, from the
      // first provider that converts the video.
      let submitTo = chosenAlgorithms;
      for (const node of targets) {
        const answer = await uploadVideo('convert', node, source, name, totalSeconds, probed.previews, publishThumbnail, setPassPct, setProcessPct, submitTo, stamp);
        submitTo = [];
        cid = answer.cid;
      }
      setPassPct(100);
      setResult(cid);
      toast('Stored on the provider', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setPassPct(null);
      setProcessPct(null);
    }
  };

  // A job still working when the page reopens continues on its own — the progress keeps
  // moving after a refresh instead of waiting for another button press. An Upload jobs
  // retry marks the history job as current with attempts reset and status "working", so
  // this same path starts it without asking for the video again.
  useEffect(() => {
    if (autoStarted.current || running.current || job?.status !== 'working') return;
    if (job && isVvshJobActive(job.id)) return;
    if (!enabledProviders.some((node) => chosenProviders.includes(node.id))) return;
    autoStarted.current = true;
    void run(job);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status, chosenProviders.length, enabledProviders.length]);

  // If this job is already running in another VvshCompose instance (leaving Publish and
  // coming back while the browser work continues), mirror its saved progress instead of
  // starting a duplicate. The other run owns the upload; this view only follows it.
  useEffect(() => {
    if (!job || running.current || !isVvshJobActive(job.id)) return;
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const poll = async () => {
      const latest = await loadVvshJob(job.id).catch(() => undefined);
      if (stopped || !latest) return;
      jobRef.current = latest;
      setJob(latest);
      if (latest.status === 'done' && latest.cid) setResult(latest.cid);
      if (!isVvshJobActive(latest.id)) {
        stopped = true;
        if (timer !== null) clearInterval(timer);
      }
    };
    timer = setInterval(() => void poll(), 1000);
    void poll();
    return () => {
      stopped = true;
      if (timer !== null) clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, job?.status]);

  // The progress card is always on the page (below the buttons): whatever runs fills it
  // in where the user already is, instead of appearing somewhere they are not looking.
  const canResume = Boolean(job && job.status !== 'done');
  // The video the thumbnail picker can use: the chosen file, or a resumed job's stored
  // source. A finished job no longer needs that stored blob in the picker.
  const videoForThumbnailPicker = file ?? (canResume ? resumeSource : null);
  useEffect(() => {
    // If the source disappears while the dialog is open (for example a resumed job
    // finishes in the background), close it so it cannot reopen for a later file.
    if (!videoForThumbnailPicker) setFramePickerOpen(false);
  }, [videoForThumbnailPicker]);
  // The rules for the progress card (result wins, provider progress beats upload
  // progress, and a remembered unfinished job is only shown while nothing else runs)
  // live in a pure helper so they are tested without a browser.
  const { completed, pct: progressPct, title: progressTitle, hint: progressHint } = vvshProgressView({
    result,
    processPct,
    passPct,
    job,
    rows: rows.length,
  });

  return (
    <div className="publish-layout">
      <div className="form-stack">
      <h3>Verifiable video stream (.vvsh)</h3>
      <span className="hint">
        The video becomes chunks of I/P/B frames under a merkle tree whose last layers hold one encoding per bitrate. The .vvsh file itself is
        just its metadata and the tree root — every branch and chunk is stored on its own, so seeking fetches only what it needs.
      </span>
      {!file ? (
        job && job.status !== 'done' ? (
          <div className="card row between">
            <div>
              <strong>{job.name}</strong>
              <div className="small muted">
                Unfinished job — the video itself is kept in this browser, so it survives a refresh. Resume below picks it back up.
              </div>
            </div>
            <button className="small" onClick={() => input.current?.click()}>
              Change
            </button>
          </div>
        ) : (
        <div
          className={`dropzone ${over ? 'over' : ''}`}
          onClick={() => input.current?.click()}
          onDragOver={(e) => (e.preventDefault(), setOver(true))}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const picked = e.dataTransfer.files[0];
            if (picked) void choose(picked);
          }}
        >
          <UploadCloud size={44} />
          <h2 style={{ margin: '12px 0 6px', color: 'var(--text)' }}>Drop a video or click to choose</h2>
          <p>Any video file — it is encoded to each quality below and published as a seekable stream.</p>
        </div>
        )
      ) : (
        <div className="card row between">
          <div>
            <strong>{file.name}</strong>
            <div className="small muted">
              {file.type || 'video'} · {(file.size / (1024 * 1024)).toFixed(1)} MB{seconds ? ` · ${formatClock(seconds)}` : ''}
            </div>
          </div>
          <button
            className="small"
            onClick={() => {
              chooseSequence.current += 1;
              setFile(null);
              setSeconds(0);
            }}
          >
            Change
          </button>
        </div>
      )}
      <input
        ref={input}
        type="file"
        hidden
        accept="video/*,.mkv,.mov,.mp4,.m4v,.webm,.ogv,.avi,.wmv,.flv,.ts"
        onChange={(e) => e.target.files?.[0] && void choose(e.target.files[0])}
      />
      <div className="field">
        <span>Video length</span>
        <span className="mono" style={{ display: 'block', fontSize: '1.1em' }}>
          {seconds > 0 ? formatClock(seconds) : '—'}
        </span>
        <span className="hint" style={{ display: 'block' }}>
          Read from the video itself{source?.width ? ` · ${source.width}×${source.height}` : ''}
          {source?.fps ? ` · ${source.fps} fps` : ''}
        </span>
      </div>
      <label className="field">
        Links <span className="hint">Copies elsewhere (YouTube, archive.org, IPFS…), used when no provider has the stream. One per line.</span>
        <textarea value={links} onChange={(e) => setLinks(e.target.value)} rows={2} placeholder="https://www.youtube.com/watch?v=…" />
      </label>
      <MetaFields meta={meta} setMeta={setMeta} hideFormat />
      <ContentDataFields pairs={pairs} onChange={setPairs} />
      <details className="field">
        <summary style={{ cursor: 'pointer' }}>Advanced settings — chunks and previews (filled in with sensible defaults)</summary>
        <div className="form-grid" style={{ marginTop: 10 }}>
          <label className="field">
            Time per chunk (seconds)
            <input
              type="number"
              min={0}
              value={chunkSeconds}
              placeholder="5"
              onChange={(e) => setChunkSeconds(e.target.value)}
            />
            <span className="hint">1 or more · chunks = length ÷ this · 5 by default</span>
          </label>
          <label className="field">
            Image previews
            <input
              type="number"
              min={0}
              value={previews}
              placeholder="100"
              onChange={(e) => setPreviews(e.target.value)}
            />
            <span className="hint">
              0 or more · 0 = no previews · one every 10 seconds of video by default, at least 10 and never more than 100 ·{' '}
              {previewWidthValue}px at quality {previewQualityValue} ≈{' '}
              {previewEstimateMb > 0.01 ? `${previewEstimateMb.toFixed(2)} MB` : '0 MB'} total
            </span>
          </label>
          <label className="field">
            Preview width (px)
            <select
              value={previewWidthCustom || !PREVIEW_WIDTHS.includes(Number(previewWidth)) ? 'custom' : previewWidth}
              onChange={(e) => {
                const value = e.target.value;
                if (value === 'custom') setPreviewWidthCustom(true);
                else {
                  setPreviewWidthCustom(false);
                  setPreviewWidth(value);
                }
              }}
            >
              {PREVIEW_WIDTHS.map((width) => (
                <option key={width} value={width}>
                  {width}
                </option>
              ))}
              <option value="custom">Other…</option>
            </select>
            {(previewWidthCustom || !PREVIEW_WIDTHS.includes(Number(previewWidth))) && (
              <input
                type="number"
                min={80}
                max={1280}
                step={20}
                value={previewWidth}
                placeholder="256"
                onChange={(e) => setPreviewWidth(e.target.value)}
              />
            )}
            <span className="hint">80–1280 · 256 by default · recorded in the video's file</span>
          </label>
          <label className="field">
            Preview quality
            <input
              type="number"
              min={0.1}
              max={1}
              step={0.05}
              value={previewQuality}
              placeholder="0.5"
              onChange={(e) => setPreviewQuality(e.target.value)}
            />
            <span className="hint">0.1–1 · 0.5 by default · recorded in the video's file</span>
          </label>
        </div>
      </details>
      <div className="field">
        <span style={{ display: 'block', marginBottom: 10 }}>Encodings — video qualities and audio-only tracks</span>
        <span className="hint" style={{ display: 'block', marginBottom: 10 }}>
          Every row is stored in each chunk. A video row has a resolution and frame rate; an audio-only row stores just an Opus track.
          Mix them freely — for example 1080p, 720p and an audio-only 128 kbps track — and the player lists each row as an encoding.
        </span>
        {rows.map((row, index) => {
          const report = row.audioOnly ? null : fitReport(source, row.width, row.height, row.fit);
          const change = report ? (row.fit === 'crop' ? report.cropPct : report.squishPct) : 0;
          const messages: string[] = [];
          if (row.audioOnly) {
            if (!Number.isInteger(row.kbps) || row.kbps < AUDIO_ONLY.minKbps || row.kbps > AUDIO_ONLY.maxKbps) {
              messages.push(`Audio bitrate must be a whole number between ${AUDIO_ONLY.minKbps} and ${AUDIO_ONLY.maxKbps} kbps.`);
            }
          } else {
            if (!row.height || !row.width) messages.push('Width and height must not be empty.');
            if (overSource(row)) messages.push('This encoding is above what the video itself carries — the extra bytes add no detail.');
            if (report!.tooSmall) {
              messages.push(`The content is too small (${source?.width}×${source?.height}) — it is scaled up, which adds no detail.`);
            }
            if (report!.ratioWarning === 'wide') {
              messages.push(`The ratio is too wide for this video — ${change.toFixed(0)}% will be ${row.fit === 'crop' ? 'cropped from the top and bottom' : 'squished out of shape'}.`);
            }
            if (report!.ratioWarning === 'tall') {
              messages.push(`The ratio is too tall for this video — ${change.toFixed(0)}% will be ${row.fit === 'crop' ? 'cropped from the sides' : 'squished out of shape'}.`);
            }
            if (report!.note) messages.push(report!.note);
          }
          return (
          // Keyed by position only: editing a row re-derives its id (480p30 → 720p30),
          // and a changing key would remount the row — that is what stole the focus from
          // the field being typed and jolted the form.
          <div key={index} className="card form-stack">
            <div className="row between" style={{ alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
              <strong className="small">
                {row.audioOnly ? `Audio only (${row.kbps || '—'} kbps)` : `Video ${row.height || '—'}p ${row.fps || '—'} fps`}
              </strong>
              <Switch checked={row.audioOnly === true} onChange={(on) => setRowAudioOnly(index, on)} label="Audio only" />
            </div>
            {row.audioOnly ? (
              <div className="encode-grid">
                <label className="field" style={{ maxWidth: 280 }}>
                  Audio bitrate (kbps)
                  <input
                    type="number"
                    min={AUDIO_ONLY.minKbps}
                    max={AUDIO_ONLY.maxKbps}
                    step={1}
                    value={row.kbps || ''}
                    placeholder={String(AUDIO_ONLY.defaultKbps)}
                    onChange={(e) => updateAudioRow(index, e.target.value)}
                  />
                  <span className="hint">
                    {AUDIO_ONLY.minKbps}–{AUDIO_ONLY.maxKbps} kbps, whole number · Opus · {AUDIO_ONLY.defaultKbps} by default
                  </span>
                </label>
              </div>
            ) : (
              <>
            <div className="encode-grid">
              <label className="field">
                Height
                <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <select
                    value={row.customHeight || !RESOLUTIONS.includes(row.height) ? 'custom' : row.height}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value === 'custom') updateRow(index, { customHeight: true });
                      else updateRow(index, { height: Number(value), width: HEIGHT_TO_WIDTH[Number(value)] ?? row.width, customHeight: false, customWidth: false });
                    }}
                    aria-label="Height"
                  >
                    {RESOLUTIONS.map((height) => (
                      <option key={height} value={height}>
                        {height}p
                      </option>
                    ))}
                    <option value="custom">Other…</option>
                  </select>
                  {(row.customHeight || !RESOLUTIONS.includes(row.height)) && (
                    <input
                      type="number"
                      min={1}
                      max={4320}
                      step={1}
                      aria-label="Custom height"
                      value={row.height ? String(row.height) : ''}
                      placeholder="Height"
                      style={{ width: 88 }}
                      onChange={(e) => updateRow(index, { height: e.target.value.trim() === '' ? 0 : Math.min(4320, Math.max(1, Math.round(Number(e.target.value) || 0))), customHeight: true })}
                    />
                  )}
                </div>
              </label>
              <label className="field">
                Width
                <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <select
                    value={row.customWidth || !WIDTHS.includes(row.width) ? 'custom' : row.width}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value === 'custom') updateRow(index, { customWidth: true });
                      else updateRow(index, { width: Number(value), height: WIDTH_TO_HEIGHT[Number(value)] ?? row.height, customWidth: false, customHeight: false });
                    }}
                    aria-label="Width"
                  >
                    {WIDTHS.map((width) => (
                      <option key={width} value={width}>
                        {width}w
                      </option>
                    ))}
                    <option value="custom">Other…</option>
                  </select>
                  {(row.customWidth || !WIDTHS.includes(row.width)) && (
                    <input
                      type="number"
                      min={1}
                      max={7680}
                      step={1}
                      aria-label="Custom width"
                      value={row.width ? String(row.width) : ''}
                      placeholder="Width"
                      style={{ width: 88 }}
                      onChange={(e) => updateRow(index, { width: e.target.value.trim() === '' ? 0 : Math.min(7680, Math.max(1, Math.round(Number(e.target.value) || 0))), customWidth: true })}
                    />
                  )}
                </div>
              </label>
              <label className="field">
                Adjust to fill
                <select
                  value={row.fit}
                  onChange={(e) => updateRow(index, { fit: e.target.value as 'crop' | 'squish' })}
                  aria-label="Shape adjustment"
                >
                  <option value="crop">Crop to fill</option>
                  <option value="squish">Squish to fill</option>
                </select>
              </label>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <label className="field" style={{ marginBottom: 0 }}>
                Frame rate
                <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <select
                    value={FRAME_RATES.includes(row.fps) ? row.fps : 'custom'}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value === 'custom') updateRow(index, { customFps: true });
                      else updateRow(index, { fps: Number(value), customFps: false });
                    }}
                    aria-label="Frame rate"
                  >
                    {FRAME_RATES.map((fps) => (
                      <option key={fps} value={fps}>
                        {fps} fps
                      </option>
                    ))}
                    <option value="custom">Other…</option>
                  </select>
                  {(row.customFps || !FRAME_RATES.includes(row.fps)) && (
                    <input
                      type="number"
                      min={1}
                      max={240}
                      step={1}
                      aria-label="Custom frame rate"
                      value={String(row.fps)}
                      style={{ width: 88 }}
                      onChange={(e) => updateRow(index, { fps: Math.min(240, Math.max(1, Math.round(Number(e.target.value) || 30))), customFps: true })}
                    />
                  )}
                </div>
              </label>
              <span className="hint" style={{ whiteSpace: 'nowrap' }}>
                ≈ {(estimateBytes(row, seconds) / (1024 * 1024)).toFixed(1)} MB
              </span>
              <button className="small" style={{ marginLeft: 'auto' }} onClick={() => setRows((current) => current.filter((_, i) => i !== index))} disabled={rows.length <= 1}>
                ×
              </button>
            </div>
              </>
            )}
            {row.audioOnly && (
              <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="hint" style={{ whiteSpace: 'nowrap' }}>
                  ≈ {(estimateBytes(row, seconds) / (1024 * 1024)).toFixed(2)} MB
                </span>
                <button className="small" style={{ marginLeft: 'auto' }} onClick={() => setRows((current) => current.filter((_, i) => i !== index))} disabled={rows.length <= 1}>
                  ×
                </button>
              </div>
            )}
          <div className="tiny" style={{ minHeight: 16, color: 'var(--warning, #b8860b)' }}>{messages.join(' ')}</div>
          </div>
          );
        })}
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          <button
            className="small"
            onClick={() => setRows((current) => [...current, { id: rowId(720, 30), height: 720, width: 1280, fit: 'crop', fps: 30, kbps: defaultKbps(720, 30) }])}
          >
            + Add video encoding
          </button>
          <button className="small" onClick={addAudioRow}>
            + Add audio only
          </button>
        </div>

        <span className="banner danger small" style={{ minHeight: 38, visibility: configProblem ? 'visible' : 'hidden' }}>
          {configProblem ?? '\u00a0'}
        </span>

        {/* Both banners sit in slots that are always the same height, so a warning coming
            or going never shifts the form or steals the focus from the field being typed. */}
        <span
          className="banner warning small"
          style={{ minHeight: 38, visibility: source && (source.height > 0 || source.fps > 0) && rows.some((row) => !row.audioOnly && overSource(row)) ? 'visible' : 'hidden' }}
        >
          This video is {source?.height ?? ''}p{source?.fps ? ` at ${source.fps} fps` : ''} — encoding it higher than that adds bytes without adding
          detail. The marked rows are above the source.
        </span>
        <span className="banner warning small" style={{ minHeight: 38, visibility: duplicates.length > 0 ? 'visible' : 'hidden' }}>
          Two encodings are configured the same ({duplicates.join(', ')}) — one of them is redundant and only adds bytes.
        </span>
      </div>
      {plan && (
        <span className="hint">
          {plan.chunkCount} chunk{plan.chunkCount === 1 ? '' : 's'} × {bitrates.length} encoding{bitrates.length === 1 ? '' : 's'} · {plan.previewCount} preview
          {plan.previewCount === 1 ? '' : 's'}
        </span>
      )}
      </div>
      <div className="form-stack">
        <ThumbPicker
          value={thumbnail}
          onChange={(picked) => changeThumbnail(picked, true)}
          onSelectFromVideo={videoForThumbnailPicker ? () => setFramePickerOpen(true) : undefined}
          videoPicker={
            framePickerOpen && videoForThumbnailPicker ? (
              <VideoFramePicker
                source={videoForThumbnailPicker}
                fps={source?.fps}
                onUse={(picked) => {
                  changeThumbnail(picked, true);
                  setFramePickerOpen(false);
                }}
                onClose={() => setFramePickerOpen(false)}
              />
            ) : null
          }
        />
        <div className="field">
          <span>Upload to providers</span>
          <NodePicker nodes={enabledProviders} selected={chosenProviders} setSelected={setChosenProviders} describe={describeProvider} />
        </div>
        <div className="field">
          <span>Submit to algorithm nodes</span>
          <NodePicker nodes={enabledAlgorithms} selected={chosenAlgorithms} setSelected={setChosenAlgorithms} describe={describeAlgorithm} />
        </div>
        <SignCard sign={sign} setSign={setSign} />
        <div className="row">
          <button className="primary small" disabled={(!file && !canResume) || !chosenProviders.length || !bitrates.length || Boolean(configProblem) || job?.status === 'working'} onClick={() => void run(job ? { ...job, attempts: 0 } : job)}>
            {job && job.status !== 'done' ? 'Resume publishing' : 'Process & publish'}
          </button>
          <button className="small" disabled={(!file && !canResume) || !chosenProviders.length || !bitrates.length || Boolean(configProblem) || job?.status === 'working'} onClick={() => void runPassthrough()}>
            Convert on the provider
          </button>
          {job && job.status !== 'done' && (
            <button
              className="small"
              disabled={job?.status === 'working'}
              onClick={() => {
                void clearJob().then(() => {
                  jobRef.current = null;
                  setJob(null);
                  setResumeSource(null);
                  setFramePickerOpen(false);
                });
              }}
            >
              Discard the unfinished job
            </button>
          )}
        </div>
        {/* Always in place: pressing a button fills this card in, so the progress is never
            somewhere else on the page than where the user is looking. */}
        <div className="card form-stack">
          <div className="row between">
            <strong>{progressTitle}</strong>
            <span className="hint">{progressHint}</span>
          </div>
          <div className={`progress${completed ? ' done' : ''}`} aria-label="Encoding and publishing progress">
            <div style={{ width: `${progressPct}%` }} />
          </div>
          {job && job.status !== 'done' && job.error && <div className="banner danger small">{job.error}</div>}
          {job && job.status !== 'done' && (
            <span className="hint">Kept in this browser (IndexedDB) — closing or refreshing the page keeps the work; press resume to continue.</span>
          )}
          {result && (
            <span className="hint">
              Content id: <code>{result}</code>
            </span>
          )}
        </div>
        {!chosenProviders.length && <span className="hint">Pick a content provider node to upload to.</span>}
      </div>
    </div>
  );
}