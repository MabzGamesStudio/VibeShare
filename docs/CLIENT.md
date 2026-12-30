# The client app

The app people use: watch, listen, read, search, subscribe and publish — as a
desktop app, from the command line (`vibeshare client`, the GUI opens in your
browser at `http://127.0.0.1:7700`), or as the static web client. It keeps the
user's keys, credits, settings and their list of nodes; nothing is stored on any
server.

![Home](images/home.png)

## Credits in the top bar

The top right shows your credits on your first provider and your first algorithm
node (hover for every node; *+N* counts the others), live: they change the moment
a node's answer changes them — while a video streams, when a vote earns a credit —
and briefly show by how much. A dot shows whether the node answered your last
request. Credits are per node and never move between nodes.

## Pages

The left panel lists your pages. Three come preset — **Videos**, **Shorts** and
**Images** — and *New page* adds your own. Each page picks its content
(recommendations from your algorithm nodes, a saved search, or the newest from
your subscriptions; formats, topics, creator kinds, a lower age rating), its
layout and what it shows with each item, in your order. *Customize* on any page
(or *Settings → Pages*) edits it with a live preview; pages can be reordered,
hidden from the panel, duplicated, reset or deleted. Shorts and image streams use
the global **Safe screen space** (*Settings → Feed*): **Adjust safe screen space**
opens a full-screen editor that starts at the whole screen, divided into
Top/Right/Bottom/Left regions — pick one, then drag, scroll or use the arrow keys
to move that edge — with Done, Cancel and Reset. The four paddings are percentages
of the screen stored only in this browser under the `safeScreenSpace` local-storage
key (`{ top, right, bottom, left }`), and they apply to every page (there is no
per-page safe control). The header can also be kept sticky or allowed to scroll
away.

- **Videos**: a grid of large thumbnails with title, creator and platform
  (VibeShare for content published here) — swap the platform for the like count,
  add views or duration, drop the thumbnail…
- **Shorts**: one vertical video at a time, filling the screen. Swipe (or scroll,
  or use ↑/↓) to the next or previous one; the short in view plays and the others
  stop. Tap to pause, one tap for sound, like, share or open the details. On a
  phone the page itself does not scroll — only the shorts list does. A
  **Fullscreen** button beside *Customize* works on every screen width and hides the
  top bar and page header so only the content fills the screen; the icon-only
  **Exit fullscreen** button returns (or press Escape).
- **Images**: an endless one-column feed of images (videos in it play as they
  scroll into view).
- Layouts: grid, list, vertical swipe, one-column feed, masonry wall. Thumbnails
  show only the picture and a video's length — no age rating or media badges.
  Every list loads more as you scroll, after a short pause
  (*Settings → Pause before loading more*, 1.5 s by default) so fast scrolling
  doesn't spend credits faster than you can look. *Settings → Content preferences
  → Show content previews* controls both preview display and whether preview URLs
  are requested from algorithm nodes.

## Groups and topics

A **group** is a list of content creators: it is searched, subscribed to and
opened exactly like a creator, and its page shows its members in a carousel with
the content of all of them together below. A **topic** is a category of content:
it has its own page (name, description, icon, the newest content filed under it,
and a way to subscribe), you can create one when a search finds none, and the
description of any content links the topics, creators and groups it belongs to.
Both can be subscribed to like a creator, and a page can whitelist or blacklist a
creator, a group or a topic with the *+* buttons in *Customize*.

## Explore, search and subscriptions

**Explore** searches with filters. The relevance/sort selector and the **Filters**
button share one row, including on phones. Queries understand `#tag`, `@creator`,
`format:music` and `topic:science`. The filter settings (show, platform, topic,
creator/group, format, rating, blocked items) are **exact**: choosing the
VibeShare-native platform returns only VibeShare-native content, including the
native suggestions; only the remaining free-text words are fuzzy. `#tag`/`topic:`
select an exact topic (name or id), `@creator` an exact creator/group id, name or
whole name word, and `format:` an exact format. Creator and group rows obey the
creator filters, and topic rows obey the topic filters; a content-only filter
hides the other row kinds. Pasting a content id or a link opens it directly.
Algorithm nodes also look the free-text part of your query up on other platforms,
so creators and titles from elsewhere show up too. Every feed/search surface
starts with a few matching VibeShare-published pieces, even ones you have seen
before; a page filtered to particular formats gets up to three native suggestions
per format. The client also keeps native results ahead after blending algorithm
nodes.

