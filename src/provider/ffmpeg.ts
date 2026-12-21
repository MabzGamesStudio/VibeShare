// Native FFmpeg VVSH encoding. The executable, its VP9/Opus encoders and any hardware
// VP9 encoder are probed before use (see encoder.ts); configuration comes from the live
// provider config. GPU encoding is attempted only when the probe actually ran a hardware
// test encode, and a failed hardware run falls back to CPU libvpx-vp9.
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '../shared/node/log.js';
import type { TraceStore } from '../shared/node/tracing-node.js';
import { validateVvshConfig, vvshPlan, type VvshBuildConfig } from '../shared/vvsh-encode.js';
import { countClusterFrames, splitWebm } from '../shared/webm.js';
import {
  currentEncoderConfig,
  hardwareInputArgs,
  hardwareVideoFilters,
  probeEncoder,
  type EncoderProbe,
  type HardwareVp9Encoder,
} from './encoder.js';

async function processOutput(
  executable: string,
  args: string[],
  input?: Uint8Array,
  traces?: TraceStore,
  onStdout?: (text: string) => void
): Promise<Buffer> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => {
      stdoutBytes += data.length;
      if (onStdout) onStdout(data.toString('utf8'));
      else stdout.push(data);
    });
    child.stderr.on('data', (data: Buffer) => {
      if (stderr.length < 32_000) stderr += data.toString('utf8').slice(0, 32_000 - stderr.length);
    });
    child.on('error', (error) => {
      traces?.trace('error', 'provider.ffmpeg', 'ffmpeg failed', { error: (error as Error).message });
      reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) {
        const out = onStdout ? Buffer.alloc(0) : Buffer.concat(stdout);
        // The executable is a dependency like any other API: one line per invocation.
        traces?.trace('dependency', 'provider.ffmpeg', 'ffmpeg run', {
          data: traces.summarize({ url: executable, method: 'spawn', args: args.length, inBytes: input?.length ?? 0, outBytes: stdoutBytes, ms: Date.now() - started, status: 0 }),
        });
        resolve(out);
      } else {
        const message = `FFmpeg exited with ${code}: ${stderr.trim().slice(-4000) || 'no error output'}`;
        traces?.trace('error', 'provider.ffmpeg', 'ffmpeg failed', { error: message, data: { exit: code } });
        reject(new Error(message));
      }
    });
    child.stdin.on('error', (error) => {
      if (code(error) !== 'EPIPE') {
        traces?.trace('error', 'provider.ffmpeg', 'ffmpeg failed', { error: (error as Error).message, message: 'stdin error' });
        reject(error);
      }
    });
    child.stdin.end(input ? Buffer.from(input) : undefined);
  });
}

function code(error: unknown): string {
  return (error as { code?: string })?.code ?? '';
}

/** True only when FFmpeg and both codecs required by the VVSH WebM encoding are usable. */
export function ffmpegAvailable(traces?: TraceStore): Promise<boolean> {
  // The probe itself is cached (and invalidated when the configured executable/mode
  // changes), so this no longer memoizes a result that could outlive a config save.
  return probeEncoder(currentEncoderConfig(), { traces }).then((probe) => probe.usable, () => false);
}

/** True when FFmpeg can encode an audio-only VVSH stream (executable + libopus). */
export function ffmpegAudioAvailable(traces?: TraceStore): Promise<boolean> {
  return probeEncoder(currentEncoderConfig(), { traces }).then((probe) => probe.audioUsable, () => false);
}

// ---------------------------------------------------------------------------
// -progress parsing (FFmpeg writes one key=value block every ~0.5 s on stdout)

export interface FfmpegProgressUpdate {
  seconds?: number;
  done?: boolean;
}

/**
 * Parses one line of FFmpeg's `-progress` stream. `out_time_us`/`out_time_ms` are
 * microseconds (FFmpeg's historical naming); `out_time` is HH:MM:SS.microseconds.
 */
