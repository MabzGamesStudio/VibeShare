# Running provider and algorithm nodes

This is the operator's reference: every configuration key and subsystem in detail. New here? [QUICKSTART.md](QUICKSTART.md) installs it, [NODES.md](NODES.md) orients you (admin console, storage, peering, payments at a glance), [PROTOCOL.md](PROTOCOL.md) is the wire contract and [EXTENDING.md](EXTENDING.md) covers writing extensions.

Both server node types work the same way:

```bash
vibeshare provider  --data /var/lib/vibeshare/provider  --public-url https://cdn.example.org
vibeshare algorithm --data /var/lib/vibeshare/algorithm --public-url https://feed.example.org
```

On first start a node creates in its data directory:

| File | What it is |
|---|---|
| `identity.json` | The node's key. **Back it up**: the reference (and every client's trust in it) depends on it. |
| `encryption-keys.json` | The node's encryption key pairs (ML-KEM and the ECDH halves of hybrid suites), generated for the schemes it allows. Keep private; the public keys are published in `/v1/info`. |
| `admin-token` | Token for the `/admin` dashboard and the admin API (or set `VIBESHARE_ADMIN_TOKEN`). |
| `config.json` | Everything below. Edit it, or use *Settings* in the dashboard (changes apply at once; host and port need a restart). |
| `ledger.json`, `ledger-audit.jsonl` | Accounts, balances, and an append-only log of every credit movement. |
| `payments.json` | Invoices, used transactions, vouchers (stored hashed). |
| provider: `content-index.json`, `uploads.json`, `storage-service.json`, `content-urls.json`, `downloads.json`, `download-queue.json`, `blobs/` | Content index, pending uploads, storage jobs, content URLs, downloaded copies, ordered download queue, local chunks. |
| algorithm: `registry.json`, `contributions.json`, `auto-upload.json`, `thumbnails/` | Listed/blocked content and creators, votes/suggestions/submissions, auto-upload jobs, thumbnails. |

`--config <file>` reads the configuration from elsewhere; `--port`, `--host`, `--public-url` and `--name` override it for one run.

**Deploying and upgrading.** Containers keep **all** node state under `/data`: `VIBESHARE_HOME=/data` makes the provider's data directory `/data/provider` and the algorithm's `/data/algorithm`, and the Compose/Kubernetes commands pass those `--data` paths explicitly. Keep the same persistent volume or PVC mounted at `/data` across every image pull, rebuild and rollout; never delete or recreate it to upgrade. Back up the volume/PVC before upgrading; never use `docker compose down -v` or `kubectl delete -f deploy/kubernetes/vibeshare.yaml` (it contains the PVCs). The table above lists the principal files; the complete state-file inventory, Docker Compose/Kubernetes deploy and upgrade steps, backup/restore/snapshot procedures, capacity growth, verification checklist and audit/secret notes are in [DEPLOYMENT.md](DEPLOYMENT.md). For an AI/operator quick reference see [AGENTS.md](../AGENTS.md); deployment files are in [deploy/](../deploy).

**Network.** Put the node behind a reverse proxy with TLS (Caddy, nginx, Traefik) and set `publicUrl` to the address clients use; set `trustProxy: true` so per-IP limits see real addresses. Docker Compose and Kubernetes manifests: [DEPLOYMENT.md](DEPLOYMENT.md) (quick start in [deploy/README.md](../deploy/README.md)). systemd: [examples/systemd](../examples/systemd).

**Video conversion.** Provider-side VVSH conversion prefers the `ffmpeg` executable with `libvpx-vp9` and `libopus`; set `VIBESHARE_FFMPEG=/path/to/ffmpeg` when it is not on `PATH`. The Docker image installs it. Without a usable executable/codecs the provider logs a warning and uses its pinned Mediabunny/NodeAV fallback where that native codec is available. Every rendition is encoded at its configured resolution, frame rate and bitrate into standalone WebM chunks. Uploads are indexed pieces with one client retry; conversion then runs as a polled job, so no long conversion response depends on a reverse-proxy timeout.

**Audio-only VVSH.** Any encoding row can be marked audio-only: it stores one Opus track (configurable 6–510 kbps, 128 kbps default) with no video track. Audio-only rows can be mixed freely with video rows and with other audio-only rows in one .vvsh (each has a unique id). FFmpeg conversion needs `libopus` only when every row is audio-only; any video row also requires `libvpx-vp9`. The Mediabunny/NodeAV and browser MediaRecorder fallbacks encode each row the same way. The provider validates audio rows before quoting. Audio-only metadata is stored per row (binary file format version 3; older v2 single-rendition audio-only files still parse); a mixed file's global `codecs` names the video row's codecs and `meta.audioOnly` is true only when every row is audio-only. Players use an `audio/webm` SourceBuffer for audio rows on the same `<video>` element.

