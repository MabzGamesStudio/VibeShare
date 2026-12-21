import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { ALL_FORMATS, BufferSource, Input } from 'mediabunny';
import { clip } from '../../src/demo/clips.js';
import { convertVvsh } from '../../src/provider/vvsh.js';
import { clientFor, startProvider } from '../helpers.js';
import { parseVvshFile, parseVvshNode, serializeVvshFile, vvshFileJson, type VvshHash, type VvshNode, type VvshRendition } from '../../src/shared/vvsh.js';
import {
  AUDIO_ONLY,
  assembleVvshWebm,
  buildVvsh,
  hasAudioOnlyVvsh,
  isAudioOnlyVvsh,
  validateVvshConfig,
  vvshConfigProblem,
  type VvshBuildConfig,
} from '../../src/shared/vvsh-encode.js';
import { webmCodecString } from '../../src/shared/webm.js';

const AUDIO_ROW: VvshRendition = { id: 'audio-128', label: 'Audio only (128 kbps)', kbps: AUDIO_ONLY.defaultKbps, audioOnly: true };
const VIDEO_ROW: VvshRendition = { id: '180p12', label: '180p12', height: 180, fps: 12, kbps: 400 };

function audioOnlyConfig(rows: VvshRendition[] = [AUDIO_ROW]): VvshBuildConfig {
  return { chunkSeconds: 3, previewSplits: 0, bitrates: rows.map((row) => ({ ...row })) };
}

function mixedConfig(): VvshBuildConfig {
  return { chunkSeconds: 3, previewSplits: 0, bitrates: [{ ...VIDEO_ROW }, { ...AUDIO_ROW }] };
}

async function tracksOf(stream: Uint8Array): Promise<{ video: number; audio: number; duration: number }> {
  const input = new Input({ source: new BufferSource(stream), formats: ALL_FORMATS });
  try {
    return {
      video: (await input.getVideoTracks()).length,
      audio: (await input.getAudioTracks()).length,
      duration: await input.computeDuration(),
    };
  } finally {
    input.dispose();
  }
}

describe('per-row audio-only VVSH configuration', () => {
  it('allows audio-only rows beside video rows and beside other audio-only rows', () => {
    assert.equal(vvshConfigProblem(mixedConfig()), undefined);
    assert.equal(hasAudioOnlyVvsh(mixedConfig()), true);
    assert.equal(isAudioOnlyVvsh(mixedConfig()), false, 'a mixed stream is not an audio-only stream');
    const twoAudio = audioOnlyConfig([AUDIO_ROW, { ...AUDIO_ROW, id: 'audio-64', label: 'Audio only (64 kbps)', kbps: 64 }]);
    assert.equal(vvshConfigProblem(twoAudio), undefined);
    assert.equal(isAudioOnlyVvsh(twoAudio), true);
    assert.equal(hasAudioOnlyVvsh(twoAudio), true);
    assert.equal(vvshConfigProblem({ chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }] }), undefined);
    assert.equal(isAudioOnlyVvsh({ chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }] }), false);
    for (const kbps of [AUDIO_ONLY.minKbps, 64, 128, AUDIO_ONLY.maxKbps]) {
      assert.equal(vvshConfigProblem(audioOnlyConfig([{ ...AUDIO_ROW, kbps }])), undefined);
    }
  });

  it('rejects audio rows with video fields, bad bitrates or duplicate ids, while video rows stay unchanged', () => {
    for (const field of [{ height: 720 }, { width: 1280 }, { fps: 30 }] as const) {
      assert.match(vvshConfigProblem(audioOnlyConfig([{ ...AUDIO_ROW, ...field }])) ?? '', /resolution or frame rate/);
    }
    for (const kbps of [5, 511, 0, 128.5, Number.NaN]) {
      assert.match(vvshConfigProblem(audioOnlyConfig([{ ...AUDIO_ROW, kbps }])) ?? '', /audio bitrate/);
    }
    const duplicate = audioOnlyConfig([
      { ...AUDIO_ROW, id: 'same', label: 'Audio only (128 kbps)' },
      { ...AUDIO_ROW, id: 'same', label: 'Audio only (128 kbps)' },
    ]);
    assert.match(vvshConfigProblem(duplicate) ?? '', /unique ids/);
    const clash = { chunkSeconds: 3, previewSplits: 0, bitrates: [{ ...VIDEO_ROW, id: 'audio-128' }, { ...AUDIO_ROW }] };
    assert.match(vvshConfigProblem(clash) ?? '', /unique ids/);
    assert.throws(() => validateVvshConfig(audioOnlyConfig([{ ...AUDIO_ROW, height: 720 }])), /resolution or frame rate/);
  });

  it('buildVvsh rejects audio rows that have no segmented WebM encoder output', async () => {
    await assert.rejects(buildVvsh(new Uint8Array(100), { totalSeconds: 5, config: audioOnlyConfig() }), /need segmented WebM input/);
    await assert.rejects(buildVvsh(new Uint8Array(100), { totalSeconds: 5, config: mixedConfig() }), /need segmented WebM input/);
  });
});

