// Dynamic QR transfer: a payload is cut into self-describing frames that cycle on a
// canvas for another device's camera to collect. Any UTF-8 payload works; the profile
// transfer uses it for a ProfileExportEnvelope. The sender and receiver live here and
// share the protocol in profileQr.ts.
import { Camera, CameraOff, Pause, Play, QrCode, RefreshCw, RotateCcw, SwitchCamera } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { encode } from 'uqr';
import {
  QR_DEFAULT_SIDE,
  QR_MAX_CHUNKS,
  QR_MAX_SIDE,
  QR_MIN_SIDE,
  clampQrSide,
  collectQrFrame,
  decodeQrPayload,
  newQrTransferId,
  parseQrFrame,
  planQrTransfer,
  qrCollectorProgress,
  type QrCollector,
  type QrFramePlan,
} from '../profileQr';
import { Spinner } from './ui';

/** Slot grid without the quiet zone, drawn square inside the chosen width × height. */
function drawQrFrame(canvas: HTMLCanvasElement, text: string, width: number, height: number): void {
  const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const pixelWidth = Math.max(1, Math.round(width * dpr));
  const pixelHeight = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot draw the QR canvas');
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, pixelWidth, pixelHeight);
  // ECC M, with the standard 4-module quiet zone included in qr.size.
  const qr = encode(text, { ecc: 'M', border: 4 });
  const side = Math.min(pixelWidth, pixelHeight);
  const left = Math.round((pixelWidth - side) / 2);
  const top = Math.round((pixelHeight - side) / 2);
  const scale = side / qr.size;
  context.fillStyle = '#000000';
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.data[y][x]) continue;
      const x0 = left + Math.floor(x * scale);
      const y0 = top + Math.floor(y * scale);
      const x1 = left + Math.ceil((x + 1) * scale);
      const y1 = top + Math.ceil((y + 1) * scale);
      // Slight overlap between modules avoids hairline seams at fractional sizes.
      context.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
    }
  }
}

export interface QrSenderProps {
  payload: string;
  title?: string;
}

/**
 * Shows a payload as cycling QR frames. Chunk count 0 is automatic; a manual count too
 * small for the chosen QR size is raised to the minimum and explained. Width and height
 * set the canvas box; the QR itself is square inside it, using the smaller side.
 */
