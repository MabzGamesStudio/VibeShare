// Provider-side .vvsh work: pricing a conversion and running it. A client can upload just
// the video and let this node calculate the .vvsh stream (its encodings, chunk tree and
// previews) — the quote depends on the metadata (how many chunks and previews), the
// video's length and the encodings chosen.
import { DEFAULT_CHUNK_SIZE, type Manifest } from '../shared/content.js';
import { DEFAULT_VVSH_BUILD, buildVvsh, vvshPlan, type VvshBuildConfig } from '../shared/vvsh-encode.js';
import type { VvshConvertQuote, VvshFile, VvshHash, VvshRendition } from '../shared/vvsh.js';
import { transcodeVvshWebm } from './transcode.js';

/** What a .vvsh conversion costs on this node. */
export interface VvshConvertPricing {
  /** Credits per MiB of the uploaded video. */
  perMiB: number;
  /** Credits per chunk built (counted per bitrate encoding). */
  perChunk: number;
  /** Credits per bitrate encoding level. */
  perRendition: number;
  /** Credits per image preview. */
  perPreview: number;
}

/** What one conversion costs: the metadata (chunks, previews), the length and the encodings. */
export function quoteVvsh(
  pricing: VvshConvertPricing,
  input: { bytes: number; totalSeconds: number; config: VvshBuildConfig }
): VvshConvertQuote {
  const { chunkCount, previewCount } = vvshPlan(input.totalSeconds, input.config);
  const renditions = input.config.bitrates.length;
  const breakdown = {
    MiB: Math.ceil(input.bytes / (1024 * 1024)),
    chunks: chunkCount * renditions,
    renditions,
    previews: previewCount,
  };
  const credits =
    breakdown.MiB * pricing.perMiB + breakdown.chunks * pricing.perChunk + breakdown.renditions * pricing.perRendition + breakdown.previews * pricing.perPreview;
  return { credits: Math.max(0, Math.ceil(credits)), breakdown };
}

/** Standard video heights this node's automatic source-matched encoding can choose. */
const STANDARD_VIDEO_HEIGHTS: { height: number; label: string; kbps: number }[] = [
  { height: 2160, label: '4K', kbps: 20_000 },
  { height: 1440, label: '1440p', kbps: 10_000 },
  { height: 1080, label: '1080p', kbps: 5_000 },
  { height: 720, label: '720p', kbps: 2_500 },
  { height: 480, label: '480p', kbps: 1_200 },
  { height: 360, label: '360p', kbps: 800 },
  { height: 240, label: '240p', kbps: 400 },
  { height: 144, label: '144p', kbps: 200 },
];

/**
 * The automatic .vvsh config for a video URL: ONE encoding at the highest standard
 * height that fits the source (a 768-high source gets 720p, a 4K source 2160p; below
 * 144p the smallest standard encoding is used). Chunking and previews are the normal
 * defaults. Explicit caller-supplied configs still win in the fetch flow.
 */
export function defaultVvshConfigForHeight(sourceHeight: number, base: VvshBuildConfig = DEFAULT_VVSH_BUILD): VvshBuildConfig {
  const height = Number.isFinite(sourceHeight) && sourceHeight > 0 ? sourceHeight : 720;
  const chosen = STANDARD_VIDEO_HEIGHTS.find((tier) => tier.height <= height) ?? STANDARD_VIDEO_HEIGHTS[STANDARD_VIDEO_HEIGHTS.length - 1];
  const rendition: VvshRendition = {
    id: `${chosen.height}p`,
    label: chosen.label,
    height: chosen.height,
    kbps: chosen.kbps,
  };
  return {
    ...base,
    bitrates: [rendition],
  };
}

/**
 * Calculates one video's .vvsh stream here: the encodings, the chunk tree and the
 * previews. `onObject` receives every record and payload to store under its hash; the
 * returned manifest holds the metadata and root alone, ready for the client to sign.
 */
export async function convertVvsh(
  source: Uint8Array,
  options: {
    name: string;
    totalSeconds: number;
    config: VvshBuildConfig;
    meta?: Manifest['meta'];
    sourceMime?: string;
    previews?: string[];
    createdAt?: string;
    /** How far the encoding is, 0–100 — the job reports it to polling clients. */
    onProgress?: (percent: number) => void;
  },
  onObject: (hash: VvshHash, data: Uint8Array) => void | Promise<void>
): Promise<{ manifest: Manifest; vvsh: VvshFile }> {
  const { chunkCount } = vvshPlan(options.totalSeconds, options.config);
  const units = Math.max(1, options.config.bitrates.length * chunkCount);
  const webm = await transcodeVvshWebm(source, options.config, options.totalSeconds, (rendition, chunk, fraction) =>
    options.onProgress?.(Math.min(99, Math.round(((rendition * chunkCount + chunk + fraction) / units) * 100)))
  );
  const { file } = await buildVvsh(
    new Uint8Array(0),
    { totalSeconds: options.totalSeconds, config: options.config, sourceMime: 'video/webm', previews: options.previews, webm },
    (hash, data) => onObject(hash, data)
  );
  const manifest: Manifest = {
    v: 1,
    name: options.name,
    mime: 'video/x-vvsh',
    size: 0,
    chunkSize: DEFAULT_CHUNK_SIZE,
    chunks: [],
    createdAt: options.createdAt ?? new Date().toISOString(),
    vvsh: file,
  };
  if (options.meta && Object.keys(options.meta).length) manifest.meta = options.meta;
  return { manifest, vvsh: file };
}

/** The built-in default encodings a client gets when it sends no configuration. */
export function defaultVvshConfig(): { chunkSeconds: number; previewSplits: number; bitrates: VvshRendition[] } {
  return {
    chunkSeconds: DEFAULT_VVSH_BUILD.chunkSeconds,
    previewSplits: DEFAULT_VVSH_BUILD.previewSplits ?? 6,
    bitrates: [...DEFAULT_VVSH_BUILD.bitrates],
  };
}