**32-bit Linux.** The `linux-ia32` and `linux-armv7l` release archives are server-only distributions for the provider and algorithm nodes. They include their own Node runtime and launchers. NodeAV's native codecs do not ship for 32-bit Linux, so install FFmpeg (VP9 + Opus) before using provider conversion on those systems.

## Settings both node types share

```jsonc
{
  "name": "Example CDN",
  "description": "Shown to clients next to the node.",
  "publicUrl": "https://cdn.example.org",
  "contact": "ops@example.org",
  "terms": "https://example.org/terms",
  "host": "0.0.0.0",
  "port": 7701,
  "trustProxy": false,
  "signup": {
    "grant": 500,          // credits for every new account
    "powBits": 0,          // proof of work to open an account (16–20 slows down farming)
    "anonymous": true,     // allow token-only accounts
    "perIpPerHour": 30     // new accounts per address per hour (0 = no limit)
  },
  "peers": ["vs:algorithm:vk2…@https://feed.example.org"],   // recommended to clients
  "payments": [ … ],
  "tor": {
    "onionService": false,           // publish the node at a .onion address (see Tor below)
    "controlPort": "127.0.0.1:9051",
    "controlPassword": "",           // for HashedControlPassword; empty = cookie authentication
    "onionPort": 80,
    "outbound": "onion",             // off | onion | all: which of the node's own requests use Tor
    "proxy": ""                      // Tor's SOCKS address; empty = 127.0.0.1:9050 (or 9150)
  },
  "urlTracker": {                    // optional Ethereum URL tracker; see docs/ETHEREUM.md
    "enabled": false,
    "ethereumAddress": "",           // address or public key that owns the on-chain URL record
    "contractAddress": "",           // deployed UrlTracker contract (ethereum/UrlTracker.sol)
    "rpcUrl": "",                    // http(s) JSON-RPC endpoint; required while enabled
    "chainId": 1                     // chain where the contract is deployed (1 = Ethereum mainnet)
  }
}
```

### Tor

A node can be a **Tor onion service**: clients with Tor reach it at a `.onion` address, without
the node needing a public address, a domain or an open port. Run Tor with a control port, e.g. in
`torrc`:

```
ControlPort 9051
CookieAuthentication 1        # or HashedControlPassword (then set tor.controlPassword)
```

then start the node with `--onion` (or turn on *Settings → Publish as a Tor onion service*). The
node asks Tor for an onion service pointing at its port, keeps the service's key in
`<data>/onion-key` (mode 600) so the address never changes, and publishes it again if Tor
restarts. The dashboard's overview and the startup output show the address. Without a
`publicUrl`, the node's reference uses the onion address; with one, the onion address is also in
the node's signed info (`onion`), and clients that send everything through Tor use it. The node
user must be able to read Tor's cookie file (on Debian: add it to the `debian-tor` group).

`tor.outbound` decides which of the node's own requests go through Tor's SOCKS port: `onion`
(default) only those to `.onion` addresses, such as a provider you mirror that is an onion
service; `all` also every request to other nodes and, on algorithm nodes, the crawler (names are
then resolved by Tor; note that many sites block Tor exits); `off` none. Payment checks and
storage backends always connect directly.

### Ethereum URL tracker

Both provider and algorithm nodes can advertise their current public URL(s) through a small
Ethereum registry contract. It is **off by default** and optional; enabling it does not create
any new node state files or change the data layout. The contract source is
[`ethereum/UrlTracker.sol`](../ethereum/UrlTracker.sol), deployment instructions are in
[`ethereum/README.md`](../ethereum/README.md), and the feature overview is
[`docs/ETHEREUM.md`](ETHEREUM.md).

```jsonc
"urlTracker": {
  "enabled": false,                 // advertise urlTracker in signed /v1/info when true
  "ethereumAddress": "",            // address or secp256k1 public key; normalized to checksummed address
  "contractAddress": "",            // deployed UrlTracker contract address (0x…)
  "rpcUrl": "",                     // http(s) JSON-RPC endpoint; required while enabled
  "chainId": 1                      // chain id where the contract is deployed (1 = mainnet, 11155111 = Sepolia)
}
```

- `enabled` is false by default. Enabling requires `ethereumAddress`, `contractAddress` and
  `rpcUrl`; a disabled node may keep them empty. `chainId` is a positive integer (default 1).
- `ethereumAddress` is the address (or compressed/uncompressed secp256k1 public key) whose
  record clients read. Private keys and seed phrases are never accepted or stored. The wallet
  you connect in the admin panel must control that address.
- `contractAddress` is the single deployed `UrlTracker` contract; it can be shared by many
  nodes, each with its own address record. `rpcUrl` must be `http(s)` and matches `chainId`.
