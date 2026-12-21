import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { ALL_FORMATS, BufferSource, Input } from 'mediabunny';
import { clip } from '../../src/demo/clips.js';
import { convertVvsh } from '../../src/provider/vvsh.js';
import { clientFor, startProvider } from '../helpers.js';
import { parseVvshFile, parseVvshNode, serializeVvshFile, vvshFileJson, type VvshHash, type VvshNode } from '../../src/shared/vvsh.js';
import {
  AUDIO_ONLY,
  assembleVvshWebm,
  buildVvsh,
  isAudioOnlyVvsh,
  validateVvshConfig,
  vvshConfigProblem,
  type VvshBuildConfig,
} from '../../src/shared/vvsh-encode.js';
import { webmCodecString } from '../../src/shared/webm.js';

const AUDIO_ROW = { id: 'audio', label: 'Audio', kbps: AUDIO_ONLY.defaultKbps, audioOnly: true } as const;
const VIDEO_ROW = { id: '720p', label: '720p', height: 720, fps: 30, kbps: 2500 } as const;

function audioConfig(kbps: number = AUDIO_ONLY.defaultKbps): VvshBuildConfig {
  return { chunkSeconds: 3, previewSplits: 0, bitrates: [{ ...AUDIO_ROW, kbps }] };
}

describe('audio-only VVSH configuration', () => {
  it('accepts exactly one audio-only rendition and leaves video configurations unchanged', () => {
    assert.equal(vvshConfigProblem(audioConfig()), undefined);
    assert.equal(isAudioOnlyVvsh(audioConfig()), true);
    assert.equal(vvshConfigProblem({ chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }] }), undefined);
    assert.equal(isAudioOnlyVvsh({ chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }] }), false);
    for (const kbps of [AUDIO_ONLY.minKbps, 64, 128, AUDIO_ONLY.maxKbps]) assert.equal(vvshConfigProblem(audioConfig(kbps)), undefined);
  });

  it('rejects mixed video/audio-only rows, extra audio rows, video fields and bad bitrates', () => {
    assert.match(
      vvshConfigProblem({ chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }, { ...AUDIO_ROW }] }) ?? '',
      /cannot mix video encodings with an audio-only encoding/
    );
    assert.match(vvshConfigProblem({ chunkSeconds: 5, bitrates: [{ ...AUDIO_ROW }, { ...AUDIO_ROW, id: 'audio2', label: 'Audio 2' }] }) ?? '', /exactly one audio encoding/);
    for (const field of [{ height: 720 }, { width: 1280 }, { fps: 30 }] as const) {
      assert.match(vvshConfigProblem({ chunkSeconds: 5, bitrates: [{ ...AUDIO_ROW, ...field }] }) ?? '', /resolution or frame rate/);
    }
    for (const kbps of [5, 511, 0, 128.5, Number.NaN]) assert.match(vvshConfigProblem(audioConfig(kbps)) ?? '', /audio bitrate/);
    assert.throws(() => validateVvshConfig({ chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }, { ...AUDIO_ROW }] }), /cannot mix video encodings/);
  });

  it('buildVvsh rejects mixed rows and audio-only builds that have no audio encoder output', async () => {
    await assert.rejects(buildVvsh(new Uint8Array(100), { totalSeconds: 5, config: { chunkSeconds: 5, bitrates: [{ ...VIDEO_ROW }, { ...AUDIO_ROW }] } }), /cannot mix video encodings/);
    await assert.rejects(buildVvsh(new Uint8Array(100), { totalSeconds: 5, config: audioConfig() }), /needs segmented WebM input/);
  });
});