**Subscriptions** shows native content first and then the newest content of the
creators you follow, from every algorithm node, with the subscriptions themselves
as a carousel along the top. Its first button opens **all subscriptions**: every
creator on one page, searchable, with unsubscribe and a way to add new
subscriptions (search for creators, or paste a creator id).

**Customize** in the Subscriptions header edits how that page shows the feed —
title and icon, layout, content filters, thumbnail and fields — with the same live
preview as other pages. The page is saved with your pages but hidden from the left
panel and *Settings → Pages*, cannot be deleted, and always reads the subscriptions
feed (the source cannot be changed). The description, **ⓘ** tools button,
subscriptions carousel and no-subscriptions message stay around the feed.

The **ⓘ** button beside the Subscriptions heading opens **Subscriptions tools**, with
two tabs:

- **Recent URLs** gathers page URLs of the newest content from the creators you
  follow into a comma-separated list. Choose how many URLs to collect (1–100,
  default 10); the client follows the subscriptions feed to older pages, removes
  duplicates, and skips items without an http(s) URL. Page URLs are preferred; a
  direct media URL or a normal link is the fallback. *Don't redownload if content
  already has a VibeShare native cid* is on by default: content already published
  here is skipped and gathering continues toward the requested count. The result
  says how many feed items were scanned and skipped, and whether the feed ended, a
  cursor repeated or the 50-page safety cap was reached; **Copy URLs** copies the
  whole list. Gathering uses the normal subscriptions feed, so algorithm nodes may
  charge their normal feed fees.
- **Auto uploader** schedules an algorithm node to watch the subscriptions from this
  page (creators, groups and topics), find their newest content, and submit its
  download URLs to a provider node on your behalf. Pick the algorithm node (it runs
  the schedule and charges the job fee shown on the form — 10 credits by default,
  one-time when a new job is created) and a provider node whose account is key-based (identity or pseudonym; an
  anonymous provider account cannot sign the delegation). Choose the interval in
  hours (1 by default; 1–720), pieces per run (10 by default; 1–100), all platforms
  or specific platforms, and whether to skip content that already has a VibeShare
  native cid (on by default). Tick the authorization acknowledgement to confirm you
  may download the subscriber content. **Active jobs** lists the jobs for the chosen
  algorithm node with *Run now* and *Stop* (Stop deletes the job). The form checks
  for an existing job for the chosen provider on that algorithm node: saving updates
  that job and does not charge the job fee again; saving when there is none creates
  a new job and charges the fee once. The job fee is separate from what the provider
  charges the provider account for each download, conversion and storage — those use
  the provider's own prices, which the form shows. A job uses the subscriptions
  listed on the page when it is saved; save the job again after changing your
  subscriptions if it should watch the new list.

  The optional **URL transformer** is a JavaScript function that turns a content
  page URL into the URL the provider should download. It must define
  `function transform(input)`; the input is
  `{ url, platform, creatorId, creatorName, title, contentId, contentKey }` and the
  return value is the URL to submit. The modal includes an example, **Check syntax**
  and **Test** (the test sends only `{ url }`) and a URL to test with; an empty
  transformer leaves the URLs unchanged. The transformer runs on the algorithm node
  in a sandboxed context with a short timeout and must return an http(s) URL. The
  client signs the job with the provider account's key, authorizing the algorithm
  node to submit URLs to that provider and the provider to charge that account; the
  delegation lasts one year.

## Watch

![Watch](images/watch.png)

**Watch** shows content in its own shape — a vertical short in a tall frame, a
square image in a square one, a wide video across the page — as large as the
window allows. It streams native content from your providers (seeking only fetches
the chunks it needs; every chunk is checked against its hash). When no provider
has it, the content plays from the platform it came from — its media file, or the
platform's player. Blocked content and content no algorithm node has reviewed are
gated according to your settings.