export function QrSender({ payload, title }: QrSenderProps) {
  const [chunksInput, setChunksInput] = useState(0);
  const [width, setWidth] = useState(QR_DEFAULT_SIDE);
  const [height, setHeight] = useState(QR_DEFAULT_SIDE);
  const [intervalMs, setIntervalMs] = useState(450);
  const [playing, setPlaying] = useState(true);
  const [frameIndex, setFrameIndex] = useState(0);
  const [drawError, setDrawError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const transferId = useMemo(() => newQrTransferId(), [payload]);
  const plan: QrFramePlan = useMemo(
    () => planQrTransfer(payload, { id: transferId, requestedChunks: chunksInput, width, height }),
    [payload, transferId, chunksInput, width, height]
  );
  const frameCount = plan.frames.length;
  const currentIndex = frameCount > 0 ? Math.min(frameIndex, frameCount - 1) : 0;
  const currentFrame = plan.frames[currentIndex];

  useEffect(() => {
    setFrameIndex(0);
  }, [plan]);

  useEffect(() => {
    if (!playing || frameCount <= 1) return;
    const timer = window.setInterval(() => setFrameIndex((index) => (index + 1) % frameCount), intervalMs);
    return () => window.clearInterval(timer);
  }, [playing, frameCount, intervalMs]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !currentFrame) return;
    try {
      drawQrFrame(canvas, currentFrame, width, height);
      setDrawError(null);
    } catch (error) {
      setDrawError(error instanceof Error ? error.message : 'The QR frame could not be drawn.');
    }
  }, [currentFrame, width, height]);

  const changeChunks = (raw: string) => {
    const parsed = raw === '' ? 0 : Math.floor(Number(raw));
    setChunksInput(Number.isFinite(parsed) ? Math.max(0, Math.min(QR_MAX_CHUNKS, parsed)) : 0);
  };

  const restart = () => setFrameIndex(0);

  return (
    <div className="qr-transfer qr-sender">
      {title ? <h3>{title}</h3> : null}
      <div className="qr-layout">
        <div className="qr-canvas-box" style={{ width: `${width}px`, height: `${height}px` }}>
          {frameCount > 0 ? (
            <canvas
              ref={canvasRef}
              className="qr-canvas"
              style={{ width: `${width}px`, height: `${height}px` }}
              role="img"
              aria-label={`QR frame ${currentIndex + 1} of ${frameCount} for transfer ${transferId}`}
            />
          ) : (
            <div className="qr-canvas qr-canvas-empty">
              <QrCode size={42} />
              <span>No frame fits this QR size</span>
            </div>
          )}
        </div>
        <div className="qr-controls form-stack">
          <div className="qr-frame-status">
            <strong>
              Frame {frameCount > 0 ? currentIndex + 1 : 0} / {frameCount}
            </strong>
            <span className="small faint">
              Transfer {transferId.slice(0, 8)}… · {plan.payloadBytes.toLocaleString()} bytes · up to {plan.capacity.toLocaleString()} bytes per
              frame
            </span>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="small"
              disabled={frameCount <= 1}
              onClick={() => setPlaying((value) => !value)}
              title={playing ? 'Pause the frame sequence' : 'Play the frame sequence'}
            >
              {playing ? <Pause size={14} /> : <Play size={14} />} {playing ? 'Pause' : 'Play'}
            </button>
            <button type="button" className="small" onClick={restart} title="Start again from frame 1">
              <RotateCcw size={14} /> Restart
            </button>
            <span className="hint">{frameCount > 1 ? (playing ? 'Frames cycle automatically' : 'Paused on one frame') : 'One frame'}</span>
          </div>
          {plan.chunks === 0 ? (
            <div className="banner danger small">
              This payload is too large for a QR this size even at {QR_MAX_CHUNKS} frames. Make the QR larger (more bytes fit per frame) or
              export fewer data groups.
            </div>
          ) : plan.tooFew ? (
            <div className="banner warn small">
              {plan.requestedChunks} chunks is too few for this QR size: the payload needs at least <strong>{plan.minimumChunks}</strong>.
              Showing {plan.chunks} frames instead.
            </div>
          ) : null}
          {drawError ? <div className="banner danger small">{drawError}</div> : null}

          <label className="field">
            Chunk count
            <input type="number" min={0} max={QR_MAX_CHUNKS} step={1} value={chunksInput} onChange={(e) => changeChunks(e.target.value)} />
            <span className="hint">
              0 = automatic (the fewest frames that fit).{' '}
              {plan.minimumChunks !== Number.POSITIVE_INFINITY
                ? `At this QR size the payload needs at least ${plan.minimumChunks}.`
                : 'No number of frames fits this size.'}{' '}
              The reader may be set to this count or left on automatic.
            </span>
          </label>

          <div className="form-grid qr-size-grid">
            <label className="field">
              QR width <span className="hint">{width}px</span>
              <input
                type="range"
                min={QR_MIN_SIDE}
                max={QR_MAX_SIDE}
                step={10}
                value={width}
                onChange={(e) => setWidth(clampQrSide(Number(e.target.value)))}
              />
            </label>
            <label className="field">
              QR height <span className="hint">{height}px</span>
              <input
                type="range"
                min={QR_MIN_SIDE}
                max={QR_MAX_SIDE}
                step={10}
                value={height}
                onChange={(e) => setHeight(clampQrSide(Number(e.target.value)))}
              />
            </label>
          </div>
          <span className="hint">
            The code is square inside the {width}×{height} box using the smaller side, with a 4-module quiet zone. A larger code keeps more
            pixels per module and carries more bytes per frame; a smaller one needs more frames.
          </span>

          <label className="field">
            Frame interval <span className="hint">{intervalMs} ms</span>
            <input
              type="range"
              min={150}
              max={5000}
              step={50}
              value={intervalMs}
              onChange={(e) => setIntervalMs(Number(e.target.value))}
            />
          </label>
          <span className="hint">Each frame stays on screen for this long. Slower is easier for the scanner to catch.</span>
          <span className="hint">
            Keep this screen visible and still while the other device scans it. The frames are plaintext — do not show them to anyone you
            would not give the profile to.
          </span>
        </div>
      </div>
    </div>
  );
}

