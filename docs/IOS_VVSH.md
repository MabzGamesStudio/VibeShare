# iOS and chunked VVSH streaming

What are your options for chunked VVSH playback on iPhone/iPad, and what can an “iOS
Codex” (Xcode, an AI agent, or iOS codecs — §6) do? This covers `mobile/`,
`gui/src/components/VvshPlayer.tsx`, and the publishers, at commit `a80cbbd`. **Verified**
= confirmed in code or a linked source; **Inferred** = needs a device test. Nothing here
was run on hardware.

**Short answer:** the app cannot reliably play chunked VVSH on iPhone today; the media
pipeline, not Xcode or an AI agent, is the bottleneck.

- Publishers emit only `vvsh-webm/1` (VP9/VP8 + Opus). The player requires plain MSE
  (not fully available on iPhone) and ignores `ManagedMediaSource`.
- iPhone WebM starts at iOS 17.4; older iPhones cannot decode today’s files.
- AVPlayer has no documented WebM support, no MP4/HLS VVSH rendition exists, and
  frames mode has no current publisher.

Start with a physical-device ManagedMediaSource + WebM probe. If it passes, a small
player change enables today’s WebM on iOS 17.4+. A native AVPlayer path also needs a new
iOS-playable VVSH rendition — weeks of work and a publisher change.

## 1. What works on iOS today

### 1.1 App shell and transport

- The app is the web client packaged with Capacitor 8 (`mobile/capacitor.config.json`,
  `@capacitor/ios` 8.5.2). `npm run sync` builds and copies the web client into Xcode
  (`mobile/package.json:8-9`, `mobile/README.md:36-46`).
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
| Ordinary video | Page mode fetches the **whole file** into a blob for `/stream/...` (`gui/src/web/local.ts:19-35`, `gui/src/api.ts:258-265`), as `mobile/README.md:52-54` describes. Only SW mode serves byte ranges. |
| VVSH `vvsh-webm/1` | Requires plain `MediaSource` with a WebM MIME (`VvshPlayer.tsx:129-130, 425-483`). If unavailable it shows “cannot play by chunks here”; it does **not** silently fetch the whole file. Full reassembly (`playAssembled`, lines 494-527) is only an append-failure or 4-second-stall rescue (call sites lines 171, 661-666). |
| VVSH `vvsh-frames/1` | Uses a Range URL when the rendition has `decodedBytes` (`VvshPlayer.tsx:121-126, 301-306`). In the app that `/stream/...` URL has no handler: the VVSH player does not use the blob resolver and page mode cannot answer Range. Likely fails/hangs. **Inferred.** |
| Offline | “Download” fetches every chunk, verifies each, reassembles the whole file, then triggers a browser download (`VvshPlayer.tsx:576-601`). No offline chunk library or local chunk server. |

Two drifts matter when planning edits:

- `VvshPlayer.tsx:111-115` still claims chunks can play through a progressive path
  without MSE; the code instead errors at lines 479-483. The comment is stale.
- `mobile/README.md:52-54` predates the VVSH player (README October 2026, player December
  2026). It is accurate for ordinary content, but VVSH is stricter and must not be assumed
  to “play once downloaded” on every iPhone.

### 1.3 iPhone/iPad capability