VVSH streams and ordinary native video files use the same VibeShare player controls
(seek, play/pause, speed, sound, quality for VVSH, download, fullscreen). Every
format uses the same square icon buttons; play and the time stay on the left, and the
other buttons sit together on the right with the spare row width between the two
groups. On iPhone and iPad the video keeps its native controls and the VibeShare
controls sit in a panel below it; on desktop they overlay the picture and fade out
while playing after a pause in activity. Scrolling the page, touching or clicking any
control, dragging the seek bar, or leaving a menu open keeps the VibeShare controls
awake.

Videos and native audio can remember where you stopped and resume there the next time
you open the content. Positions stay on this device, one map per profile, in the
browser's local storage; nothing about them is sent to nodes or included in a profile
export. A position within 5 seconds or 1% of the end counts as finished (the saved
position is dropped), and a position under 5 seconds is not worth resuming. The
player records the position while it plays and on pause, seek, page hide and leaving
the player. *Settings → Media controls → Playback positions* turns this on or off
(on by default) and sets how long positions are kept — 168 hours (one week) by
default, 1–8760 hours. Turning it off also clears the positions kept for the profile.

When playback positions are on, video preview cards — on the Videos and Subscriptions
pages and anywhere the same preview is used — show a thin progress bar along the
bottom of the picture for a content that has a resumable saved position. The bar
appears only when the saved position and the video's total duration are both known;
it cannot appear on image or audio previews, and it is hidden while *Playback
positions* is off. The duration label stays above it. Hovering the bar shows the
saved time, the total and the percentage (for example `Saved at 1:05 of 4:20 (25%)`),
and the bar updates as you watch, pause or clear a position — including from another
tab.

Chunked VVSH prefetches ahead in parallel batches (up to 12 chunk walks at once,
using the Prefetch ahead setting — 60 seconds by default). The window is measured in
media seconds and scales with playback speed (2× playback fills twice as much
ahead), is recomputed from the live playhead before every batch, and a seek aborts
the old batch and rebuilds the window from the new position; changing speed asks
for the wider or narrower window immediately. With **Default quality → Auto**, playback starts on
the default (highest) encoding; once the first batch has been measured, the player
estimates aggregate download speed and, if it cannot carry the current encoding at
the current playback rate, steps down to the best lower encoding for subsequent
chunks. An explicit quality choice is never changed. Chunk requests are ordinary
HTTP over TCP (no UDP/WebTransport path); parallel requests and the normal HTTP
connection pool are what make the window fast.

Like/dislike and *Suggest* earn credits on nodes that reward them: the suggest
modal has one tab for **content provider nodes** (missing source links — platform
+ link, one id can carry several — a duplicate content id, or uploading the
content data when no node has it) and one for **algorithm search nodes** (all of
that plus corrections to the tags, topics, format, age rating, creator or publish
time, each with a reason and the timestamp that shows it). *Report stats* posts
the numbers the platform shows — views, likes, comments, subscribers, upvotes,
the post date — and nodes pay for what is new to them. When content data is
missing entirely, the suggest modal uploads it from a picked file or pulls it
from a URL: the content id is the hash of the data, so the client calculates it
on this device and fills the field in before anything is uploaded.