- While enabled, the node includes `urlTracker` in its **signed** `/v1/info`. It holds no
  wallet key and never sends Ethereum transactions; the admin console's panel reads the
  contract through the configured RPC and writes through the connected EIP-1193 wallet. The
  node never holds or transfers ETH.
- The record is a comma-separated URL list keyed by `ethereumAddress`; the operator sets it
  from **Settings → Ethereum URL tracker** in the admin console. The panel can still read,
  publish and lock the record when tracking is disabled but the address/contract/RPC fields
  are complete; the node only advertises the record while `enabled` is true. `setUrls` stores
  the list and updates `updatedAt` to the block timestamp; `lockEdits()` permanently disables
  further edits for that address. **The lock is irreversible**; use a new address if you need
  to change keys, and lock the old one if its key may be exposed.
- Changing URLs is an on-chain transaction; no node redeploy, config change or contract
  redeploy is needed while the address is unlocked. Only gas is paid. On-chain data is public
  and permanent; never put secrets in the URLs. The contract does not prove control of URL
  content — clients still verify the node's signed info and hashes.
- Clients opt in separately under **Nodes → Ethereum URL tracker** (off by default; contract
  override, RPC, chain id, refresh default 24 hours, trust delay default 60 minutes). A new
  on-chain URL is trusted only after the delay (`updatedAt` age) has passed. The current
  client applies only the first valid URL, leaves a node on its current URL if that URL is
  in the list, and does not fail over; to move a node, publish the new URL first and remove
  the old one from the list. See [ETHEREUM.md](ETHEREUM.md) and [CLIENT.md](CLIENT.md).
