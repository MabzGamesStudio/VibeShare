// The fields every publish form shares: the metadata block, the thumbnail picker, the
// node pickers and the sign-as-the-creator card. Publish's tabs and the video stream
// composer all use these, so the forms stay the same everywhere.
import { ImagePlus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { NodeEntry } from '../../../src/shared/clientapi';
import type { AlgorithmInfo, ProviderInfo } from '../../../src/shared/protocol';
import {
  FORMAT_LABELS,
  FORMATS,
  TOPICS,
  type CreatorKind,
  type Format,
  type Rating,
} from '../../../src/shared/taxonomy';
import { legacyRatingOfTopics } from '../../../src/shared/age-rating';
import { AgeRatingPicker } from './AgeRatingPicker';
import { useApp } from '../state';
import { formatBytes, splitList, viewPath } from '../util';
import { Chips, Switch, toggle } from './ui';
import { THUMBNAIL_ASPECT_RATIO, cropPixels, fullFrameCrop, type CropState } from './videoCrop';

const MAX_THUMB = 190 * 1024;

function canvasToDataUrl(canvas: HTMLCanvasElement): string {
  for (const quality of [0.82, 0.7, 0.55, 0.4]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if (url.length * 0.75 < MAX_THUMB) return url;
  }
  return canvas.toDataURL('image/jpeg', 0.3);
}

function drawScaledRegion(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  width: number,
  height: number,
  targetAspect?: number
): string {
  const scale = Math.min(1, 640 / width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height =
    targetAspect && targetAspect > 0
      ? Math.max(1, Math.round(canvas.width / targetAspect))
      : Math.max(1, Math.round(height * scale));
  canvas.getContext('2d')!.drawImage(source, sx, sy, width, height, 0, 0, canvas.width, canvas.height);
  return canvasToDataUrl(canvas);
}

/** Draws a source at up to 640px wide and encodes it as a thumbnail JPEG. */
export function drawScaled(source: CanvasImageSource, width: number, height: number): string {
  return drawScaledRegion(source, 0, 0, width, height);
}

export async function imageThumbnail(file: File): Promise<string | undefined> {
  try {
    const bitmap = await createImageBitmap(file);
    return drawScaled(bitmap, bitmap.width, bitmap.height);
  } catch {
    return undefined;
  }
}

/** Waits until a video is showing the frame at `seconds` (for thumbnails and picking). */
export function seekVideo(video: HTMLVideoElement, seconds: number, timeoutMs = 15_000): Promise<void> {
  const target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (!video.seeking && Math.abs(video.currentTime - target) < 0.001 && video.readyState >= 2) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onSeeked = () => finish();
    const onError = () => finish(new Error('The video could not show that frame'));
    timer = setTimeout(() => finish(new Error('The video took too long to show that frame')), timeoutMs);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    try {
      video.currentTime = target;
    } catch {
      finish(new Error('The video could not seek to that frame'));
    }
  });
}

async function captureVideoRegion(
  video: HTMLVideoElement,
  seconds: number,
  crop: CropState | undefined
): Promise<string | undefined> {
  try {
    await seekVideo(video, seconds);
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!(width > 0) || !(height > 0)) return undefined;
    const region = cropPixels(crop ?? fullFrameCrop(), width, height);
    if (!region) return undefined;
    // Draw the source region itself (not the on-screen preview), so a tighter crop
    // uses the video's full-resolution pixels up to the 640px thumbnail width. The
    // output canvas is kept at the published 16:9 thumbnail aspect.
    return drawScaledRegion(video, region.x, region.y, region.width, region.height, THUMBNAIL_ASPECT_RATIO);
  } catch {
    return undefined;
  }
}

/**
 * Seeks a video to a time and captures the default centred 16:9 crop in the same
 * thumbnail budget as imageThumbnail. Returns undefined instead of throwing so callers
 * can keep the form usable when a browser cannot show or draw that frame.
 */