describe('an audio-only .vvsh stream', () => {
  it('contains only Opus and no video track, reports audioOnly, and round-trips its metadata', async () => {
    const objects = new Map<VvshHash, Uint8Array>();
    const { manifest } = await convertVvsh(clip('neon'), { name: 'sound.vvsh', totalSeconds: 6, config: audioConfig() }, (hash, data) => {
      objects.set(hash, data);
    });
    const file = manifest.vvsh!;
    assert.equal(file.meta.codec, 'vvsh-webm/1');
    assert.equal(file.meta.codecs, 'opus', 'the metadata names an audio-only codec list');
    assert.equal(file.meta.audioOnly, true);
    assert.equal(file.meta.sourceMime, 'audio/webm');
    assert.equal(file.meta.chunkCount, 2);
    assert.equal(file.meta.bitrates.length, 1);
    const [rendition] = file.meta.bitrates;
    assert.equal(rendition.id, 'audio');
    assert.equal(rendition.label, 'Audio');
    assert.equal(rendition.kbps, 128, 'the default Opus bitrate is 128 kbps');
    assert.equal(rendition.audioOnly, true);
    assert.equal(rendition.height, undefined, 'an audio rendition has no video shape');
    assert.equal(rendition.fps, undefined);
    assert.ok(rendition.initHash, 'the audio init part is named');

    const chunks = [...objects.values()]
      .map((bytes) => parseVvshNode(bytes))
      .filter((node): node is Extract<VvshNode, { kind: 'chunk' }> => node?.kind === 'chunk')
      .sort((a, b) => a.index - b.index);
    assert.equal(chunks.length, 2);
    for (const node of chunks) {
      assert.equal(node.renditions.length, 1);
      assert.equal(node.renditions[0]?.id, 'audio');
      assert.ok(objects.get(node.renditions[0]!.hash)!.length > 0);
    }
    const init = objects.get(rendition.initHash!)!;
    assert.equal(webmCodecString(init), 'opus', 'the stored init segment has an Opus track and no video track');
    const payloads = chunks.map((node) => objects.get(node.renditions[0]!.hash)!);
    const whole = assembleVvshWebm(init, payloads, { chunkSeconds: 3 });
    const input = new Input({ source: new BufferSource(whole), formats: ALL_FORMATS });
    try {
      assert.equal((await input.getVideoTracks()).length, 0, 'the assembled audio-only stream has no video track');
      assert.equal((await input.getAudioTracks()).length, 1, 'it has one audio track');
      assert.ok(Math.abs((await input.computeDuration()) - 6) < 0.6, 'it lasts the whole stream');
    } finally {
      input.dispose();
    }

    // The binary layout is unchanged: audio-only is implied by the codec list and restored
    // on parse; the JSON form carries the explicit flags too.
    const packed = parseVvshFile(serializeVvshFile(file));
    assert.equal(packed.root, file.root);
    assert.equal(packed.meta.codecs, 'opus');
    assert.equal(packed.meta.audioOnly, true);
    assert.equal(packed.meta.sourceMime, 'audio/webm');
    assert.equal(packed.meta.bitrates[0]?.audioOnly, true);
    const json = parseVvshFile(JSON.stringify(vvshFileJson(file)));
    assert.equal(json.meta.audioOnly, true);
    assert.equal(json.meta.bitrates[0]?.audioOnly, true);
  });

  it('fails with a clear error when the source has no usable audio track', async () => {
    await assert.rejects(
      convertVvsh(Uint8Array.from([1, 2, 3, 4]), { name: 'silent.vvsh', totalSeconds: 6, config: audioConfig() }, () => undefined),
      /Could not encode Audio/
    );
  });
});

describe('provider audio-only configuration validation', async () => {
  const provider = await startProvider();
  const account = clientFor(provider.url(), 'identity');
  after(() => provider.stop());

  it('rejects mixed video and audio-only configs before quoting or charging', async () => {
    await assert.rejects(
      account.json('/v1/vvsh/quote', {
        body: { bytes: 1000, totalSeconds: 6, config: { chunkSeconds: 3, previewSplits: 0, bitrates: [{ ...VIDEO_ROW }, { ...AUDIO_ROW }] } },
      }),
      /cannot mix video encodings with an audio-only encoding/
    );
  });

  it('quotes an audio-only conversion as one audio encoding', async () => {
    const { quote } = await account.json<{ quote: { breakdown: { renditions: number; chunks: number } } }>('/v1/vvsh/quote', {
      body: { bytes: 1000, totalSeconds: 6, config: audioConfig() },
    });
    assert.equal(quote.breakdown.renditions, 1);
    assert.equal(quote.breakdown.chunks, 2);
  });
});