**Share** on any item, the watch page or a short opens a popup: copy the link,
send it to another app, or show a **QR code** (download as PNG or SVG). Links open
the [web client](#the-web-client-and-mobile-browsers) on that content —
`https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/?watch=<id>` by
default; *Settings → Sharing* points them at another hosted copy. Every client
route is a query parameter on the site root: `?watch=`, `?creator=`, `?group=`,
`?topic=`, `?page=` and `?view=`.

## Publishing

![Publish](images/publish.png)

**Publish** uploads a file to the providers you pick and submits it to algorithm
nodes for review. Files are signed with your key so people can subscribe to you as
a creator. You can also list content that lives elsewhere (YouTube, Vimeo,
Dailymotion, SoundCloud, Spotify, TikTok, Instagram, X, Bluesky, Mastodon,
Twitch, archive.org, PeerTube, IPFS or any link).

The **Upload jobs** tab combines the daemon's file/link publish jobs with this
browser's VVSH jobs in one newest-first list. File/link jobs are kept with the
profile (up to 100 current and historical jobs), keep running when you leave the page,
and carry their saved request for a retry; a job that was running when the client
stopped appears as *Interrupted* and can be retried, provided a file job's uploaded
file is still present. VVSH jobs keep their video, encoded chunks and uploaded-object
hashes in this browser's IndexedDB; a VVSH job whose page stopped mid-run shows as
*Interrupted*, and retrying it reopens **Video stream** and resumes from that saved
work without asking for the video again. Both kinds show progress,
attempts and retries, steps or stage, timestamps and any error, with *Retry* for
failed or interrupted jobs and *Delete history* once a job is not running. **Retries**
(0–10, one by default) sets how many extra automatic attempts a run may make after
a failure; a manual retry starts a new cycle and **Attempts** shows the attempts made.
Deleting history forgets the job and its saved working data (and a file job's
uploaded file) but never deletes content that was already published. VVSH jobs
belong to this browser; daemon jobs belong to the profile and are not part of a
profile export. The tab polls while a daemon job is running or a VVSH job is active
here; **Refresh** rereads both lists.

For a VVSH video, the frame at the midpoint of the video becomes the default
thumbnail. *Select thumbnail from video* (next to *Paste image from clipboard*)
opens a frame picker: scrub through the video, step one frame left or right at its
measured frame rate, then use the shown frame. The bright crop box is the thumbnail
cutout: drag it (or focus it and use the arrow keys) to pan, and use the zoom slider,
−/+ buttons or Reset crop to scale it. The cutout stays locked to the video frame's
aspect ratio, is captured from the video's full-resolution pixels at the chosen time,
and keeps the same 640px-wide/190KB JPEG thumbnail budget.

In the VVSH **Encodings** section, each row has an **Audio only** toggle and
**+ Add audio only** adds a new audio-only row. A video row keeps its resolution and
frame rate; an audio-only row stores just an Opus track at a configurable whole-number
bitrate (6–510 kbps, 128 kbps by default). Audio-only rows can sit beside video rows
and beside other audio-only rows in one .vvsh — for example 1080p, 720p and an
audio-only 128 kbps track — and the player lists each row as an encoding. The page
starts with a single encoding; picking a video replaces it with one source-shaped row
until you add more. Preview images still come from the picked video file.

## Nodes

![Nodes](images/nodes.png)

**Nodes** is where you add nodes by pasting references (one per line, or plain
URLs), reorder them (drag or arrows), switch them on and off, set a price limit,
pick the account mode, and share your whole list with someone else. A node
reference such as
`vs:provider:vk2…@https://cdn.example.org`
pins the node's key — a hijacked domain cannot impersonate it.

A provider node's card has an **Add URLs to this provider's download queue** box
(comma-separated or one per line). The provider downloads those URLs in queue order,
encodes videos into a `.vvsh` stream with one encoding matched to the source height,
and stores the content. The reply reports how many URLs were added and which were
skipped (invalid, unsupported, duplicate or already queued) and why. Download,
storage and conversion charges follow that provider's normal prices. Queue rows
from client accounts and auto-uploaders wait in the provider's review flow like
other fetched content unless the operator has review off; operators manage the full
queue (and add their own URLs) in the provider admin console's *Content → Download
queue*; there the grip at the left of a row is the only drag handle, so URLs and
labels stay selectable text.

At the bottom of Nodes, the **Ethereum URL tracker** card is off by default. It
lets the client read the URLs nodes publish in an Ethereum contract and move a
node to a newly published URL after a trust delay; the node's reference and
identity verification do not change. While it is off, no tracker RPC calls are
made. Enable it, and optionally set a **Contract address** override (blank uses each node's advertised contract; an override
applies to every node), an **RPC URL** (`http(s)`, used for reads; blank uses the
node's advertised RPC when there is one) and the **Chain ID** (`1` for Ethereum
mainnet, `11155111` for Sepolia; keep it consistent with the contract and RPC).
While both overrides are blank and the chain id is still `1`, the client uses the
chain each node advertises; setting an override or a different chain id pins the
chain for every node. **Refresh interval** defaults to 24 hours (1–8760) and
**Trust delay** to 60 minutes (0–525600; 0 trusts a change immediately). Checks
need no wallet; the optional **Connect wallet** button uses an EIP-1193 wallet just to identify your
account — the card only reads chain data and sends no transaction, and no ETH
moves.

While tracking is enabled, the client asks the daemon to check due records once
when state loads and every five minutes, and the daemon runs the same due check
on its own timer (every five minutes by default; the refresh interval decides
when a node's record is actually re-read). **Check now** forces an immediate
check and refresh, even before the refresh interval has elapsed (the trust delay
still applies).

**Tracked nodes** lists every node that advertises URL tracking or has a cached
record, with its status (*Advertised*, *Cached* or *Pending trust*), Ethereum
address, cached URL count, record update time, last check time, any applied URL
and error. The client uses the first valid URL in a node's list and keeps using
the node's current URL while that URL still appears in the list. A changed URL is
not used until it has been on-chain for the trust delay: until then it is
**Pending trust** and the current URL stays in use; a URL whose trust delay has
passed is applied on the next check, even when no new network read is due. A
failed check keeps the last cached state and shows the error; locked records
remain readable. The client stores
this cache per node in its own settings — parsed URLs, the contract's
`updatedAt` in Unix seconds, last check time, applied URL and error — not on any
node. Contract and deployment details are in [ETHEREUM.md](ETHEREUM.md).

## Accounts on nodes

Each node keeps its own credits, so the client opens an account on every node it
uses. Per node you choose:

| Mode | What the node sees | If you reinstall |
|---|---|---|
| **Private key for this node** (default) | A key derived from your backup for that node only; nodes cannot link you across nodes | Restore your backup and every account comes back |
| **My public identity** | Your main public key, the same everywhere | Restore your backup |
| **Anonymous token** | A random token, nothing else | Credits are lost with the device |

Your identity backup (*Settings → Identity*) is a single `vibeshare-seed-…`
string. New backups carry the key algorithm (`vibeshare-seed-ml-dsa-87-…`); old
backups are restored as legacy Ed25519 identities.
string.

## Earning credits

**Earn** is where the credits come in, in four tabs:

- **Algorithm nodes** — your credits per node and every credit-earning method per
  platform (reporting stats, votes, accepted suggestions).
- **Provider nodes** — credits per node and the URL jobs you host for providers
  (each with a *Give up* button), plus the *URL jobs* card: the data hosting URLs
  connected to this client, one button that finds the provider's jobs and uploads
  every one of them to every URL with its access token. Nothing is kept on this
  machine — the provider gets the full retrieved data from the URLs.
- **Provider jobs** — base URLs on free static hosting (GitHub Pages, Cloudflare
  Pages, GitLab Pages, Netlify, Vercel, Firebase, Render, Appwrite, Surge,
  Neocities, Codeberg Pages, AWS S3, Azure Blob Storage, Google Cloud Storage).
  Every platform is walked through in five panels — *Account & site*, *Access
  details*, *Base URL & content ids*, *Save & offer* and *Review* — as numbered
  steps with the exact clicks, copy buttons and a check at the end of every step.
- **Algorithm jobs** — how to maximize credits for updating content metadata with
  popular and new content on platforms.

## Settings and profiles

**Settings** covers pages, the global safe screen space, content preferences (formats,
topics, age rating, previews), languages, account mode for new nodes, Tor, encryption,
creator profile, cache size, IPFS gateway, theme, the share address, saved playback
positions, debug logs and tracing (Settings → Logging), and your identity backup.

**Profiles** keep several users (or personas) of one client apart — each with its
own nodes, settings, history and client id — public, locked with a username and
a password, or **hidden**: then it does not appear anywhere, not even that it
exists, and its data is stored encrypted with its password.

**Import / export profile** (in the same Profiles section) moves a profile to
another device. The export tab lets you pick the profile and which data groups to
send (all are selected by default; no video/image media or caches are ever part of
the export), requires the profile's username/password when it has one, and makes you
acknowledge that the export is plaintext and includes the private key when Identity
is selected. It then shows the export as a cycling **dynamic QR**. The QR is split
into numbered frames and ordered chunks: the sender chooses either a frame count
(the smallest square resolution that fits is derived) or a single square resolution
(the frame count is derived), and sets the chunk count. Chunks can be selected or
deselected so already-read chunks do not repeat; the full-screen QR view exposes
the same chunk selection, frame number and QR speed. The import tab lets the
receiver set the expected chunk count, scans with the camera (or shows the decoded
data), collects out-of-order/duplicate frames, and shows a numbered card per chunk
(gray = none, yellow = partly read, green = complete) with its percentage. It
imports as a new profile once every frame is present; switch to it from the
Profiles list. Frame data is plaintext, so show it only to the device you are
moving the profile to. A protected profile keeps its original username/password for
the first switch on the new device.

## Privacy and safety

- **No background requests.** The client never polls your nodes: it learns
  whether a node is up, and your balance there, from the answers to the requests
  you make anyway.
- **Per-node pseudonyms** (the default account mode) mean nodes cannot link your
  activity across nodes.
- **Encryption.** *Settings → Encryption* picks the schemes this client allows
  for provider and algorithm nodes: post-quantum ML-KEM-512/768/1024,
  ML-KEM + ECDH hybrids and pre-shared symmetric keys, with AES-GCM/CBC/CTR,
  ChaCha20-Poly1305 and SHA-2/SHA-3 key-derivation variations. RSA, pure ECDH
  and plaintext are not offered. The defaults are the strongest NIST-aligned
  suites (ML-KEM-768/1024 with 256-bit ciphers), and each node shows the scheme
  it negotiated. Nodes with no scheme in common cannot be used.
- **Tor.** *Settings → Tor* sends requests to nodes through Tor (the Tor service,
  or Tor Browser while it is open): only to nodes at `.onion` addresses (the
  default), or to every node — then through a node's own onion address when it
  has one, and in the desktop app the window's own traffic too. *Test Tor* checks
  that traffic leaves through Tor. In a browser, open the web client in Tor
  Browser instead.
- **Languages.** *Settings → Content preferences → Languages* (English by
  default) keeps titles that could be in the languages you pick, judged leniently
  by the letters a title uses.
- **Crypto safety.** VibeShare only ever needs **public addresses** — never enter
  a seed phrase or a private key anywhere in it, and nodes refuse to store one.
  This software is vibe-coded and may have vulnerabilities; pay only small amounts
  you can afford to lose and keep anything substantial in a wallet you control.

## The web client and mobile browsers

[`distribution/`](../distribution) builds the client into a static website that
shared links open. All client routes are query parameters on the site root
(`?watch=<id>`, `?creator=<id>`, `?page=<id>`, `?view=settings`…), so every link is
a request for `index.html` and any static host serves it without fallback rules.
Links from earlier builds that used paths (`/watch/<id>`) or `#/` hashes still
open where the host serves `index.html` for them; see
[distribution/README.md](../distribution/README.md#links-and-static-hosting). It
is the whole client — pages, shorts, search, publishing, credits — with its
backend running in the browser: a service worker keeps the visitor's keys and
nodes in the browser, calls the nodes directly, checks every chunk and streams
with seeking. `distribution/config.json` names the nodes a first-time visitor
starts with and where shared links point; `npm run build:web` writes the site to
`distribution/web/`. Nodes it talks to need HTTPS. Details:
[distribution/README.md](../distribution/README.md).

The same web client runs in desktop and mobile browsers, including Safari on iPhone and
iPad; there is no native iOS/Xcode app or `.ipa` build. Open the static site above, or a
node's GUI in the browser. The player's iOS/Safari handling (native video controls and
ManagedMediaSource where available) remains part of the client; see the comments and
tests under `gui/src/components/` for the current behavior.

On a phone every text-entry control is rendered at 16px and automatic focusing
is skipped, so iOS Safari does not zoom/scroll the page into a field and leave it
cut off after the keyboard closes.

Known limits: live streaming is not implemented (streaming is on-demand,
chunked, seekable); the web client cannot run the storage service (it only runs
while a page is open); mobile browsers have the same limits as the web client and
may suspend a page that is in the background.
