// VVSH encoder settings and probing. A provider can point at a particular FFmpeg and
// choose CPU or GPU VP9 encoding; the dashboard shows what is actually usable. A GPU
// encoder is only reported usable when a real test encode with it succeeds — having a
// GPU (or an encoder listed by `ffmpeg -encoders`) is not enough. Everything here is
// read from the node's live config, so a saved change applies to the next conversion
// without a restart.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { TraceStore } from '../shared/node/tracing-node.js';

export const ENCODER_MODES = ['auto', 'cpu', 'gpu'] as const;
export type EncoderMode = (typeof ENCODER_MODES)[number];

export interface EncoderConfig {
  /** FFmpeg executable. Empty: VIBESHARE_FFMPEG, then `ffmpeg` on PATH. */
  ffmpegPath: string;
  /**
   * auto: use a usable hardware VP9 encoder when there is one, otherwise CPU.
   * cpu: always libvpx-vp9. gpu: prefer hardware VP9, falling back to CPU when no
   * hardware encoder passes the probe (the fallback is reported, never hidden).
   */
  mode: EncoderMode;
}

export const DEFAULT_ENCODER_CONFIG: EncoderConfig = { ffmpegPath: '', mode: 'auto' };

/** Hardware VP9 encoders this node knows how to run; order is the choice priority. */
export const HARDWARE_VP9_ENCODERS = ['vp9_nvenc', 'vp9_qsv', 'vp9_vaapi'] as const;
export type HardwareVp9Encoder = (typeof HARDWARE_VP9_ENCODERS)[number];

const REQUIRED_ENCODERS = ['libvpx-vp9', 'libopus'] as const;
const PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 128 * 1024;

export type ExecutableOrigin = 'config' | 'env' | 'PATH';

export interface EncoderExecutable {
  /** What was configured (or the environment/`ffmpeg` default). */
  setting: string;
  /** The executable path that will be run (absolute when it could be found). */
  path: string;
  origin: ExecutableOrigin;
  /** Whether an executable file is actually present at `path`. */
  exists: boolean;
}

export interface HardwareEncoderInfo {
  name: string;
  /** Part of this node's hardware encoding pipelines. Other listed vp9_* encoders are reported but not used. */
  supported: boolean;
  listed: boolean;
  tested: boolean;
  usable: boolean;
  device?: string;
  error?: string;
}

export interface EncoderGpuInfo {
  available: boolean;
  selected: string | null;
  /** Why GPU encoding is or is not usable, in operator-readable terms. */
  reason: string;
  /** Hardware acceleration methods the FFmpeg build reports. */
  hwaccels: string[];
  /** Device nodes found on this host (Linux render nodes / NVIDIA devices). */
  devices: string[];
  encoders: HardwareEncoderInfo[];
}

export interface EncoderEffective {
  backend: 'ffmpeg' | 'mediabunny';
  codec: string | null;
  gpu: boolean;
  /** Set when the configured preference could not be followed. */
  reason?: string;
}

export interface EncoderProbe {
  settings: EncoderConfig;
  executable: EncoderExecutable;
  version: string | null;
  codecs: { vp9: boolean; opus: boolean };
  /** FFmpeg can run the required CPU VP9/Opus encode; this is also the fallback's precondition. */
  usable: boolean;
  /**
   * FFmpeg can run an audio-only VVSH encode (executable + libopus). Video codecs are not
   * needed: an audio-only conversion has no video track to encode.
   */
  audioUsable: boolean;
  /** What an audio-only conversion will use with this configuration. */
  audioEffective: EncoderEffective;
  error: string | null;
  gpu: EncoderGpuInfo;
  /** What the next VVSH conversion will really use with this configuration. */
  effective: EncoderEffective;
  probedAt: string;
}

/** What `/v1/admin/status` can say synchronously about the encoder (the last probe). */
export interface EncoderAdminSummary {
  ffmpegPath: string;
  mode: EncoderMode;
  probed: boolean;
  usable: boolean | null;
  backend: 'ffmpeg' | 'mediabunny' | null;
  codec: string | null;
  gpuAvailable: boolean | null;
  probedAt: string | null;
}

