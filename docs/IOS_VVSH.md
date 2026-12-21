# iOS and chunked VVSH streaming

What are your options for chunked VVSH playback on iPhone/iPad, and what can an “iOS
Codex” (Xcode, an AI agent, or iOS codecs — §6) do? This covers `mobile/`,
`gui/src/components/VvshPlayer.tsx`, and the publishers, at commit `e9c7547` plus the
uncommitted A1 player changes. **Verified** = confirmed in code or a linked source;
**Inferred** = needs a device test. Nothing here was run on hardware.

**Short answer:** chunked VVSH on iPhone is **implemented but not yet device-verified**.
The player now prefers classic `MediaSource` and falls back to `ManagedMediaSource`, but
WebM media segments through `ManagedMediaSource` on iPhone have not been confirmed on a
physical device. The media pipeline, not Xcode or an AI agent, is still the bottleneck.

- Publishers emit only `vvsh-webm/1` (VP9/VP8 + Opus). The player uses classic MSE when
  `MediaSource.isTypeSupported` passes, and otherwise tries `ManagedMediaSource`. Classic
  MSE is not fully available on iPhone; only the classic path is device-proven.
- iPhone WebM starts at iOS 17.4; older iPhones cannot decode today’s files.
- AVPlayer has no documented WebM support, no MP4/HLS VVSH rendition exists, and
  frames mode has no current publisher.

Run the physical-device ManagedMediaSource + WebM probe (§7). The A1 player work is in
place; the device run decides whether today’s WebM streams on iOS 17.4+. A native AVPlayer
path also needs a new iOS-playable VVSH rendition — weeks of work and a publisher change.

## 1. What works on iOS today

### 1.1 App shell and transport

- The app is the web client packaged with Capacitor 8 (`mobile/capacitor.config.json`,
  `@capacitor/ios` 8.5.2). `npm run sync` builds and copies the web client into Xcode
  (`mobile/package.json:8-9`, `mobile/README.md:40-61`).
