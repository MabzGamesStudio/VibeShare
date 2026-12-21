import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { admin, startProvider, tempDir } from '../helpers.js';
import {
  clearEncoderProbeCache,
  currentEncoderConfig,
  normalizeEncoderConfig,
  probeEncoder,
  resolveEncoderExecutable,
  setEncoderSettingsSource,
  validateEncoderConfig,
  type EncoderProbeOptions,
  type RunCommand,
  type RunResult,
} from '../../src/provider/encoder.js';
import { parseFfmpegProgressLine, progressForFfmpegTime, transcodeVvshFfmpeg } from '../../src/provider/ffmpeg.js';
import type { VvshBuildConfig } from '../../src/shared/vvsh-encode.js';

const ENCODERS = [
  'Encoders:',
  ' V....D libvpx-vp9           libvpx VP9 (codec vp9)',
  ' A....D libopus              libopus Opus (codec opus)',
].join('\n');

const CONFIG: VvshBuildConfig = {
  chunkSeconds: 3,
  previewSplits: 0,
  bitrates: [
    { id: '180p12', label: '180p12', height: 180, fps: 12, kbps: 400 },
    { id: '90p6', label: '90p6', height: 90, fps: 6, kbps: 200 },
  ],
};

interface FakeRunOptions {
  hardware?: string;
  test?: (args: string[]) => RunResult;
  encoders?: string;
  hwaccels?: string;
}

function fakeRun(options: FakeRunOptions = {}): RunCommand {
  const encoders = options.encoders ?? `${ENCODERS}\n${options.hardware ? ` V....D ${options.hardware}           fake hardware VP9 (codec vp9)\n` : ''}`;
  return async (_executable, args) => {
    if (args.includes('-version')) return { code: 0, stdout: 'ffmpeg version 7.1-test Copyright (c) test\n', stderr: '' };
    if (args.includes('-encoders')) return { code: 0, stdout: encoders, stderr: '' };
    if (args.includes('-hwaccels')) return { code: 0, stdout: options.hwaccels ?? 'Hardware acceleration methods:\nvaapi\n', stderr: '' };
    return options.test?.(args) ?? { code: 0, stdout: '', stderr: '' };
  };
}

function probeOptions(run: RunCommand, extra: Partial<EncoderProbeOptions> = {}): EncoderProbeOptions {
  return { run, env: { PATH: '' }, platform: 'linux', devices: [], force: true, ...extra };
}

function missingRun(): RunCommand {
  return async (executable) => ({ code: null, stdout: '', stderr: '', error: `spawn ${executable} ENOENT`, errorCode: 'ENOENT' });
}