export async function videoFrameThumbnail(video: HTMLVideoElement, seconds: number): Promise<string | undefined> {
  return captureVideoRegion(video, seconds, undefined);
}

/**
 * The crop-aware capture used by the frame picker: the cutout is always 16:9 and is
 * drawn from the video's own pixels at the chosen time. The canvas is capped at 640px
 * wide (and never upscaled), kept at 16:9, and encoded under the same 190KB JPEG budget
 * as imageThumbnail.
 */
export async function videoFrameCropThumbnail(
  video: HTMLVideoElement,
  seconds: number,
  crop: CropState = fullFrameCrop()
): Promise<string | undefined> {
  return captureVideoRegion(video, seconds, crop);
}

/** Reads the duration of audio/video, and grabs a frame of video as the thumbnail. */
export function inspectMedia(file: File): Promise<{ duration?: number; thumbnail?: string }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = file.type.startsWith('video/');
    const element = document.createElement(video ? 'video' : 'audio');
    element.preload = 'metadata';
    element.muted = true;
    const done = (result: { duration?: number; thumbnail?: string }) => {
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = setTimeout(() => done({}), 8000);
    element.onerror = () => {
      clearTimeout(timer);
      done({});
    };
    element.onloadedmetadata = () => {
      const duration = Number.isFinite(element.duration) ? element.duration : undefined;
      if (!video) {
        clearTimeout(timer);
        done({ duration });
        return;
      }
      const v = element as HTMLVideoElement;
      v.onseeked = () => {
        clearTimeout(timer);
        try {
          done({ duration, thumbnail: drawScaled(v, v.videoWidth, v.videoHeight) });
        } catch {
          done({ duration });
        }
      };
      v.currentTime = Math.min(2, (duration ?? 2) / 3);
    };
    element.src = url;
  });
}

export interface MetaState {
  title: string;
  description: string;
  format: Format;
  rating: Rating;
  topics: string[];
  /** Anything the topic list does not carry: free names or topic ids (tp1…). */
  extraTopics: string;
  language: string;
}

export const emptyMeta = (): MetaState => ({
  title: '',
  description: '',
  format: 'video',
  rating: 'all',
  topics: [],
  extraTopics: '',
  language: '',
});

/** The picked topics together with the additional ones, ready to publish. */
export function mergeTopics(meta: MetaState): string[] {
  const merged = [...meta.topics, ...splitList(meta.extraTopics)]
    .map((topic) => topic.trim().slice(0, 64))
    .filter(Boolean);
  return [...new Set(merged)].slice(0, 64);
}