export function parseFfmpegProgressLine(line: string): FfmpegProgressUpdate | undefined {
  const text = line.trim();
  if (!text) return undefined;
  const equals = text.indexOf('=');
  if (equals < 0) return undefined;
  const key = text.slice(0, equals).trim();
  const value = text.slice(equals + 1).trim();
  if (key === 'out_time_us' || key === 'out_time_ms') {
    if (!value || value === 'N/A') return undefined;
    const micros = Number(value);
    return Number.isFinite(micros) ? { seconds: Math.max(0, micros / 1_000_000) } : undefined;
  }
  if (key === 'out_time') {
    const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value);
    if (!match) return undefined;
    return { seconds: Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) };
  }
  if (key === 'progress') return { done: value === 'end' };
  return undefined;
}

/** Maps an encoded timestamp to the existing (rendition, chunk, fraction) progress units. */
export function progressForFfmpegTime(
  seconds: number,
  totalSeconds: number,
  chunkSeconds: number,
  chunkCount: number
): { chunk: number; fraction: number } {
  const count = Math.max(1, Math.trunc(chunkCount));
  const total = Math.max(0, totalSeconds);
  const clamped = Math.max(0, Math.min(total, Number.isFinite(seconds) ? seconds : 0));
  if (clamped >= total) return { chunk: count - 1, fraction: 1 };
  const scaled = clamped / Math.max(0.000_001, chunkSeconds);
  const chunk = Math.min(count - 1, Math.max(0, Math.floor(scaled)));
  return { chunk, fraction: Math.max(0, Math.min(1, scaled - chunk)) };
}

// ---------------------------------------------------------------------------
// Encoding

interface HardwareSelection {
  name: HardwareVp9Encoder;
  device?: string;
}

function hardwareFor(probe: EncoderProbe): HardwareSelection | undefined {
  if (!probe.usable || probe.effective.backend !== 'ffmpeg' || !probe.effective.gpu || !probe.effective.codec) return undefined;
  const info = probe.gpu.encoders.find((encoder) => encoder.name === probe.effective.codec && encoder.usable);
  if (!info) return undefined;
  return { name: info.name as HardwareVp9Encoder, device: info.device };
}

function renditionArgs(
  config: VvshBuildConfig,
  rendition: VvshBuildConfig['bitrates'][number],
  totalSeconds: number,
  hardware: HardwareSelection | undefined,
  outputPattern: string,
  audioOnly = false
): string[] {
  if (audioOnly) {
    // Audio only: drop every video stream explicitly, encode the first audio track with
    // libopus at the row's bitrate, and cut the same chunk slots as the video path.
    const audioKbps = Math.max(1, Math.round(Number(rendition.kbps)));
    return [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostats',
      '-progress',
      'pipe:1',
      '-fflags',
      '+genpts',
      '-i',
      'pipe:0',
      '-vn',
      '-map',
      '0:a:0',
      '-t',
      String(totalSeconds),
      '-c:a',
      'libopus',
      '-b:a',
      `${audioKbps}k`,
      '-af',
      'aresample=async=1:first_pts=0',
      '-f',
      'segment',
      '-segment_time',
      String(config.chunkSeconds),
      '-segment_format',
      'webm',
      '-segment_start_number',
      '0',
      '-reset_timestamps',
      '1',
      outputPattern,
    ];
  }
  const height = Math.max(0, Math.min(4320, Math.round(Number(rendition.height ?? 0))));
  const width = Math.max(0, Math.min(7680, Math.round(Number(rendition.width ?? 0))));
  const fps = Math.max(1, Math.min(240, Number(rendition.fps ?? 30)));
  const kbps = Math.max(1, Math.round(Number(rendition.kbps)));
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  // A forced width×height either crops to fill (scale to cover, then cut the overflow
  // off the sides or the top/bottom) or squishes the picture into the frame; without a
  // width the video keeps its own shape.
  const scale =
    width && height
      ? rendition.fit === 'squish'
        ? `scale=${even(width)}:${even(height)}`
        : `scale=${even(width)}:${even(height)}:force_original_aspect_ratio=increase,crop=${even(width)}:${even(height)}`
      : height
        ? `scale=-2:${even(height)}`
        : '';
  const filters = [scale, `fps=${fps}`, ...(hardware ? hardwareVideoFilters(hardware.name) : [])].filter(Boolean).join(',');
  const keyframes = Math.max(1, Math.round(config.chunkSeconds * fps));
  const videoArgs = hardware
    ? [
        '-c:v',
        hardware.name,
        '-b:v',
        `${kbps}k`,
        '-g',
        String(keyframes),
        '-keyint_min',
        String(keyframes),
        '-force_key_frames',
        `expr:gte(t,n_forced*${config.chunkSeconds})`,
      ]
    : [
        '-c:v',
        'libvpx-vp9',
        '-b:v',
        `${kbps}k`,
        '-g',
        String(keyframes),
        '-keyint_min',
        String(keyframes),
        '-sc_threshold',
        '0',
        '-force_key_frames',
        `expr:gte(t,n_forced*${config.chunkSeconds})`,
        '-row-mt',
        '1',
        '-deadline',
        'good',
        '-cpu-used',
        '3',
      ];
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostats',
    '-progress',
    'pipe:1',
    '-fflags',
    '+genpts',
    ...(hardware ? hardwareInputArgs(hardware.name, hardware.device) : []),
    '-i',
    'pipe:0',
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-t',
    String(totalSeconds),
    '-vf',
    filters,
    ...videoArgs,
    '-c:a',
    'libopus',
    '-b:a',
    '128k',
    '-af',
    'aresample=async=1:first_pts=0',
    '-f',
    'segment',
    '-segment_time',
    String(config.chunkSeconds),
    '-segment_format',
    'webm',
    '-segment_start_number',
    '0',
    '-reset_timestamps',
    '1',
    outputPattern,
  ];
}

