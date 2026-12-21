// Dynamic QR transfer: a payload is split into self-describing frames that are grouped
// into contiguous chunks. Sender and receiver share the protocol in profileQr.ts. The
// sender can either derive the frame count from a square resolution or derive the
// resolution from a chosen frame count; the receiver collects frames in any order and
// renders one progress card per chunk.
import {
  AlertTriangle,
  Camera,
  CameraOff,
  Maximize2,
  Pause,
  Play,
  QrCode,
  RefreshCw,
  RotateCcw,
  SwitchCamera,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { encode } from 'uqr';
import {
  QR_DEFAULT_CHUNKS,
  QR_DEFAULT_SIDE,
  QR_MAX_CHUNKS,
  QR_MAX_FRAMES,
  QR_MAX_SIDE,
  QR_MIN_MODULE_PX,
  QR_MIN_SIDE,
  chunkOf,
  chunkProgress,
  clampQrSide,
  collectQrFrame,
  decodeQrPayload,
  newQrTransferId,
  parseQrFrame,
  planQrTransfer,
  qrCollectorProgress,
  qrModulesForVersion,
  selectedChunkFrames,
  type QrCollector,
  type QrDeriveMode,
  type QrFramePlan,
} from '../profileQr';
import { Modal, Spinner } from './ui';

/** Draw one square QR frame at the chosen resolution, DPR-aware for crisp modules. */
function drawQrFrame(canvas: HTMLCanvasElement, text: string, resolution: number): void {
  const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const pixelSize = Math.max(1, Math.round(resolution * dpr));
  if (canvas.width !== pixelSize) canvas.width = pixelSize;
  if (canvas.height !== pixelSize) canvas.height = pixelSize;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot draw the QR canvas');
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, pixelSize, pixelSize);
  // ECC M with the standard 4-module quiet zone included in qr.size. The planner's
  // capacity and resolution guarantees every module is >= 3 CSS px including the quiet zone.
  const qr = encode(text, { ecc: 'M', border: 4 });
  const scale = pixelSize / qr.size;
  context.fillStyle = '#000000';
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.data[y][x]) continue;
      const x0 = Math.floor(x * scale);
      const y0 = Math.floor(y * scale);
      const x1 = Math.ceil((x + 1) * scale);
      const y1 = Math.ceil((y + 1) * scale);
      // Slight overlap avoids hairline seams at fractional module sizes.
      context.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
    }
  }
}

interface SenderChunkListProps {
  plan: QrFramePlan;
  selected: readonly boolean[];
  onToggle: (chunkIndex: number) => void;
  onAll: () => void;
  onNone: () => void;
}