export function MetaFields({ meta, setMeta, hideFormat }: { meta: MetaState; setMeta: (meta: MetaState) => void; hideFormat?: boolean }) {
  return (
    <>
      <label className="field">
        Title
        <input type="text" value={meta.title} onChange={(e) => setMeta({ ...meta, title: e.target.value })} maxLength={300} />
      </label>
      <label className="field">
        Description
        <textarea value={meta.description} onChange={(e) => setMeta({ ...meta, description: e.target.value })} rows={4} maxLength={5000} />
      </label>
      <div className="form-grid">
        {!hideFormat && (
          <label className="field">
            Format
            <select value={meta.format} onChange={(e) => setMeta({ ...meta, format: e.target.value as Format })}>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {FORMAT_LABELS[f]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          Language
          <input type="text" value={meta.language} onChange={(e) => setMeta({ ...meta, language: e.target.value })} placeholder="en" maxLength={16} />
        </label>
      </div>
      <div className="field">
        <span>Age rating</span>
        {/* The rating lives in the topics (exactly one age-rating topic); the legacy
            rating the publish body carries is its closest bucket. */}
        <AgeRatingPicker
          topics={meta.topics}
          onChange={(topics) => setMeta({ ...meta, topics, rating: legacyRatingOfTopics(topics) })}
        />
      </div>
      <div className="field">
        <span>Topics</span>
        <Chips options={TOPICS} selected={meta.topics} onToggle={(t) => setMeta({ ...meta, topics: toggle(meta.topics, t) })} />
      </div>
      <label className="field">
        Additional topics <span className="hint">Names or topic ids (tp1…) the list above does not carry — separated by commas.</span>
        <input
          type="text"
          value={meta.extraTopics}
          onChange={(e) => setMeta({ ...meta, extraTopics: e.target.value })}
          placeholder="tp1…, my-topic"
        />
      </label>
    </>
  );
}

/** The "Content data" fold: optional short key/value pairs kept on the content. */
export function ContentDataFields({ pairs, onChange }: { pairs: Record<string, string>; onChange: (next: Record<string, string>) => void }) {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  return (
    <details className="field">
      <summary style={{ cursor: 'pointer' }}>
        Content data <span className="hint">Optional key/value pairs kept on the content (up to 200)</span>
      </summary>
      <div className="form-stack" style={{ gap: 6, marginTop: 8 }}>
        {Object.entries(pairs).map(([pairKey, pairValue]) => (
          <div key={pairKey} className="card row between" style={{ padding: '6px 10px', margin: 0 }}>
            <span className="small mono">{pairKey}</span>
            <span className="small" style={{ flex: 1 }}>{pairValue}</span>
            <button
              type="button"
              className="small"
              onClick={() => {
                const next = { ...pairs };
                delete next[pairKey];
                onChange(next);
              }}
            >
              Remove
            </button>
          </div>
        ))}
        <div className="row" style={{ gap: 6 }}>
          <input type="text" className="mono" value={key} placeholder="Key" aria-label="Content data key" style={{ flex: 1 }} onChange={(e) => setKey(e.target.value)} />
          <input type="text" value={value} placeholder="Value" aria-label="Content data value" style={{ flex: 2 }} onChange={(e) => setValue(e.target.value)} />
          <button
            type="button"
            className="small"
            disabled={!key.trim() || Object.hasOwn(pairs, key.trim())}
            onClick={() => {
              const name = key.trim().slice(0, 80);
              if (!name) return;
              onChange({ ...pairs, [name]: value.slice(0, 1000) });
              setKey('');
              setValue('');
            }}
          >
            Add
          </button>
        </div>
      </div>
    </details>
  );
}

export function ThumbPicker({
  value,
  onChange,
  preview,
  onSelectFromVideo,
  videoPicker,
}: {
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  /** What to show in the slot before a thumbnail is picked (the link's own preview). */
  preview?: ReactNode;
  /** Adds the VVSH-only "Select thumbnail from video" button that opens videoPicker. */
  onSelectFromVideo?: () => void;
  /** The video-frame modal opened by that button; other forms leave it out. */
  videoPicker?: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState('');
  const [awaitPaste, setAwaitPaste] = useState(false);

  /** A clipboard picture becomes the thumbnail, in the same shape the picker stores. */
  const take = async (blob: Blob) => {
    const thumb = await imageThumbnail(new File([blob], 'clipboard', { type: blob.type }));
    if (thumb) {
      setNote('');
      onChange(thumb);
    } else {
      setNote('That picture could not be read.');
    }
  };

  const paste = async () => {
    setNote('');
    // The click itself is the user gesture, so the clipboard is read right here — a
    // browser that lets us read needs no second paste action from the person.
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((entry) => entry.startsWith('image/'));
        if (type) return void (await take(await item.getType(type)));
      }
      setNote('There is no image on the clipboard — copy a picture first.');
      return;
    } catch {
      // Reads are denied or the API is missing: try a copied data: URL…
    }
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (/^data:image\//i.test(text)) return void (await take(await (await fetch(text)).blob()));
    } catch {
      // …and only then fall back to the Ctrl+V prompt below.
    }
    setNote('Clipboard access was denied — allow it in the browser, or press Ctrl+V here to paste the picture.');
    setAwaitPaste(true);
  };

  // The last resort when the browser refuses clipboard reads: the user pastes by hand
  // and the paste event carries the picture (one attempt).
  useEffect(() => {
    if (!awaitPaste) return;
    const onPaste = (event: ClipboardEvent) => {
      const file = [...(event.clipboardData?.files ?? [])].find((entry) => entry.type.startsWith('image/'));
      setAwaitPaste(false);
      if (file) void take(file);
      else setNote('The pasted content has no picture.');
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaitPaste]);

  return (
    <div className="field">
      <span>Thumbnail</span>
      <div className="preview-thumb" onClick={() => input.current?.click()} style={{ cursor: 'pointer' }}>
        {value ? <img src={value} alt="" /> : (preview ?? <ImagePlus size={32} className="faint" />)}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*"
        hidden
        onChange={async (e) => {
          const picked = e.target.files?.[0];
          if (picked) onChange(await imageThumbnail(picked));
          e.target.value = '';
        }}
      />
      <div className="row" style={{ gap: 6, alignSelf: 'flex-start', marginTop: 12, flexWrap: 'wrap' }}>
        <button type="button" className="small" onClick={() => void paste()}>
          Paste image from clipboard
        </button>
        {onSelectFromVideo && (
          <button type="button" className="small" onClick={onSelectFromVideo}>
            Select thumbnail from video
          </button>
        )}
        {value && (
          <button type="button" className="small" onClick={() => onChange(undefined)}>
            Remove
          </button>
        )}
      </div>
      {note && <span className="hint">{note}</span>}
      {videoPicker}
    </div>
  );
}

export function NodePicker({
  nodes,
  selected,
  setSelected,
  describe,
}: {
  nodes: NodeEntry[];
  selected: string[];
  setSelected: (ids: string[]) => void;
  describe: (node: NodeEntry) => string;
}) {
  if (!nodes.length) return <p className="small muted">None enabled. <Link className="link" to={viewPath('nodes')}>Add nodes</Link></p>;
  return (
    <div className="check-list">
      {nodes.map((node) => (
        <label key={node.id} className="check-item">
          <input type="checkbox" checked={selected.includes(node.id)} onChange={() => setSelected(toggle(selected, node.id))} />
          <div>
            <div style={{ fontWeight: 600 }}>{node.name}</div>
            <div className="tiny faint">{describe(node)}</div>
          </div>
        </label>
      ))}
    </div>
  );
}

export function describeProvider(node: NodeEntry): string {
  const info = node.info as ProviderInfo | undefined;
  if (!info) return node.url;
  const upload = info.pricing.upload;
  if (upload.mode === 'closed') return 'Does not accept uploads';
  return `${upload.mode === 'paid' ? `${upload.perMiB} credits/MiB` : 'Free uploads'} · up to ${formatBytes(upload.maxBytes)} · balance ${node.balance ?? '?'}`;
}

export function describeAlgorithm(node: NodeEntry): string {
  const info = node.info as AlgorithmInfo | undefined;
  if (!info) return node.url;
  return `${info.pricing.submission ? `${info.pricing.submission} credits per submission` : 'Free submissions'} · reviewed by the operator`;
}

/** Signing as the creator: the name is all the form asks for — the key is the identity. */
export function SignCard({ sign, setSign }: { sign: boolean; setSign: (sign: boolean) => void }) {
  const { state } = useApp();
  const profile = state?.settings.profile ?? { name: '', kind: 'unknown' as CreatorKind };
  return (
    <div className="card form-stack" style={{ padding: 16 }}>
      <Switch checked={sign} onChange={setSign} label="Sign as the creator" />
      {sign ? (
        <>
          <p className="tiny faint">Your public key proves you made it, so people can subscribe to you.</p>
          {/* Read-only: the name comes from the creator profile, not from here. */}
          <div className="small">
            {profile.name || <span className="faint">No creator name set</span>}
            <div className="hint">Change it in Settings → Creator profile.</div>
          </div>
        </>
      ) : (
        <p className="tiny faint">Published without a creator identity.</p>
      )}
    </div>
  );
}