describe('a mixed video + audio-only .vvsh stream', () => {
  it('keeps per-row flags and codecs, has no video track in the audio row, and round-trips v3 metadata', async () => {
    const objects = new Map<VvshHash, Uint8Array>();
    const { manifest } = await convertVvsh(clip('neon'), { name: 'mixed.vvsh', totalSeconds: 6, config: mixedConfig() }, (hash, data) => {
      objects.set(hash, data);
    });
    const file = manifest.vvsh!;
    assert.equal(file.meta.codec, 'vvsh-webm/1');
    assert.equal(file.meta.codecs, 'vp9,opus', 'the global codec list names the video row’s codecs');
    assert.equal(file.meta.audioOnly, undefined, 'a mixed stream is not marked audio-only');
    assert.equal(file.meta.sourceMime, 'video/webm');
    assert.equal(file.meta.chunkCount, 2);
    assert.deepEqual(
      file.meta.bitrates.map((row) => ({ id: row.id, label: row.label, audioOnly: row.audioOnly === true, height: row.height })),
      [
        { id: '180p12', label: '180p12', audioOnly: false, height: 180 },
        { id: 'audio-128', label: 'Audio only (128 kbps)', audioOnly: true, height: undefined },
      ]
    );
    const audioRow = file.meta.bitrates.find((row) => row.id === 'audio-128')!;
    const videoRow = file.meta.bitrates.find((row) => row.id === '180p12')!;
    assert.equal(audioRow.fps, undefined);
    assert.equal(videoRow.audioOnly, undefined);
    assert.ok(audioRow.initHash && videoRow.initHash);

    const nodes = [...objects.values()]
      .map((bytes) => parseVvshNode(bytes))
      .filter((node): node is Extract<VvshNode, { kind: 'chunk' }> => node?.kind === 'chunk')
      .sort((a, b) => a.index - b.index);
    assert.equal(nodes.length, 2);
    for (const node of nodes) assert.deepEqual(node.renditions.map((leaf) => leaf.id).sort(), ['180p12', 'audio-128']);

    const initAudio = objects.get(audioRow.initHash!)!;
    const initVideo = objects.get(videoRow.initHash!)!;
    assert.equal(webmCodecString(initAudio), 'opus', 'the audio-only row’s init has an Opus track only');
    assert.equal(webmCodecString(initVideo), 'vp9,opus', 'the video row keeps its video + Opus tracks');

    const payloads = (id: string) => nodes.map((node) => objects.get(node.renditions.find((leaf) => leaf.id === id)!.hash)!);
    const audioStream = assembleVvshWebm(initAudio, payloads('audio-128'), { chunkSeconds: 3 });
    const videoStream = assembleVvshWebm(initVideo, payloads('180p12'), { chunkSeconds: 3 });
    const audioTracks = await tracksOf(audioStream);
    assert.equal(audioTracks.video, 0, 'the audio-only row has no video track');
    assert.equal(audioTracks.audio, 1);
    assert.ok(Math.abs(audioTracks.duration - 6) < 0.6);
    const videoTracks = await tracksOf(videoStream);
    assert.equal(videoTracks.video, 1, 'the video row still has its video track');
    assert.equal(videoTracks.audio, 1);

    // Version 3 stores the per-row flags in the binary form; old video layouts still parse.
    const packed = serializeVvshFile(file);
    assert.equal(packed[4], 3, 'the packed file is format version 3');
    const back = parseVvshFile(packed);
    assert.equal(back.root, file.root);
    assert.equal(back.meta.audioOnly, undefined);
    assert.equal(back.meta.codecs, 'vp9,opus');
    assert.deepEqual(back.meta.bitrates.map((row) => ({ id: row.id, audioOnly: row.audioOnly === true })), [
      { id: '180p12', audioOnly: false },
      { id: 'audio-128', audioOnly: true },
    ]);
    const json = parseVvshFile(JSON.stringify(vvshFileJson(file)));
    assert.deepEqual(json.meta.bitrates.map((row) => row.audioOnly === true), [false, true]);
  });

  it('rejects invalid mixed metadata instead of guessing', async () => {
    const objects = new Map<VvshHash, Uint8Array>();
    const { manifest } = await convertVvsh(clip('neon'), { name: 'mixed.vvsh', totalSeconds: 6, config: mixedConfig() }, (hash, data) => {
      objects.set(hash, data);
    });
    const file = manifest.vvsh!;
    const meta = JSON.parse(JSON.stringify(file.meta)) as typeof file.meta;
    const jsonOf = (patch: Partial<typeof meta>) => JSON.stringify({ root: file.root, meta: { ...meta, ...patch } });
    assert.throws(() => parseVvshFile(jsonOf({ audioOnly: true })), /meta\.audioOnly is true but not every rendition is audio-only/);
    assert.throws(() => parseVvshFile(jsonOf({ codecs: 'opus' })), /mixed stream needs a video-containing WebM codec list/);
    const shaped = JSON.parse(JSON.stringify(meta)) as typeof meta;
    shaped.bitrates = shaped.bitrates.map((row) => (row.audioOnly ? { ...row, height: 720 } : row)) as typeof meta.bitrates;
    assert.throws(() => parseVvshFile(JSON.stringify({ root: file.root, meta: shaped })), /audio-only encoding cannot have a resolution or frame rate/);
  });
});