/** Checkbox list of chunks; the same component/state is used in the main view and fullscreen. */
function SenderChunkList({ plan, selected, onToggle, onAll, onNone }: SenderChunkListProps) {
  const selectedChunks = plan.chunkRanges.reduce((count, _range, index) => count + (selected[index] ? 1 : 0), 0);
  const selectedFrames = plan.chunkRanges.reduce((count, [start, end], index) => count + (selected[index] ? end - start : 0), 0);
  return (
    <div className="qr-chunk-picker">
      <div className="row between qr-chunk-head">
        <div>
          <strong>Chunk selection</strong>
          <div className="hint">
            {selectedChunks}/{plan.chunks} chunks selected · {selectedFrames}/{plan.totalFrames} frames in the loop
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="small" onClick={onAll}>
            All
          </button>
          <button type="button" className="small" onClick={onNone}>
            None
          </button>
        </div>
      </div>
      <div className="qr-chunk-picker-grid">
        {plan.chunkRanges.map(([start, end], index) => (
          <label key={index} className={`qr-chunk-toggle${selected[index] ? ' on' : ''}`}>
            <input type="checkbox" checked={Boolean(selected[index])} onChange={() => onToggle(index)} />
            <span className="qr-chunk-toggle-num">Chunk {index + 1}</span>
            <span className="hint">
              frames {start + 1}–{end} · {end - start}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

export interface QrSenderProps {
  payload: string;
  title?: string;
}

/**
 * Shows a payload as a loop of QR frames. One square resolution drives the layout: in
 * Resolution → frames mode the chosen resolution picks the largest fitting QR version
 * and derives the fewest frames; in Frames → resolution mode the chosen frame count
 * derives the smallest QR version and the resolution needed for >= 3 px per module.
 * Chunks are contiguous groups of frames; only selected chunks take part in the loop.
 */
export function QrSender({ payload, title }: QrSenderProps) {
  const [deriveMode, setDeriveMode] = useState<QrDeriveMode>('resolution');
  const [resolution, setResolution] = useState(QR_DEFAULT_SIDE);
  const [frames, setFrames] = useState(1);
  const [chunksInput, setChunksInput] = useState(QR_DEFAULT_CHUNKS);
  const [intervalMs, setIntervalMs] = useState(450);
  const [playing, setPlaying] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [chunkSelection, setChunkSelection] = useState<{ key: string; selected: boolean[] }>({ key: '', selected: [] });
  const [cursor, setCursor] = useState(0);
  const [drawError, setDrawError] = useState<string | null>(null);
  const closeFullscreen = useCallback(() => setFullscreen(false), []);
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fullscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const transferId = useMemo(() => newQrTransferId(), [payload]);
  const plan = useMemo<QrFramePlan>(
    () =>
      planQrTransfer(payload, {
        id: transferId,
        derive: deriveMode,
        frames,
        resolution,
        chunks: chunksInput,
      }),
    [payload, transferId, deriveMode, frames, resolution, chunksInput]
  );

  // A new plan (payload, mode, frames/resolution or chunk count) resets the chunk
  // selection to all chunks and starts from the first selected frame. Keeping the key on
  // the selection means the reset is visible in the same render, not one effect late.
  const planKey = [
    transferId,
    deriveMode,
    resolution,
    frames,
    chunksInput,
    plan.totalFrames,
    plan.chunks,
    plan.qrVersion,
    plan.resolution,
    plan.error ? 'error' : 'ok',
  ].join('|');
  const allSelected = useMemo(() => new Array<boolean>(plan.chunks).fill(true), [plan.chunks]);
  const selected = useMemo(
    () => (chunkSelection.key === planKey && chunkSelection.selected.length === plan.chunks ? chunkSelection.selected : allSelected),
    [chunkSelection, planKey, plan.chunks, allSelected]
  );
  const activeFrames = useMemo(
    () => selectedChunkFrames(plan.totalFrames, plan.chunks, selected),
    [plan.totalFrames, plan.chunks, selected]
  );
  const activeCount = activeFrames.length;
  const currentFrameIndex = activeCount > 0 ? activeFrames[cursor % activeCount] : null;
  const currentFrameText = currentFrameIndex !== null ? plan.frames[currentFrameIndex] : undefined;
  const currentChunk = currentFrameIndex !== null && plan.totalFrames > 0 ? chunkOf(currentFrameIndex, plan.totalFrames, plan.chunks) + 1 : null;
  const canvasResolution = plan.resolution > 0 ? plan.resolution : QR_DEFAULT_SIDE;
  const modulePx = plan.qrVersion > 0 ? plan.resolution / qrModulesForVersion(plan.qrVersion) : 0;

  useEffect(() => {
    setCursor(0);
  }, [planKey]);
  useEffect(() => {
    setCursor(0);
  }, [activeFrames]);

  useEffect(() => {
    if (!playing || activeFrames.length <= 1) return;
    const timer = window.setInterval(() => {
      setCursor((value) => (value + 1) % activeFrames.length);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [playing, activeFrames, intervalMs]);

  // Draw every mounted QR canvas (main + fullscreen) before paint, so deselecting the
  // current chunk cannot leave its frame visible on either screen.
  useLayoutEffect(() => {
    const canvases = [mainCanvasRef.current, fullscreenCanvasRef.current].filter(
      (canvas): canvas is HTMLCanvasElement => canvas !== null
    );
    if (!currentFrameText || canvases.length === 0) {
      setDrawError(null);
      return;
    }
    try {
      for (const canvas of canvases) drawQrFrame(canvas, currentFrameText, canvasResolution);
      setDrawError(null);
    } catch (error) {
      setDrawError(error instanceof Error ? error.message : 'The QR frame could not be drawn.');
    }
  }, [currentFrameText, canvasResolution, fullscreen]);

  const changeFrames = (raw: string) => {
    const parsed = raw === '' ? 1 : Math.floor(Number(raw));
    setFrames(Number.isFinite(parsed) ? Math.max(1, Math.min(QR_MAX_FRAMES, parsed)) : 1);
    setCursor(0);
  };

  const changeChunks = (raw: string) => {
    const parsed = raw === '' ? 1 : Math.floor(Number(raw));
    setChunksInput(Number.isFinite(parsed) ? Math.max(1, Math.min(QR_MAX_CHUNKS, parsed)) : 1);
    setCursor(0);
  };

  const chooseSelection = (next: boolean[]) => {
    setChunkSelection({ key: planKey, selected: next });
    setCursor(0);
  };

  const toggleChunk = (chunkIndex: number) => {
    const base = chunkSelection.key === planKey && chunkSelection.selected.length === plan.chunks ? chunkSelection.selected : allSelected;
    const next = base.slice();
    next[chunkIndex] = !next[chunkIndex];
    chooseSelection(next);
  };

  const setAllChunks = (on: boolean) => {
    chooseSelection(new Array<boolean>(plan.chunks).fill(on));
  };

  const switchMode = (next: QrDeriveMode) => {
    if (next === deriveMode) return;
    if (next === 'frames') {
      setFrames(Math.max(1, Math.min(QR_MAX_FRAMES, plan.totalFrames || 1)));
    } else {
      // Resolution is edited in 10px steps; round the derived value up to the next step.
      const rounded = plan.resolution > 0 ? Math.ceil(plan.resolution / 10) * 10 : QR_DEFAULT_SIDE;
      setResolution(clampQrSide(rounded));
    }
    setDeriveMode(next);
    setCursor(0);
  };

  const chunkSummary = useMemo(() => {
    if (!plan.chunkRanges.length) return '';
    const sizes = plan.chunkRanges.map(([start, end]) => end - start);
    const smallest = Math.min(...sizes);
    const largest = Math.max(...sizes);
    if (smallest === largest) return `each chunk has ${smallest} frame${smallest === 1 ? '' : 's'}`;
    return `chunk sizes are ${smallest}–${largest} frames`;
  }, [plan.chunkRanges]);

  const emptyMessage = plan.error
    ? 'No QR frame — fix the message above'
    : plan.totalFrames === 0
      ? 'No QR frames'
      : activeFrames.length === 0
        ? 'Select at least one chunk'
        : 'No QR frame';

  return (
    <div className="qr-transfer qr-sender">
      {title ? <h3>{title}</h3> : null}
      <div className="qr-layout">
        <div className="qr-canvas-box" style={{ width: `${canvasResolution}px`, height: `${canvasResolution}px` }}>
          {currentFrameText ? (
            <canvas
              ref={mainCanvasRef}
              className="qr-canvas"
              style={{ width: `${canvasResolution}px`, height: `${canvasResolution}px` }}
              role="img"
              aria-label={`QR frame ${currentFrameIndex! + 1} of ${plan.totalFrames}, chunk ${currentChunk}, transfer ${transferId}`}
            />
          ) : (
            <div className="qr-canvas qr-canvas-empty">
              <QrCode size={42} />
              <span>{emptyMessage}</span>
            </div>
          )}
        </div>
        <div className="qr-controls form-stack">
          <div className="qr-frame-status">
            <div className="row between" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <strong>
                Frame {currentFrameIndex !== null ? currentFrameIndex + 1 : '—'} / {plan.totalFrames || 0}
                {currentChunk !== null ? <span className="qr-frame-chunk"> · Chunk {currentChunk} / {plan.chunks}</span> : null}
              </strong>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="small"
                  disabled={activeFrames.length <= 1}
                  onClick={() => setPlaying((value) => !value)}
                  title={playing ? 'Pause the frame loop' : 'Play the frame loop'}
                >
                  {playing ? <Pause size={14} /> : <Play size={14} />} {playing ? 'Pause' : 'Play'}
                </button>
                <button type="button" className="small" disabled={activeFrames.length === 0} onClick={() => setCursor(0)} title="Start at the first selected frame">
                  <RotateCcw size={14} /> Restart
                </button>
                <button type="button" className="small" onClick={() => setFullscreen(true)} title="Open the full-screen QR sender">
                  <Maximize2 size={14} /> Full screen
                </button>
              </div>
            </div>
            <span className="small faint">
              Transfer {transferId.slice(0, 8)}… · {plan.payloadBytes.toLocaleString()} bytes · {plan.totalFrames} frames · {plan.chunks} chunks
            </span>
            {!plan.error && (
              <span className="small faint">
                QR v{plan.qrVersion} · {plan.resolution}px · {modulePx.toFixed(1)} px/module (minimum {QR_MIN_MODULE_PX}) · up to{' '}
                {plan.capacity.toLocaleString()} bytes/frame
              </span>
            )}
          </div>
          {plan.error && (
            <div className="banner danger small">
              <AlertTriangle size={15} /> {plan.error}
            </div>
          )}
          {drawError && (
            <div className="banner danger small">
              <AlertTriangle size={15} /> {drawError}
            </div>
          )}
          {!plan.error && plan.totalFrames > 0 && activeFrames.length === 0 && (
            <div className="banner warn small">
              <AlertTriangle size={15} /> No chunks are selected. Select at least one chunk to show QR frames.
            </div>
          )}

          <div className="qr-mode-toggle" role="group" aria-label="Derive one value from the other">
            <button
              type="button"
              className={deriveMode === 'frames' ? 'on' : ''}
              aria-pressed={deriveMode === 'frames'}
              onClick={() => switchMode('frames')}
            >
              Frames → resolution
            </button>
            <button
              type="button"
              className={deriveMode === 'resolution' ? 'on' : ''}
              aria-pressed={deriveMode === 'resolution'}
              onClick={() => switchMode('resolution')}
            >
              Resolution → frames
            </button>
          </div>

          <div className="qr-derive-grid">
            {deriveMode === 'resolution' ? (
              <label className="field">
                Square resolution <span className="hint">{resolution}px</span>
                <input
                  type="range"
                  min={QR_MIN_SIDE}
                  max={QR_MAX_SIDE}
                  step={10}
                  value={resolution}
                  onChange={(e) => {
                    setResolution(clampQrSide(Number(e.target.value)));
                    setCursor(0);
                  }}
                />
                <span className="hint">The QR is always square. A larger square fits more bytes per frame and needs fewer frames.</span>
              </label>
            ) : (
              <label className="field">
                Total frames
                <input type="number" min={1} max={QR_MAX_FRAMES} step={1} value={frames} onChange={(e) => changeFrames(e.target.value)} />
                <span className="hint">Frames carry the data. Extra frames are allowed; they simply carry fewer or no bytes.</span>
              </label>
            )}
            <div className="qr-derived">
              <span className="hint">{deriveMode === 'resolution' ? 'Total frames (derived)' : 'Resolution (derived)'}</span>
              <strong>
                {deriveMode === 'resolution'
                  ? plan.error
                    ? '—'
                    : `${plan.totalFrames} frame${plan.totalFrames === 1 ? '' : 's'}`
                  : plan.error
                    ? '—'
                    : `${plan.resolution}px`}
              </strong>
              <span className="hint">
                {deriveMode === 'resolution'
                  ? `largest version that fits ${resolution}px${plan.error ? '' : ` (QR v${plan.qrVersion})`}`
                  : `${frames} chosen frame${frames === 1 ? '' : 's'}${plan.error ? '' : ` (QR v${plan.qrVersion})`}`}
              </span>
            </div>
          </div>

          <label className="field">
            Chunk count
            <input type="number" min={1} max={QR_MAX_CHUNKS} step={1} value={chunksInput} onChange={(e) => changeChunks(e.target.value)} />
            <span className="hint">
              {plan.totalFrames > 0
                ? `${plan.totalFrames} frames in ${plan.chunks} chunk${plan.chunks === 1 ? '' : 's'}${chunkSummary ? ` — ${chunkSummary}` : ''}.`
                : 'Chunks are contiguous groups of frames; choose a frame count that fits this payload first.'}
              {plan.totalFrames > 0 && plan.requestedChunks > plan.chunks
                ? ` Chunk count is capped at ${plan.totalFrames} (one chunk per frame).`
                : ''}
            </span>
            <span className="hint">Changing the frames, resolution or chunk count resets every chunk to selected.</span>
          </label>

          {plan.totalFrames > 0 && plan.chunks > 0 && (
            <SenderChunkList plan={plan} selected={selected} onToggle={toggleChunk} onAll={() => setAllChunks(true)} onNone={() => setAllChunks(false)} />
          )}

          <label className="field">
            QR speed <span className="hint">{intervalMs} ms per frame</span>
            <input
              type="range"
              min={150}
              max={5000}
              step={50}
              value={intervalMs}
              onChange={(e) => setIntervalMs(Number(e.target.value))}
            />
            <span className="hint">Time each frame stays on screen. Slower is easier for the scanner to catch.</span>
          </label>
          <span className="hint">
            Keep this screen visible and still while the other device scans it. The frames are plaintext — do not show them to anyone you
            would not give the profile to.
          </span>
        </div>
      </div>

      {fullscreen && (
        <Modal
          title="Full-screen QR"
          onClose={closeFullscreen}
          wide
          actions={
            <button type="button" onClick={closeFullscreen}>
              Close
            </button>
          }
        >
          <div className="qr-fullscreen">
            <div className="qr-fullscreen-stage" style={{ width: `${canvasResolution}px`, height: `${canvasResolution}px` }}>
              {currentFrameText ? (
                <canvas
                  ref={fullscreenCanvasRef}
                  className="qr-canvas"
                  style={{ width: `${canvasResolution}px`, height: `${canvasResolution}px` }}
                  role="img"
                  aria-label={`Full-screen QR frame ${currentFrameIndex! + 1} of ${plan.totalFrames}, chunk ${currentChunk}`}
                />
              ) : (
                <div className="qr-canvas qr-canvas-empty">
                  <QrCode size={42} />
                  <span>{emptyMessage}</span>
                </div>
              )}
            </div>
            <div className="qr-fullscreen-status">
              <strong>
                Frame {currentFrameIndex !== null ? currentFrameIndex + 1 : '—'} / {plan.totalFrames || 0}
                {currentChunk !== null ? <span> · Chunk {currentChunk} / {plan.chunks}</span> : null}
              </strong>
              <span className="small faint">
                {plan.error ? '' : ` · QR v${plan.qrVersion} · ${plan.resolution}px · ${modulePx.toFixed(1)} px/module`}
              </span>
            </div>
            {plan.error && (
              <div className="banner danger small">
                <AlertTriangle size={15} /> {plan.error}
              </div>
            )}
            {drawError && (
              <div className="banner danger small">
                <AlertTriangle size={15} /> {drawError}
              </div>
            )}
            {plan.totalFrames > 0 && plan.chunks > 0 && (
              <SenderChunkList
                plan={plan}
                selected={selected}
                onToggle={toggleChunk}
                onAll={() => setAllChunks(true)}
                onNone={() => setAllChunks(false)}
              />
            )}
            <label className="field qr-fullscreen-speed">
              QR speed <span className="hint">{intervalMs} ms per frame</span>
              <input
                type="range"
                min={150}
                max={5000}
                step={50}
                value={intervalMs}
                onChange={(e) => setIntervalMs(Number(e.target.value))}
              />
            </label>
          </div>
        </Modal>
      )}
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
 * senders in view do not mix; out-of-order and duplicate frames are handled; frames from
 * a transfer with a different chunk count are rejected. Each chunk gets a progress card
 * (gray = none, yellow = partial, green = complete), and the raw decoded payload is shown
 * and passed to onDecoded only when every frame is present.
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
    if (expectedRef.current > 0 && frame.k !== expectedRef.current) {
      setNotice(
        `This QR frame reports ${frame.k} chunk${frame.k === 1 ? '' : 's'}, but this reader is set to ${expectedRef.current}; the frame was ignored.`
      );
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
        // first user interaction can start it. Scanning continues once it plays.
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
  const activeChunks = useMemo(() => (active ? chunkProgress(active) : []), [active]);
  const completeChunks = activeChunks.filter((chunk) => chunk.complete).length;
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
          0 = automatic, read from each frame’s k header. Set a manual count only if the sender uses one: frames with a different k are
          ignored. Changing this starts a new collection.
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
            const progressForChip = qrCollectorProgress(collector);
            return (
              <button
                key={collector.id}
                type="button"
                className={`qr-transfer-chip${collector.id === activeId ? ' on' : ''}`}
                onClick={() => selectTransfer(collector.id)}
                title={`Transfer ${collector.id}: ${collector.n} frames, ${collector.k} chunks`}
              >
                {collector.id.slice(0, 6)}… · {progressForChip.received}/{progressForChip.total} frames
                {progressForChip.complete ? ' ✓' : ''}
              </button>
            );
          })}
        </div>
      )}
      {active && progress ? (
        <div className="qr-progress-block">
          <div className="row between" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span className="small">
              Overall · Transfer {active.id.slice(0, 8)}… · {progress.received} / {progress.total} frames
            </span>
            <span className="small faint">
              {progress.complete ? 'All frames received' : `${progress.missing.length} frame${progress.missing.length === 1 ? '' : 's'} missing`}
            </span>
          </div>
          <div className="qr-progress" role="progressbar" aria-label="Overall frame progress" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.received}>
            <div style={{ width: `${progress.total > 0 ? (progress.received / progress.total) * 100 : 0}%` }} />
          </div>
          {!progress.complete && (
            <span className="hint">
              Still looking for {progress.missing.length} frame{progress.missing.length === 1 ? '' : 's'} — keep the sender’s QR frames in view.
            </span>
          )}
        </div>
      ) : (
        <p className="small muted">
          Start the camera and hold the sender’s QR frames in view. Overall progress, per-chunk cards and the decoded data appear here.
        </p>
      )}
      {active && activeChunks.length > 0 && (
        <div className="qr-chunk-progress">
          <div className="row between" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span className="small">
              <strong>Chunks</strong> · {active.k} chunk{active.k === 1 ? '' : 's'} · {active.n} frames
            </span>
            <span className="small faint">
              {completeChunks}/{activeChunks.length} chunks complete
            </span>
          </div>
          <div className="qr-chunk-grid">
            {activeChunks.map((chunk) => (
              <div
                key={chunk.index}
                className={`qr-chunk-card ${chunk.state}`}
                role="group"
                aria-label={`Chunk ${chunk.chunk}: ${chunk.received} of ${chunk.total} frames, ${chunk.percent}%`}
              >
                <div className="qr-chunk-top">
                  <strong>Chunk {chunk.chunk}</strong>
                  <span>{chunk.percent}%</span>
                </div>
                <div className="qr-chunk-count">
                  {chunk.received} / {chunk.total} frame{chunk.total === 1 ? '' : 's'}
                </div>
                <div className="qr-chunk-bar">
                  <div style={{ width: `${chunk.percent}%` }} />
                </div>
              </div>
            ))}
          </div>
        </div>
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
