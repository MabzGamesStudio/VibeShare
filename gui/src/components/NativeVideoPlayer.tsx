// Playing an ordinary video file (not a .vvsh stream) on its content page, with the same
// VibeShare controls as VvshPlayer: seek bar, play/pause, speed, sound, download and
// fullscreen. On iPhone/iPad the native <video controls> stay on the picture and the
// VibeShare controls sit below it in normal flow; desktops keep the overlay panel.
import { Download, Gauge, Maximize2, Minimize2, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  NATIVE_CONTROLS_HIDE_MS,
  NATIVE_VIDEO_SPEEDS,
  clampVideoRatio,
  formatPlayerTime,
  nativeControlsMayHide,
  nativeVideoDownloadName,
} from './nativeVideoPlayback';
import { vvshIOSFullscreenAction, vvshIsIOS, type VvshIOSFullscreenVideo } from './vvshPlayback';
import {
  WATCH_POSITION_SAVE_INTERVAL_MS,
  clearWatchPosition,
  isWatchPositionResumable,
  readWatchPosition,
  writeWatchPosition,
  type WatchPositionSettings,
} from '../watchPosition';

type IosVideoElement = HTMLVideoElement & VvshIOSFullscreenVideo;

export interface NativeVideoPlayerProps {
  src?: string;
  /** The resolved download URL of the file. */
  download?: string;
  name: string;
  mime?: string;
  autoplay?: boolean;
  /** Width ÷ height of what the content is expected to be; updated by onMeasured. */
  ratio: number;
  onMeasured?: (width: number, height: number) => void;
  /** The page's media ref (used by the seek/report UI outside the player). */
  mediaRef?: { current: HTMLMediaElement | null };
  /** The content whose playback position is remembered; needs profileId and positionSettings too. */
  contentId?: string;
  /** The active profile: saved positions are kept per profile. */
  profileId?: string;
  /** The user's saved-position settings; omitted means positions stay off. */
  positionSettings?: WatchPositionSettings;
}

const iconButton: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  background: 'rgba(255,255,255,0.14)',
  color: '#fff',
  border: 'none',
  borderRadius: 6,
  padding: '5px 8px',
  cursor: 'pointer',
};