function cameraMessage(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Camera permission was denied. Allow camera access for this page in your browser settings, then try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No camera was found on this device.';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'The camera is already in use by another application, or could not be started.';
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') return 'This camera does not support the requested video settings.';
  if (name === 'AbortError') return 'The camera could not be started. Try again.';
  const detail = error instanceof Error ? error.message : '';
  return `The camera could not be started${detail ? `: ${detail}` : '.'}`;
}

const SCAN_MAX_SIDE = 800;
const SCAN_INTERVAL_MS = 90;

export interface QrReceiverProps {
  /** Called with the reconstructed payload when a transfer completes, or null otherwise. */
  onDecoded?: (payload: string | null) => void;
  title?: string;
  /** Show the raw decoded text inside the reader (default true). */
  hideRaw?: boolean;
}

/**
 * Reads cycling QR frames from the camera. Frames are kept per transfer id, so two
 * senders in view do not mix; out-of-order and duplicate frames are handled; the raw
 * decoded payload is shown and passed to onDecoded when the transfer is complete.
 */
export function QrReceiver({ onDecoded, title, hideRaw = false }: QrReceiverProps) {
  const [chunkInput, setChunkInput] = useState(0);
  const expectedRef = useRef(0);
  expectedRef.current = chunkInput;
  const [collectors, setCollectors] = useState<ReadonlyMap<string, QrCollector>>(() => new Map());
  const collectorsRef = useRef<ReadonlyMap<string, QrCollector>>(collectors);
  collectorsRef.current = collectors;
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  const [notice, setNotice] = useState<string | null>(null);

  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const [status, setStatus] = useState<'idle' | 'starting' | 'on'>('idle');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scanCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const requestRef = useRef(0);
  const aliveRef = useRef(true);
  const lastScanRef = useRef(0);
  const cameraSupported = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';

  const clearFrames = useCallback(() => {
    collectorsRef.current = new Map();
    setCollectors(new Map());
    activeIdRef.current = null;
    setActiveId(null);
    setNotice(null);
  }, []);

  const changeExpected = (raw: string) => {
    const parsed = raw === '' ? 0 : Math.floor(Number(raw));
    const next = Number.isFinite(parsed) ? Math.max(0, Math.min(QR_MAX_CHUNKS, parsed)) : 0;
    if (next === chunkInput) return;
    expectedRef.current = next;
    setChunkInput(next);
    clearFrames();
  };

  const processText = useCallback((text: string) => {
    const frame = parseQrFrame(text);
    if (!frame) return;
    if (expectedRef.current > 0 && frame.n !== expectedRef.current) {
      setNotice(`This QR frame has ${frame.n} chunks, but this reader is set to ${expectedRef.current}; the frame was ignored.`);
      return;
    }
    const current = collectorsRef.current;
    const result = collectQrFrame(current.get(frame.id), frame);
    if (result.issue) {
      setNotice(result.issue);
      return;
    }
    if (!result.changed) return;
    const next = new Map(current);
    next.set(frame.id, result.collector);
    collectorsRef.current = next;
    setCollectors(next);
    setNotice(null);
    if (!activeIdRef.current) {
      activeIdRef.current = frame.id;
      setActiveId(frame.id);
    }
  }, []);

  const stopCamera = useCallback(() => {
    requestRef.current += 1;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    const video = videoRef.current;
    if (video) video.srcObject = null;
    setStatus('idle');
    setCameraError(null);
  }, []);

  const openCamera = useCallback(
    async (desired: 'environment' | 'user') => {
      const request = ++requestRef.current;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setCameraError(null);
      if (!cameraSupported) {
        setStatus('idle');
        setCameraError('Camera scanning is not available in this browser or page. It needs a secure page (HTTPS or localhost) and a browser with camera access.');
        return;
      }
      setStatus('starting');
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: desired }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch (error) {
        if (aliveRef.current && request === requestRef.current) {
          setStatus('idle');
          setCameraError(cameraMessage(error));
        }
        return;
      }
      if (!aliveRef.current || request !== requestRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const video = videoRef.current;
      if (!video) {
        stream.getTracks().forEach((track) => track.stop());
        if (aliveRef.current && request === requestRef.current) {
          setStatus('idle');
          setCameraError('The camera preview could not be shown on this page.');
        }
        return;
      }
      streamRef.current = stream;
      setFacing(desired);
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        // Some browsers refuse an unprompted play; the stream is still attached and the
        // first user interaction can start it. Scanning simply continues once it plays.
      }
      if (!aliveRef.current || request !== requestRef.current) return;
      setStatus('on');
      lastScanRef.current = 0;
      const tick = (now: number) => {
        if (!aliveRef.current || request !== requestRef.current) return;
        if (now - lastScanRef.current >= SCAN_INTERVAL_MS) {
          lastScanRef.current = now;
          const preview = videoRef.current;
          const canvas = scanCanvasRef.current;
          if (preview && canvas && preview.readyState >= 2 && preview.videoWidth > 0 && preview.videoHeight > 0) {
            try {
              const scale = Math.min(1, SCAN_MAX_SIDE / Math.max(preview.videoWidth, preview.videoHeight));
              const width = Math.max(1, Math.round(preview.videoWidth * scale));
              const height = Math.max(1, Math.round(preview.videoHeight * scale));
              if (canvas.width !== width) canvas.width = width;
              if (canvas.height !== height) canvas.height = height;
              const context = canvas.getContext('2d', { willReadFrequently: true });
              if (context) {
                context.drawImage(preview, 0, 0, width, height);
                const image = context.getImageData(0, 0, width, height);
                const found = jsQR(image.data, width, height, { inversionAttempts: 'attemptBoth' });
                if (found?.data) processText(found.data);
              }
            } catch {
              // A frame that could not be read is simply tried again on the next tick.
            }
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    },
    [cameraSupported, processText]
  );

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      requestRef.current += 1;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      const video = videoRef.current;
      if (video) video.srcObject = null;
    };
  }, []);

  const active = activeId ? collectors.get(activeId) : undefined;
  const progress = active ? qrCollectorProgress(active) : null;
  const complete = Boolean(progress?.complete);
  const decoded = useMemo(() => {
    if (!active || !complete) return null;
    try {
      return decodeQrPayload(active);
    } catch {
      return null;
    }
  }, [active, complete]);
  const decodeFailed = Boolean(active && complete && decoded === null);

  useEffect(() => {
    onDecoded?.(decoded);
  }, [decoded, onDecoded]);

  const selectTransfer = (id: string) => {
    activeIdRef.current = id;
    setActiveId(id);
  };

  return (
    <div className="qr-transfer qr-reader">
      {title ? <h3>{title}</h3> : null}
      {!cameraSupported && (
        <div className="banner warn small">
          <CameraOff size={16} />
          <div>Camera scanning is not supported in this browser or page. Open VibeShare over HTTPS (or localhost) in a browser that can use the camera.</div>
        </div>
      )}
      {cameraError ? (
        <div className="banner danger small">
          <CameraOff size={16} />
          <div>{cameraError}</div>
        </div>
      ) : null}
      <div className="qr-camera-frame">
        <video
          ref={videoRef}
          className={`qr-camera-video${status === 'on' ? ' on' : ''}${facing === 'user' ? ' mirrored' : ''}`}
          playsInline
          muted
          autoPlay
          aria-label="Camera preview for scanning QR frames"
        />
        {status !== 'on' && (
          <div className="qr-camera-placeholder">
            {status === 'starting' ? <Spinner /> : <CameraOff size={30} />}
            <span>{status === 'starting' ? 'Starting camera…' : 'Camera is off'}</span>
          </div>
        )}
        <canvas ref={scanCanvasRef} className="qr-scan-canvas" aria-hidden="true" />
      </div>
      <div className="row qr-camera-actions" style={{ gap: 6, flexWrap: 'wrap' }}>
        {status === 'idle' && (
          <button type="button" className="primary" disabled={!cameraSupported} onClick={() => void openCamera(facing)}>
            <Camera size={16} /> Start camera
          </button>
        )}
        {status === 'starting' && (
          <button type="button" onClick={stopCamera}>
            Stop
          </button>
        )}
        {status === 'on' && (
          <>
            <button type="button" onClick={() => void openCamera(facing === 'environment' ? 'user' : 'environment')}>
              <SwitchCamera size={16} /> Flip camera
            </button>
            <button type="button" onClick={stopCamera}>
              <CameraOff size={16} /> Stop camera
            </button>
          </>
        )}
        {collectors.size > 0 && (
          <button type="button" className="small" onClick={clearFrames} title="Forget every frame collected so far">
            <RotateCcw size={14} /> Clear frames
          </button>
        )}
      </div>
      <label className="field">
        Expected chunk count
        <input type="number" min={0} max={QR_MAX_CHUNKS} step={1} value={chunkInput} onChange={(e) => changeExpected(e.target.value)} />
        <span className="hint">
          0 = automatic, using the count carried by each frame. Set a manual count only if the sender uses one: frames with a different count
          are ignored. Changing this starts a new collection.
        </span>
      </label>
      {notice ? (
        <div className="banner warn small">
          <RefreshCw size={15} /> {notice}
        </div>
      ) : null}
      {collectors.size > 0 && (
        <div className="qr-transfers">
          <span className="hint">Transfers seen:</span>
          {[...collectors.values()].map((collector) => {
            const p = qrCollectorProgress(collector);
            return (
              <button
                key={collector.id}
                type="button"
                className={`qr-transfer-chip${collector.id === activeId ? ' on' : ''}`}
                onClick={() => selectTransfer(collector.id)}
                title={`Transfer ${collector.id}`}
              >
                {collector.id.slice(0, 6)}… · {p.received}/{p.total}
                {p.complete ? ' ✓' : ''}
              </button>
            );
          })}
        </div>
      )}
      {active && progress ? (
        <div className="qr-progress-block">
          <div className="row between">
            <span className="small">
              Transfer {active.id.slice(0, 8)}… · {progress.received} / {progress.total} frames
            </span>
            <span className="small faint">{progress.complete ? 'All frames received' : `${progress.missing.length} missing`}</span>
          </div>
          <div className="qr-progress" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.received}>
            <div style={{ width: `${progress.total > 0 ? (progress.received / progress.total) * 100 : 0}%` }} />
          </div>
          {!progress.complete && (
            <span className="hint">
              Still looking for {progress.missing.length} frame{progress.missing.length === 1 ? '' : 's'} — keep the sender's QR codes in view.
            </span>
          )}
        </div>
      ) : (
        <p className="small muted">
          Start the camera and hold the sender's QR frames in view. Progress and the decoded data appear here.
        </p>
      )}
      {decodeFailed && (
        <div className="banner danger small">
          <RefreshCw size={15} /> All frames arrived, but their bytes are not valid UTF-8 text.
        </div>
      )}
      {decoded !== null && !hideRaw && (
        <div className="qr-raw">
          <h4>Decoded data (raw)</h4>
          <pre>{decoded}</pre>
        </div>
      )}
    </div>
  );
}
