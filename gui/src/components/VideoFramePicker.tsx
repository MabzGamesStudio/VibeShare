// A modal for choosing a VVSH publish thumbnail from the video itself: scrub, step
// one frame at the measured rate (30 fps when unknown), and use the frame on screen.
import { useEffect, useRef, useState } from 'react';
import { Modal } from './ui';
import { videoFrameThumbnail } from './PublishFields';
import { clampFrameTime, clipSeconds, frameStepSeconds, midpointSeconds, stepFrame, thumbnailFps } from './videoFrames';

export function VideoFramePicker({
  source,
  fps,
  onUse,
  onClose,
}: {
  source: Blob;
  /** The frame rate measured from the video; 30 fps is used when it is missing. */
  fps?: number;
  onUse: (thumbnail: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const alive = useRef(true);
  const [url, setUrl] = useState('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [error, setError] = useState('');
  const [capturing, setCapturing] = useState(false);
  const rate = thumbnailFps(fps);
  const measuredFps = typeof fps === 'number' && Number.isFinite(fps) && fps > 0;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The preview's object URL is created and revoked by this effect, so StrictMode's
  // setup/cleanup cycle and a source change both leave exactly one live URL.
  useEffect(() => {
    setStatus('loading');
    setDuration(0);
    setTime(0);
    setError('');
    setCapturing(false);
    const next = URL.createObjectURL(source);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [source]);

  const goTo = (seconds: number) => {
    if (status !== 'ready' || capturing) return;
    const next = clampFrameTime(seconds, duration);
    setTime(next);
    setError('');
    const video = videoRef.current;
    if (!video) return;
    try {
      video.currentTime = next;
    } catch {
      setError('This video could not seek to that frame. Try another one.');
    }
  };

  const onMetadata = () => {
    const video = videoRef.current;
    if (!video) return;
    const total = clipSeconds(video.duration);
    if (!(total > 0)) {
      setStatus('failed');
      setError('This video does not report a length that can be scrubbed.');
      return;
    }
    setDuration(total);
    setStatus('ready');
    setError('');
    const start = midpointSeconds(total);
    setTime(start);
    try {
      video.currentTime = start;
    } catch {
      setError('This video could not seek to its midpoint. Try scrubbing to a frame.');
    }
  };

  const useFrame = async () => {
    const video = videoRef.current;
    if (!video || status !== 'ready' || capturing) return;
    setCapturing(true);
    setError('');
    try {
      const thumbnail = await videoFrameThumbnail(video, clampFrameTime(time, duration));
      if (!alive.current) return;
      if (!thumbnail) {
        setError('That frame could not be captured. Try a nearby frame, or close and choose an image instead.');
        return;
      }
      onUse(thumbnail);
    } catch {
      if (alive.current) setError('That frame could not be captured. Try a nearby frame, or close and choose an image instead.');
    } finally {
      if (alive.current) setCapturing(false);
    }
  };

  const controlsDisabled = status !== 'ready' || capturing;

  // Closing (button, Escape or backdrop) cancels an in-flight capture at once, even
  // before React has unmounted the dialog and run the cleanup above.
  const close = () => {
    alive.current = false;
    onClose();
  };

  return (
    <Modal
      title="Select thumbnail from video"
      onClose={close}
      actions={
        <div className="row" style={{ width: '100%', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="small"
              title={`Step one frame left at ${rate} fps`}
              disabled={controlsDisabled || time <= 0}
              onClick={() => goTo(stepFrame(time, -1, duration, fps))}
            >
              ◀ Previous frame
            </button>
            <button
              type="button"
              className="small"
              title={`Step one frame right at ${rate} fps`}
              disabled={controlsDisabled || time >= duration}
              onClick={() => goTo(stepFrame(time, 1, duration, fps))}
            >
              Next frame ▶
            </button>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" onClick={close}>
              Close
            </button>
            <button type="button" className="primary" disabled={controlsDisabled} onClick={() => void useFrame()}>
              {capturing ? 'Capturing…' : 'Use this frame'}
            </button>
          </div>
        </div>
      }
    >
      <div className="form-stack">
        <div
          style={{
            display: 'grid',
            placeItems: 'center',
            minHeight: 180,
            background: '#000',
            borderRadius: 'var(--radius-sm)',
            overflow: 'hidden',
          }}
        >
          {url ? (
            <video
              ref={videoRef}
              src={url}
              muted
              playsInline
              preload="auto"
              aria-label="Current video frame"
              style={{ display: 'block', width: '100%', maxHeight: '55vh', objectFit: 'contain', background: '#000' }}
              onLoadedMetadata={onMetadata}
              onError={() => {
                setStatus('failed');
                setError('This video could not be loaded here. Close and try another file, or choose an image instead.');
              }}
            />
          ) : (
            <span className="hint">Loading the video…</span>
          )}
        </div>
        <label className="field">
          Scrub to a frame
          <input
            type="range"
            min={0}
            max={duration > 0 ? duration : 0}
            step={frameStepSeconds(fps)}
            value={duration > 0 ? clampFrameTime(time, duration) : 0}
            disabled={controlsDisabled}
            aria-label="Scrub video frames"
            aria-valuetext={`${time.toFixed(2)} seconds`}
            onChange={(event) => goTo(Number(event.target.value))}
          />
          <span className="hint">The preview above is the frame that will be used. The arrow buttons step one frame at a time.</span>
        </label>
        <div className="row between">
          <span className="small mono">
            {time.toFixed(2)}s / {duration.toFixed(2)}s
          </span>
          <span className="hint">{measuredFps ? `${rate} fps` : '30 fps (default)'}</span>
        </div>
        {status === 'loading' && <span className="hint">Reading the video…</span>}
        {error && (
          <div className="banner danger small" role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