- **WebM:** Safari 17.4 added VP8/VP9 WebM on iOS/iPadOS
  ([WebKit](https://webkit.org/blog/15063/webkit-features-in-safari-17-4/)); older
  versions cannot decode today’s files. caniuse agrees, noting partial support before
  17.4 ([caniuse](https://raw.githubusercontent.com/Fyrd/caniuse/main/features-json/webm.json)).
- **MSE:** *partial* on iOS/iPadOS 13–18, “fully supported only in iPadOS, 13 and later”
  ([caniuse](https://raw.githubusercontent.com/Fyrd/caniuse/main/features-json/mediasource.json)).
  Undependable on iPhone.
- **ManagedMediaSource:** shipped for iPhone in Safari 17.1, “only available when an
  AirPlay source alternative is present or remote playback is explicitly disabled”
  ([WebKit](https://webkit.org/blog/14735/webkit-features-in-safari-17-1/)). The player
  does not use it.
- **WebM over MSE ≠ WebM in `<video>`:** 17.4 does not prove
  `MediaSource.isTypeSupported('video/webm; codecs="vp9,opus"')` on iOS. That is the key
  unknown.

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

### A1. Use ManagedMediaSource for the chunk player

Feature-detect `ManagedMediaSource` in `VvshPlayer` and use it instead of `MediaSource`,
keeping chunk fetch, Merkle verification, the init segment, and the sparse prefetch window
(`gui/src/components/vvshWindow.ts`). It is the only route to sparse playback of today’s
WebM without a server or a new format.

Constraints:

- MMS needs Safari 17.1+; WebM needs 17.4+, so the floor is iOS 17.4+.
- MMS is available only with an AirPlay source alternative or remote playback explicitly
  disabled — trading AirPlay for chunk playback.
- Choose the constructor only when `isTypeSupported` passes, and keep the current
  “error, do not auto-download” fallback.
- **WebM-in-MMS on iOS is unverified:** WebKit documents WebM playback, not MSE.

**Probe on a physical iPhone first** (Safari/WKWebView):

```js
// Expect "ManagedMediaSource" in window on iOS 17.4+.
const type = 'video/webm; codecs="vp9,opus"';
ManagedMediaSource.isTypeSupported(type); // unknown
MediaSource.isTypeSupported(type);        // likely false/absent on iPhone
```

Then load a real VVSH stream; does `playFrom` reach MediaSource and append chunks? A
simulator cannot settle media support.

**Effort/risk:** days of player work + device QA; medium risk because the decisive fact is
external. If the probe fails, stop.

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
  native URL (`nativeFor`, `VvshPlayer.tsx:121-126`).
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
after the MMS probe; if MMS works, it buys Range/native-player features, not WebM.

## 6. Xcode, Codex and iOS codecs

“iOS Codex” is not an Apple product. It usually means:

1. **Xcode/toolchain.** The host has Xcode 16.2 and macOS 14.6.1. Xcode builds the
   Capacitor project; CI builds the simulator app, screenshots it, can produce an unsigned
   IPA, and can upload to TestFlight with App Store Connect secrets
   (`.github/workflows/ios.yml:63-91, 114-129`; `mobile/README.md:10-34`). Signing,
   provisioning, TestFlight, and review need an Apple account and human actions. **The
   simulator is not evidence for codec/player behavior** — test on a physical iPhone.
2. **An AI coding agent (Codex, Claude Code, etc.).** It can implement the MMS adapter,
   bridge/server, tests, and docs, and keep code/docs in sync. It cannot validate iPhone
   runtime support, sign/install on your device, or change what WebKit/AVFoundation
   decodes. Run the probe first. Split work so the agent implements/unit-tests
   platform-neutral logic and a person runs device acceptance.
3. **iOS codecs — the real constraint.** WebM/VP9/Opus in iOS web views starts at 17.4;
   iPhone MSE needs ManagedMediaSource; AVPlayer wants MP4/H.264/HEVC/AAC or HLS. Xcode
   and agents change the app around these facts, not the facts.

The fastest test is a few lines in a device Web Inspector; the largest cost is a new,
verified media rendition. Do not choose the complex option because “Codex can write Swift”.

## 7. Recommendation, effort and risk

1. **Probe (½–1 day).** On a physical iPhone 17.4+ (ideally current iOS), check
   ManagedMediaSource/MediaSource + WebM against a real VVSH stream in the app/Safari.
   Record the result here.
2. **If it passes, implement A1.** Add a small MMS abstraction to `VvshPlayer`, honor the
   remote-playback condition, and keep the error fallback (no auto-download). Today’s WebM
   then streams on iOS 17.4+. Surface the iOS floor.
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
| A1. ManagedMediaSource | Adapter, device QA | Days | WebM-in-MMS unverified; iOS 17.4+; AirPlay tradeoff |
| A2. Localhost + SW | Native server, origin/SW rework, QA | Days–week+ | No iPhone WebM/MSE fix; origin issues |
| B. Native AVPlayer | MP4/HLS rendition, native data source, verifier bridge, UI | Weeks | No WebM; new format; signing/device QA |
| C. Loopback bridge | Local server + JS bridge; optional rendition | Medium–large | Security/lifecycle; still needs playable format |

The decisive variable is earlier than implementation: can iPhone WKWebView append WebM
VVSH chunks via ManagedMediaSource, and is AVPlayer worth a second VVSH encoding?

### Security and hosting

- Node access must use HTTPS except local-network nodes (`mobile/README.md:52`);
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
