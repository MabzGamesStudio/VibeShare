# Running provider and algorithm nodes

Anyone can run a node. Both server types are one command, one data directory and
a web dashboard; this page orients you, [OPERATORS.md](OPERATORS.md) documents
every configuration key, and [PROTOCOL.md](PROTOCOL.md) is the wire contract
clients expect you to speak.

```bash
vibeshare provider  --data /var/lib/vibeshare/provider  --public-url https://cdn.example.org
vibeshare algorithm --data /var/lib/vibeshare/algorithm --public-url https://feed.example.org
```

On first start a node prints its **reference** (what clients paste to add it),
its `/admin` dashboard address and the **admin token**. The data directory
contains `identity.json` (the node's key — **back it up**), `admin-token`,
`config.json` and the node's own data files; the full table is in
[OPERATORS.md](OPERATORS.md). `--config`, `--port`, `--host`, `--public-url` and
`--name` override the config for one run. Install and deployment (Docker,
systemd, reverse proxies, 32-bit Linux): [QUICKSTART.md](QUICKSTART.md).

## The admin console

Every node serves its dashboard at `/admin`, gated by the admin token. The tab
bar (some tabs carry hover menus with further pages):

| Provider node | Search algorithm node |
|---|---|
| Overview (reference, stats, node info) | Overview |
| Content (hover: *Add locally*, *Client suggestion*, *Review*, *Delete review*, *Download queue*) | Review (hover: *Submissions*, *Suggestions*, *Content for creators*, *Creator icons*, *Account links*) |
| Storage (backends) | Catalog (hover: *Catalog*, *Creators*, *Groups*, *Topics*) |
| Tiers | Claims (credit multipliers per source) |
| Peers (peering + content sync) | Peers (peering + metadata exchange + content sync) |
| Accounts (hover: *Moderation*) | Crawler · API keys · Sources · Comments |
| Payments (invoices, vouchers) | Accounts (hover: *Moderation*) |
| Tracing (the node's local trace log) | Payments |
| Settings (hover: every settings group) | Tracing · Settings |

*Settings* groups: both kinds have **General**, **Ethereum URL tracker**,
**Credits transfers**, **Encryption** and **Logging and tracing**; the provider
adds *Video encoding*, *Prices and storage*, *Rewards*, *Content URLs*, *Storage
service* and *Apify video downloader*; the algorithm node adds *Ranking*,
*Prices*, *Rewards*, *Policy and creators*, *Discovery*, *Peering*,
*Seen-content filters*, *Comments* and *Console*. Everything lives in
`<data>/config.json` and can be edited as JSON in *Settings* as well; host and
port changes need a restart.

![Admin console](images/dashboard.png)

## Both node types share

- **Accounts and credits.** Each node runs its own ledger: credits for new
  accounts, optional proof of work and per-IP signup limits, anonymous accounts
  on or off, manual credit adjustments and notes per account.
- **Credit transfers** — accounts may send credits to another account when the
  sender holds at least `transfers.minSenderBalance` (default **1000**; 0
  disables the gate). Set per node in *Settings → Credits transfers*.
- **Payments** — selling credits for: vouchers, ETH and ERC-20 tokens on any EVM
  chain, on-chain bitcoin, SOL and SPL tokens, Monero, Lightning (LNbits),
  hosted checkouts with signed webhooks (Stripe, or anything that can sign a
  webhook) and manual approval. Methods only ever hold **public addresses**.
  Details: [OPERATORS.md](OPERATORS.md#payment-methods).
- **Moderation** — bans, temporary bans and rate limits for accounts, IPs and
  peer nodes, synced with peers so one operator's ban reaches the network.
- **Encryption** — *Settings → Encryption* picks the schemes a node accepts:
  post-quantum ML-KEM-512/768/1024 (FIPS 203), NIST-allowed ML-KEM + ECDH
  hybrids, and pre-shared-key suites, with AES-GCM/CBC/CTR, ChaCha20-Poly1305
  and HKDF-SHA-2/SHA-3 variations. RSA, pure ECDH and plaintext are not offered
  (NIST IR 8547 deprecates classical public-key crypto after 2030; the
  Anthropic/OpenAI statement of December 2026 supports moving to post-quantum
  standards). The defaults are the NIST-recommended ML-KEM-768/1024 suites with
  256-bit ciphers, and encryption is always required. The node generates and
  keeps its encryption key pairs in `encryption-keys.json` and publishes the
  public keys with its allowed list in the signed `/v1/info`. Peers and clients
  only connect when they share one of these schemes.
- **Tor onion services** — with Tor running (and its `ControlPort` on),
  `--onion` publishes the node at a `.onion` address that stays the same across
  restarts; clients with Tor reach it without a public address or open port.
  `tor.outbound` sends the node's own requests (and the crawler) through Tor.
- **Tracing** — a local trace log (off by default; nothing is recorded until
  turned on in *Settings → Logging and tracing*) with the *Tracing* tab: search,
  time span, level filters and one timeline per API request. Stored trace events
  are pruned after the configured expiration.
- **Ethereum URL tracker** — *Settings → Ethereum URL tracker* lets either node
  publish the URLs clients can use to reach it in a public `UrlTracker` contract.
  Off by default. Configure the node's Ethereum address (a `0x` address, or a
  compressed/uncompressed public key from which the address is derived; private
  keys and seed phrases are refused), the deployed contract address, an http(s)
  RPC URL and the chain id. The node keeps only these public values in
  `config.json` and, while enabled, advertises
  `urlTracker: { enabled, ethereumAddress, contractAddress, rpcUrl?, chainId }` in
  its signed `/v1/info`. It never contacts the RPC itself, never stores a wallet
  key and never signs Ethereum transactions. The wallet panel under the fields
  connects an EIP-1193 wallet (MetaMask or compatible) whose account and chain
  must match the configured address/chain; it reads the record through the RPC,
  publishes comma-separated http(s) URLs with `setUrls` (*Read on-chain record*,
  *Save URLs on-chain*, *Use this node's public URL*), and — after ticking the
  irreversible-lock acknowledgement — calls `lockEdits()` (*Lock edit privileges
  permanently*). The panel works even while advertising is switched off, as long
  as the address, contract, RPC and chain fields are filled in; the enable switch
  only controls the signed-info advertisement. Locking cannot be undone; if a key
  is exposed, lock the old record and move to a new address. The contract holds
  no ETH and no ETH is moved — only network gas is spent when the wallet sends a
  transaction — and on-chain URLs are public forever. Clients apply the first valid URL in the list
  and stay on a node's current URL while it remains listed; to move a node,
  publish the new URL first, then remove the old one, and keep the old host
  serving until clients refresh and pass their trust delay. Deployment and client
  setup: [ETHEREUM.md](ETHEREUM.md) and [ethereum/README.md](../ethereum/README.md).
- **Peering** with same-kind nodes (chunks for providers, metadata for algorithm
  nodes) — see below and [OPERATORS.md](OPERATORS.md).

## Content provider

The provider stores content and streams it to clients chunk by chunk, for credits
it issues itself.

- **Pricing** — credits per MiB and per manifest, a free daily allowance,
  per-content prices, upload pricing (open, paid or closed), and a share of
  download credits paid to uploaders. A chunk costs
  `ceil(bytes × perMiB / 1 MiB)` after the account's free allowance.
- **Content** — the hosted files; clicking one opens everything the node knows
  about it (manifest metadata, sources, chunks and the backends holding them,
  downloads and credits). Client suggestions (missing source links, duplicate
  content ids, absent data) are reviewed here.
- **Download queue** — *Content → Download queue* lists URLs the provider fetches
  in order: operator-added URLs plus submissions from clients and auto-uploaders.
  Rows show the detected type, status and progress (download, `.vvsh` encoding,
  storing), who submitted them, the final cid (the `.vvsh` cid when one was built),
  VVSH state and any error; only the latest completed row is kept. Operators can
  add comma-separated URLs, reorder rows by dragging the grip at the left (only
  the grip starts a drag — URLs and other row text stay normally selectable; the
  up/down buttons remain the keyboard path), remove one (cancelling an in-flight
  download), and follow the running/idle state while the page polls. Video URLs
  get one automatic `.vvsh` encoding at the highest standard height that fits the
  source. Operator rows are free and accepted directly; client and auto-upload
  rows are charged to their account and wait for review when `review.enabled` is
  on. The queue is persisted in `download-queue.json`; interrupted rows return to
  `queued` after a restart, and completed rows are announced to the node's
  configured algorithm peers (a built `.vvsh` first).
- **Apify video downloader** — *Settings → Apify video downloader* can route URL
  downloads through Apify. When enabled, the provider sends the original page URL
  to the configured actor, reads the media URL from the run's default dataset and
  then downloads that media through the normal safe-fetch/ingest path; the
  original URL stays the content source and the resolved URL is never sent
  through Apify again. *Auto-configure* (on by default) uses the recommended
  `hgservices/video-downloader-converter` actor, its built-in input template
  (`{{url}}`, optional `{{name}}`) and the `videoFileUrl` result field; switch it
  off to set a custom actor ID, JSON input template and dotted result field. The
  Apify API token is stored on this node in `config.json` (the admin field is
  masked), sent only to the configured Apify API endpoint, never sent to clients
  and redacted from errors. Enabling requires the token, an http(s) API base and
  positive wait/poll numbers; custom mode also needs an actor ID, a JSON-object
  input template and a dotted result field (auto-configure ignores those custom
  fields, and a disabled hook is not validated). Runs are polled until finished
  up to *Longest Apify run wait* (600 s default; `pollMs` 3000 by default; API
  base default `https://api.apify.com/v2`). Failures (no usable result,
  failed/aborted run, wait timeout) become a failed ingest (`502` on `/v1/content/fetch`) or a failed
  queue row, and the original URL is not fetched directly. The hook applies to
  `POST /v1/content/fetch` and the Download queue; it adds no wire fields.
- **Storage backends** — local disk, S3-compatible (AWS, Cloudflare R2,
  Backblaze B2, Wasabi, MinIO, Storj, Filebase…), WebDAV (Nextcloud, rclone…),
  IPFS, read-only HTTP mirrors, other VibeShare providers (pull-through
  mirroring) and client nodes — with priorities and replication. Config reference:
  [OPERATORS.md](OPERATORS.md#storage-backends).
- **Tiers** — prices for keeping content on the node: each tier is one price for
  a size class and a duration. Any user can see a content's tier and lifecycle
  (`GET /v1/content/:cid/tier`) and spend credits to assign or extend it
  (`POST /v1/content/:cid/tier`); the *Tiers* tab assigns content in batches and
  shows per-tier counts. A tier can drive a managed storage-service job
  automatically.
- **Storage service** — jobs that pay client nodes to keep copies: the content,
  the number of copies, the term and the rewards (`upfront` on acceptance once
  the client's endpoint answers, `perRetrieval` each time this node fetches a
  chunk back, `completion` at the end of the term). Retrieval is on demand plus a
  configurable interval of endpoint tests; a client whose endpoint fails is
  removed from the job and the job reopens for another client.
- **Peering** — other content providers, with what flows each way (`send` /
  `receive` per peer): this node fetches chunks it is missing from them (each
  chunk addressed by the hash of its bytes), serves or pushes chunks to them, and
  pushes whole contents per manifest. The *Peers* tab drives manual and automatic
  sync.
- **Content URLs** — clients register URLs (or base URLs) where they host copies
  of content; this node pulls from them and pays the client per verified download.
  Accept/review is the operator's (`autoAccept` can skip it).
- **Credit transfers** — the shared minimum-sender-balance gate applies here too:
  `transfers.minSenderBalance`, default 1000, set in *Settings → Credits
  transfers*.
- **VVSH conversion** — provider-side `.vvsh` verifiable video conversion
  prefers **FFmpeg** with `libvpx-vp9` and `libopus` (`VIBESHARE_FFMPEG` when not
  on `PATH`); without it the provider uses its pinned Mediabunny/NodeAV fallback.
  Conversion is a polled job with chunked uploads, so long videos survive
  reverse-proxy timeouts. Objects uploaded for a stream (`PUT /v1/vvsh/objects/:hash`)
  and objects produced by a `/v1/vvsh/convert` job are **staged for that account
  outside content storage** (under the operating system's temporary directory), never
  in the content index or storage backends: an abandoned upload, a failed conversion
  job or a crash cannot leave permanent blobs or content without a CID. For these
  streams, only `PUT /v1/vvsh/manifest` turns them into content: it walks the
  manifest's tree, requires every object to be staged for the same account or
  already committed (otherwise `409 incomplete` with the `missing` hashes, without
  writing anything), promotes the staged objects into content storage with
  reference counts, drops the staging copies and commits the content; re-committing
  the same manifest is idempotent. A failed commit rolls back newly written objects;
  a failed conversion removes its partial staged objects immediately. Uncommitted staged objects expire
  after 24 hours and are swept on startup and during garbage collection; staged
  bytes are not counted as content or storage and do not survive container
  recreation. VVSH objects are reference-counted across every stream that uses
  them: pending streams keep their own objects hidden until accepted, deleting one
  stream keeps objects that another stream still shares, and legacy zero-reference
  VVSH trees are reconciled during garbage collection. URL-fetch auto-conversion
  (`/v1/content/fetch`) still commits its derived stream directly; a failed run's
  partial objects wait for the normal GC grace period, while the raw content it
  fetched already has its CID.

## Search algorithm node

The algorithm node decides what clients see: it lists (whitelist) or blocks
(blacklist) content ids, describes them, ranks them and answers searches. Ids it
never set are reported as *unknown*.

- **Review** — submissions and suggestions queue here for the operator (or
  auto-accept once N accounts agree); accepted suggestions merge into the
  catalog and pay the account.
- **Catalog, creators, groups, topics** — the metadata the node owns. A group is
  a creator of kind `group` (searchable, subscribable, with a member carousel);
  a topic's id is the hash of its name (`tp1…`), so content filed under it is
  found under exactly that id. Creators can link external platform accounts
  (signed with the creator key, or proposed and approved in review).
- **Ranking** — `balanced`, `hot`, `new`, `top`, `random`, or `custom` with
  **your own ranking module** (`ranking.module`, a small ES module —
  [example](../examples/ranking/ranker.mjs), [EXTENDING.md](EXTENDING.md#custom-ranking-modules)).
  Weights, freshness half-life and gravity are configurable.
- **Claims** — credit multipliers per content source: one weight per metric
  (views, likes, comments, subscribers, upvotes…) times a recency factor that
  decays to 1× as the post ages (`config.claims`).
- **Discovery crawler** — finds content on other platforms in the background:
  YouTube, PeerTube + SepiaSearch, Dailymotion, the Internet Archive, Wikimedia
  Commons, Openverse, Flickr, Mastodon, Bluesky, Lemmy, plus seeded websites
  (OpenGraph/JSON-LD media and oEmbed). It honors `robots.txt` (per URL and
  redirect, with Crawl-delay), spaces requests per host and never fetches private
  addresses. Finds land in *Review* or are listed right away; the operator's
  decisions are never overridden. The *Crawler* tab turns adapters on and off,
  runs them, adds seed sites and shows what robots.txt blocked. Loading a
  subscriptions feed also starts a bounded **subscriptions job** in the
  background: it works through the subscription list a few creators per tick,
  asking each creator's own platform for what is new (at most once per creator
  per platform every `crawler.subscriptionsJob.refreshHours` — 1 by default),
  without blocking the page. This window is separate from the general
  `crawler.creatorRefreshHours` (6 by default, used by search-triggered refreshes
  of subscribed creators), so a saved config that still has the old 6 there does
  not slow Subscriptions down; existing saved `subscriptionsJob` objects receive
  the new 1-hour field from the defaults. Every visit to the Subscriptions tab
  asks the feed afresh and queues all current subscriptions: entries already
  queued are kept, new subscribers are appended once, and the page shows whatever
  has arrived so far while the rest keeps running. One run stays within
  `crawler.subscriptionsJob` — `maxCreatorsPerRun` (24), `maxCallsPerRun` (48)
  and `maxRunSeconds` (20) by default; 0 turns the job off — and respects each
  API's daily search budget. The queue of creators still to look at is persisted,
  so a huge subscription list continues where the last run stopped (creators
  that failed come first) instead of restarting.
- **Auto-upload jobs** — clients can schedule this node to watch their
  subscriptions (creators, groups or topics), find the newest content on the
  chosen platforms, optionally transform its URLs, and submit the results to a
  provider node's download queue under a signed delegation. Jobs are created and
  managed by the account that owns them (client *Subscriptions → info → Auto
  uploader*); creating one charges `pricing.autoUpload` once (10 credits by
  default; 0 makes it free) after the delegation, authorization (`authorized:
  true`), provider reference and settings validate. A new job starts about a second
  after it is saved; after each run it waits `intervalHours` (1 by default, 1–720), taking
  up to `count` pieces per run (10 by default, 1–100); `skipNativeCid` is on by
  default,
  and an optional URL transformer runs in a sandboxed context. Jobs persist in
  `auto-upload.json`; enabled jobs re-arm after a restart, interrupted runs retry
  as a whole, and the signed delegation is stored privately and never returned by
  the job API. The provider charges the provider account named in the delegation
  for its normal download/conversion/storage work; the algorithm job fee is
  separate. The account can run a job now or delete it (stop).
- **Platform APIs** — the *API keys* tab holds credentials from the operator's
  own developer accounts (Vimeo, Twitch, YouTube, Flickr, Unsplash, Pexels,
  GIPHY, Tenor, Imgur, DeviantArt, Europeana, Reddit, Tumblr, X, Instagram,
  Spotify, Jamendo, Freesound). Each API gets a daily budget split between
  crawling and client searches. Each adapter's card also has two robots.txt
  controls: an acknowledgement (*I confirm I am only accessing my own data or
  data covered by fair use.*) and, once that is ticked, *Ignore robots.txt
  recommendations for requests made with this API key*. The bypass applies only
  to that adapter's own feed/page fetches — the shared host rate limits,
  private-address guard and redirect bounds still apply — and removing the
  acknowledgement clears the bypass. The node rejects `ignoreRobots: true`
  without `robotsAcknowledged: true` (both live under `crawler.adapters.<id>`).
- **Sources and priorities** — every source of content with its listed/pending
  counts; untick to stop crawling a source, set priorities 0–10 to weight feeds
  and search, and narrow the web crawler with site allow/deny lists.
- **Comments** — comment chains are stored here (or offloaded to a provider) with
  per-account rate limits; the *Comments* page moderates them and manages
  censored/adjacent word sets with automatic fuzzy filtering of close variants.
- **Peering** — other algorithm nodes: ask a peer for the metadata of a cid or
  link, or for new cids/links by criteria (platform, ids vs links, metrics,
  filters, newest/popular/random); exchange peer lists; push this node's catalog
  in bounded batches.
- **Credit transfers** — the shared minimum-sender-balance gate applies here too:
  `transfers.minSenderBalance`, default 1000, set in *Settings → Credits
  transfers*.

## Making it real

- Put the node behind a reverse proxy with TLS (Caddy, nginx, Traefik), set
  `publicUrl` to the address clients use and `trustProxy: true` so per-IP limits
  see real addresses. Or skip all of it and run a Tor onion service (`--onion`).
- Back up `identity.json`; the reference and every client's trust depend on it.
- The JSON-file storage suits small and medium nodes; very large catalogs would
  want a database.
- Platform adapters follow each platform's public API or feed format and
  platforms change them from time to time; each platform's developer terms are
  the operator's to follow.
- Configuration reference for everything above: [OPERATORS.md](OPERATORS.md) ·
  example configs: [examples/](../examples) · security checklist:
  [OPERATORS.md](OPERATORS.md#security-checklist).
