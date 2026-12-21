// Explicit no-FFmpeg browser fallback. MediaRecorder runs in realtime; each chunk uses a
// fresh element/recorder so stopping one recording cannot corrupt the next chunk.
import type { EncodeRow } from './transcode.js';

function event(target: EventTarget, name: string): Promise<void> {
  return new Promise((resolve) => target.addEventListener(name, () => resolve(), { once: true }));
}

/**
 * Best-effort check that the picked file actually carries audio, so an audio-only
 * publish fails clearly instead of recording a silent track. Browsers expose different
 * signals; undefined means "cannot tell here" and recording proceeds.
 */
function mediaHasAudio(video: HTMLVideoElement): boolean | undefined {
  const media = video as HTMLVideoElement & {
    audioTracks?: { length: number };
    mozHasAudio?: boolean;
    captureStream?: () => MediaStream;
  };
  if (media.audioTracks) return media.audioTracks.length > 0;
  if (typeof media.mozHasAudio === 'boolean') return media.mozHasAudio;
  if (typeof media.captureStream === 'function') {
    try {
      const stream = media.captureStream();
      const tracks = stream.getTracks();
      const has = tracks.some((track) => track.kind === 'audio');
      for (const track of tracks) track.stop();
      // A video track without an audio track yet is not proof that the file has no
      // audio (captureStream may expose tracks as playback starts); only a positive
      // audio track is taken as proof here. The post-playback decoded-byte check
      // below catches a truly silent file in browsers that expose it.
      return has ? true : undefined;
    } catch {
      // Fall through: this browser cannot tell us.
    }
  }
  return undefined;
}

async function recordChunk(file: Blob, row: EncodeRow, start: number, end: number): Promise<Uint8Array> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'auto';
  video.playsInline = true;
  video.src = url;
  let audio: AudioContext | undefined;
  let recorder: MediaRecorder | undefined;
  let animation = 0;
  const streams: MediaStream[] = [];
  try {
    const audioOnly = row.audioOnly === true;
    if (video.readyState < 1) await event(video, 'loadedmetadata');
    if (!Number.isFinite(video.duration) || start >= video.duration) throw new Error('The chunk starts beyond the end of the video');
    audio = new AudioContext();
    await audio.resume();
    const source = audio.createMediaElementSource(video);
    const destination = audio.createMediaStreamDestination();
    source.connect(destination); // deliberately not audio.destination: no audible playback
    streams.push(destination.stream);

    let stream: MediaStream;
    let draw: (() => void) | undefined;
    if (audioOnly) {
      // Audio only: no canvas and no video track. The recorder gets the audio stream
      // alone and writes an audio-only WebM (Opus), at the row's audio bitrate.
      stream = destination.stream;
    } else {
      const height = Math.max(2, Math.round((row.height || video.videoHeight) / 2) * 2);
      const width =
        row.width > 0
          ? Math.max(2, Math.round(row.width / 2) * 2)
          : Math.max(2, Math.round((height * video.videoWidth) / Math.max(1, video.videoHeight) / 2) * 2);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('This browser cannot capture video frames');
      const canvasStream = canvas.captureStream(row.fps);
      streams.push(canvasStream);
      stream = new MediaStream([...canvasStream.getVideoTracks(), ...destination.stream.getAudioTracks()]);
      draw = () => {
        if (row.width > 0 && row.fit === 'crop') {
          // Scale to cover the frame, then cut the overflow off the sides or top/bottom.
          const scale = Math.max(width / Math.max(1, video.videoWidth), height / Math.max(1, video.videoHeight));
          const sw = width / scale;
          const sh = height / scale;
          context.drawImage(video, (video.videoWidth - sw) / 2, (video.videoHeight - sh) / 2, sw, sh, 0, 0, width, height);
        } else {
          context.drawImage(video, 0, 0, width, height);
        }
        animation = requestAnimationFrame(draw!);
      };
    }

    const mimeType = (audioOnly
      ? ['audio/webm;codecs=opus', 'audio/webm']
      : ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    ).find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error(audioOnly ? 'This browser has no WebM audio MediaRecorder encoder' : 'This browser has no WebM MediaRecorder encoder');
    recorder = new MediaRecorder(
      stream,
      audioOnly ? { mimeType, audioBitsPerSecond: Math.round(row.kbps) * 1000 } : { mimeType, videoBitsPerSecond: row.kbps * 1000, audioBitsPerSecond: 128_000 }
    );
    const pieces: Blob[] = [];
    recorder.ondataavailable = (event) => event.data.size && pieces.push(event.data);
    const stopped = new Promise<void>((resolve, reject) => {
      recorder!.onstop = () => resolve();
      recorder!.onerror = () => reject(new Error('MediaRecorder failed while encoding this chunk'));
    });

    if (video.readyState < 1) await event(video, 'loadeddata');
    if (audioOnly) {
      const hasAudio = mediaHasAudio(video);
      if (hasAudio === false) {
        throw new Error('This file has no audio track, so it cannot be published as Audio only. Pick a file with sound or turn Audio only off.');
      }
    }
    const seeking = event(video, 'seeked');
    video.currentTime = start;
    await seeking;
    recorder.start(100);
    draw?.();
    await video.play();
    await new Promise<void>((resolve, reject) => {
      const timer = window.setInterval(() => {
        if (video.currentTime + 0.02 < end && !video.ended) return;
        window.clearInterval(timer);
        video.pause();
        if (recorder?.state === 'recording') recorder.stop();
        resolve();
      }, 20);
      video.onerror = () => {
        window.clearInterval(timer);
        reject(new Error('The browser could not decode this video'));
      };
    });
    await stopped;
    cancelAnimationFrame(animation);
    if (audioOnly) {
      // Chrome exposes the decoded audio byte count: a file with no audio at all stays
      // at zero through the recording, so it is refused rather than published as a
      // silent track. Browsers without the counter rely on the checks above.
      const decoded = (video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount;
      if (typeof decoded === 'number' && decoded === 0) {
        throw new Error('This file has no audio track, so it cannot be published as Audio only. Pick a file with sound or turn Audio only off.');
      }
    }
    const bytes = new Uint8Array(await new Blob(pieces, { type: mimeType }).arrayBuffer());
    if (!bytes.length) {
      throw new Error(
        audioOnly
          ? 'MediaRecorder produced an empty audio chunk — the file may have no audio track, or this browser could not record it.'
          : 'MediaRecorder produced an empty chunk'
      );
    }
    return bytes;
  } finally {
    cancelAnimationFrame(animation);
    video.pause();
    if (recorder?.state === 'recording') recorder.stop();
    for (const stream of streams) for (const track of stream.getTracks()) track.stop();
    await audio?.close();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Realtime segmented encoding, used only after the GUI has shown its fallback warning. */
export async function transcodeSegmentsMediaRecorder(
  file: Blob,
  row: EncodeRow,
  chunkSeconds: number,
  onProgress: ((fraction: number) => void) | undefined,
  totalSeconds: number
): Promise<Uint8Array[]> {
  if (typeof MediaRecorder === 'undefined') throw new Error('FFmpeg is unavailable and this browser does not support MediaRecorder');
  const count = Math.max(1, Math.ceil(totalSeconds / chunkSeconds));
  const chunks: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const start = index * chunkSeconds;
    chunks.push(await recordChunk(file, row, start, Math.min(totalSeconds, start + chunkSeconds)));
    onProgress?.((index + 1) / count);
  }
  return chunks;
}