- No `server` block means Capacitor’s default local scheme, `capacitor://localhost`
  (default `hostname`/`iosScheme`; [config docs](https://capacitorjs.com/docs/v8/config)).
  No custom scheme handler or local server exists in `mobile/ios/App/App/`.
- The backend normally runs in a service worker, started only if
  `'serviceWorker' in navigator && window.isSecureContext`; otherwise it runs in-page
  (`gui/src/web/start.ts:30-43`). SW registration/fetch interception is unavailable for
  custom schemes in WKWebView (standard WebKit limitation; **Inferred** here). Either
  way, page mode has no chunk-range handler.

### 1.2 Current player behavior

| Content | Behavior in the iOS web view |
|---|---|
| Ordinary video | Page mode fetches the **whole file** into a blob for `/stream/...` (`gui/src/web/local.ts:19-35`, `gui/src/api.ts:258-265`), as `mobile/README.md:76-77` describes. Only SW mode serves byte ranges. |
| VVSH `vvsh-webm/1` | Prefers classic `MediaSource` with a WebM MIME; when classic MSE is absent or rejects the MIME, falls back to `ManagedMediaSource`; when neither can play, shows an error and does **not** fetch the whole file (`gui/src/components/vvshMediaSource.ts:97-138`, `gui/src/components/VvshPlayer.tsx:142-153`). ManagedMediaSource drives chunk fetching from `startstreaming`/`endstreaming` and never uses the assembled-file fallback. A rejected append keeps its chunk queued and asks for a seek; on a managed source a later `startstreaming` or `waiting` also retries it. A classic source that genuinely stalls for 4s with no rejected append pending may still use the assembled-file rescue; a rejected append suppresses that rescue too (`VvshPlayer.tsx:187-217, 613-650, 856-891`). |
| VVSH `vvsh-frames/1` | Uses a Range URL when the rendition has `decodedBytes` (`VvshPlayer.tsx:134-139, 549-557`). In the app that `/stream/...` URL has no handler: the VVSH player does not use the blob resolver and page mode cannot answer Range. Likely fails/hangs. **Inferred.** |
| Offline | Choosing a bitrate under “Download” fetches every chunk of that encoding, verifies each, reassembles the whole file, then triggers a browser download. The `.vvsh file` entry downloads only the metadata file (`VvshPlayer.tsx:775-813`). No offline chunk library or local chunk server. |

Follow-ups when planning edits:

- The A1 selection and ManagedMediaSource buffering are code-complete and unit-tested but
  **not device-verified**. Treat iPhone chunk playback as unconfirmed until the §7 probe is
  recorded here.
- `mobile/README.md` now describes the A1 chunk-streaming path, its iOS 17.4+ prerequisite,
  the unchanged whole-file behavior for ordinary content, and the physical-device test steps.
  VVSH still must not be assumed to stream on every iPhone until §7 is recorded.

### 1.3 iPhone/iPad capability

- **WebM:** Safari 17.4 added VP8/VP9 WebM on iOS/iPadOS
  ([WebKit](https://webkit.org/blog/15063/webkit-features-in-safari-17-4/)); older
  versions cannot decode today’s files. caniuse agrees, noting partial support before
  17.4 ([caniuse](https://raw.githubusercontent.com/Fyrd/caniuse/main/features-json/webm.json)).
- **MSE:** *partial* on iOS/iPadOS 13–18, “fully supported only in iPadOS, 13 and later”
  ([caniuse](https://raw.githubusercontent.com/Fyrd/caniuse/main/features-json/mediasource.json)).
  Undependable on iPhone; the player therefore probes classic MSE first and does not
  assume it works.
- **ManagedMediaSource:** shipped for iPhone in Safari 17.1, “only available when an
  AirPlay source alternative is present or remote playback is explicitly disabled”
  ([WebKit](https://webkit.org/blog/14735/webkit-features-in-safari-17-1/)). The player
  uses it only when classic MSE cannot play the stream, sets `video.disableRemotePlayback
  = true` before loading, and listens for `startstreaming`/`endstreaming`
  (`VvshPlayer.tsx:277-385`).
- **WebM over MSE ≠ WebM in `<video>`:** 17.4 does not prove either
  `MediaSource.isTypeSupported('video/webm; codecs="vp9,opus"')` or
  `ManagedMediaSource.isTypeSupported(...)` on iOS. That is the key unknown. The player
  logs both results plus `<video>.canPlayType` for the stream before playback starts.

## 2. What VVSH actually is (and the 1 MiB premise)

VVSH is **not** “1 MiB chunks plus a manifest”. That is ordinary native content: fixed
1 MiB chunks and a JSON manifest (`README.md:68`; `MiB = 1024 * 1024` at
`src/shared/content.ts:8`). VVSH uses:

- **Time chunks.** `chunkSeconds`/`chunkCount` split by time, with one encoding per bitrate
  (`src/shared/vvsh.ts:54-82`); sizes vary.
- **A Merkle tree.** Leaves cover each chunk’s bitrate encodings; chunk nodes combine in
  time order (`buildVvshTree`, `src/shared/vvsh.ts:342-382`). The `.vvsh` file holds
  metadata and the root; branch/chunk/payload objects live under SHA-256. There is no
  linear manifest.
- **Verification.** Clients check each object’s Merkle path and SHA-256 before use;
  playback starts only after the manifest/view verifies (`gui/src/pages/Watch.tsx:150-156`).
- **Two encodings.** `vvsh-webm/1` = independently playable WebM segments + init;
  `vvsh-frames/1` = VVCH I/P/B blocks that can preserve `sourceMime`. Both are player-
  supported, but current publishers emit only WebM:
  - Browser: WebM + `buildVvsh(... sourceMime: 'video/webm')`
    (`gui/src/components/VvshCompose.tsx:458-468`).
  - Provider: always `transcodeVvshWebm` + WebM (`src/provider/vvsh.ts:62-69`).
  - Frames mode survives in `src/shared/vvsh-encode.ts` and the player, but no publish
    path emits it; treat such files as external/legacy.
- **Codecs.** Browser `MediaRecorder` prefers VP9+Opus, then VP8+Opus
  (`gui/src/media/recorder.ts:41-42`); FFmpeg needs `libvpx-vp9` + `libopus`
  (`src/provider/ffmpeg.ts:61,81`). No MP4/H.264/AAC or HLS is emitted.

Today’s bytes are WebM/VP9/Opus; WebKit 17.4+ can decode them in `<video>`, but only
MSE/ManagedMediaSource can play them sparsely by VVSH chunk. AVPlayer documents MP4/MOV
(H.264/HEVC+AAC) and HLS, not WebM/VP9. An AVPlayer path therefore needs new publish-side
encoding plus VVSH verification — a format/publisher change, not an iOS UI change.

## 3. Option A — stay in WKWebView/Capacitor

This keeps UI, verification, and player logic in JavaScript. Only the first sub-option
directly addresses iPhone playback of existing WebM VVSH.

### A1. Use ManagedMediaSource for the chunk player (implemented; device probe pending)

Feature-detect `ManagedMediaSource` in `VvshPlayer`, keeping chunk fetch, Merkle
verification, the init segment, and the sparse prefetch window
(`gui/src/components/vvshWindow.ts`). It is the only route to sparse playback of today’s
WebM without a server or a new format. The player now prefers classic `MediaSource`
wherever it can play the stream — so desktop stays on the classic MSE path — and
uses `ManagedMediaSource` only when classic MSE is absent or rejects the MIME.

Constraints:

- MMS needs Safari 17.1+; WebM needs 17.4+, so the floor is iOS 17.4+.
- MMS is available only with an AirPlay source alternative or remote playback explicitly
  disabled — trading AirPlay for chunk playback. The player sets
  `video.disableRemotePlayback = true` before loading a managed source.
- Choose the constructor only when `isTypeSupported` passes, and keep the
  “error, do not auto-download” fallback.
- **WebM-in-MMS on iOS is unverified:** WebKit documents WebM playback, not MSE.

**Implemented behavior (Verified in code):**

- `selectVvshMediaSource(segmented, codecs)` in `gui/src/components/vvshMediaSource.ts:97-138`
  makes the choice; the player calls it at `VvshPlayer.tsx:142-153`. Both constructors are
  probed even when classic wins, and even for a stream that cannot use MSE at all. Classic
  MSE is selected whenever its `isTypeSupported('video/webm; codecs="…"')` passes;
  `ManagedMediaSource` is the fallback, with selected-fallback `'error'` (classic keeps
  `'assembled'` only for its genuine-stall rescue).
- One debug-log line is emitted per mount, before playback, so a device report still shows
  the decision when playback later fails: constructor availability for both sources, both
  `isTypeSupported` results, `<video>.canPlayType` for the stream MIME, the chosen path,
  why the other source was rejected, and the version note when managed is chosen or when
  neither source can play the stream (`VvshPlayer.tsx:430-449`). Logs are collected only
  while **Settings → Logs** is enabled; `debugLog` is a no-op otherwise, so enable it
  before opening the stream.
- Managed source lifecycle (`VvshPlayer.tsx:277-385`): the `startstreaming` and
  `endstreaming` listeners are registered before the source is attached to the element
  (`298-317`), and `sourceopen` is awaited through `addEventListener` (`333-350`):
  `ManagedMediaSource` extends `MediaSource`, but its event is handled with
  `addEventListener` rather than by assigning `onsourceopen`. `disableRemotePlayback` is
  set before the blob URL is attached (`318-332`). The prefetch window fetches only while
  the browser has said `startstreaming`, stops on `endstreaming`, and resumes from the
  playhead on the next `startstreaming`; `mseWindow` rechecks the flag before every chunk
  (`251-270`). `waiting` is treated as demand for a managed source, never as a reason to
  download everything.
- An explicit seek on a managed source is demand too: after fetching the target chunk, the
  seek path marks the source ready, re-enables streaming demand, then launches the window
  from the playhead without waiting for a `startstreaming` event (`613-667`). A later
  `endstreaming` still stops prefetch. An initial open that fails after `sourceopen` but
  before the playhead chunk is appended leaves `ready = false`; `vvshSourceNeedsReopen`
  (`vvshMediaSource.ts:140-154`) reopens when the source is missing, has a different init
  hash, or is not ready, so a later seek cannot deadlock on a source whose open event has
  already passed. Per-source checks and an open-attempt counter keep stale work from a
  replaced source from clearing or reporting over the new one (`609-650`).
- A synchronously rejected append stays at the head of the window queue and sets
  `appendFailed` and an error asking the viewer to seek; it is not dropped. A later seek
  retries it, and on a managed source `startstreaming` or demand from `waiting` can also
  retry it without fetching it again (`VvshPlayer.tsx:187-217, 596-667, 856-873`).
- **Managed sources never call `playAssembled`.** This is enforced in `onWaiting`,
  `playFrom`, the assembly guard, and the unsupported-stream error. A rejected append also
  suppresses the assembled-file rescue for classic MSE (a behavior change from the old
  path); a classic source that genuinely stalls for 4s with no rejected append pending
  still uses the assembled-file rescue (`VvshPlayer.tsx:684-694, 856-891`). If neither
  constructor can play the stream, the error includes the version note and says the video
  was not downloaded automatically.
- Unit coverage: `tests/gui/vvsh-media-source.test.ts` (15 tests) covers MIME formatting,
  classic preference, managed fallback for every rejection mode, probing when unavailable,
  blank codecs, non-chunked streams, the version note, and the reopen predicate (missing
  source, init-hash change, not-ready source, ready matching source).
  `tests/gui/vvsh-window.test.ts` (3 tests) covers the prefetch window; see
  `gui/src/components/vvshWindow.ts`. `npx tsx --test 'tests/gui/*.test.ts'` passes 18/18,
  and `npm run typecheck` passes. These tests do not establish device codec support.

**Device acceptance (Inferred until run).** No physical-device run has been recorded.

1. Build/sync the current app to a physical iPhone on iOS 17.4+ (see `mobile/README.md`);
   a simulator is not evidence for media support. Enable **Settings → Logs** in the app
   *before* opening the stream: `debugLog` is a no-op while logging is off.
2. Open a real chunked `vvsh-webm/1` stream and capture the single `media source probe:`
   log line. On iPhone 17.4+ it should show classic `MediaSource` absent or returning false
   for the WebM MIME, `ManagedMediaSource` present and returning true, and
   `chosen path: managed MediaSource`; the version note should follow. This is the §1.3
   unknown being measured. The raw probe can also be repeated in a device Web Inspector:

```js
// Expect "ManagedMediaSource" in window on iOS 17.4+.
const type = 'video/webm; codecs="vp9,opus"';
ManagedMediaSource.isTypeSupported(type); // unknown
MediaSource.isTypeSupported(type);        // likely false/absent on iPhone
```

3. Confirm playback: the video starts and crosses at least one chunk border; the log shows
   `startstreaming` filling the window, `endstreaming` holding further fetches, and the
   prefetch window resuming from the current playhead. A far seek should fetch the target
   chunk and its window, not all preceding chunks.
4. Seek far into an unbuffered section *after* an `endstreaming`. The target chunk and the
   window ahead should be fetched immediately, without waiting for another
   `startstreaming`; a later `endstreaming` must stop further prefetch again.
5. Let the buffer run dry, then confirm recovery through `waiting`/`startstreaming` demand
   or an explicit seek. If a chunk append is rejected (for example, stop its node mid-stream),
   the error must say the video was not downloaded automatically and the network log must
   not show every chunk being requested. Do not expect AirPlay on a managed source: remote
   playback is disabled to permit MMS.
6. Retry after an interrupted first open: make the playhead chunk fail (for example, block
   its node just as the video opens), wait for the error, then seek in the same player. A
   fresh source should open and fetch the target chunk; the old failure must not clear the
   new source or leave the player stuck waiting for a window it cannot request.
7. If no source can play the stream, confirm the error names the ManagedMediaSource
   version/WebM limit and still performs no whole-file fetch. Record the device model, iOS
   version, app build, probe line, and outcome here, replacing the **Inferred** labels.
   Then the §7 recommendation can move from “probe” to “supported on iOS 17.4+”.

**Effort/risk:** player implementation and unit tests are done; remaining work is device
acceptance. Medium risk because the decisive fact is external. If the probe fails, stop
and plan a rendition.


#### A1 device-test follow-up (implemented)

The first physical-iPhone pass confirmed chunk playback starts through ManagedMediaSource,
and exposed four usability bugs, now fixed in `gui/src/components/VvshPlayer.tsx` with pure
decisions in `gui/src/components/vvshPlayback.ts`:

- **Controls covered the native player.** On iPhone/iPad the `<video>` now carries the
  browser's native `controls` and the VibeShare scrub/buttons are a normal-flow panel
  *below* the picture; desktop keeps the overlay. The player logs the layout choice at
  mount (`iPhone/iPad layout — …`).
- **The custom fullscreen button did nothing.** iPhone WebKit rejects
  `Element.requestFullscreen()`; fullscreen now calls the video's
  `webkitEnterFullscreen()`/`webkitExitFullscreen()` (or
  `webkitSetPresentationMode('fullscreen'|'inline')`) and follows
  `webkitbeginfullscreen`/`webkitendfullscreen` for its state.
- **First play restarted after ~0.25 s and pause resumed itself.** The player no longer
  applies a default-0 target from a late `loadedmetadata` event, and playback intent
  (`playIntent`) is set only by a play action and cleared by a viewer pause; every
  `video.play()` goes through that gate. Explicit seeks/quality changes carry a pending
  position, which is cleared once applied or when the viewer pauses/scrubs.
- **Already-downloaded chunks resume immediately.** Starting or resuming playback now
  refreshes the managed-source window and retry queue from the current playhead instead
  of reopening the source or waiting for a new `startstreaming` event.

Unit tests cover iOS detection, WebKit fullscreen selection and metadata/pause decisions
(`tests/gui/vvsh-playback.test.ts`); the physical-iPhone probe in §7 still decides how
WebKit's real native controls and fullscreen events behave.

A second pass fixed the issues that remained on long videos and while browsing:

- **Chunks aborted after ~15 s.** VVSH object reads used the client's default 15 s request
  timeout while a deep tree walk can issue many sequential object requests. Object reads
  now have a 60 s budget (`src/client/publish.ts`), and every prefetch request for a
  MediaSource goes through one ordered scheduler (`gui/src/components/vvshWindow.ts`);
  a timeupdate can no longer start a second parallel chunk walk that queues behind the
  first. While an ordered window is still fetching, the stall timer no longer switches to
  the whole-file fallback.
- **Chunk order after skipping ahead.** An explicit seek invalidates the active window and
  queued windows (`invalidate()`); the window loop recomputes the next missing chunk from
  the current playhead before every request, so it never requests a chunk behind the
  playhead. The seek target is fetched directly (joining an in-flight old fetch if needed)
  and an old walk that returns after the seek drops its bytes instead of appending them.
  A stale window's error cannot replace the new seek's state.
- **Controls hid while scrolling.** The VibeShare panel now stays up on iPhone/iPad, and
  on desktop any page scroll/wheel/touch/pointer/click resets the 2.6 s hide timer; it
  also stays visible while paused, scrubbing, pressing a control, or with a menu open.
- **Background flash while the stream loaded.** The verification placeholder is now the
  same plain black player box (instead of a light shimmer) and the `<video>` surface itself
  is black from the first render; the Watch page also no longer resolves an unnecessary
  whole-stream blob for VVSH content in page mode.
- **Controls fit one line.** On iPhone/iPad each VibeShare row button is a square using
  `min(36px, 7vw)`, so the whole row fits without wrapping and every button and icon scales
  down together as the screen narrows. Speed is icon-only there (its rate stays in the
  slider panel); VVSH's encoding `<select>` becomes a square Layers button opening a
  quality panel. The same layout applies to ordinary native video files on Watch, which
  use the same controls (native `controls` + the VibeShare panel below on iPhone/iPad).

### A2. In-app localhost origin to get a service worker

Run a loopback HTTP server, serve the built client from `http://127.0.0.1:<port>/`, and
load that origin in WKWebView. A trustworthy origin can expose `navigator.serviceWorker`
and `window.isSecureContext`, letting `sw.ts` serve `/api/...` and `/stream/...` with real
Range. That would fix range playback for frames-mode VVSH (the player can give `<video>` a
plain URL) and ordinary media, reusing `start.ts`, `sw.ts`, `backend.ts`, `vvshRange`, and
assembly helpers; the SW is thin, so the JS backend is the real reuse.

It does **not** fix WebM VVSH: a service worker adds HTTP Range, not WebM/MSE support on
iPhone. It also changes origin, IndexedDB storage, SW lifecycle, and asset paths, and
WKWebView SW support on loopback is **unverified**. It adds a native server and
port/token/lifecycle handling.

**Effort/risk:** roughly a week, medium-high risk; worth it only for frames-mode or
ordinary-media Range playback. Reimplementing Merkle/SHA-256/VVCH logic in Swift would
duplicate security-sensitive code; keep one JS verifier and test tampered roots, nodes,
chunks, and init.

## 4. Option B — native AVPlayer + AVAssetResourceLoaderDelegate

For progressive media, use an `AVURLAsset` with a custom scheme and an
`AVAssetResourceLoaderDelegate` to fetch/verify chunks and answer byte ranges. For
adaptive streaming, publish HLS and serve playlists/segments.

- **Playable formats.** AVFoundation documents MP4/MOV (H.264/HEVC+AAC) and HLS; WebM/VP9
  is not documented. WebKit’s WebM support must not be assumed for AVPlayer. **Inferred.**
- **Range semantics.** Answer with MIME, total length, and requested bytes (`206`/
  `Content-Range`). `backend.ts` caps responses at 2 MiB and labels video `video/mp4`
  regardless of content; a native bridge needs correct WebM/MP4 MIME and must loop.
- **Verify before bytes.** Every range must come from verified chunks, with the root from
  the verified manifest and init/frame hashes checked before AVPlayer sees bytes; never
  “serve now, verify later”.
- **Player behavior.** Expect parallel/speculative ranges, seeks, and cancellations. Map
  ranges to the few time chunks containing them (`src/client/publish.ts:415-455`), cache
  decoded chunks, stay off the main thread, cancel node fetches. Current WebM has no
  native URL (`nativeFor`, `VvshPlayer.tsx:134-139`).
- **Frames caveat.** VVCH objects are compressed frames, not original bytes; playback
  bytes come from `exportVvshStream`/`vvshDecodedChunk`. A frames-mode MP4 VVSH is the
  only no-new-publisher route, if such a file exists and chunk-independent decoding
  supports seeking; today that means external/legacy files.

| | Progressive MP4 + byte ranges | HLS |
|---|---|---|
| Fetches | One URL via Range | Playlist + segments |
| VVSH fit | Byte offsets → chunks; playable MP4/H.264 | Time chunks → H.264/AAC segments |
| Seeking | Depends on moov/keyframes | Natural segment/byte-range seeks |
| Adaptive bitrate | No | Native |
| Work | MP4 VVSH or remux/transcode | Re-encode/repack + playlists |

HLS gives the better native experience (adaptive, AirPlay, background/PiP), but is not a
wrapper around WebM: VVSH’s chunks are segment-like, yet their codecs are incompatible
with AVPlayer HLS. For HLS, a local HTTP server feeding AVPlayer is generally more robust
than a resource loader. **Inferred from practice.**

Either a JS bridge verifies bytes for Swift, or Swift reimplements Merkle/SHA-256/VVCH,
enlarging the trusted surface. **Effort/risk:** weeks, plus a publisher plan; reasonable
only if native features like background audio, AirPlay, PiP, and performance justify
MP4/HLS VVSH.

## 5. Option C — hybrid loopback HTTP proxy / native bridge

Keep the web client for UI, browsing, publishing, and verification; add native code only
for web-platform gaps. Two shapes:

1. **Web UI + JS-backed local Range server.** A native loopback server exposes ranges,
   with JS computing verified ranges through the existing backend and answering native
   requests over a bridge. If a localhost SW works, serve the app from that origin and
   reuse the SW/backend.
2. **Native player for MP4/HLS, WKWebView for the rest.** With an iOS-playable VVSH
   rendition, serve it from loopback to `AVPlayerViewController`, sharing the verification
   cache/Merkle logic by bridge.

AVPlayer needs HTTP(S) for robust Range/HLS; WKWebView cannot reliably stream via custom
scheme handlers. Bind only to `127.0.0.1`, with a per-launch random port and unguessable
token. `NSAllowsLocalNetworking` covers LAN HTTP, not public nodes, and does not replace
the node HTTPS rule. Keep one verifier rather than duplicating Merkle/SHA-256/VVCH in
Swift until profiling demands it.

A local server is the natural home for an offline library of verified chunks/files
(storage limits, eviction, integrity checks, UI); none of that exists today. The only
offline artifact now is the complete downloaded file.

**Effort/risk:** medium for server/bridge, large with an H.264/HLS rendition. Risks:
port/lifecycle, bridge performance, origin/storage changes, endpoint security. Build it
after the §7 device probe; if MMS works, it buys Range/native-player features, not WebM.

## 6. Xcode, Codex and iOS codecs

“iOS Codex” is not an Apple product. It usually means:

1. **Xcode/toolchain.** The host has Xcode 16.2 and macOS 14.6.1. Xcode builds the
   Capacitor project; CI builds the simulator app, screenshots it, can produce an unsigned
   IPA, and can upload to TestFlight with App Store Connect secrets
   (`.github/workflows/ios.yml:63-91, 114-129`; `mobile/README.md:8-38`). Signing,
   provisioning, TestFlight, and review need an Apple account and human actions. **The
   simulator is not evidence for codec/player behavior** — test on a physical iPhone.
2. **An AI coding agent (Codex, Claude Code, etc.).** It can implement the MMS adapter,
   bridge/server, tests, and docs, and keep code/docs in sync; the A1 adapter, its unit
   tests, and this document are implemented and kept in sync. It still cannot validate
   iPhone runtime support, sign/install on your device, or change what
   WebKit/AVFoundation decodes. A person must run device acceptance.
3. **iOS codecs — the real constraint.** WebM/VP9/Opus in iOS web views starts at 17.4;
   iPhone MSE needs ManagedMediaSource; AVPlayer wants MP4/H.264/HEVC/AAC or HLS. Xcode
   and agents change the app around these facts, not the facts.

The fastest test is a few lines in a device Web Inspector; the largest cost is a new,
verified media rendition. Do not choose the complex option because “Codex can write Swift”.

## 7. Recommendation, effort and risk

1. **Device probe (½–1 day).** On a physical iPhone 17.4+ (ideally current iOS), open a
   real chunked VVSH stream in the app with debug logs enabled and check
   ManagedMediaSource/MediaSource + WebM. The player now prints the probe line and the
   `startstreaming`/`endstreaming` behavior automatically (§A1); the raw Web Inspector
   snippet remains a fallback. Record the result here.
2. **Accept A1 if it passes; otherwise keep it an error path.** The selection, managed
   buffering, remote-playback condition, probe log, and no-auto-download errors are
   implemented and unit-tested. If the probe passes, mark A1 verified here (device, iOS,
   probe line); `mobile/README.md` already states the iOS 17.4+ floor and device-test steps. If it fails, do not
   describe iOS chunk playback as supported: A1 still reports the limit without downloading
   the whole file, and the next step is a rendition.
3. **If it fails or older iPhones matter, plan a rendition.** Add an iOS-playable VVSH
   encoding (H.264/AAC fMP4; progressive MP4 with a Range bridge or HLS), then loopback +
   AVPlayer (C). Treat B as the progressive-MP4 data source, not a WebM fix. Expect weeks
   and new format/verification tests.
4. **Do not start with A2/SW interception.** It adds no WebM/MSE support; revisit only for
   frames-mode/ordinary Range playback.
5. **Offline:** keep whole-file download. It remains WebM, so playback still needs web-view
   WebM support (iOS 17.4+). Offline chunk streaming needs a verified cache/server.

| Option | Main work | Effort | Main risk / limit |
|---|---|---|---|
| A1. ManagedMediaSource (fallback) | Adapter and tests done; device acceptance | ½–1 day + QA | WebM-in-MMS unverified; iOS 17.4+; AirPlay tradeoff |
| A2. Localhost + SW | Native server, origin/SW rework, QA | Days–week+ | No iPhone WebM/MSE fix; origin issues |
| B. Native AVPlayer | MP4/HLS rendition, native data source, verifier bridge, UI | Weeks | No WebM; new format; signing/device QA |
| C. Loopback bridge | Local server + JS bridge; optional rendition | Medium–large | Security/lifecycle; still needs playable format |

The decisive variable is still external: can iPhone WKWebView append WebM VVSH chunks via
ManagedMediaSource, and is AVPlayer worth a second VVSH encoding?

### Security and hosting

- Node access must use HTTPS except local-network nodes (`mobile/README.md:67`);
  `NSAllowsLocalNetworking` covers LAN HTTP, not public nodes.
- The manifest-verified Merkle root is the trust anchor. No player or bridge may trust a
  local server, node response, or cached file without verification, including init and
  chunk/frame payloads.
- A loopback server should bind `127.0.0.1` only, use a per-launch port and unguessable
  token, reject wrong-method/cross-origin requests, and keep secrets out of logs. App Store
  background-execution policy for it is unverified. **Inferred.**

## 8. Key code and sources

Internal citations are inline. Key files: `src/shared/vvsh.ts` and
`src/shared/vvsh-encode.ts` (format/build); `gui/src/components/VvshPlayer.tsx` and
`gui/src/components/vvshWindow.ts` (player/prefetch); `src/client/publish.ts`
(range/verify/cache); `gui/src/web/{start,sw,local,backend}.ts` (transport); publishers and
iOS files as cited above.

External: [Capacitor config](https://capacitorjs.com/docs/v8/config);
[WebKit 17.4 — WebM](https://webkit.org/blog/15063/webkit-features-in-safari-17-4/);
[WebKit 17.1 — ManagedMediaSource](https://webkit.org/blog/14735/webkit-features-in-safari-17-1/);
[caniuse WebM](https://raw.githubusercontent.com/Fyrd/caniuse/main/features-json/webm.json) and
[caniuse MediaSource](https://raw.githubusercontent.com/Fyrd/caniuse/main/features-json/mediasource.json).

Open, unverified: WebM-in-ManagedMediaSource on iPhone; SW registration under a WKWebView
loopback origin or `capacitor://localhost`; AVPlayer WebM support; frames-mode `/stream` in
the app; App Store acceptance of an embedded loopback server.