export function normalizeEncoderConfig(value: unknown): EncoderConfig {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const ffmpegPath = typeof source.ffmpegPath === 'string' ? source.ffmpegPath.trim() : '';
  const mode = (ENCODER_MODES as readonly string[]).includes(String(source.mode)) ? (source.mode as EncoderMode) : DEFAULT_ENCODER_CONFIG.mode;
  return { ffmpegPath, mode };
}

/** Returns an operator-readable problem with an encoder config, or undefined when it is valid. */
export function validateEncoderConfig(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'encoder must be an object';
  const source = value as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (key !== 'ffmpegPath' && key !== 'mode') return `encoder.${key} is not a supported setting`;
  }
  if (source.ffmpegPath !== undefined) {
    if (typeof source.ffmpegPath !== 'string') return 'encoder.ffmpegPath must be a text path';
    if (source.ffmpegPath.length > 1024) return 'encoder.ffmpegPath must be at most 1024 characters';
    if (/[\u0000-\u001f\u007f]/.test(source.ffmpegPath)) return 'encoder.ffmpegPath must not contain control characters';
  }
  if (source.mode !== undefined && !(ENCODER_MODES as readonly string[]).includes(String(source.mode))) {
    return 'encoder.mode must be auto, cpu or gpu';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Live settings

let settingsSource: (() => EncoderConfig | undefined) | undefined;

/**
 * Installs the node config as the encoder settings source. The provider node calls
 * this once; because it reads the config on every probe, saves apply immediately.
 */
export function setEncoderSettingsSource(source: (() => EncoderConfig | undefined) | undefined): void {
  settingsSource = source;
}

export function currentEncoderConfig(): EncoderConfig {
  let value: EncoderConfig | undefined;
  try {
    value = settingsSource?.();
  } catch {
    value = undefined;
  }
  return normalizeEncoderConfig(value);
}

// ---------------------------------------------------------------------------
// Executable resolution & process running

function isExecutable(file: string): boolean {
  try {
    accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function winCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32') return [command];
  const extensions = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  if (extensions.some((extension) => command.toLowerCase().endsWith(extension.toLowerCase()))) return [command];
  return [command, ...extensions.map((extension) => command + extension)];
}

function findExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const names = winCandidates(command, env);
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    for (const name of names) {
      const candidate = resolve(name);
      if (isExecutable(candidate)) return candidate;
    }
    return undefined;
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = resolve(directory, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Config path first, then VIBESHARE_FFMPEG, then `ffmpeg` on PATH. */
export function resolveEncoderExecutable(settings: EncoderConfig, env: NodeJS.ProcessEnv = process.env): EncoderExecutable {
  const configPath = settings.ffmpegPath.trim();
  const envPath = env.VIBESHARE_FFMPEG?.trim() ?? '';
  const origin: ExecutableOrigin = configPath ? 'config' : envPath ? 'env' : 'PATH';
  const setting = configPath || envPath || 'ffmpeg';
  const found = findExecutable(setting, env);
  const looksLikePath = isAbsolute(setting) || setting.includes('/') || setting.includes('\\');
  return { setting, path: found ?? (looksLikePath ? resolve(setting) : setting), origin, exists: Boolean(found) };
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  errorCode?: string;
}

/** Runs a command and collects (bounded) output. Used for probes and test encodes. */
export type RunCommand = (executable: string, args: string[], timeoutMs?: number) => Promise<RunResult>;

export const runCommand: RunCommand = (executable, args, timeoutMs = COMMAND_TIMEOUT_MS) =>
  new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish({ code: null, stdout: '', stderr: '', error: (error as Error).message });
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      finish({ code: null, stdout, stderr, error: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref();
    child.stdout?.on('data', (data: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += data.toString('utf8').slice(0, MAX_OUTPUT - stdout.length);
    });
    child.stderr?.on('data', (data: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += data.toString('utf8').slice(0, MAX_OUTPUT - stderr.length);
    });
    child.on('error', (error) => finish({ code: null, stdout, stderr, error: error.message, errorCode: (error as { code?: string }).code }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });

// ---------------------------------------------------------------------------
// Probe

export type DeviceSource = string[] | (() => string[] | Promise<string[]>);

export interface EncoderProbeOptions {
  /** Re-run the probe even when a cached result exists (the dashboard's Test button). */
  force?: boolean;
  traces?: TraceStore;
  /** Test seams (also make the probe bypass the result cache). */
  run?: RunCommand;
  devices?: DeviceSource;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

interface CacheEntry {
  probe: EncoderProbe;
  expiresAt: number;
}

const probeCache = new Map<string, CacheEntry>();
const probeInFlight = new Map<string, Promise<EncoderProbe>>();

export function clearEncoderProbeCache(): void {
  probeCache.clear();
  probeInFlight.clear();
}

function systemDevices(platform: NodeJS.Platform): string[] {
  const found: string[] = [];
  if (platform === 'linux') {
    try {
      for (const name of readdirSync('/dev/dri')) {
        if (/^renderD\d+$/.test(name)) found.push(join('/dev/dri', name));
      }
    } catch {
      // no DRM devices
    }
  }
  if (platform === 'linux' || platform === 'win32') {
    for (const name of ['/dev/nvidia0', '/dev/nvidiactl']) if (existsSync(name)) found.push(name);
  }
  return found;
}

async function resolveDevices(source: DeviceSource | undefined, platform: NodeJS.Platform): Promise<string[]> {
  if (source === undefined) return systemDevices(platform);
  try {
    const value = typeof source === 'function' ? await source() : source;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseHardwareEncoders(encodersOutput: string): string[] {
  const names = new Set<string>();
  for (const match of encodersOutput.matchAll(/(?:^|\s)(vp9_[a-z0-9_]+)(?=\s|$)/gm)) names.add(match[1]);
  return [...names].sort();
}

function parseCodecs(encodersOutput: string): { vp9: boolean; opus: boolean } {
  return { vp9: /(?:^|\s)libvpx-vp9(?=\s|$)/m.test(encodersOutput), opus: /(?:^|\s)libopus(?=\s|$)/m.test(encodersOutput) };
}

function parseHwaccels(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^hardware acceleration/i.test(line))
    .flatMap((line) => line.split(/\s+/))
    .filter((name) => /^[a-z0-9_]+$/i.test(name));
}

function parseVersion(output: string): string | null {
  const first = output.split(/\r?\n/).find((line) => line.trim());
  if (!first) return null;
  return /^ffmpeg version\s+(\S+)/i.exec(first.trim())?.[1] ?? first.trim().slice(0, 120);
}

function failureText(result: RunResult, executable: EncoderExecutable): string {
  if (result.errorCode === 'ENOENT' || /ENOENT/.test(result.error ?? '')) return `FFmpeg executable not found: ${executable.path}`;
  if (result.errorCode === 'EACCES' || /EACCES/.test(result.error ?? '')) return `FFmpeg is not executable: ${executable.path}`;
  const detail = (result.error ?? result.stderr ?? '').replace(/\s+/g, ' ').trim();
  if (result.error) return detail || `Could not run ${executable.path}`;
  if (result.code === 0) return '';
  return `FFmpeg exited with ${result.code ?? 'no code'}${detail ? `: ${detail.slice(-400)}` : ''}`;
}

export function hardwareInputArgs(name: HardwareVp9Encoder, device: string | undefined): string[] {
  if (name === 'vp9_vaapi') return ['-vaapi_device', device ?? '/dev/dri/renderD128'];
  if (name === 'vp9_qsv') return ['-init_hw_device', `qsv=hw:${device ?? '/dev/dri/renderD128'}`, '-filter_hw_device', 'hw'];
  return [];
}

export function hardwareVideoFilters(name: HardwareVp9Encoder): string[] {
  if (name === 'vp9_nvenc') return ['format=yuv420p'];
  if (name === 'vp9_vaapi') return ['format=nv12', 'hwupload'];
  return ['format=nv12', 'hwupload=extra_hw_frames=64'];
}

function hardwareTestArgs(name: HardwareVp9Encoder, device: string | undefined): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...hardwareInputArgs(name, device),
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x240:rate=30',
    '-t',
    '0.2',
    '-an',
    '-vf',
    hardwareVideoFilters(name).join(','),
    '-c:v',
    name,
    '-b:v',
    '500k',
    '-f',
    'null',
    '-',
  ];
}

function shortError(text: string, limit = 400): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

async function probeGpu(
  executable: EncoderExecutable,
  listedHardware: string[],
  renderDevices: string[],
  hwaccels: string[],
  options: { run: RunCommand; traces?: TraceStore }
): Promise<EncoderGpuInfo> {
  const gpu: EncoderGpuInfo = { available: false, selected: null, reason: '', hwaccels, devices: [], encoders: [] };
  if (!listedHardware.length) {
    gpu.reason = `No hardware VP9 encoder (${HARDWARE_VP9_ENCODERS.join(', ')}) is listed by this FFmpeg build.`;
    return gpu;
  }
  const supported = HARDWARE_VP9_ENCODERS.filter((name) => listedHardware.includes(name));
  for (const name of listedHardware.filter((candidate) => !(HARDWARE_VP9_ENCODERS as readonly string[]).includes(candidate))) {
    gpu.encoders.push({
      name,
      supported: false,
      listed: true,
      tested: false,
      usable: false,
      error: `This node has no pipeline for ${name}; only ${HARDWARE_VP9_ENCODERS.join(', ')} are wired.`,
    });
  }
  for (const name of supported) {
    const info: HardwareEncoderInfo = { name, supported: true, listed: true, tested: false, usable: false };
    if (name === 'vp9_nvenc') {
      info.tested = true;
      const result = await options.run(executable.path, hardwareTestArgs(name, undefined), PROBE_TIMEOUT_MS);
      info.usable = result.code === 0 && !result.error;
      if (!info.usable) {
        info.error = shortError(failureText(result, executable) || 'test encode failed');
        options.traces?.trace('error', 'provider.ffmpeg', 'GPU VP9 probe failed', { error: `${name}: ${info.error}` });
      }
    } else {
      if (!renderDevices.length) {
        info.error = 'No /dev/dri/renderD* device found (VAAPI/QSV hardware encoding needs a Linux DRM render node).';
      } else {
        for (const device of renderDevices) {
          info.tested = true;
          const result = await options.run(executable.path, hardwareTestArgs(name, device), PROBE_TIMEOUT_MS);
          if (result.code === 0 && !result.error) {
            info.usable = true;
            info.device = device;
            delete info.error;
            break;
          }
          info.error = shortError(failureText(result, executable) || 'test encode failed');
        }
        if (!info.usable) {
          options.traces?.trace('error', 'provider.ffmpeg', 'GPU VP9 probe failed', { error: `${name}: ${info.error}` });
        }
      }
    }
    gpu.encoders.push(info);
  }
  const selected = gpu.encoders.find((encoder) => encoder.usable);
  if (selected) {
    gpu.available = true;
    gpu.selected = selected.name;
    gpu.reason = `Usable hardware VP9 encoder: ${selected.name}${selected.device ? ` (${selected.device})` : ''} — a real test encode with it passed.`;
  } else if (!supported.length) {
    gpu.reason = `Only unsupported hardware VP9 encoder(s) listed: ${listedHardware.join(', ')}. This node supports ${HARDWARE_VP9_ENCODERS.join(', ')}.`;
  } else {
    gpu.reason = `Listed hardware VP9 encoder(s) did not pass a test encode: ${gpu.encoders
      .filter((encoder) => encoder.supported && !encoder.usable)
      .map((encoder) => encoder.name)
      .join(', ')}.`;
  }
  return gpu;
}

function effectiveEncoder(settings: EncoderConfig, usable: boolean, gpu: EncoderGpuInfo, error: string | null): EncoderEffective {
  if (!usable) {
    return {
      backend: 'mediabunny',
      codec: null,
      gpu: false,
      reason: `FFmpeg is not usable${error ? ` (${error})` : ''}; using the Mediabunny fallback.`,
    };
  }
  if (settings.mode !== 'cpu' && gpu.available && gpu.selected) {
    return { backend: 'ffmpeg', codec: gpu.selected, gpu: true };
  }
  if (settings.mode === 'cpu') return { backend: 'ffmpeg', codec: 'libvpx-vp9', gpu: false };
  return {
    backend: 'ffmpeg',
    codec: 'libvpx-vp9',
    gpu: false,
    reason:
      settings.mode === 'gpu'
        ? 'GPU mode is configured, but no hardware VP9 encoder passed the probe; using CPU libvpx-vp9.'
        : 'No usable hardware VP9 encoder; using CPU libvpx-vp9.',
  };
}

async function runProbe(settings: EncoderConfig, options: EncoderProbeOptions): Promise<EncoderProbe> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runCommand;
  const executable = resolveEncoderExecutable(settings, env);
  const devices = await resolveDevices(options.devices, platform);
  const [versionResult, encodersResult, hwaccelsResult] = await Promise.all([
    run(executable.path, ['-hide_banner', '-version'], COMMAND_TIMEOUT_MS),
    run(executable.path, ['-hide_banner', '-encoders'], COMMAND_TIMEOUT_MS),
    run(executable.path, ['-hide_banner', '-hwaccels'], COMMAND_TIMEOUT_MS),
  ]);
  const hwaccels = hwaccelsResult.code === 0 ? parseHwaccels(hwaccelsResult.stdout) : [];
  const probe: EncoderProbe = {
    settings,
    executable,
    version: versionResult.code === 0 ? parseVersion(versionResult.stdout) : null,
    codecs: { vp9: false, opus: false },
    usable: false,
    audioUsable: false,
    audioEffective: audioEffectiveEncoder(false, null),
    error: null,
    gpu: {
      available: false,
      selected: null,
      reason: '',
      hwaccels,
      devices,
      encoders: [],
    },
    effective: { backend: 'mediabunny', codec: null, gpu: false },
    probedAt: new Date().toISOString(),
  };
  if (versionResult.code !== 0 || versionResult.error) {
    probe.error = failureText(versionResult, executable);
    probe.gpu.reason = `FFmpeg is not usable: ${probe.error}`;
    probe.effective = effectiveEncoder(settings, false, probe.gpu, probe.error);
    probe.audioEffective = audioEffectiveEncoder(false, probe.error);
    return probe;
  }
  if (encodersResult.code !== 0 || encodersResult.error) {
    probe.error = `Could not list FFmpeg encoders: ${failureText(encodersResult, executable)}`;
    probe.gpu.reason = `FFmpeg is not usable: ${probe.error}`;
    probe.effective = effectiveEncoder(settings, false, probe.gpu, probe.error);
    probe.audioEffective = audioEffectiveEncoder(false, probe.error);
    return probe;
  }
  probe.codecs = parseCodecs(encodersResult.stdout);
  // An audio-only stream needs only libopus; it may run on an FFmpeg build that has no
  // VP9 encoder at all. Video still requires both codecs.
  probe.audioUsable = probe.codecs.opus;
  probe.audioEffective = audioEffectiveEncoder(probe.audioUsable, probe.codecs.opus ? null : 'FFmpeg is missing required encoder(s): libopus.');
  const missing = REQUIRED_ENCODERS.filter((name) => (name === 'libvpx-vp9' ? !probe.codecs.vp9 : !probe.codecs.opus));
  if (missing.length) {
    probe.error = `FFmpeg is missing required encoder(s): ${missing.join(', ')}.`;
    probe.gpu.reason = `FFmpeg is not usable: ${probe.error}`;
    probe.effective = effectiveEncoder(settings, false, probe.gpu, probe.error);
    return probe;
  }
  probe.usable = true;
  const listedHardware = parseHardwareEncoders(encodersResult.stdout);
  const renderDevices = devices.filter((device) => /(?:^|\/)renderD\d+$/.test(device));
  probe.gpu = await probeGpu(executable, listedHardware, renderDevices, hwaccels, { run, traces: options.traces });
  probe.gpu.devices = devices;
  probe.effective = effectiveEncoder(settings, probe.usable, probe.gpu, probe.error);
  if (probe.gpu.encoders.some((encoder) => encoder.supported && !encoder.usable)) {
    const failed = probe.gpu.encoders.filter((encoder) => encoder.supported && !encoder.usable).map((encoder) => `${encoder.name}: ${encoder.error ?? 'unusable'}`);
    options.traces?.trace('error', 'provider.ffmpeg', 'GPU VP9 unavailable', { error: failed.join(' | ').slice(0, 1000) });
  }
  return probe;
}

/**
 * Probes the configured FFmpeg and GPU path. The result is cached briefly so status
 * polling does not run test encodes repeatedly; `force` (the Test button) bypasses it.
 */
export async function probeEncoder(settings: EncoderConfig = currentEncoderConfig(), options: EncoderProbeOptions = {}): Promise<EncoderProbe> {
  const config = normalizeEncoderConfig(settings);
  const key = JSON.stringify(config);
  // Injected I/O (test seams) bypasses the cache; a forced probe skips reading it but
  // still stores the fresh result, so a re-probe is what later status reads see.
  const cacheable = options.run === undefined && options.devices === undefined && options.platform === undefined && options.env === undefined;
  if (cacheable && !options.force) {
    const cached = probeCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.probe;
    const pending = probeInFlight.get(key);
    if (pending) return pending;
  }
  const probing = runProbe(config, options).catch((error): EncoderProbe => {
    const message = error instanceof Error ? error.message : String(error);
    return {
      settings: config,
      executable: resolveEncoderExecutable(config, options.env ?? process.env),
      version: null,
      codecs: { vp9: false, opus: false },
      usable: false,
      audioUsable: false,
      audioEffective: audioEffectiveEncoder(false, message),
      error: `The FFmpeg probe failed: ${message}`,
      gpu: { available: false, selected: null, reason: `FFmpeg is not usable: ${message}`, hwaccels: [], devices: [], encoders: [] },
      effective: effectiveEncoder(config, false, { available: false, selected: null, reason: '', hwaccels: [], devices: [], encoders: [] }, message),
      probedAt: new Date().toISOString(),
    };
  });
  if (!cacheable) return probing;
  if (!options.force) probeInFlight.set(key, probing);
  try {
    const probe = await probing;
    if (probeCache.size >= 8) probeCache.delete(probeCache.keys().next().value as string);
    probeCache.set(key, { probe, expiresAt: Date.now() + PROBE_TTL_MS });
    options.traces?.trace('dependency', 'provider.ffmpeg', 'ffmpeg probe', {
      data: { executable: probe.executable.path, origin: probe.executable.origin, usable: probe.usable, backend: probe.effective.backend, codec: probe.effective.codec, gpu: probe.gpu.available },
    });
    if (probe.error) options.traces?.trace('error', 'provider.ffmpeg', 'ffmpeg probe failed', { error: probe.error });
    return probe;
  } finally {
    if (probeInFlight.get(key) === probing) probeInFlight.delete(key);
  }
}

/** Effective encoder for an audio-only stream: FFmpeg only needs libopus. */
function audioEffectiveEncoder(usable: boolean, error: string | null): EncoderEffective {
  if (usable) return { backend: 'ffmpeg', codec: 'libopus', gpu: false };
  return {
    backend: 'mediabunny',
    codec: null,
    gpu: false,
    reason: `FFmpeg with libopus is not usable${error ? ` (${error})` : ''}; using the Mediabunny fallback.`,
  };
}

/** The last probe for the current settings, for the synchronous admin status summary. */
export function encoderAdminSummary(settings: EncoderConfig): EncoderAdminSummary {
  const config = normalizeEncoderConfig(settings);
  const cached = probeCache.get(JSON.stringify(config));
  const probe = cached?.probe;
  return {
    ffmpegPath: config.ffmpegPath,
    mode: config.mode,
    probed: Boolean(probe),
    usable: probe?.usable ?? null,
    backend: probe?.effective.backend ?? null,
    codec: probe?.effective.codec ?? null,
    gpuAvailable: probe?.gpu.available ?? null,
    probedAt: probe?.probedAt ?? null,
  };
}