async function encodeRenditions(
  executable: string,
  source: Uint8Array,
  config: VvshBuildConfig,
  totalSeconds: number,
  chunkCount: number,
  onProgress: ((rendition: number, chunk: number, fraction: number) => void) | undefined,
  traces: TraceStore | undefined,
  hardware: HardwareSelection | undefined
): Promise<Record<string, Uint8Array[]>> {
  const output: Record<string, Uint8Array[]> = {};
  for (const [renditionIndex, rendition] of config.bitrates.entries()) {
    // Each row picks its own encode: a video row (with optional hardware VP9), or an
    // audio-only row with libopus and no video stream at all. Mixed builds use both.
    const audioOnly = rendition.audioOnly === true;
    const dir = await mkdtemp(join(tmpdir(), 'vibeshare-ffmpeg-'));
    try {
      const args = renditionArgs(config, rendition, totalSeconds, hardware, join(dir, 'chunk-%06d.webm'), audioOnly);
      // FFmpeg reports encoded media time while it works. Map it onto the same
      // (rendition, chunk, fraction) units the Mediabunny fallback uses, so clients
      // see progress while the encoder is running rather than only at rendition end.
      let pending = '';
      let seconds: number | undefined;
      let lastPosition = '';
      const readProgress = (line: string) => {
        const update = parseFfmpegProgressLine(line);
        if (!update) return;
        if (update.seconds !== undefined) seconds = update.seconds;
        if (!line.trim().startsWith('progress=') || seconds === undefined) return;
        const position = progressForFfmpegTime(seconds, totalSeconds, config.chunkSeconds, chunkCount);
        const key = `${position.chunk}:${position.fraction}`;
        if (key === lastPosition) return;
        lastPosition = key;
        onProgress?.(renditionIndex, position.chunk, position.fraction);
      };
      const onStdout = (text: string) => {
        pending += text;
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline).replace(/\r$/, '');
          pending = pending.slice(newline + 1);
          readProgress(line);
        }
      };
      await processOutput(executable, args, source, traces, onStdout);
      const names = (await readdir(dir)).filter((name) => /^chunk-\d+\.webm$/.test(name)).sort();
      if (audioOnly) {
        // The audio segment muxer writes one extra, frame-less segment when the audio
        // ends exactly on a chunk boundary (a 6 s file in 3 s chunks gives two real
        // pieces plus an init-only third file). Drop trailing empty pieces only; real
        // audio chunks are never discarded, and a short/absent tail still fails the
        // count check below instead of publishing a partial stream.
        while (names.length > chunkCount) {
          const last = names[names.length - 1];
          let frames = 0;
          try {
            for (const cluster of splitWebm(await readFile(join(dir, last))).clusters) {
              const counted = countClusterFrames(cluster);
              frames += counted.key + counted.delta;
            }
          } catch {
            frames = 1; // not a readable WebM piece: never treat it as empty
          }
          if (frames) break;
          names.pop();
        }
      }
      if (names.length !== chunkCount) {
        throw new Error(`FFmpeg produced ${names.length} chunks for ${rendition.label || rendition.id}; expected ${chunkCount}`);
      }
      const chunks: Uint8Array[] = [];
      for (const name of names) {
        const data = await readFile(join(dir, name));
        if (!data.length) throw new Error(`FFmpeg produced an empty chunk for ${rendition.label || rendition.id}`);
        chunks.push(new Uint8Array(data));
      }
      // The rendition's output is complete even if the encoder never printed a progress
      // block (or the process ended between two blocks).
      onProgress?.(renditionIndex, chunkCount - 1, 1);
      output[rendition.id] = chunks;
    } catch (error) {
      // This catch exists to report the failing rendition — trace the same detail.
      let message = error instanceof Error ? error.message : String(error);
      if (audioOnly && /matches no streams|does not contain any stream/i.test(message)) {
        message = 'The source has no audio track to make an audio-only .vvsh stream.';
      }
      traces?.trace('error', 'provider.ffmpeg', 'rendition failed', {
        error: message,
        data: { rendition: rendition.id },
      });
      throw new Error(`Could not encode ${rendition.label || rendition.id} with FFmpeg: ${message}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return output;
}

/** Convert directly to standalone WebM segments at the exact VVSH chunk boundaries. */
export async function transcodeVvshFfmpeg(
  source: Uint8Array,
  config: VvshBuildConfig,
  totalSeconds: number,
  onProgress?: (rendition: number, chunk: number, fraction: number) => void,
  traces?: TraceStore
): Promise<Record<string, Uint8Array[]>> {
  if (!source.length) throw new Error('The uploaded video is empty');
  validateVvshConfig(config);
  const hasVideo = config.bitrates.some((rendition) => rendition.audioOnly !== true);
  const probe = await probeEncoder(currentEncoderConfig(), { traces });
  // A stream with any video row needs libvpx-vp9 + libopus; an all-audio stream needs
  // libopus only (and may run on an FFmpeg build with no VP9 encoder at all).
  if (hasVideo ? !probe.usable : !probe.audioUsable) {
    throw new Error(hasVideo ? 'FFmpeg with libvpx-vp9 and libopus is not available' : 'FFmpeg with libopus is not available');
  }
  const { chunkCount } = vvshPlan(totalSeconds, config);
  const executable = probe.executable.path;
  // Reported progress must not move backwards. A hardware attempt that fails halfway
  // is retried on CPU from rendition zero; listeners only see forward movement while
  // that retry catches up (and the final callback still reaches the last chunk).
  let highest = -1;
  const report = onProgress
    ? (rendition: number, chunk: number, fraction: number) => {
        const units = rendition * chunkCount + chunk + Math.max(0, Math.min(1, fraction));
        if (units <= highest) return;
        highest = units;
        onProgress(rendition, chunk, fraction);
      }
    : undefined;
  const hardware = hasVideo ? hardwareFor(probe) : undefined;
  if (hardware) {
    try {
      return await encodeRenditions(executable, source, config, totalSeconds, chunkCount, report, traces, hardware);
    } catch (error) {
      // A hardware encoder can pass its probe and still reject a particular input or
      // fail to cut chunks on keyframes. Never fail the conversion for that: retry the
      // whole stream on CPU.
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`GPU VP9 encoding with ${hardware.name} failed; falling back to CPU libvpx-vp9: ${message}`);
      traces?.trace('error', 'provider.ffmpeg', 'GPU VP9 encoding failed; falling back to CPU', {
        error: message,
        data: { encoder: hardware.name },
      });
    }
  }
  return encodeRenditions(executable, source, config, totalSeconds, chunkCount, report, traces, undefined);
}