export function NativeVideoPlayer({
  src,
  download,
  name,
  mime,
  autoplay = false,
  ratio,
  onMeasured,
  mediaRef,
  contentId,
  profileId,
  positionSettings,
}: NativeVideoPlayerProps) {
  // iPhone/iPad Safari shows native video controls; the VibeShare ones move below the
  // picture there, while desktops keep the overlay. Same decision as VvshPlayer.
  const ios = vvshIsIOS(typeof navigator === 'undefined' ? undefined : navigator);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const controlsBox = useRef<HTMLDivElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [panel, setPanel] = useState<'speed' | 'sound' | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [full, setFull] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secondsRef = useRef(0);
  const scrubbingRef = useRef(false);
  const scrubResume = useRef(false);
  const playingRef = useRef(false);
  const panelRef = useRef<'speed' | 'sound' | null>(null);
  const overControlsRef = useRef(false);
  const pressingRef = useRef(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishScrubRef = useRef<() => void>(() => undefined);
  // The timers read these refs when they fire; keep them in step with what is rendered.
  playingRef.current = playing;
  scrubbingRef.current = scrubbing;
  panelRef.current = panel;
  secondsRef.current = seconds;
  // Saved playback positions: the content/profile/settings this player currently
  // belongs to, and the state a resume seek needs. Read through refs by the callbacks
  // and listeners below so changing settings never needs a re-subscription.
  const positionTargetRef = useRef({ contentId, profileId, positionSettings });
  positionTargetRef.current = { contentId, profileId, positionSettings };
  const metaReadyRef = useRef(false);
  const endedRef = useRef(false);
  const resumeAppliedRef = useRef(false);
  const resumePendingRef = useRef<number | null>(null);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaveAtRef = useRef(0);
  const audible = !muted && volume > 0;
  // The same square, viewport-relative buttons/icons as the VVSH player on every format.
  // The icon is sized in em against the button's font size so it shrinks with the button.
  const ctl = 'min(36px, 7vw)';
  const ctlBtn: CSSProperties = { ...iconButton, width: ctl, height: ctl, minWidth: 0, padding: 0, gap: 0, justifyContent: 'center', flex: '0 0 auto', fontSize: ctl };
  const ctlIcon = '0.58em';
  const ctlGap = `calc(${ctl} * 0.22)`;
  const ctlInnerGap = `calc(${ctl} * 0.16)`;
  const panelBottom = `calc(${ctl} + 8px)`;

  /** The page's existing mediaRef and the player's own ref both point at this video. */
  const setVideo = useCallback(
    (node: HTMLVideoElement | null) => {
      videoRef.current = node;
      if (mediaRef) mediaRef.current = node;
    },
    [mediaRef]
  );

  const clearPendingResume = useCallback(() => {
    resumePendingRef.current = null;
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = null;
    }
  }, []);

  /** Store the position shown by the video right now, when there is anything to store. */
  const rememberPosition = useCallback(() => {
    const v = videoRef.current;
    const target = positionTargetRef.current;
    if (!v || !metaReadyRef.current || endedRef.current || v.ended || resumePendingRef.current !== null) return;
    if (!target.contentId || !target.profileId || !target.positionSettings) return;
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (duration <= 0) return;
    writeWatchPosition(target.profileId, target.contentId, v.currentTime, duration, target.positionSettings);
    lastSaveAtRef.current = Date.now();
  }, []);

  /** Forget this content's position, e.g. once it has played to the end. */
  const forgetPosition = useCallback(() => {
    const target = positionTargetRef.current;
    if (target.contentId && target.profileId) clearWatchPosition(target.profileId, target.contentId);
  }, []);

  // A different content starts with a fresh resume state even if the caller did not key
  // the player by content id (Watch does).
  useEffect(() => {
    metaReadyRef.current = false;
    endedRef.current = false;
    resumeAppliedRef.current = false;
    clearPendingResume();
    lastSaveAtRef.current = 0;
  }, [contentId, clearPendingResume]);

  // Keep the saved position when the page is hidden (mobile browsers do not always run
  // unmount cleanup) and when the player is unmounted for good.
  useEffect(() => {
    const onPageHide = () => rememberPosition();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      // Save first: while a resume seek is still pending rememberPosition deliberately
      // skips, so the position about to be resumed is not overwritten with 0.
      rememberPosition();
      clearPendingResume();
    };
  }, [clearPendingResume, rememberPosition]);

  const clearHideTimer = useCallback(() => {
    if (hideTimer.current) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);

  const mayHide = useCallback(
    () =>
      nativeControlsMayHide({
        playing: playingRef.current,
        ios,
        scrubbing: scrubbingRef.current,
        panelOpen: panelRef.current !== null,
        overControls: overControlsRef.current,
        pressing: pressingRef.current,
      }),
    [ios]
  );

  /** Start the countdown again, but only when nothing holds the controls on screen. */
  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (!mayHide()) return;
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null;
      if (mayHide()) setControlsVisible(false);
    }, NATIVE_CONTROLS_HIDE_MS);
  }, [clearHideTimer, mayHide]);

  /** Show the controls and reset their hide timer. Every page interaction calls this. */
  const wake = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    wake();
  }, [playing, scrubbing, panel, full, wake]);

  useEffect(
    () => () => {
      clearHideTimer();
      if (panelTimer.current) clearTimeout(panelTimer.current);
    },
    [clearHideTimer]
  );

  // Any scroll, wheel, touch, pointer or click on the page resets the hide timer. While a
  // pointer is held down (dragging the seek bar, holding a button) the controls stay up.
  useEffect(() => {
    const onMove = () => wake();
    const onDown = () => {
      pressingRef.current = true;
      wake();
    };
    const onUp = () => {
      pressingRef.current = false;
      // Releasing a drag outside the seek bar still ends the scrub (a pointer capture may
      // not reach the input itself). finishScrub is a no-op when nothing is being dragged.
      if (scrubbingRef.current) finishScrubRef.current();
      wake();
    };
    const onBlur = () => {
      pressingRef.current = false;
      scheduleHide();
    };
    const passive: AddEventListenerOptions = { passive: true, capture: true };
    window.addEventListener('scroll', onMove, passive);
    window.addEventListener('wheel', onMove, passive);
    window.addEventListener('touchstart', onMove, passive);
    window.addEventListener('touchmove', onMove, passive);
    window.addEventListener('pointermove', onMove, passive);
    window.addEventListener('click', onMove, true);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('scroll', onMove, passive);
      window.removeEventListener('wheel', onMove, passive);
      window.removeEventListener('touchstart', onMove, passive);
      window.removeEventListener('touchmove', onMove, passive);
      window.removeEventListener('pointermove', onMove, passive);
      window.removeEventListener('click', onMove, true);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [wake, scheduleHide]);

  useEffect(() => {
    const v = videoRef.current;
    if (v) v.playbackRate = rate;
  }, [rate]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.volume !== volume) v.volume = volume;
    if (v.muted !== muted) v.muted = muted;
  }, [volume, muted]);

  useEffect(() => {
    if (!panel) return;
    const onDown = (event: PointerEvent) => {
      if (controlsBox.current && !controlsBox.current.contains(event.target as Node)) setPanel(null);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [panel]);

  // Leaving the page (or going fullscreen) changes the state of the browser's fullscreen
  // element, not ours: keep the button in step.
  useEffect(() => {
    const onFull = () => {
      if (ios) return;
      setFull(Boolean(document.fullscreenElement));
      wake();
    };
    document.addEventListener('fullscreenchange', onFull);
    return () => document.removeEventListener('fullscreenchange', onFull);
  }, [ios, wake]);

  // On iPhone/iPad the fullscreen button asks the video element to enter its native
  // WebKit player; these events track that player (whichever button entered it).
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !ios) return;
    const onBegin = () => {
      setFull(true);
      wake();
    };
    const onEnd = () => {
      setFull(false);
      wake();
    };
    v.addEventListener('webkitbeginfullscreen', onBegin);
    v.addEventListener('webkitendfullscreen', onEnd);
    return () => {
      v.removeEventListener('webkitbeginfullscreen', onBegin);
      v.removeEventListener('webkitendfullscreen', onEnd);
    };
  }, [ios, wake]);

  const togglePlayback = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused || v.ended) void v.play().catch(() => undefined);
    else v.pause();
    wake();
  };

  const setSpeed = (value: number) => {
    setRate(value);
    const v = videoRef.current;
    if (v) v.playbackRate = value;
    wake();
  };

  const toggleMute = () => {
    if (audible) {
      setMuted(true);
      if (videoRef.current) videoRef.current.muted = true;
    } else {
      if (volume === 0) {
        setVolume(0.6);
        if (videoRef.current) videoRef.current.volume = 0.6;
      }
      setMuted(false);
      if (videoRef.current) videoRef.current.muted = false;
    }
    wake();
  };

  const startScrub = (next: number) => {
    const v = videoRef.current;
    if (!scrubbingRef.current) {
      // Hold the video while the knob is down; it resumes on release only if it played.
      scrubResume.current = Boolean(v && !v.paused && !v.ended);
      scrubbingRef.current = true;
      setScrubbing(true);
      v?.pause();
    }
    secondsRef.current = next;
    setSeconds(next);
  };

  const finishScrub = () => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    setScrubbing(false);
    const v = videoRef.current;
    const resume = scrubResume.current;
    scrubResume.current = false;
    if (v) {
      const max = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : secondsRef.current;
      v.currentTime = Math.min(secondsRef.current, max);
      if (resume) void v.play().catch(() => undefined);
    }
    wake();
  };

  finishScrubRef.current = finishScrub;

  const toggleFullscreen = () => {
    const v = videoRef.current;
    if (ios) {
      if (!v) return;
      // iPhone Safari rejects Element.requestFullscreen(); the video's own WebKit API is
      // the supported path and opens the native player. Same helper as VvshPlayer.
      const element = v as IosVideoElement;
      const action = vvshIOSFullscreenAction(element, full || element.webkitDisplayingFullscreen === true);
      if (action === 'unavailable') return;
      try {
        if (action === 'webkitEnterFullscreen') element.webkitEnterFullscreen?.();
        else if (action === 'webkitExitFullscreen') element.webkitExitFullscreen?.();
        else if (action === 'webkitSetPresentationMode:fullscreen') element.webkitSetPresentationMode?.('fullscreen');
        else element.webkitSetPresentationMode?.('inline');
      } catch {
        // The WebKit player refused the call: stay inline.
      }
      wake();
      return;
    }
    if (full) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      const shell = shellRef.current;
      if (shell) void shell.requestFullscreen().catch(() => undefined);
    }
    wake();
  };

  const holdPanel = useCallback(() => {
    if (panelTimer.current) {
      clearTimeout(panelTimer.current);
      panelTimer.current = null;
    }
  }, []);

  const releasePanel = useCallback(() => {
    if (panelRef.current === null) return;
    if (panelTimer.current) clearTimeout(panelTimer.current);
    panelTimer.current = setTimeout(() => {
      panelTimer.current = null;
      setPanel(null);
    }, 1000);
  }, []);

  const togglePanel = (next: 'speed' | 'sound') => {
    holdPanel();
    setPanel((open) => (open === next ? null : next));
  };

  const downloadVideo = () => {
    if (!download) return;
    const link = document.createElement('a');
    link.href = download;
    link.download = nativeVideoDownloadName(name, mime);
    document.body.appendChild(link);
    link.click();
    link.remove();
    wake();
  };

  const holdControls = () => {
    overControlsRef.current = true;
    clearHideTimer();
    setControlsVisible(true);
  };

  const releaseControls = () => {
    overControlsRef.current = false;
    wake();
  };

  const syncVolume = (v: HTMLVideoElement) => {
    setVolume(v.volume);
    setMuted(v.muted);
  };

  const syncDuration = (v: HTMLVideoElement) => {
    setDuration(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0);
  };

  const aspect = clampVideoRatio(ratio);
  const shellFull = full && !ios;
  const shellStyle: CSSProperties = shellFull
    ? {
        width: '100vw',
        height: '100vh',
        maxWidth: 'none',
        margin: 0,
        background: '#000',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        overflow: 'hidden',
        borderRadius: 0,
        cursor: !controlsVisible ? 'none' : 'auto',
      }
    : {
        position: 'relative',
        // On iPhone/iPad the video stage and the panel below paint their own backgrounds,
        // so the shell can stay transparent while it grows to include both.
        background: ios ? 'transparent' : '#000',
        cursor: ios || controlsVisible ? 'auto' : 'none',
      };
  const stageStyle: CSSProperties = shellFull
    ? { width: '100%', height: '100%', maxHeight: 'none', aspectRatio: 'auto', borderRadius: 0, overflow: 'hidden', background: '#000' }
    : {};
  const controlsStyle: CSSProperties = ios
    ? {
        position: 'relative',
        padding: '10px 12px',
        background: '#151515',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        opacity: 1,
        pointerEvents: 'auto',
      }
    : {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        padding: '30px 12px 10px',
        background: 'linear-gradient(transparent, rgba(0,0,0,0.85))',
        opacity: controlsVisible ? 1 : 0,
        transition: 'opacity 0.25s',
        pointerEvents: controlsVisible ? 'auto' : 'none',
      };

  const controls = (
    <div
      ref={controlsBox}
      className="native-video-controls"
      style={controlsStyle}
      onMouseEnter={holdControls}
      onMouseLeave={releaseControls}
    >
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', marginBottom: 6 }}>
        <input
          type="range"
          min={0}
          max={duration > 0 ? duration : 0}
          step={0.1}
          value={duration > 0 ? Math.min(seconds, duration) : 0}
          disabled={duration <= 0}
          aria-label="Seek"
          style={{ width: '100%', margin: 0, height: 26 }}
          onChange={(e) => startScrub(Number(e.target.value))}
          onPointerUp={finishScrub}
          onPointerCancel={finishScrub}
          onKeyUp={finishScrub}
          onBlur={finishScrub}
        />
      </div>
      <div className="row between" style={{ gap: ctlGap, alignItems: 'center', flexWrap: 'nowrap', width: '100%' }}>
        <div className="row" style={{ gap: ctlInnerGap, alignItems: 'center', flexWrap: 'nowrap', flex: '0 1 auto', minWidth: 0 }}>
          <button type="button" style={ctlBtn} title={playing ? 'Pause' : 'Play'} aria-label={playing ? 'Pause' : 'Play'} onClick={togglePlayback}>
            {playing ? <Pause size={ctlIcon} /> : <Play size={ctlIcon} />}
          </button>
          <span
            style={{
              color: '#fff',
              fontSize: 'clamp(10px, 2.8vw, 12px)',
              fontVariantNumeric: 'tabular-nums',
              opacity: 0.9,
              whiteSpace: 'nowrap',
              flexShrink: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {formatPlayerTime(seconds)} / {formatPlayerTime(duration)}
          </span>
        </div>
        <div className="row" style={{ gap: ctlInnerGap, alignItems: 'center', flexWrap: 'nowrap', flex: '0 0 auto' }}>
          <div style={{ position: 'relative' }} onMouseEnter={holdPanel} onMouseLeave={releasePanel}>
            <button
              type="button"
              style={ctlBtn}
              title="Playback speed"
              aria-label="Playback speed"
              onClick={() => togglePanel('speed')}
            >
              <Gauge size={ctlIcon} />
            </button>
            {panel === 'speed' && (
              <div
                style={{
                  position: 'absolute',
                  bottom: panelBottom,
                  right: 0,
                  background: 'rgba(18,18,18,0.95)',
                  borderRadius: 8,
                  padding: 10,
                  width: 150,
                  zIndex: 4,
                }}
                onMouseEnter={holdPanel}
                onMouseLeave={releasePanel}
              >
                <input
                  type="range"
                  min={0}
                  max={NATIVE_VIDEO_SPEEDS.length - 1}
                  step={1}
                  value={Math.max(0, NATIVE_VIDEO_SPEEDS.indexOf(rate))}
                  aria-label="Playback speed"
                  style={{ width: '100%' }}
                  onChange={(e) => setSpeed(NATIVE_VIDEO_SPEEDS[Number(e.target.value)])}
                />
                <div style={{ color: '#fff', textAlign: 'center', fontSize: 11 }}>{rate}× · 0.25 – 3</div>
              </div>
            )}
          </div>
          <div style={{ position: 'relative' }} onMouseEnter={holdPanel} onMouseLeave={releasePanel}>
            <button
              type="button"
              style={ctlBtn}
              title={audible ? 'Mute' : 'Unmute'}
              aria-label={audible ? 'Mute' : 'Unmute'}
              onClick={toggleMute}
            >
              {audible ? <Volume2 size={ctlIcon} /> : <VolumeX size={ctlIcon} />}
            </button>
            {panel === 'sound' && (
              <div
                style={{
                  position: 'absolute',
                  bottom: panelBottom,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: 'rgba(18,18,18,0.95)',
                  borderRadius: 8,
                  padding: '10px 8px',
                  zIndex: 4,
                }}
                onMouseEnter={holdPanel}
                onMouseLeave={releasePanel}
              >
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  aria-label="Sound"
                  style={{ writingMode: 'vertical-lr', direction: 'rtl', height: 88, width: 22 }}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setVolume(next);
                    setMuted(next === 0);
                    const v = videoRef.current;
                    if (v) {
                      v.volume = next;
                      v.muted = next === 0;
                    }
                  }}
                />
              </div>
            )}
          </div>
          <button
            type="button"
            style={{ ...ctlBtn, opacity: download ? 1 : 0.5 }}
            title="Download"
            aria-label="Download"
            disabled={!download}
            onClick={downloadVideo}
          >
            <Download size={ctlIcon} />
          </button>
          <button
            type="button"
            style={ctlBtn}
            title={full ? 'Leave full screen' : 'Full screen'}
            aria-label={full ? 'Leave full screen' : 'Full screen'}
            onClick={toggleFullscreen}
          >
            {full ? <Minimize2 size={ctlIcon} /> : <Maximize2 size={ctlIcon} />}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="form-stack">
      <div ref={shellRef} className={`native-video${ios ? ' native-video-ios' : ''}`} style={{ ...shellStyle, '--ratio': aspect } as CSSProperties}>
        <div className="native-video-stage" style={stageStyle}>
          <video
            ref={setVideo}
            src={src}
            playsInline
            controls={ios}
            onClick={ios ? undefined : togglePlayback}
            onPlay={() => {
              setError(null);
              setPlaying(true);
              if (endedRef.current) {
                endedRef.current = false;
                lastSaveAtRef.current = Date.now();
              }
            }}
            onPlaying={() => setPlaying(true)}
            onPause={(e) => {
              setPlaying(false);
              if (!e.currentTarget.ended) rememberPosition();
            }}
            onEnded={(e) => {
              setPlaying(false);
              endedRef.current = true;
              clearPendingResume();
              const v = e.currentTarget;
              secondsRef.current = v.currentTime;
              setSeconds(v.currentTime);
              forgetPosition();
              lastSaveAtRef.current = Date.now();
            }}
            onSeeked={(e) => {
              const v = e.currentTarget;
              endedRef.current = v.ended;
              clearPendingResume();
              lastSaveAtRef.current = Date.now();
              if (!v.ended) rememberPosition();
            }}
            onTimeUpdate={(e) => {
              if (scrubbingRef.current) return;
              const v = e.currentTarget;
              const next = v.currentTime;
              secondsRef.current = next;
              setSeconds(next);
              const pending = resumePendingRef.current;
              if (pending !== null && Math.abs(next - pending) <= 0.75) clearPendingResume();
              if (!v.paused && !v.ended && Date.now() - lastSaveAtRef.current >= WATCH_POSITION_SAVE_INTERVAL_MS) rememberPosition();
            }}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              metaReadyRef.current = true;
              endedRef.current = false;
              clearPendingResume();
              syncDuration(v);
              v.playbackRate = rate;
              v.volume = volume;
              v.muted = muted;
              onMeasured?.(v.videoWidth, v.videoHeight);
              setError(null);
              // Resume after the metadata gives us the duration, then start playback here:
              // the browser's own autoplay could race the seek and begin at the start.
              let at = v.currentTime;
              if (!resumeAppliedRef.current) {
                resumeAppliedRef.current = true;
                const target = positionTargetRef.current;
                if (target.contentId && target.profileId && target.positionSettings) {
                  const saved = readWatchPosition(target.profileId, target.contentId, target.positionSettings);
                  const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
                  if (saved && isWatchPositionResumable(saved.position, duration)) {
                    at = Math.min(saved.position, Math.max(0, duration - 0.05));
                    // Hold off recording until the seek lands: a timeupdate at 0 must not
                    // erase the position playback is about to resume from. The timer is a
                    // fallback for a browser that does not fire seeked on a no-op seek.
                    resumePendingRef.current = at;
                    resumeTimerRef.current = setTimeout(() => {
                      resumeTimerRef.current = null;
                      resumePendingRef.current = null;
                      lastSaveAtRef.current = Date.now();
                    }, 2000);
                    try {
                      v.currentTime = at;
                    } catch {
                      clearPendingResume();
                      at = v.currentTime;
                    }
                  }
                }
              }
              secondsRef.current = at;
              setSeconds(at);
              lastSaveAtRef.current = Date.now();
              if (autoplay) void v.play().catch(() => undefined);
            }}
            onDurationChange={(e) => syncDuration(e.currentTarget)}
            onVolumeChange={(e) => syncVolume(e.currentTarget)}
            onRateChange={(e) => setRate(e.currentTarget.playbackRate)}
            onLoadedData={() => setError(null)}
            onError={() => {
              setError('This video could not play here.');
              setPlaying(false);
            }}
          />
          {!ios && controls}
        </div>
        {ios && controls}
      </div>
      {error ? <div className="banner danger small">{error}</div> : null}
    </div>
  );
}