describe('an all-audio .vvsh stream', () => {
  it('supports one or several audio-only rows and reports audioOnly + audio/webm', async () => {
    const singleObjects = new Map<VvshHash, Uint8Array>();
    const single = await convertVvsh(clip('neon'), { name: 'sound.vvsh', totalSeconds: 6, config: audioOnlyConfig() }, (hash, data) => {
      singleObjects.set(hash, data);
    });
    const singleFile = single.manifest.vvsh!;
    assert.equal(singleFile.meta.codecs, 'opus');
    assert.equal(singleFile.meta.audioOnly, true);
    assert.equal(singleFile.meta.sourceMime, 'audio/webm');
    assert.equal(singleFile.meta.bitrates[0]?.audioOnly, true);
    const singleInit = singleObjects.get(singleFile.meta.bitrates[0]!.initHash!)!;
    assert.equal(webmCodecString(singleInit), 'opus');

    const doubleConfig = audioOnlyConfig([
      { ...AUDIO_ROW, id: 'audio-128', label: 'Audio only (128 kbps)' },
      { ...AUDIO_ROW, id: 'audio-64', label: 'Audio only (64 kbps)', kbps: 64 },
    ]);
    const objects = new Map<VvshHash, Uint8Array>();
    const { manifest } = await convertVvsh(clip('neon'), { name: 'sound-two.vvsh', totalSeconds: 6, config: doubleConfig }, (hash, data) => {
      objects.set(hash, data);
    });
    const file = manifest.vvsh!;
    assert.equal(file.meta.codecs, 'opus');
    assert.equal(file.meta.audioOnly, true);
    assert.equal(file.meta.sourceMime, 'audio/webm');
    assert.deepEqual(file.meta.bitrates.map((row) => ({ id: row.id, audioOnly: row.audioOnly === true })), [
      { id: 'audio-128', audioOnly: true },
      { id: 'audio-64', audioOnly: true },
    ]);
    const node = [...objects.values()]
      .map((bytes) => parseVvshNode(bytes))
      .find((entry): entry is Extract<VvshNode, { kind: 'chunk' }> => entry?.kind === 'chunk');
    assert.ok(node);
    assert.deepEqual(node.renditions.map((leaf) => leaf.id).sort(), ['audio-128', 'audio-64']);
    const back = parseVvshFile(serializeVvshFile(file));
    assert.equal(back.meta.audioOnly, true);
    assert.equal(back.meta.bitrates.length, 2);
    assert.ok(back.meta.bitrates.every((row) => row.audioOnly === true));
    const json = parseVvshFile(JSON.stringify(vvshFileJson(file)));
    assert.equal(json.meta.audioOnly, true);
    assert.ok(json.meta.bitrates.every((row) => row.audioOnly === true));
  });

  it('reads an older v2-style audio-only JSON metadata object (no per-row flags)', async () => {
    const objects = new Map<VvshHash, Uint8Array>();
    const { manifest } = await convertVvsh(clip('neon'), { name: 'old.vvsh', totalSeconds: 6, config: audioOnlyConfig() }, (hash, data) => {
      objects.set(hash, data);
    });
    const file = manifest.vvsh!;
    const old = JSON.parse(JSON.stringify({ root: file.root, meta: { ...file.meta, audioOnly: true, bitrates: file.meta.bitrates.map((row) => ({ id: row.id, label: row.label, kbps: row.kbps, bytes: row.bytes, initHash: row.initHash, initBytes: row.initBytes })) } })) as {
      root: string;
      meta: Record<string, unknown>;
    };
    const parsed = parseVvshFile(JSON.stringify(old));
    assert.equal(parsed.meta.audioOnly, true);
    assert.deepEqual(parsed.meta.bitrates.map((row) => row.audioOnly), [true]);
  });

  it('fails with a clear error when the source has no usable audio track', async () => {
    await assert.rejects(
      convertVvsh(Uint8Array.from([1, 2, 3, 4]), { name: 'silent.vvsh', totalSeconds: 6, config: mixedConfig() }, () => undefined),
      /Could not encode/
    );
  });
});

