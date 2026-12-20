# VibeShare for iOS

The iOS app is the [web client](../distribution) packaged as a native app with
[Capacitor](https://capacitorjs.com): the same pages, search, publishing and credits, with the
client backend running inside the app. Your keys, nodes and settings stay on the device
(back up your identity in *Settings → Identity*).

## Getting the app

The **iOS app** workflow (`.github/workflows/ios.yml`) builds it on every change, on a macOS
runner. Its `vibeshare-ios` artifact holds:

| File | What it is |
|---|---|
| `VibeShare-unsigned.ipa` | The app for iPhone and iPad, not signed. Tools that sign apps with your own Apple ID install it: [AltStore](https://altstore.io), [Sideloadly](https://sideloadly.io). |
| `VibeShare-simulator.app.zip` | A build for the iOS simulator (`xcrun simctl install booted App.app`). |
| `simulator-screenshot.png` | The app as it started in the simulator during the build. |
| `VibeShare.ipa` | A signed build, when the App Store Connect secrets below are set. |

The **simulator** build runs only in the iOS Simulator; run the app from Xcode with your own
signing team (below), or sign `VibeShare-unsigned.ipa` with AltStore/Sideloadly, to install it
on a physical iPhone or iPad.

### TestFlight and the App Store

Add these repository secrets (*Settings → Secrets and variables → Actions*):

| Secret | Value |
|---|---|
| `APP_STORE_CONNECT_KEY` | The contents of an App Store Connect API key (`AuthKey_XXXX.p8`) with the **Admin** role, so Xcode can manage the signing certificate and profile. |
| `APP_STORE_CONNECT_KEY_ID` | The key's ID. |
| `APP_STORE_CONNECT_ISSUER_ID` | The issuer ID shown above the keys. |
| `IOS_TEAM_ID` | Your Apple Developer team ID. |

Create the app in App Store Connect with the bundle ID `io.github.mabzgamesstudio.vibeshare`
(or change `appId` in `capacitor.config.json`, `PRODUCT_BUNDLE_IDENTIFIER` in the Xcode project
and `BUNDLE_ID` in the workflow). Then run the workflow by hand with **Upload to TestFlight**
ticked; builds are numbered with the workflow run number.

## Building it yourself

On a Mac with Xcode:

```bash
npm ci && npm --prefix gui ci      # once, in the repository root
cd mobile
npm ci
npm run sync                       # builds the web client and copies it into ios/
npm run open                       # opens the Xcode project; pick a device and Run
```

`npm run sync` runs the repository-root `build:web` (so the root and `gui` dependencies from
the first line are required) and then `capacitor sync ios`. In Xcode, select the **App** target,
open **Signing & Capabilities**, enable **Automatically manage signing**, and choose your Apple
ID team; without a team Xcode cannot install on a physical device. Connect the iPhone, trust
the computer/developer, enable **Developer Mode** on iOS 16+, select the device, and press
**Run**. A development build signed with a free Apple ID expires after 7 days.

For a physical-device chunk-streaming test, use iOS/iPadOS 17.4 or later and follow the
checklist in [`docs/IOS_VVSH.md`](../docs/IOS_VVSH.md). Turn on **Settings → Logs** in the app
before opening the stream, then check the `media source probe:` and streaming lines.

`scripts/make-icon.ts` draws the app icon and launch screen.

## How it differs from the web client

- **Nodes need HTTPS**, except nodes on your own network (`http://192.168.…`, `http://name.local`).
- **VVSH video streams chunk by chunk on iOS/iPadOS 17.4+**: the app uses WebKit's
  `ManagedMediaSource` when classic `MediaSource` cannot play the WebM stream, so it fetches
  the playhead chunk and a small window ahead, verifying each chunk against its Merkle path.
  This path is implemented but has not yet been confirmed on physical hardware. On older
  iOS versions, or if WebKit rejects WebM over `ManagedMediaSource`, the player reports an
  error and does not fetch the whole file by itself. Choosing a bitrate under **Download**
  still fetches every chunk for offline use. A managed stream disables AirPlay/remote playback,
  which WebKit requires for chunk streaming.
- **Other video is downloaded before it plays**: the app has no service worker, so an
  ordinary (non-VVSH) video or file starts when it is complete (every chunk is still checked).
- **The storage service** (earning credits by storing data for providers) needs a client that
  keeps running: the desktop app or `vibeshare client`.
- **Tor**: [Orbot](https://orbot.app) in its VPN mode sends the app's traffic through Tor, so
  nodes do not see your address. Nodes that are only at .onion addresses need the desktop app,
  `vibeshare client` or Tor Browser.
- Players embedded from other platforms are theirs: some refuse to play inside apps and offer
  to open the content on their site instead.