- Contract deployment, wallet setup, lock/rotation and client caching are covered in
  [ethereum/README.md](../ethereum/README.md). In containers, the only change is the
  `urlTracker` block in the node's persisted `config.json`; volatile contract data lives on
  Ethereum. See [DEPLOYMENT.md](DEPLOYMENT.md#10-ethereum-url-tracking-optional).

## Payment methods

Each entry has an `id` (unique, used in URLs), a `type`, and optionally `label`, `description`, `enabled`, `minCredits`, `maxCredits`, `invoiceMinutes`. Full examples: [examples/provider.config.json](../examples/provider.config.json).

Every node ships with **four built-in crypto options** — Bitcoin, Bitcoin Lightning, Ethereum and Monero (`id`s `btc`, `ln`, `eth`, `xmr`) — **disabled** and without an address. Turn one on under *Payments → Crypto payments (built-in)*, paste a **public address** (that is all any of them needs; an endpoint is optional and a public one is used by default) and it is offered to clients at once.

> **Never enter a seed phrase, a private key or a Monero view key anywhere in this software.** Payment methods take public addresses only, and the node **refuses to save a config that looks like it carries one** (a field named after a secret, a mnemonic-looking value, an `xprv…`, a raw `0x…` private key). An address cannot spend anything. Also keep in mind that this software is vibe-coded and may have vulnerabilities, and that VibeShare is an open source free market: **nobody should ever send a large amount of crypto to a node operator**, and credits are always cheap.

| Type | Settings | How it is checked |
|---|---|---|
| `voucher` | — | Codes from *Payments → Vouchers* (or `POST /v1/admin/vouchers`). Sell or give them anywhere. |
| `bitcoin` | `address`, `creditsPerCoin`, `confirmations`; `apiUrl` optional (Esplora — defaults to `https://mempool.space/api`) | Output to the address with the exact amount, confirmations |
| `lightning` | `mode: address \| lnbits`; address mode: `address` (a lightning address such as `you@wallet.example`); lnbits mode: `lnbitsUrl` + `invoiceKey` (invoice-scoped only); `creditsPerCoin` (per BTC) | LNbits mode: invoice created and checked through LNbits. Address mode: the payer pastes the payment hash and **you confirm the transfer in your wallet**. |
| `evm` | `address`, `currency`, `decimals`, `creditsPerCoin`; `network`, `chainId`, `confirmations`; `rpcUrl` optional (a public endpoint per chain is used otherwise); `token` for ERC-20 | Receipt over JSON-RPC: status, recipient (or ERC-20 `Transfer` log), exact amount, confirmations, block time inside the invoice window. Works on Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain… |
| `monero` | `address`, `creditsPerCoin` (per XMR) | **You confirm it**: Monero needs a view key (a private key) to check transfers, so the node never sees one. The payer sends the transaction id, the invoice waits under *Payments → Invoices*, and you check it in your wallet before approving. |
| `solana` | `rpcUrl`, `address`, `currency`, `mint` (SPL token, omit for SOL), `decimals`, `creditsPerCoin` | Balance change of the address (or its token account) equals the exact amount |
| `checkout` | `checkoutUrl` (may contain `{invoice}`, `{account}`, `{credits}`), `secret`, `format: generic \| stripe`, `creditsPerUnit`, `currency` | Signed webhook to `/v1/payments/<id>/webhook`. Stripe: point a webhook for `checkout.session.completed` there and use Payment Links with `?client_reference_id={invoice}`. Generic: HMAC-SHA256 of the body in `x-vs-signature`, body `{ eventId, invoice, amount }` — glue for Ko-fi, Gumroad, BTCPay, Coinbase Commerce, PayPal IPN… |
| `manual` | `instructions` (may contain `{invoice}`) | The payer adds a note; you approve or reject under *Payments → Invoices*. |

On-chain invoices ask for the price plus a small unique tail (≤ 0.1 %, at least 1000 base units), so a transaction identifies its invoice without memos. Every transaction is credited once, and methods that the node cannot check itself (`monero`, a Lightning address, `manual`) land in the approval queue with the payer's proof.

**Receipts.** The node signs a receipt for every invoice it issues and every payment it credits: what it asked to be paid (address, exact amount, expiry), the payer's proof of the transfer (transaction id, payment hash) and the credits granted. Clients fetch it automatically (`GET /v1/payments/invoices/:id/receipt`) and keep it on their own device, so both sides hold the same signed record. The **Payments** tab of the client (Wallet) lists them.

## Content provider

### Pricing

```jsonc
"pricing": {
  "manifest": 0,          // credits per manifest request
  "perMiB": 1,            // credits per MiB of chunks
  "freeMiBPerDay": 100,   // free download allowance per account per day
  "creatorShare": 0.2,    // share of download credits paid to the uploader's account here
  "upload": { "mode": "open", "perMiB": 0, "maxBytes": 4294967296 },   // open | paid | closed
  "overrides": { "vs1…": 0 }   // per-content price per MiB (Content → Price in the dashboard)
}
```

### Storage backends

Chunks are written to `replication` writable backends (in priority order, lower first) and read from wherever they are, falling back through every backend and finally to client nodes of the storage service. Every chunk read is checked against its hash, so backends need not be trusted.

```jsonc
"storage": {
  "replication": 2,
  "cacheMiB": 128,        // hot chunks in memory
  "cacheFetched": true,   // copy chunks read from read-only backends or clients into writable ones
  "usePeers": true,       // ask client storage for chunks no backend has
  "compression": "gzip",  // gzip | vvsh | none — default at-rest compression for new content
  "backends": [ … ]
}
```

`compression` wraps stored chunks separately (the content-addressed chunk id always names the original bytes); gzip is kept only when it makes a blob smaller, so already-compressed MP4/WebM/VP9 payloads stay raw and gzip is skipped when it would grow them. `vvsh` wraps only VVSH objects, `none` stores everything raw. The dashboard's Storage page shows each backend's resolved location, logical and actual stored bytes, and lets the operator change the default; a content's Content details tab can override the mode for that content and rewrite only objects it exclusively owns (shared chunks are left alone).

| Type | Settings | Works with |
|---|---|---|
| `local` | `path` (relative to the data directory) | Any disk or mounted volume (NFS, SMB, `rclone mount`…) |
| `s3` | `endpoint`, `region`, `bucket`, `accessKeyId`, `secretAccessKey`, `prefix`, `pathStyle` (default true) | AWS S3, Cloudflare R2 (`region: "auto"`), Backblaze B2, Wasabi, DigitalOcean Spaces, MinIO, Storj, Filebase (S3 on IPFS) |
| `webdav` | `url`, `username`, `password` | Nextcloud, ownCloud, Box, pCloud, Koofr, `rclone serve webdav` (and so Google Drive, Dropbox, OneDrive…) |
| `ipfs` | `apiUrl` (Kubo RPC), `gatewayUrl`, `authorization` | Your Kubo node, with its pinning and remote pinning services |
| `http` | `baseUrl`, `headers` | Read-only: any static host or CDN serving `<baseUrl>/<chunk id>` |
| `provider` | `ref` | Read-only: another VibeShare provider. Your node pays it from its own account there and can resell or cache its content (a pull-through mirror). |
| `memory` | — | Testing |

All backends take `id`, `priority` (default 10) and `write: false` to make them read-only. A provider pointed at a bucket another provider writes to can serve that content too: it adopts manifests from the backends on first request.

### Fetching content from a URL

`POST /v1/content/fetch` downloads an http(s) URL into the provider. It is authenticated and encrypted like every `/v1` request, so a raw `curl` is refused by the node's encryption guard; the supported command is the bundled NodeClient helper, which performs the handshake and prints the exact request and response:

```bash
npx tsx scripts/fetch-url.ts \
  --provider https://cdn.example.org \
  --url https://example.org/clip.webm \
  --name clip.webm --title "Demo clip" \
  --vvsh '{"config":{"chunkSeconds":3,"previewSplits":0,"bitrates":[{"id":"180p12","label":"180p12","height":180,"fps":12,"kbps":400}]}}'
```

The call waits for the download and, for a video, the automatic `.vvsh` conversion; that can take minutes on a long video. The provider has no HTTP request timeout, but give your own client a long enough timeout (the helper defaults to 15 minutes, `--timeout-seconds`). The body accepts `url` (required), `name`, `title`, `meta`, `createdAt` and `vvsh` (the `{ config: … }` form or its members directly). The node saves the raw response under a data-derived content id that includes the canonical `url:` source; if the bytes are a readable video it also builds a `.vvsh` using the parsed duration and the provider's VVSH defaults, with any supplied settings overriding them. Download (after the daily free allowance), paid-upload storage and VVSH conversion are charged to the requester and prechecked before anything is stored; retries of the same URL, bytes, name, metadata and VVSH settings reuse the saved records and cost nothing.

The response's `id` is the raw content id (with the source), `vvsh.id` is the generated stream (when any), and `announcements` report which configured algorithm peers listed or queued either one. For videos the `.vvsh` is announced first, so opening the URL source resolves to the chunked stream. Both wait for the operator's review unless `review.enabled` is false or a trusted algorithm peer accepts them; accepting the raw video also accepts its derived `.vvsh`.

The provider's **Download queue** (*Content → Download queue*) uses the same fetch limits, pricing and review rules. Operator rows are free and accepted directly; rows submitted by a client account or a signed auto-uploader charge the client account or the provider key account named in the delegation, and wait for review when `review.enabled` is on. A queued video gets one automatic `.vvsh` encoding at the highest standard height that fits the source. The queue is persisted in `download-queue.json`; interrupted rows return to `queued` after a restart and are retried in order.

```jsonc
"contentFetch": {
  "allowPrivateAddresses": false, // tests/intranets only; localhost, private and .local targets are refused by default
  "timeoutMs": 30000,
  "maxRedirects": 5,
  "maxBytes": 4294967296           // also capped by pricing.upload.maxBytes
}
```

Every redirect is re-validated against the private-address rules. The endpoint is not an open proxy.

### Encoder (FFmpeg and GPU)

The provider converts VVSH with a Node-side FFmpeg when available and falls back to Mediabunny. The dashboard's Overview shows the effective executable, whether the required VP9/Opus encoders exist, and whether a hardware VP9 encoder actually passes a test encode; **Configure** opens a modal to set the FFmpeg path and the mode (`auto`, `cpu`, `gpu`). Hardware encoding is used only after a real test encode succeeds and automatically falls back to CPU if a conversion fails; VAAPI/QSV need a Linux DRM render node and NVENC needs NVIDIA drivers. When FFmpeg is absent the Mediabunny fallback remains.

```jsonc
"encoder": { "ffmpegPath": "", "mode": "auto" }  // empty path: VIBESHARE_FFMPEG, then ffmpeg on PATH
```

Conversion progress is reported from FFmpeg's `-progress` stream while each rendition encodes, so the client shows live provider processing rather than waiting for the whole job to finish.

### Storage service: paying clients to store data

Client nodes take your **jobs** and host the data at their own data hosting URLs (created in the client's *Earn → Provider jobs* wizard or uploaded with its *URL jobs* card) — your node then gets the full retrieved data from the URL. The desktop daemon can also keep the chunks itself and answer tasks over its own long poll. You choose what to store, for how long, and what it pays:

```jsonc
"storageService": {
  "enabled": true,
  "challengeIntervalSeconds": 900,   // proof-of-storage challenge per assignment
  "minPassRatio": 0.8,               // challenges to pass for the completion reward
  "offlineGraceSeconds": 120,        // missed polls after this count as failed challenges
  "taskTimeoutSeconds": 30,
  "auto": {                          // a job for every new upload
    "enabled": false,
    "replicas": 2,
    "durationDays": 30,
    "rewards": { "upfront": 5, "perRetrieval": 1, "perChallenge": 1, "completion": 20 },
    "requireIdentity": false         // only key-based accounts may take the job
  }
}
```

Jobs for tiered content are opened by the tier plan itself — every tier row in *Tiers* carries its own job settings: upfront credits, per-MiB retrieval (scaled to the content's size), end-of-term reward, maximum latency in ms, the retrieval cadence in minutes (0 = off) and the failed requests before a URL counts as failed. There are no challenge options — retrieval is the URL: the full data is fetched from each holder's URL (challenge settings keep their configuration defaults). Manual jobs come from *Content → Storage job*. When your backends miss a chunk, the provider asks the holders for it at the URL that serves the full retrieved data and pays `perRetrieval`. Stored data is only ever verified at the users' **URLs**: *Test storage job* walks each user's URL list in order — the first URL whose bytes match the content id wins and moves to the top of that user's list, failing URLs count failed requests (yellow `failed`), and a user whose URLs all fail is red `failed` and out of the job. Jobs with a *Retrieval every* setting run the same walk automatically.

## Search algorithm node

### What it shows

- **Catalog** — the catalog itself opens on a click; hovering the tab opens its menu, and a dot marks the tab while a group or topic suggestion is waiting:
  - **Catalog** — content ids you set are `listed` (whitelist) or `blocked` (blacklist) with a reason; every other id is `unknown` to clients. Edit title, description, format, age rating, topics, tags, language and creator. *Forget* returns an id to unknown.
  - **Creators** — people, companies and groups. Creators whose id is a key (`vk2…`, or a legacy `vk1…`) are proven by manifest signatures or a `creatorProof` on submission. Blocking a creator hides all their content.
  - **Groups** — a group is a list of existing content creators, kept as a creator of kind `group` (membership is binary: a creator is in it or not, with no linking between creators). Create one with an id and a name, then add and drop its members from its row by searching creators. Its page behaves like a creator page — it is searched, subscribed to and shown the same way — and, under its members' carousel, lists the content of every member together (`GET /v1/groups/<id>`). Users may ask for a name, a description, links, a group image, or members to add or drop: every request waits in *Waiting for review* until you accept it (which applies it all at once and pays the suggesting account `rewards.acceptedSuggestion`) or delete it. Blacklisting a group hides everyone in it.
  - **Topics** — a topic is a category of content, not a list of creators. Its id is a hash of its name (`tp1…`), never the name itself, so a rename never breaks the content filed under it: content carries the topic id (`topicIds`, filled from the topic names operators and submissions set). Users bring topics (`POST /v1/topics`), which stores the name and its hash id and pays nothing; you can add one here too, with a description and a state (listed/blocked). The table shows every topic with its id and how much listed content carries it; descriptions and icons users suggest wait in *Waiting for review*, where accepting stores them and pays the account.
- **Review** — submissions from creators (with thumbnail and the creator's metadata; you can edit before listing) and suggestions from users (tags, topics, format, rating, reports — each with reasons and timestamps). Accepted suggestions are kept as evidence clients can see.
- **Import** — queue everything a provider's catalog lists for review.

### Policy, pricing and rewards

```jsonc
"pricing": { "feed": 0, "search": 0, "lookup": 0, "submission": 0, "autoUpload": 10 },   // credits per request; autoUpload = one-time auto-uploader job fee
"rewards": {
  "vote": 1, "voteDailyCap": 50,      // first vote on each item, up to N rewarded votes a day
  "acceptedSuggestion": 10,            // to everyone who made an accepted suggestion
  "requireIdentity": false,            // only key-based accounts earn
  "autoAcceptAgreement": 3             // accept when N accounts suggest the same (0 = by hand)
},
"policy": {
  "maxRating": "nsfw",                 // never serve above this (e.g. "13+" for a family node)
  "defaultMaxRating": "18+",           // when the client sends no preference
  "autoListSubmissions": false         // list submissions without review
},
"topics": ["science", "learning", …],
"pageSize": 24
```

### Ranking

```jsonc
"ranking": {
  "strategy": "balanced",        // balanced | hot | new | top | random | custom
  "weights": { "quality": 1, "recency": 1, "preference": 1.5, "discovery": 0.3 },
  "halfLifeHours": 72,           // freshness halves every N hours
  "gravity": 1.5,                // how fast "hot" items sink
  "module": "/etc/vibeshare/ranker.mjs",   // for "custom"
  "description": "Shown to clients."
}
```

- `balanced`: weighted sum of approval (smoothed likes ratio), freshness, match with the viewer's favourite topics and a seeded random term for discovery (stable across pages).
- `hot`: votes over age, Hacker-News style. `new`: newest first. `top`: Wilson lower bound of approval. `random`: seeded shuffle.
- `custom`: an ES module whose default export receives the entries that passed the viewer's filters and returns them sorted, or `{ [id]: score }`. It may be async — call your own recommendation service. See [examples/ranking/ranker.mjs](../examples/ranking/ranker.mjs).

### Discovery (crawler)

The crawler fills the catalog with content from other platforms. It is on by default; the *Crawler* tab of the dashboard shows each adapter's runs, finds and errors, the hosts it talked to and what their `robots.txt` blocked, and lets you pause it, run an adapter now, add seed sites and edit the discovery queries.

The **Subscriptions** tab under *Catalog* in the dashboard is the curator's fetch queue. It lists the creators (and groups, expanded to their members) whose newest content should be looked up on every linked platform, with a per-platform status (done, pending, or the error), the current run and the remaining platform budgets. Rows can be added from the creator/group pickers, removed, or dragged into the order the background job should follow; the order is persisted. A creator stays in the queue when a platform lookup has not completed — a refresh-window skip, an exhausted daily budget, a network failure or an API error — and is removed only after every platform lookup for it succeeds (or when its record has no platform to ask). The bounded job's limits (`crawler.subscriptionsJob`: `maxCreatorsPerRun`, `maxCallsPerRun`, `maxRunSeconds`, `refreshHours`) are shared with the subscriptions feed.

```jsonc
"crawler": {
  "enabled": true,
  "userAgent": "VibeShareBot/0.1 (+https://github.com/MabzGamesStudio/VibeShare)",  // matched against robots.txt groups
  "concurrency": 2,              // adapters working at once
  "pauseMs": 4000,               // between two units of work
  "hostDelayMs": 2000,           // between two requests to one host (more when its robots.txt asks for a Crawl-delay)
  "timeoutMs": 15000,
  "maxEntries": 20000,           // discoveries kept; the oldest unvoted ones are pruned first
  "autoList": true,              // list finds right away, or keep them "pending" in Review
  "defaultRating": "13+",        // for finds whose platform does not flag adult content
  "queries": ["science", "music", "nature", …],   // searched on platforms that have search
  "learnFromSearches": true,     // client searches become queries too
  "searchPlatforms": true,       // also search the platforms when a client searches (first page only)
  "searchTimeoutMs": 3000,       // how long a client search waits for them (results are cached)
  "searchCacheMinutes": 30,
  "allowPrivateAddresses": false,
  "apiDelayMs": 250,             // between two calls to one platform API
  "blockedSources": [],          // sources never crawled, e.g. ["tiktok", "x"] (see Sources below)
  "sites": { "allow": [], "block": [] },   // web crawler: only these sites (empty = any) / never these sites
  "adapters": {
    "youtube":     { "enabled": true, "channels": ["UCLA_DiR1FfKNvjuUpBHmylQ", …], "apiKey": "", "dailyLimit": 10000, "searchShare": 0.5 },   // channel feeds; search needs a Data API key
    "peertube":    { "enabled": true, "instances": ["https://framatube.org", "https://tilvids.com"], "searchIndex": "https://sepiasearch.org" },
    "dailymotion": { "enabled": true },
    "archive":     { "enabled": true },
    "wikimedia":   { "enabled": true },
    "openverse":   { "enabled": true },
    "flickr":      { "enabled": true, "tags": ["landscape", "nature", …], "apiKey": "" },   // public tag feeds; search with an API key
    "mastodon":    { "enabled": true, "instances": ["https://mastodon.social"], "tags": ["photography", "art", …] },
    "bluesky":     { "enabled": true },
    "lemmy":       { "enabled": true, "instances": ["https://lemmy.world"] },
    "web":         { "enabled": true, "seeds": ["https://example.org/videos/"], "maxDepth": 2, "sameSite": true },
    "vimeo":       { "enabled": true, "accessToken": "", "dailyLimit": 1000, "searchShare": 0.5 },
    "reddit":      { "enabled": true, "clientId": "", "clientSecret": "", "subreddits": ["EarthPorn", "pics", …] },
    …                            // every platform API below, with its credentials, dailyLimit and searchShare
  }
},
"sources": { "priorities": { "vibeshare": 10 } }   // 0 (hidden) – 10; sources not named here are 5
```

- **Manners.** Every URL — and every redirect — is checked against the host's `robots.txt` (RFC 9309: the most specific rule wins, `Allow` wins ties, wildcards; a missing robots.txt allows everything, an unreachable one blocks everything for a while). Requests to a host are spaced by `hostDelayMs` or its Crawl-delay, responses are size-limited, and private and local addresses are never fetched.
- **What a find becomes.** Its id is the platform source (`yt:…`, `peertube:host/uuid`, `ig:reel/…`, `url:…`), so clients play it from the platform: its media file when the platform offers one, its embedded player otherwise. Formats come from the platform and the media's shape (portrait video is a short video), ratings from the platform's sensitive/adult flags (otherwise `defaultRating`), topics from the words of the title and description.
- **Your decisions win.** Content you listed, blocked or edited is never changed by the crawler; it only adds what is missing (a thumbnail, a media link). Bulk-list or block pending finds from the catalog.
- Set `"enabled": false` to run a hand-curated node.

### Platform APIs

Platforms that only allow automated access through their official API are crawled with credentials from your own developer account. Paste them in the dashboard's *API keys* tab (or under `crawler.adapters.<id>` in `config.json`); an API without its credentials does nothing. Each API card links to the place to get them.

| Adapter | Credentials | Default daily budget | Finds |
|---|---|---|---|
| `youtube` | `apiKey` (YouTube Data API v3) | 10 000 units (a search costs 100) | videos and shorts matching the queries; channel feeds work without a key |
| `flickr` | `apiKey` | 3 000 | photos matching the queries; tag feeds work without a key |
| `vimeo` | `accessToken` (public scope) | 1 000 | videos |
| `twitch` | `clientId`, `clientSecret` | 5 000 | live channels and videos of matching categories |
| `unsplash` | `accessKey` | 1 000 | photos |
| `pexels` | `apiKey` | 600 | photos and videos |
| `giphy` | `apiKey` | 1 000 | GIFs |
| `tenor` | `apiKey` (Google Cloud key with the Tenor API) | 5 000 | GIFs |
| `imgur` | `clientId` | 5 000 | images and videos |
| `deviantart` | `clientId`, `clientSecret` | 2 000 | artwork (mature works are skipped) |
| `europeana` | `apiKey` | 5 000 | images, video and sound from European museums and archives |
| `reddit` | `clientId`, `clientSecret`, `subreddits` | 5 000 | images, videos and links to platforms from the subreddits and from searches |
| `tumblr` | `apiKey` (OAuth consumer key) | 4 000 | photo and video posts with matching tags |
| `x` | `bearerToken` | 100 | posts with photos and videos (search access depends on your X API tier) |
| `instagram` | `accessToken`, `userId`, `hashtags` | 100 | top media of hashtags (Instagram Graph API hashtag search; needs a professional account and app review) |
| `spotify` | `clientId`, `clientSecret`, `market` | 5 000 | tracks and podcast episodes |
| `jamendo` | `clientId` | 1 000 | Creative Commons music |
| `freesound` | `token` | 2 000 | sounds |

- **Budgets.** `dailyLimit` counts calls (YouTube: quota units) per UTC day; set it within the platform's own limit. `searchShare` (0–1, default 0.5) is the part kept for client searches: the crawler stops at `dailyLimit × (1 − searchShare)`, while searches may use the whole budget. When a client searches and the API still has budget, the platform is searched too (with `searchPlatforms` on) and what it returns is added to the catalog.
- **Rate limits.** Calls to an API are spaced by `apiDelayMs`. When a platform answers 429, the API is paused for as long as its `Retry-After` says (an hour otherwise), crawling and searching alike. Usage and pauses are shown on each API card.
- **Tokens.** APIs with a client ID and secret (Twitch, DeviantArt, Reddit, Spotify) get an app token from the platform and reuse it until it expires. Credentials are only ever sent to the API they belong to.
- **Terms.** Each platform's developer terms apply to your use: attribution, how long results may be kept, and some APIs (Instagram's hashtag search, higher X tiers, TikTok's Research API) need approval first. Platforms whose terms do not allow this kind of use are not included.

### Sources and priorities

The *Sources* tab lists every source of content — VibeShare (content published on providers) and each platform — with how many of its items are listed or pending.

- **Crawl.** Untick a source to block it (`crawler.blockedSources`): its adapter stops, links to it are no longer followed or identified, its hosts are never fetched, nothing more from it is added, and what was found there before is left out of feeds and search (content you added yourself stays).
- **Priority.** 0 to 10 (`sources.priorities`), 5 when not set and 10 for VibeShare. Within a source the ranking's order is kept; between sources, every step above 5 moves items up and every step below moves them down — at 10, an item ranks where one ten times further down the list would. Priority 0 leaves the source out of feeds and search altogether.
- **Sites.** `crawler.sites.block` lists sites that are never fetched, not even through a platform's API; `crawler.sites.allow`, when not empty, limits the web crawler to the sites on it. A name covers its subdomains.

## Security checklist

- Keep `identity.json`, `encryption-keys.json` and `admin-token` private (they are written with mode 600).
- Serve over HTTPS; clients pin your key, but TLS protects tokens in transit.
- Turn on `powBits` and `perIpPerHour` if you hand out signup credits.
- Use read-only backends (`write: false`) for storage you do not control.
- Back up the data directory: the ledger is your users' money.
- For Ethereum URL tracking: keep the wallet's seed phrase/private key off the node and out
  of the node backup; the contract holds no ETH and needs no node-side key. Lock an address
  immediately if its key is exposed, then move to a new wallet/address. Remember that URL
  records are public and permanent on-chain.

## See also

[QUICKSTART.md](QUICKSTART.md) · [NODES.md](NODES.md) · [CLIENT.md](CLIENT.md) · [ETHEREUM.md](ETHEREUM.md) · [PROTOCOL.md](PROTOCOL.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [EXTENDING.md](EXTENDING.md) · [INDEX.md](INDEX.md)