describe('provider per-row audio-only configuration validation', async () => {
  const provider = await startProvider();
  const account = clientFor(provider.url(), 'identity');
  after(() => provider.stop());

  it('quotes a mixed config as video + audio renditions and an all-audio config as audio only', async () => {
    const mixed = await account.json<{ quote: { breakdown: { renditions: number; chunks: number } } }>('/v1/vvsh/quote', {
      body: { bytes: 1000, totalSeconds: 6, config: mixedConfig() },
    });
    assert.equal(mixed.quote.breakdown.renditions, 2);
    assert.equal(mixed.quote.breakdown.chunks, 4);
    const audio = await account.json<{ quote: { breakdown: { renditions: number; chunks: number } } }>('/v1/vvsh/quote', {
      body: { bytes: 1000, totalSeconds: 6, config: audioOnlyConfig() },
    });
    assert.equal(audio.quote.breakdown.renditions, 1);
    assert.equal(audio.quote.breakdown.chunks, 2);
  });

  it('rejects invalid audio-only rows before quoting or charging', async () => {
    await assert.rejects(
      account.json('/v1/vvsh/quote', {
        body: { bytes: 1000, totalSeconds: 6, config: { chunkSeconds: 3, previewSplits: 0, bitrates: [{ ...AUDIO_ROW, kbps: 9999 }] } },
      }),
      /audio bitrate/
    );
    await assert.rejects(
      account.json('/v1/vvsh/quote', {
        body: { bytes: 1000, totalSeconds: 6, config: { chunkSeconds: 3, previewSplits: 0, bitrates: [{ ...VIDEO_ROW }, { ...AUDIO_ROW, height: 720 }] } },
      }),
      /resolution or frame rate/
    );
  });
});