/** Writes a tiny executable FFmpeg stand-in (POSIX only) that emits real -progress blocks. */
function fakeFfmpeg(dir: string, options: { hardware?: string; failGpuTranscode?: boolean; gpuMarker?: string; logArgs?: string; opusOnly?: boolean } = {}): string {
  const file = join(dir, 'fake-ffmpeg.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const value = (flag) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : undefined; };
const HARDWARE = ${JSON.stringify(options.hardware ?? '')};
const FAIL_GPU = ${options.failGpuTranscode ? 'true' : 'false'};
const MARKER = ${JSON.stringify(options.gpuMarker ?? '')};
const LOG = ${JSON.stringify(options.logArgs ?? '')};
const OPUS_ONLY = ${options.opusOnly ? 'true' : 'false'};
function main() {
  if (LOG) appendFileSync(LOG, JSON.stringify(args) + '\\n');
  if (has('-version')) { process.stdout.write('ffmpeg version fake-7.1 Copyright (c) fake\\n'); return 0; }
  if (has('-encoders')) {
    process.stdout.write('Encoders:\\n' + (OPUS_ONLY ? '' : ' V....D libvpx-vp9           libvpx VP9 (codec vp9)\\n') + ' A....D libopus              libopus Opus (codec opus)\\n');
    if (HARDWARE) process.stdout.write(' V....D ' + HARDWARE + '           Fake hardware VP9 (codec vp9)\\n');
    return 0;
  }
  if (has('-hwaccels')) { process.stdout.write('Hardware acceleration methods:\\n' + (HARDWARE ? 'cuda' : 'videotoolbox') + '\\n'); return 0; }
  if (has('-f') && args.includes('null')) return 0;
  if (HARDWARE && FAIL_GPU && args.includes(HARDWARE) && has('segment')) {
    process.stdout.write('out_time_us=1500000\\nprogress=continue\\n');
    if (MARKER) writeFileSync(MARKER, 'gpu-attempted');
    process.stderr.write('fake hardware encoder failure\\n');
    return 1;
  }
  const total = Number(value('-t') ?? 0);
  const chunkSeconds = Number(value('-segment_time') ?? 1);
  const count = Math.max(1, Math.ceil(total / chunkSeconds));
  const pattern = args[args.length - 1];
  for (const fraction of [0.25, 0.5, 0.75, 1]) {
    const micros = Math.round(total * fraction * 1e6);
    process.stdout.write('out_time_us=' + micros + '\\nout_time_ms=' + micros + '\\nprogress=continue\\n');
  }
  process.stdout.write('progress=end\\n');
  for (let i = 0; i < count; i++) {
    writeFileSync(pattern.replace('%06d', String(i).padStart(6, '0')), Buffer.from('fake-chunk-' + i));
  }
  return 0;
}
process.exitCode = main();
`;
  writeFileSync(file, script, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

beforeEach(() => {
  clearEncoderProbeCache();
  setEncoderSettingsSource(undefined);
});

afterEach(() => {
  clearEncoderProbeCache();
  setEncoderSettingsSource(undefined);
});

describe('VVSH encoder configuration', () => {
  it('normalizes defaults and reports invalid modes, paths and unknown keys', () => {
    assert.deepEqual(normalizeEncoderConfig(undefined), { ffmpegPath: '', mode: 'auto' });
    assert.deepEqual(normalizeEncoderConfig({ ffmpegPath: ' /opt/ffmpeg ', mode: 'cpu' }), { ffmpegPath: '/opt/ffmpeg', mode: 'cpu' });
    assert.deepEqual(normalizeEncoderConfig({ ffmpegPath: 42, mode: 'nvidia' }), { ffmpegPath: '', mode: 'auto' });

    assert.equal(validateEncoderConfig(undefined), undefined);
    for (const mode of ['auto', 'cpu', 'gpu'] as const) assert.equal(validateEncoderConfig({ ffmpegPath: '', mode }), undefined);
    assert.match(validateEncoderConfig({ mode: 'nvidia' }) ?? '', /encoder.mode must be auto, cpu or gpu/);
    assert.match(validateEncoderConfig({ ffmpegPath: 42 }) ?? '', /encoder.ffmpegPath must be a text path/);
    assert.match(validateEncoderConfig({ ffmpegPath: '/tmp/ff\nmpeg' }) ?? '', /control characters/);
    assert.match(validateEncoderConfig({ ffmpegPath: 'x'.repeat(1025) }) ?? '', /at most 1024/);
    assert.match(validateEncoderConfig({ turbo: true }) ?? '', /encoder.turbo is not a supported setting/);
    assert.match(validateEncoderConfig(null) ?? '', /encoder must be an object/);
    assert.match(validateEncoderConfig(['cpu']) ?? '', /encoder must be an object/);
  });
});

describe('encoder executable resolution', () => {
  it('prefers the configured path, then VIBESHARE_FFMPEG, then PATH', () => {
    const env = { PATH: '', VIBESHARE_FFMPEG: '/env/ffmpeg' };
    const configured = resolveEncoderExecutable({ ffmpegPath: '/cfg/ffmpeg', mode: 'auto' }, env);
    assert.equal(configured.origin, 'config');
    assert.equal(configured.setting, '/cfg/ffmpeg');
    assert.equal(configured.path, resolvePath('/cfg/ffmpeg'));
    assert.equal(configured.exists, false);

    const fromEnv = resolveEncoderExecutable({ ffmpegPath: '', mode: 'auto' }, env);
    assert.equal(fromEnv.origin, 'env');
    assert.equal(fromEnv.setting, '/env/ffmpeg');
    assert.equal(fromEnv.path, resolvePath('/env/ffmpeg'));

    const fromPath = resolveEncoderExecutable({ ffmpegPath: '', mode: 'auto' }, { PATH: '' });
    assert.equal(fromPath.origin, 'PATH');
    assert.equal(fromPath.setting, 'ffmpeg');
    assert.equal(fromPath.path, 'ffmpeg');
    assert.equal(fromPath.exists, false);
  });

  it('finds executable files on disk and through PATH', () => {
    const { dir, cleanup } = tempDir();
    try {
      const configured = join(dir, 'my-ffmpeg');
      const onPath = join(dir, 'ffmpeg');
      writeFileSync(configured, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(onPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(configured, 0o755);
      chmodSync(onPath, 0o755);

      const direct = resolveEncoderExecutable({ ffmpegPath: configured, mode: 'cpu' });
      assert.equal(direct.exists, true);
      assert.equal(direct.path, configured);
      const env = resolveEncoderExecutable({ ffmpegPath: '', mode: 'auto' }, { PATH: dir });
      assert.equal(env.origin, 'PATH');
      assert.equal(env.exists, true);
      assert.equal(env.path, onPath);
    } finally {
      cleanup();
    }
  });
});

describe('encoder probing and selection', () => {
  it('uses CPU libvpx-vp9 when FFmpeg is usable but no hardware encoder is listed', async () => {
    const probe = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'auto' }, probeOptions(fakeRun()));
    assert.equal(probe.version, '7.1-test');
    assert.deepEqual(probe.codecs, { vp9: true, opus: true });
    assert.equal(probe.usable, true);
    assert.equal(probe.error, null);
    assert.equal(probe.gpu.available, false);
    assert.match(probe.gpu.reason, /No hardware VP9 encoder/);
    assert.deepEqual(probe.effective, { backend: 'ffmpeg', codec: 'libvpx-vp9', gpu: false, reason: 'No usable hardware VP9 encoder; using CPU libvpx-vp9.' });
  });

  it('selects a hardware encoder only when its real test encode passes', async () => {
    const hardware = fakeRun({ hardware: 'vp9_nvenc' });
    const auto = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'auto' }, probeOptions(hardware));
    assert.equal(auto.usable, true);
    assert.equal(auto.gpu.available, true);
    assert.equal(auto.gpu.selected, 'vp9_nvenc');
    assert.match(auto.gpu.reason, /passed/);
    assert.deepEqual(auto.gpu.encoders, [{ name: 'vp9_nvenc', supported: true, listed: true, tested: true, usable: true }]);
    assert.deepEqual(auto.effective, { backend: 'ffmpeg', codec: 'vp9_nvenc', gpu: true });

    const cpu = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'cpu' }, probeOptions(hardware));
    assert.equal(cpu.gpu.available, true, 'GPU usability is still reported in CPU mode');
    assert.deepEqual(cpu.effective, { backend: 'ffmpeg', codec: 'libvpx-vp9', gpu: false });

    const gpu = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'gpu' }, probeOptions(hardware));
    assert.deepEqual(gpu.effective, { backend: 'ffmpeg', codec: 'vp9_nvenc', gpu: true });
  });

  it('does not trust a listed hardware encoder whose test encode fails', async () => {
    const failing = fakeRun({
      hardware: 'vp9_nvenc',
      test: () => ({ code: 1, stdout: '', stderr: 'No NVENC capable devices found' }),
    });
    const probe = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'gpu' }, probeOptions(failing));
    assert.equal(probe.usable, true);
    assert.equal(probe.gpu.available, false);
    assert.equal(probe.gpu.selected, null);
    assert.match(probe.gpu.encoders[0]?.error ?? '', /No NVENC capable devices found/);
    assert.match(probe.gpu.reason, /did not pass a test encode/);
    assert.equal(probe.effective.backend, 'ffmpeg');
    assert.equal(probe.effective.codec, 'libvpx-vp9');
    assert.equal(probe.effective.gpu, false);
    assert.match(probe.effective.reason ?? '', /GPU mode is configured.*CPU libvpx-vp9/);
  });

  it('requires a Linux DRM render node for VAAPI/QSV instead of just an encoder listing', async () => {
    let selfTests = 0;
    const run: RunCommand = async (executable, args) => {
      if (args.includes('lavfi')) selfTests++;
      return fakeRun({ hardware: 'vp9_vaapi' })(executable, args);
    };
    const probe = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'gpu' }, probeOptions(run));
    assert.equal(selfTests, 0, 'no test encode without a render device');
    assert.equal(probe.gpu.available, false);
    assert.match(probe.gpu.encoders.find((encoder) => encoder.name === 'vp9_vaapi')?.error ?? '', /No \/dev\/dri\/renderD/);
    assert.equal(probe.gpu.devices.length, 0);

    const argsUsed: string[][] = [];
    const withDevice: RunCommand = async (executable, args) => {
      argsUsed.push(args);
      return fakeRun({ hardware: 'vp9_vaapi' })(executable, args);
    };
    const usable = await probeEncoder(
      { ffmpegPath: '/opt/ffmpeg', mode: 'gpu' },
      probeOptions(withDevice, { devices: ['/dev/dri/renderD128', '/dev/nvidia0'] })
    );
    assert.equal(usable.gpu.available, true);
    assert.equal(usable.gpu.selected, 'vp9_vaapi');
    assert.equal(usable.gpu.encoders[0]?.device, '/dev/dri/renderD128');
    assert.deepEqual(usable.gpu.devices, ['/dev/dri/renderD128', '/dev/nvidia0']);
    assert.ok(argsUsed.some((args) => args.includes('-vaapi_device') && args.includes('/dev/dri/renderD128')));
    assert.ok(argsUsed.some((args) => args.includes('lavfi') && args.includes('vp9_vaapi')), 'the hardware probe really runs an encode');
  });

  it('reports unsupported vp9_* encoders without claiming they are usable', async () => {
    const encoders = `${ENCODERS}\n V....D vp9_v4l2m2m           V4L2 mem2mem VP9 (codec vp9)\n`;
    const probe = await probeEncoder({ ffmpegPath: '/opt/ffmpeg', mode: 'gpu' }, probeOptions(fakeRun({ encoders })));
    assert.equal(probe.gpu.available, false);
    assert.equal(probe.gpu.encoders.length, 1);
    assert.equal(probe.gpu.encoders[0]?.supported, false);
    assert.equal(probe.gpu.encoders[0]?.usable, false);
    assert.match(probe.gpu.encoders[0]?.error ?? '', /no pipeline/);
    assert.match(probe.gpu.reason, /unsupported hardware VP9 encoder/);
    assert.equal(probe.effective.backend, 'ffmpeg');
    assert.equal(probe.effective.codec, 'libvpx-vp9');
  });

  it('falls back to Mediabunny when FFmpeg is missing or lacks a required encoder', async () => {
    const missing = await probeEncoder({ ffmpegPath: '/definitely/missing/ffmpeg', mode: 'gpu' }, probeOptions(missingRun()));
    assert.equal(missing.usable, false);
    assert.equal(missing.version, null);
    assert.match(missing.error ?? '', /FFmpeg executable not found/);
    assert.equal(missing.gpu.available, false);
    assert.equal(missing.effective.backend, 'mediabunny');
    assert.equal(missing.effective.codec, null);
    assert.match(missing.effective.reason ?? '', /Mediabunny fallback/);

    const noVp9 = await probeEncoder(
      { ffmpegPath: '/opt/ffmpeg', mode: 'auto' },
      probeOptions(fakeRun({ encoders: 'Encoders:\n A....D libopus              libopus Opus (codec opus)\n' }))
    );
    assert.equal(noVp9.usable, false);
    assert.deepEqual(noVp9.codecs, { vp9: false, opus: true });
    assert.match(noVp9.error ?? '', /libvpx-vp9/);
    assert.equal(noVp9.effective.backend, 'mediabunny');
    assert.equal(noVp9.audioUsable, true, 'the same FFmpeg can still encode audio-only rows');
    assert.deepEqual(noVp9.audioEffective, { backend: 'ffmpeg', codec: 'libopus', gpu: false });
  });
});

describe('FFmpeg progress', () => {
  it('parses out_time_us/out_time_ms/out_time and progress markers', () => {
    assert.deepEqual(parseFfmpegProgressLine('out_time_us=2500000'), { seconds: 2.5 });
    assert.deepEqual(parseFfmpegProgressLine('out_time_ms=1500000'), { seconds: 1.5 });
    assert.deepEqual(parseFfmpegProgressLine('out_time=00:00:04.250000'), { seconds: 4.25 });
    assert.deepEqual(parseFfmpegProgressLine('progress=continue'), { done: false });
    assert.deepEqual(parseFfmpegProgressLine('progress=end'), { done: true });
    assert.equal(parseFfmpegProgressLine('out_time_us=N/A'), undefined);
    assert.equal(parseFfmpegProgressLine('frame=10'), undefined);
    assert.equal(parseFfmpegProgressLine(''), undefined);
  });

  it('maps encoded seconds onto rendition chunk units and completes at the end', () => {
    const position = (seconds: number, total = 10, chunkSeconds = 3) => progressForFfmpegTime(seconds, total, chunkSeconds, Math.ceil(total / chunkSeconds));
    assert.deepEqual(position(0), { chunk: 0, fraction: 0 });
    assert.deepEqual(position(1.5), { chunk: 0, fraction: 0.5 });
    assert.deepEqual(position(2), { chunk: 0, fraction: 2 / 3 });
    assert.deepEqual(position(3), { chunk: 1, fraction: 0 });
    assert.deepEqual(position(9), { chunk: 3, fraction: 0 });
    const late = position(9.5);
    assert.equal(late.chunk, 3);
    assert.ok(Math.abs(late.fraction - 0.5 / 3) < 1e-9);
    assert.deepEqual(position(10), { chunk: 3, fraction: 1 });
    assert.deepEqual(position(99), { chunk: 3, fraction: 1 });
    assert.deepEqual(position(6, 6, 3), { chunk: 1, fraction: 1 });
  });

  it('reports live progress from a streaming FFmpeg -progress run and finishes each rendition', { skip: process.platform === 'win32' }, async () => {
    const { dir, cleanup } = tempDir();
    try {
      const script = fakeFfmpeg(dir);
      setEncoderSettingsSource(() => ({ ffmpegPath: script, mode: 'cpu' }));
      clearEncoderProbeCache();
      const calls: [number, number, number][] = [];
      const output = await transcodeVvshFfmpeg(new Uint8Array([1, 2, 3, 4]), CONFIG, 6, (rendition, chunk, fraction) => {
        calls.push([rendition, chunk, fraction]);
      });
      assert.equal(output['180p12']?.length, 2);
      assert.equal(output['90p6']?.length, 2);
      const firstRendition = calls.filter(([rendition]) => rendition === 0);
      const secondRendition = calls.filter(([rendition]) => rendition === 1);
      assert.ok(
        firstRendition.some(([, chunk, fraction]) => chunk === 0 && fraction > 0 && fraction < 1),
        'intermediate progress arrives while the FFmpeg process is still encoding'
      );
      assert.ok(
        secondRendition.some(([, chunk, fraction]) => chunk === 1 && fraction > 0 && fraction < 1),
        'progress continues for later renditions'
      );
      assert.deepEqual(calls.at(-1), [1, 1, 1], 'the last rendition finishes at 100% of its units');
      const separate = calls.filter(([rendition], index) => index > 0 && rendition !== calls[index - 1][0]);
      assert.deepEqual(separate, [[1, 0, 0.5]], 'progress moves to the next rendition only after the previous one is done');
    } finally {
      setEncoderSettingsSource(undefined);
      clearEncoderProbeCache();
      cleanup();
    }
  });

  it('uses hardware encoding when selected and falls back to CPU when the hardware encode fails', { skip: process.platform === 'win32' }, async () => {
    const { dir, cleanup } = tempDir();
    try {
      const marker = join(dir, 'gpu-attempted');
      const script = fakeFfmpeg(dir, { hardware: 'vp9_nvenc', failGpuTranscode: true, gpuMarker: marker });
      setEncoderSettingsSource(() => ({ ffmpegPath: script, mode: 'gpu' }));
      clearEncoderProbeCache();
      const probe = await probeEncoder(currentEncoderConfig(), { force: true });
      assert.equal(probe.effective.gpu, true, 'the test encode passes, so the probe selects vp9_nvenc');
      assert.equal(probe.effective.codec, 'vp9_nvenc');
      const calls: [number, number, number][] = [];
      const output = await transcodeVvshFfmpeg(new Uint8Array([1, 2, 3, 4]), { ...CONFIG, bitrates: CONFIG.bitrates.slice(0, 1) }, 6, (rendition, chunk, fraction) => {
        calls.push([rendition, chunk, fraction]);
      });
      assert.ok(existsSync(marker), 'the hardware encoder really was attempted');
      assert.equal(output['180p12']?.length, 2, 'the CPU retry produced the chunks');
      assert.deepEqual(calls.at(-1), [0, 1, 1], 'the conversion still ends at 100%');
      const units = calls.map(([rendition, chunk, fraction]) => rendition * 2 + chunk + fraction);
      assert.deepEqual(units, [...units].sort((a, b) => a - b), 'a fallback retry never rewinds the reported progress');
      assert.ok(units[0] > 0, 'progress from the aborted hardware attempt was reported before the CPU retry');
    } finally {
      setEncoderSettingsSource(undefined);
      clearEncoderProbeCache();
      cleanup();
    }
  });

  it('encodes audio-only with libopus only, no video codec or filters', { skip: process.platform === 'win32' }, async () => {
    const { dir, cleanup } = tempDir();
    try {
      const log = join(dir, 'ffmpeg-args.log');
      const script = fakeFfmpeg(dir, { logArgs: log, opusOnly: true });
      setEncoderSettingsSource(() => ({ ffmpegPath: script, mode: 'cpu' }));
      clearEncoderProbeCache();
      const probe = await probeEncoder(currentEncoderConfig(), { force: true });
      assert.equal(probe.usable, false, 'the video path still requires libvpx-vp9');
      assert.equal(probe.audioUsable, true, 'an audio-only stream only needs libopus');
      assert.deepEqual(probe.audioEffective, { backend: 'ffmpeg', codec: 'libopus', gpu: false });
      assert.equal(probe.effective.backend, 'mediabunny');

      const calls: [number, number, number][] = [];
      const output = await transcodeVvshFfmpeg(
        new Uint8Array([1, 2, 3, 4]),
        { chunkSeconds: 3, previewSplits: 0, bitrates: [{ id: 'audio', label: 'Audio', kbps: 96, audioOnly: true }] },
        6,
        (rendition, chunk, fraction) => calls.push([rendition, chunk, fraction])
      );
      assert.equal(output.audio?.length, 2);
      assert.deepEqual(calls.at(-1), [0, 1, 1]);
      const invocations = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      const encode = invocations.find((args) => args.includes('segment'));
      assert.ok(encode, 'an encode was actually invoked');
      assert.ok(encode.includes('-vn'), 'video output is disabled');
      assert.equal(encode[encode.indexOf('-map') + 1], '0:a:0', 'only the first audio track is mapped');
      assert.equal(encode[encode.indexOf('-c:a') + 1], 'libopus');
      assert.equal(encode[encode.indexOf('-b:a') + 1], '96k', 'the configured Opus bitrate is used');
      assert.ok(!encode.includes('-c:v') && !encode.includes('-vf') && !encode.includes('libvpx-vp9'), 'no video codec/filter is passed');
    } finally {
      setEncoderSettingsSource(undefined);
      clearEncoderProbeCache();
      cleanup();
    }
  });

  it('encodes mixed video and audio-only rows in one FFmpeg run, each with its own arguments', { skip: process.platform === 'win32' }, async () => {
    const { dir, cleanup } = tempDir();
    try {
      const log = join(dir, 'ffmpeg-args.log');
      const script = fakeFfmpeg(dir, { logArgs: log });
      setEncoderSettingsSource(() => ({ ffmpegPath: script, mode: 'cpu' }));
      clearEncoderProbeCache();
      const config: VvshBuildConfig = {
        chunkSeconds: 3,
        previewSplits: 0,
        bitrates: [
          { id: '180p12', label: '180p12', height: 180, fps: 12, kbps: 400 },
          { id: 'audio-128', label: 'Audio only (128 kbps)', kbps: 128, audioOnly: true },
        ],
      };
      const calls: [number, number, number][] = [];
      const output = await transcodeVvshFfmpeg(new Uint8Array([1, 2, 3, 4]), config, 6, (rendition, chunk, fraction) => calls.push([rendition, chunk, fraction]));
      assert.equal(output['180p12']?.length, 2, 'the video row produced its chunks');
      assert.equal(output['audio-128']?.length, 2, 'the audio-only row produced its chunks');
      assert.ok(calls.some(([rendition]) => rendition === 0) && calls.some(([rendition]) => rendition === 1), 'both rows report progress');
      assert.deepEqual(calls.at(-1), [1, 1, 1]);

      const invocations = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      const encodes = invocations.filter((args) => args.includes('segment'));
      assert.equal(encodes.length, 2, 'one encode per row');
      const video = encodes.find((args) => args.includes('libvpx-vp9'));
      const audio = encodes.find((args) => args.includes('-vn'));
      assert.ok(video, 'the video row uses libvpx-vp9');
      assert.ok(video.includes('-vf') && video.includes('-c:v'), 'the video row keeps its filters and video codec');
      assert.ok(audio, 'the audio row disables video');
      assert.equal(audio[audio.indexOf('-map') + 1], '0:a:0');
      assert.equal(audio[audio.indexOf('-c:a') + 1], 'libopus');
      assert.ok(!audio.includes('-c:v') && !audio.includes('-vf'), 'the audio row has no video codec/filters');
    } finally {
      setEncoderSettingsSource(undefined);
      clearEncoderProbeCache();
      cleanup();
    }
  });
});

describe('provider encoder admin routes', () => {
  it('validates and persists encoder config, applies it without a restart, and probes drafts', { skip: process.platform === 'win32' }, async () => {
    const { dir, cleanup } = tempDir();
    const provider = await startProvider();
    try {
      const fake = fakeFfmpeg(dir);
      const url = provider.url();
      const saved = await admin<{ encoder: { ffmpegPath: string; mode: string } }>(url, '/v1/admin/config', {
        method: 'PUT',
        body: { encoder: { ffmpegPath: '/definitely/missing/vibeshare-ffmpeg', mode: 'cpu' } },
      });
      assert.equal(saved.encoder.ffmpegPath, '/definitely/missing/vibeshare-ffmpeg');
      const missing = await admin<{ usable: boolean; effective: { backend: string }; executable: { origin: string; path: string } }>(url, '/v1/admin/encoder');
      assert.equal(missing.executable.origin, 'config');
      assert.equal(missing.executable.path, '/definitely/missing/vibeshare-ffmpeg');
      assert.equal(missing.usable, false);
      assert.equal(missing.effective.backend, 'mediabunny');

      await assert.rejects(
        admin(url, '/v1/admin/config', { method: 'PUT', body: { encoder: { mode: 'nvidia' } } }),
        /encoder\.mode must be auto, cpu or gpu/
      );
      await assert.rejects(
        admin(url, '/v1/admin/config', { method: 'PUT', body: { encoder: { turbo: true } } }),
        /encoder\.turbo is not a supported setting/
      );

      // Saving a working executable takes effect on the next probe — no restart.
      await admin(url, '/v1/admin/config', { method: 'PUT', body: { encoder: { ffmpegPath: fake, mode: 'cpu' } } });
      const status = await admin<{
        usable: boolean;
        version: string | null;
        effective: { backend: string; codec: string | null; gpu: boolean };
        settings: { ffmpegPath: string; mode: string };
        executable: { origin: string; path: string };
      }>(url, '/v1/admin/encoder');
      assert.equal(status.usable, true);
      assert.equal(status.version, 'fake-7.1');
      assert.equal(status.executable.origin, 'config');
      assert.equal(status.executable.path, fake);
      assert.deepEqual(status.effective, { backend: 'ffmpeg', codec: 'libvpx-vp9', gpu: false });
      assert.deepEqual(status.settings, { ffmpegPath: fake, mode: 'cpu' });

      // adminStatus carries the last probe for the current settings.
      const whole = await admin<{ encoder: { probed: boolean; backend: string | null; codec: string | null; usable: boolean | null } }>(
        url,
        '/v1/admin/status'
      );
      assert.deepEqual(
        { probed: whole.encoder.probed, backend: whole.encoder.backend, codec: whole.encoder.codec, usable: whole.encoder.usable },
        { probed: true, backend: 'ffmpeg', codec: 'libvpx-vp9', usable: true }
      );

      // Testing a draft does not save it.
      const draft = await admin<{ testedDraft: boolean; settings: { mode: string }; effective: { backend: string; codec: string | null }; gpu: { available: boolean } }>(
        url,
        '/v1/admin/encoder/test',
        { body: { mode: 'gpu' } }
      );
      assert.equal(draft.testedDraft, true);
      assert.equal(draft.settings.mode, 'gpu');
      assert.equal(draft.gpu.available, false);
      assert.equal(draft.effective.backend, 'ffmpeg');
      assert.equal(draft.effective.codec, 'libvpx-vp9');
      const stored = await admin<{ encoder: { mode: string; ffmpegPath: string } }>(url, '/v1/admin/config');
      assert.deepEqual(stored.encoder, { ffmpegPath: fake, mode: 'cpu' });

      // Re-probing the saved settings with no body keeps the forced result and reports
      // it as saved rather than a draft.
      const again = await admin<{ testedDraft: boolean; usable: boolean }>(url, '/v1/admin/encoder/test', { method: 'POST', body: {} });
      assert.equal(again.testedDraft, false);
      assert.equal(again.usable, true);
    } finally {
      await provider.stop();
      cleanup();
    }
  });
});
