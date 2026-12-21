// A modal for choosing a VVSH publish thumbnail from the video itself: scrub/step to
// a frame, zoom and drag a 16:9 crop box, then capture that cutout from the video's
// full-resolution frame. All published thumbnails use the same 16:9 proportion.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Modal } from './ui';
import { videoFrameCropThumbnail } from './PublishFields';
import { clampFrameTime, clipSeconds, frameStepSeconds, midpointSeconds, stepFrame, thumbnailFps } from './videoFrames';
import {
  canPanCrop,
  clampCropState,
  cropPixels,
  fullFrameCrop,
  isDefaultCrop,
  maxCropZoom,
  moveCropState,
  normalizedCropRect,
  zoomCropState,
  type CropState,
} from './videoCrop';

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  crop: CropState;
}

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
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const frameSizeRef = useRef({ width: 0, height: 0 });
  const alive = useRef(true);
  const [url, setUrl] = useState('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [frameWidth, setFrameWidth] = useState(0);
  const [frameHeight, setFrameHeight] = useState(0);
  const [crop, setCrop] = useState<CropState>(() => fullFrameCrop());
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const [capturing, setCapturing] = useState(false);
  const rate = thumbnailFps(fps);
  const measuredFps = typeof fps === 'number' && Number.isFinite(fps) && fps > 0;

  const frameReady = frameWidth > 0 && frameHeight > 0;
  const maxZoom = frameReady ? maxCropZoom(frameWidth, frameHeight) : 1;
  // The state is normally already clamped; clamping here also keeps the overlay valid
  // if the frame dimensions change underneath it.
  const selectedCrop = frameReady ? clampCropState(crop, frameWidth, frameHeight) : fullFrameCrop();
  const cropBox = (frameReady && normalizedCropRect(selectedCrop, frameWidth, frameHeight)) || {
    x: 0,
    y: 0,
    width: 1,
    height: 1,
  };
  const cropRect = frameReady ? cropPixels(selectedCrop, frameWidth, frameHeight) : undefined;
  const controlsDisabled = status !== 'ready' || capturing || !frameReady;
  // A base crop may already be smaller than the frame (portrait gets a band, ultrawide
  // a narrower rectangle), so panning is available whenever some slack remains.
  const canPan = frameReady && canPanCrop(selectedCrop, frameWidth, frameHeight);
  const atDefaultCrop = isDefaultCrop(selectedCrop);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The preview's object URL is created and revoked by this effect, so StrictMode's
  // setup/cleanup cycle and a source change both leave exactly one live URL.
  useEffect(() => {
    dragRef.current = null;
    frameSizeRef.current = { width: 0, height: 0 };
    setDragging(false);
    setStatus('loading');
    setDuration(0);
    setTime(0);
    setFrameWidth(0);
    setFrameHeight(0);
    setCrop(fullFrameCrop());
    setError('');
    setCapturing(false);
    const next = URL.createObjectURL(source);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [source]);

  const goTo = (seconds: number) => {
    if (controlsDisabled) return;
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
    setDuration(total);
    if (!(total > 0)) {
      setStatus('failed');
      setError('This video does not report a length that can be scrubbed.');
      return;
    }
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (width > 0 && height > 0) {
      frameSizeRef.current = { width, height };
      setFrameWidth(width);
      setFrameHeight(height);
      setCrop(fullFrameCrop());
      setStatus('ready');
      setError('');
    } else {
      // Some browsers only report the frame size when the first frame arrives
      // (loadeddata / resize); stay in the loading state until then.
      setStatus('loading');
    }
    const start = midpointSeconds(total);
    setTime(start);
    try {
      video.currentTime = start;
    } catch {
      setError('This video could not seek to its midpoint. Try scrubbing to a frame.');
    }
  };

  const onFrameData = () => {
    const video = videoRef.current;
    if (!video || !(clipSeconds(video.duration) > 0)) return;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!(width > 0) || !(height > 0)) {
      if (!(frameSizeRef.current.width > 0)) {
        setStatus('failed');
        setError('This video did not report a frame size, so a thumbnail crop cannot be chosen.');
      }
      return;
    }
    const hadSize = frameSizeRef.current.width > 0 && frameSizeRef.current.height > 0;
    frameSizeRef.current = { width, height };
    setFrameWidth(width);
    setFrameHeight(height);
    if (!hadSize) setCrop(fullFrameCrop());
    setStatus('ready');
    setError('');
  };

  const onCropPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (controlsDisabled || event.button !== 0 || !canPan) return;
    if (!stageRef.current) return;
    event.preventDefault();
    // Keep keyboard movement available after grabbing the box without scrolling the
    // page (a div cannot open the software keyboard, so this is safe on phones).
    event.currentTarget.focus({ preventScroll: true });
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      crop: selectedCrop,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is an enhancement; dragging still works while inside the box.
    }
    setDragging(true);
  };

  const onCropPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !stage) return;
    const bounds = stage.getBoundingClientRect();
    if (!(bounds.width > 0) || !(bounds.height > 0)) return;
    const dx = (event.clientX - drag.startX) / bounds.width;
    const dy = (event.clientY - drag.startY) / bounds.height;
    setCrop(moveCropState(drag.crop, dx, dy, frameWidth, frameHeight));
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The browser may already have released the capture (pointercancel, unmount).
    }
  };

  const onCropKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (controlsDisabled || !canPan) return;
    const step = event.shiftKey ? 0.05 : 0.01;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowDown') dy = step;
    else return;
    event.preventDefault();
    setCrop((current) => moveCropState(current, dx, dy, frameWidth, frameHeight));
  };

  const zoomTo = (next: number) => {
    if (controlsDisabled) return;
    setCrop((current) => zoomCropState(current, next, frameWidth, frameHeight));
  };

  const zoomBy = (factor: number) => {
    if (controlsDisabled) return;
    setCrop((current) => {
      const safe = clampCropState(current, frameWidth, frameHeight);
      return zoomCropState(safe, safe.zoom * factor, frameWidth, frameHeight);
    });
  };

  const resetCrop = () => {
    if (controlsDisabled) return;
    setCrop(fullFrameCrop());
  };

  const useFrame = async () => {
    const video = videoRef.current;
    if (!video || controlsDisabled) return;
    setCapturing(true);
    setError('');
    try {
      const thumbnail = await videoFrameCropThumbnail(video, clampFrameTime(time, duration), selectedCrop);
      if (!alive.current) return;
      if (!thumbnail) {
        setError('That frame could not be captured. Try a nearby frame or a different crop, or close and choose an image instead.');
        return;
      }
      onUse(thumbnail);
    } catch {
      if (alive.current) {
        setError('That frame could not be captured. Try a nearby frame or a different crop, or close and choose an image instead.');
      }
    } finally {
      if (alive.current) setCapturing(false);
    }
  };

  // Closing (button, Escape or backdrop) cancels an in-flight capture at once, even
  // before React has unmounted the dialog and run the cleanup above.
  const close = () => {
    alive.current = false;
    onClose();
  };

  const stageAspect = frameReady ? `${frameWidth} / ${frameHeight}` : '16 / 9';
  const stageWidth = frameReady ? `min(100%, ${((55 * frameWidth) / frameHeight).toFixed(3)}vh)` : '100%';
  const cropLeft = cropBox.x * 100;
  const cropTop = cropBox.y * 100;
  const cropRight = (cropBox.x + cropBox.width) * 100;
  const cropBottom = (cropBox.y + cropBox.height) * 100;
  const darken = 'rgba(0, 0, 0, 0.58)';
  const cropCursor = canPan ? (dragging ? 'grabbing' : 'grab') : 'default';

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
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            minHeight: 180,
            background: '#000',
            borderRadius: 'var(--radius-sm)',
            overflow: 'hidden',
          }}
        >
          {url ? (
            <div
              ref={stageRef}
              style={{
                position: 'relative',
                width: stageWidth,
                aspectRatio: stageAspect,
                maxHeight: '55vh',
                background: '#000',
                overflow: 'hidden',
              }}
            >
              <video
                ref={videoRef}
                src={url}
                muted
                playsInline
                preload="auto"
                draggable={false}
                aria-label="Current video frame"
                style={{ position: 'absolute', inset: 0, display: 'block', width: '100%', height: '100%', objectFit: 'contain', background: '#000' }}
                onLoadedMetadata={onMetadata}
                onLoadedData={onFrameData}
                onResize={onFrameData}
                onError={() => {
                  setStatus('failed');
                  setError('This video could not be loaded here. Close and try another file, or choose an image instead.');
                }}
              />
              {status === 'ready' && frameReady && (
                <>
                  {/* Four dim panels leave the crop box itself bright: it is the cutout. */}
                  <div aria-hidden style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
                    <div style={{ position: 'absolute', left: 0, right: 0, top: 0, height: `${cropTop}%`, background: darken }} />
                    <div style={{ position: 'absolute', left: 0, right: 0, top: `${cropBottom}%`, bottom: 0, background: darken }} />
                    <div style={{ position: 'absolute', left: 0, top: `${cropTop}%`, width: `${cropLeft}%`, height: `${cropBottom - cropTop}%`, background: darken }} />
                    <div style={{ position: 'absolute', left: `${cropRight}%`, right: 0, top: `${cropTop}%`, height: `${cropBottom - cropTop}%`, background: darken }} />
                  </div>
                  <div
                    role="group"
                    tabIndex={controlsDisabled || !canPan ? -1 : 0}
                    aria-label="Thumbnail 16:9 crop area. Drag it or use the arrow keys to move the crop."
                    title="Drag to move the 16:9 thumbnail crop (arrow keys also move it)"
                    onPointerDown={onCropPointerDown}
                    onPointerMove={onCropPointerMove}
                    onPointerUp={finishDrag}
                    onPointerCancel={finishDrag}
                    onLostPointerCapture={(event) => {
                      if (dragRef.current?.pointerId === event.pointerId) {
                        dragRef.current = null;
                        setDragging(false);
                      }
                    }}
                    onKeyDown={onCropKeyDown}
                    draggable={false}
                    style={{
                      position: 'absolute',
                      left: `${cropLeft}%`,
                      top: `${cropTop}%`,
                      width: `${cropBox.width * 100}%`,
                      height: `${cropBox.height * 100}%`,
                      boxSizing: 'border-box',
                      border: '2px solid rgba(255, 255, 255, 0.95)',
                      boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.55)',
                      cursor: cropCursor,
                      touchAction: 'none',
                      userSelect: 'none',
                      WebkitUserSelect: 'none',
                    }}
                  />
                </>
              )}
            </div>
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
          <span className="hint">
            The bright 16:9 box is the thumbnail cutout and the darkened area is left out. Drag it (or use the arrow keys while it is focused) to
            move it; zoom in to make it smaller. The arrow buttons step one frame at a time.
          </span>
        </label>
        <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="small" style={{ fontWeight: 600 }}>
            Crop zoom
          </span>
          <button
            type="button"
            className="small"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={controlsDisabled || maxZoom <= 1 || selectedCrop.zoom <= 1}
            onClick={() => zoomBy(1 / 1.25)}
          >
            −
          </button>
          <input
            type="range"
            min={1}
            max={maxZoom}
            step={0.1}
            value={selectedCrop.zoom}
            disabled={controlsDisabled || maxZoom <= 1}
            aria-label="Crop zoom"
            aria-valuetext={`${selectedCrop.zoom.toFixed(2)} times zoom`}
            onChange={(event) => zoomTo(Number(event.target.value))}
            style={{ flex: 1, width: 'auto', minWidth: 110 }}
          />
          <button
            type="button"
            className="small"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={controlsDisabled || maxZoom <= 1 || selectedCrop.zoom >= maxZoom}
            onClick={() => zoomBy(1.25)}
          >
            +
          </button>
          <span className="small mono" style={{ minWidth: 38, textAlign: 'right' }}>
            {selectedCrop.zoom.toFixed(1)}×
          </span>
          <button type="button" className="small" disabled={controlsDisabled || atDefaultCrop} onClick={resetCrop}>
            Reset crop
          </button>
        </div>
        <div className="row between" style={{ flexWrap: 'wrap' }}>
          <span className="small mono">
            {time.toFixed(2)}s / {duration.toFixed(2)}s
          </span>
          <span className="hint">
            {measuredFps ? `${rate} fps` : '30 fps (default)'}
            {cropRect ? ` · 16:9 crop ${Math.round(cropRect.width)} × ${Math.round(cropRect.height)} px` : ''}
          </span>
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
