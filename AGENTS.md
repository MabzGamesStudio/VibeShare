# AGENTS.md — AI and operator guide to VibeShare

Read this before changing, running or deploying the repository. It is the short,
durable orientation for an AI agent or a new operator. The full operator reference is
[docs/OPERATORS.md](docs/OPERATORS.md), the code map is
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), deployment procedures are in
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), building/releasing is in
[docs/BUILDING.md](docs/BUILDING.md), optional Ethereum URL tracking is in
[docs/ETHEREUM.md](docs/ETHEREUM.md) and [ethereum/README.md](ethereum/README.md), and
every document is indexed in [docs/INDEX.md](docs/INDEX.md).

## 1. What this repository is

VibeShare is a decentralized content network in TypeScript (ESM, Node.js 22+). One
repository contains three node types plus the GUI/desktop clients. The client also runs
in mobile browsers through the static web client; there is no native iOS/Xcode app or
`.ipa` build.

| Node | Code | Default port | Role | Container data directory |
|---|---|---|---|---|
| **Client** | `src/client/`, `gui/`, `desktop/` | 7700 (local GUI/API only) | User's keys, credits, node list, library; verifies every manifest/chunk; streams, publishes, votes. Also runs as the static web client in desktop and mobile browsers. | not a server deployment |
| **Content provider** | `src/provider/` | 7701 | Stores content (local disk, S3, WebDAV, IPFS, mirrors, peers, client storage), serves chunks, issues credits, runs tiers and the storage service. | `/data/provider` |
| **Search algorithm** | `src/algorithm/` | 7702 | Lists/blocks content ids, owns metadata, ranks, answers feeds/searches, runs the crawler, comments, creators/groups/topics. | `/data/algorithm` |
| **Demo** | `src/demo/` | 7700–7702 | Provider + algorithm + client with sample content. | host app-data |

Both server node types build on `src/node/` (`BaseNode`, identity, admin auth,
accounts/ledger, payments, moderation, traces) and `src/shared/` (wire types, content
ids, crypto, HTTP/JSON store, encryption, VVSH). `src/shared/` is browser-safe except
`src/shared/node/`; the browser boundary is enforced by tests. Keep Node-only imports
out of browser-safe modules.

Source entry point: `src/cli.ts` → `dist/cli.js` → `vibeshare <client|provider|algorithm|demo|info>`.
The GUI (React/Vite) is in `gui/`: `index.html` is the client, `admin.html` is the node
admin console. Both build to `gui/dist/`; the static web client is built from
`gui/src/web/` and written to the checked-in `distribution/web/`. `ethereum/` holds the
optional URL-tracker Solidity contract and deployment guide; the shared ABI/helpers are
in `src/shared/ethereum.ts`. Output locations, how the admin page is built/served and why
a container can keep an old "page built" stamp are explained in
[docs/BUILDING.md](docs/BUILDING.md).

## 2. Commands an agent needs

Run from the repository root. The GUI has its own `package.json`/lockfile.

```sh
# Install
npm ci
npm --prefix gui ci

# Type-check everything (root, tests, GUI)
npm run typecheck

# Full test suite (node:test via tsx; --test-force-exit and a 3-minute per-test timeout); long
npm test

# Targeted test(s)
npx tsx --test tests/provider/compression.test.ts
npx tsx --test tests/shared/noderef.test.ts tests/shared/units.test.ts

# Build: dist/ (nodes/CLI), gui/dist/ (client + admin GUI), distribution/web/ (static web client)
npm run build
npm run build:node      # only tsc -> dist/
npm run build:gui       # only gui/ -> gui/dist/ (client + admin)
npm run build:web       # static web client -> distribution/web/ (checked in)

# Run from source (no build needed for the TS entry; GUI may need a build)
npm run demo            # demo network; add -- --open for the browser
npm run client          # client
npm run provider
npm run algorithm

# Run a built CLI
node dist/cli.js --help
node dist/cli.js info --data /path/to/provider-or-algorithm

# Regenerate client API types when `src/client/api.ts` changes
npm run generate:api
```

- `npm run typecheck` includes the GUI; `npm run build` compiles the server, type-checks
  the GUI and bundles the GUI and static web client. Artifacts are `dist/`, `gui/dist/`,
  `distribution/web/`. `gui/dist/` and `dist/` are git-ignored; `distribution/web/` is
  committed and CI fails if it differs from a rebuild. A local build never updates a
  running container or a published image. See [docs/BUILDING.md](docs/BUILDING.md).
- `npm test` runs `tsx --test --test-force-exit --test-timeout=180000 'tests/**/*.test.ts'`;
  CI also sets a 30-minute job timeout, so a hung test/file is reported and exits rather
  than holding a worker for six hours. Fix the underlying open handle/test when one hangs.
- Releases run on a pushed `v*` tag or by hand via the **Release** workflow's optional
  `tag` input (default `v<package.json version>`); see [docs/BUILDING.md](docs/BUILDING.md)
  and [`.github/workflows/release.yml`](.github/workflows/release.yml).
- The working tree may contain concurrent human/agent changes. Inspect `git status` and
  `git diff` before editing; do not reset, discard or overwrite unrelated changes.
- Do not create commits, branches, tags, releases, pushes, image builds or deploys unless
  the human explicitly asks. There is no agent commit-message convention: leave changes
  in the working tree for review. (This is the repository's commit policy for AI help —
  "no commit convention" means **do not commit automatically**.)

## 3. Data directories and what must never be deleted

Runtime data is controlled by `VIBESHARE_HOME` (default `/data` in the container) and
`--data <dir>` (overrides default). `defaultDataDir(kind)` gives
`$VIBESHARE_HOME/<kind>`, hence `/data/provider` and `/data/algorithm` in containers.
The Compose file and Kubernetes manifests pass `--data /data/provider` and
`--data /data/algorithm` explicitly; they match those defaults. The CLI's
`vibeshare info --data <dir>` prints a node's reference and admin token. `--config <file>`
moves `config.json` out of the data directory — if used, keep that file persistent and
backed up too.

**Never delete or recreate a node data volume/PVC to upgrade, reset or troubleshoot.**
The data directory is the node's identity, reputation, balances, config, hosted content
and registry. Losing it makes a new node with a new reference; clients that trusted the
old reference will reject it.

State inventory (paths relative to each node's data directory; see
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#1-what-runs-and-where-state-lives) for the full
table):

- **Both nodes:** `identity.json` (critical key), `encryption-keys.json` (critical),
  `admin-token`, `config.json`, `ledger.json`, `ledger-audit.jsonl`, `payments.json`,
  `moderation.json`, `onion-key` (if onion enabled), `traces.jsonl` (if tracing on).
- **Provider:** `content-index.json`, `blobs/` (default local backend), `uploads.json`,
  `storage-service.json`, `tiers.json`, `content-urls.json`, `downloads.json`,
  `download-queue.json` (ordered Download queue; in-flight rows requeue and resume),
  `suggestions.json`, `reports.json`, `removals.json`, `dev-host.json` (dev only).
- **Algorithm:** `registry.json`, `thumbnails/`, `contributions.json`, `blooms.json`,
  `comments.json`, `censorship.json`, `crawler.json`, `removals.json`, and
  `auto-upload.json` (algorithm-only, created lazily on first save: job definitions,
  schedules, last-run summaries and private signed delegations; enabled jobs re-arm from
  their persisted schedule on start and an interrupted run is retried as a whole).

All of these must stay inside the single volume/PVC mounted at `/data` (or be separately
persisted/backed up if configured elsewhere). A provider local backend path that is
absolute outside the data dir is **not** on the volume; external S3/WebDAV/IPFS data is
likewise not in the volume and needs its own backup. The state files are small JSON
documents (atomic temp-file + rename writes), plus `blobs/`, `thumbnails/` and the JSONL
logs. In-memory caches, active VVSH conversion jobs/in-flight requests, the `memory`
storage backend, and the container writable layer/`/tmp` are ephemeral by design.
Persisted storage-service jobs, tier assignments, crawler queues, the provider
Download queue (`download-queue.json`) and the algorithm's auto-upload jobs
(`auto-upload.json`) continue after a restart. In-flight provider download rows are
reset to queued and retried in order; enabled auto-upload jobs re-arm from their
persisted `nextRunAt`, and a run interrupted mid-request is retried as a whole (not
resumed URL-by-URL; the provider queue then handles the actual downloads). Work without
a durable queue row (for example an individual in-progress encoding/request) starts over
or is retried by the client. Provider VVSH staging for uncommitted `.vvsh` objects lives
under the OS temp directory (outside `/data`), expires after 24 h, and is neither
content nor backed up; it is lost across container recreation.

**Ethereum URL tracking adds no node state files.** Its optional `urlTracker`
(`enabled`, `ethereumAddress`, `contractAddress`, `rpcUrl`, `chainId`) lives in each
node's `config.json`; the contract and URL records live on Ethereum; the client's cache
lives in the client's own settings. The node advertises `urlTracker` in signed
`/v1/info` only while enabled, never stores a wallet private key/seed phrase and never
signs Ethereum transactions. Contract: `ethereum/UrlTracker.sol`; deployment/wallet
guide: `ethereum/README.md`; overview: `docs/ETHEREUM.md`; runbook:
`docs/DEPLOYMENT.md#10-ethereum-url-tracking-optional`. The contract holds no ETH
(only gas is spent), on-chain data is public, and `lockEdits()` is irreversible.

Container layout in brief: the Docker image sets `VIBESHARE_HOME=/data`, runs as
uid/gid 1000 (`node`), installs FFmpeg and declares `VOLUME /data`. Docker Compose uses
named volumes `provider-data` and `algorithm-data` at `/data`; Kubernetes uses PVCs
`vibeshare-provider-data` and `vibeshare-algorithm-data` at `/data`. A new image/container
must be started with the **same** volume/PVC names. The image never migrates or deletes
the data. Do not use `docker compose down -v`, `docker volume rm`/`prune`,
`docker system prune --volumes`, or `kubectl delete -f deploy/kubernetes/vibeshare.yaml`
(its PVCs are in the file), and do not delete the Kubernetes namespace; each destroys
state. Never copy one node's `identity.json` onto another node's volume.

## 4. Deployment files and upgrade safety

| Path | Purpose |
|---|---|
| [Dockerfile](Dockerfile) | Image for both server node types (`node dist/cli.js`, FFmpeg, `/data`, uid 1000). |
| [docker-compose.yml](docker-compose.yml) | Provider + algorithm, named volumes, explicit `--data`, `stop_grace_period: 30s`, image tag via `VIBESHARE_IMAGE`. |
| [deploy/docker.env.example](deploy/docker.env.example) | Optional `.env`: pin `VIBESHARE_IMAGE`, set `PUBLIC_HOST`. Copy to `.env` (git-ignored). |
| [deploy/kubernetes/vibeshare.yaml](deploy/kubernetes/vibeshare.yaml) | Provider and algorithm PVCs, Deployments (1 replica, `Recreate`), ClusterIP Services, probes, non-root/read-only security contexts. No Ingress/Secrets. |
| [deploy/kubernetes/README.md](deploy/kubernetes/README.md) | Kubernetes assumptions, apply/verify, snapshot/tar backup and PVC-retention warnings. |
| [deploy/README.md](deploy/README.md) | Deployment file map and quick starts. |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Full deploy/upgrade/backup/restore/scale runbook, verification checklist, audit/secret notes. |

Mandatory upgrade rules:

1. Back up both `/data` directories (or PVC snapshots) before changing versions; test a
   restore into a temporary volume/PVC. Backups contain secrets — encrypt, restrict,
   keep off-host, never commit.
2. Keep the same volume/PVC mounted at `/data` and the same `--data`/`claimName` values.
   `docker compose down` without `-v` is safe; `down -v` is not.
3. Pin and record the image tag/digest. Docker Compose: `VIBESHARE_IMAGE` in `.env`; K8s:
   the two `image:` values. Registry upgrade: `docker compose pull provider algorithm &&
   docker compose up -d --no-build` (or `kubectl apply -f deploy/kubernetes/vibeshare.yaml`).
   Source build: `docker compose build --pull provider algorithm && docker compose up -d
   --no-build` (first start: `docker compose up -d` still builds automatically).
4. Kubernetes: keep `replicas: 1`/`Recreate`; scale down before offline tar backup/restore
   (RWO volume). `kubectl apply -f` with a new image tag does not touch PVCs. Never
   `kubectl delete -f` to upgrade. If using `:latest`, `kubectl rollout restart` is
   needed; prefer immutable tags/digests.
5. After the upgrade, verify the node **reference is unchanged**, the admin token works,
   `/v1/info` probes return 200, ledger/accounts and content/registry counts are intact,
   and provider storage backends report `ok`. Use `/v1/admin/status` (admin token) and
   the admin UI. Do not distribute a changed reference as the old node.
6. Run **one node process per data directory**. Never set provider/algorithm replicas
   above 1 or run Compose with `--scale provider=2`; scaling out means additional nodes
   with separate volumes and identities.
7. Public HTTPS deployments: set `publicUrl` to the external origin, put a TLS reverse
   proxy in front, set `trustProxy: true`; the Compose default `PUBLIC_HOST` makes
   `http://<host>:<port>` URLs. K8s Services are ClusterIP; add Ingress/LoadBalancer and
   edit the `PUBLIC_URL` placeholders.
8. No secrets in manifests or `.env`: the K8s YAML intentionally has no tokens/secrets;
   nodes generate `admin-token` under their data directory. `VIBESHARE_ADMIN_TOKEN` is an
   optional override; if used, supply it via Kubernetes Secret/Docker secret. Backups and
   logs are sensitive (startup logs print the admin token).
9. Scaling storage: Docker named volumes have no Compose size field (grow the host/Docker
   disk or use external backends); K8s PVCs can be expanded only if the StorageClass allows
   it and can never shrink. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for snapshot,
   expansion and restore-test procedures.

## 5. Admin UI and operator surfaces

Admin console: `<public-url>/admin` (locally `http://127.0.0.1:<port>/admin`), login with
the admin token from the startup logs, `<data>/admin-token`, or
`node dist/cli.js info --data <data>`. `/v1/info` is public and used for readiness
probes; `/v1/admin/*` requires the token and is exempt from the encrypted-node guard.
The console is built into `gui/dist/admin.html`; the Docker image copies `gui/dist` to
`/app/gui/dist` and serves `/admin` from there. The header's `page built <timestamp>` is
the Vite build time, not the deploy/start time. Rebuild and recreate the container (or
roll out the new image) after an admin change; `npm run build` alone does not update a
container. Diagnostics are in [docs/BUILDING.md](docs/BUILDING.md).

Provider tabs:

- **Overview** — node info, storage/encoder status.
- **Content** — Content list and details, plus the submenu **Add locally**, **Client
  suggestion**, **Review** (pushed content/review queue), **Delete review**, and
  **Download queue** (ordered URL downloads submitted by the operator, clients or
  auto-uploaders; persisted in `download-queue.json`, reordered/removed in the tab).
  Content details includes chunks, storage tier/media, suggestions, storage jobs and
  **Storage compression** (at-rest compression policy and apply).
- **Storage** — **Storage backends** (resolved locations, actual/logical bytes,
  compression, at-rest default) and **Storage Jobs**.
- **Tiers** — tier definitions and assignments.
- **Peers** — peering & sync, algorithm search-node peers.
- **Accounts** — accounts, balances, moderation.
- **Payments** — payment methods, invoices, vouchers.
- **Tracing** — local trace log.
- **Settings** — General, Video encoding, Prices and storage (download/storage
  pricing), Rewards, Content URLs, Storage service, Credits/Transfers, Encryption,
  Logging and tracing, and **Ethereum URL tracker** (enable/advertise, Ethereum address
  or public key, contract address, RPC URL, chain id, plus the wallet panel to publish
  and lock the node's URL record).

Algorithm tabs:

- **Overview**; **Review** (Submissions, Suggestions, Content for creators, Creator icons,
  Account links without the creator key, Delete review); **Catalog** (Catalog,
  Subscriptions, Creators, Groups, Topics); **Claims**; **Peers**; **Crawler**;
  **API keys**; **Sources**; **Comments**; **Accounts** (Moderation); **Payments**;
  **Tracing**; **Settings** (General, Ranking, Prices, Rewards, Policy and creators,
  Discovery, Peering, Seen-content filters, Comments, Console, Credits/Transfers,
  Encryption, Logging and tracing, and **Ethereum URL tracker** with the same fields
  and wallet panel as the provider). The auto-uploader's one-time job fee is the
  algorithm config key `pricing.autoUpload` (default 10 credits; configure it in
  `config.json` or via the config API — it may not appear in the Settings form yet).

**Ethereum URL tracking surfaces:** both node kinds have **Settings → Ethereum URL
tracker** (fields above plus an EIP-1193 wallet panel to read/write the contract's
comma-separated URL record and optionally lock it). The panel can still read/publish/lock
the on-chain record when the fields are complete but tracking is disabled; only advertising
in signed info depends on `enabled`. It is optional/off by default and holds no wallet key.
On the client side, the **Nodes** tab has an **Ethereum URL
tracker** card (off by default: optional contract address override, RPC URL, chain id,
refresh interval default 24h, trust delay default 60m, optional wallet for reads, Check
now and per-node cache/status with Pending trust). Clients cache records in client
settings, not on the node. The admin wallet account must match the node's
`ethereumAddress`. `lockEdits()` is irreversible; use a new address and lock the old one
if a key is exposed. The contract holds no ETH (only gas) and on-chain URLs are public
forever. Clients apply the first valid URL only and leave a node on its current URL if
that URL appears anywhere in the list; a new URL is trusted only after the trust delay.
To move a node, publish the new URL first, remove the old URL from the list and keep the
old host serving until clients refresh and the delay passes.

The **Subscriptions modal** (batch URL download plus the auto-uploader form) is a
**client app** feature under *Subscriptions*, not an operator-admin tab. Auto-upload jobs
are owned by algorithm nodes; URLs they submit reach providers through the provider
Download queue. The algorithm's auto-upload jobs live in `/data/algorithm/auto-upload.json`
(created lazily on the first saved job; the private signed delegation is stored there and
never returned by safe API views). The only auto-upload fee is the algorithm node's
one-time `pricing.autoUpload` on job creation (default 10 credits); the provider has no
separate auto-upload fee and bills its normal download/conversion/storage costs.

Node config can be edited in **Settings** (persisted to `config.json`) or in the JSON
file. `host`/`port` changes need a restart. `publicUrl` affects the node reference — change
it deliberately. The admin token is also accepted by the admin API; avoid exposing
`/admin` without TLS on public nodes.

## 6. Where to read next

1. [docs/INDEX.md](docs/INDEX.md) — all documentation and quick answers.
2. [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Docker/Kubernetes deploy, upgrade, backup,
   restore, PVC retention, verification, audit/log and secrets notes.
3. [docs/BUILDING.md](docs/BUILDING.md) — build outputs, admin page build/serve path,
   build stamp/stale header diagnosis, static client/favicon, release tags and CI.
4. [deploy/README.md](deploy/README.md) and
   [deploy/kubernetes/README.md](deploy/kubernetes/README.md) — deployment file map and
   cluster-specific assumptions.
5. [docs/OPERATORS.md](docs/OPERATORS.md) — every config key, Tor, payment methods,
   storage backends/service, crawler and platform APIs.
6. [docs/ETHEREUM.md](docs/ETHEREUM.md) and
   [ethereum/README.md](ethereum/README.md) — optional Ethereum URL tracking: contract,
   deployment (Remix/Hardhat/Foundry), node Settings, wallet publishing/locking and
   client cache/trust-delay behavior.
7. [docs/NODES.md](docs/NODES.md) — operator-oriented tour of the admin console and
   node features; [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — code map and boundaries;
   [docs/EXTENDING.md](docs/EXTENDING.md) — extension points with examples;
   [docs/PROTOCOL.md](docs/PROTOCOL.md) — wire protocol and route tables.
8. To change code: read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first, find the
   owning module, add/update tests under `tests/`, run targeted tests, `npm run
   typecheck`, and `git diff --check`. Do not edit generated API types by hand; use
   `npm run generate:api` when the client API changes. Do not put Node-only imports in
   browser-safe `src/shared/` modules. Never include real secrets in code, tests, configs,
   docs or deployment files.

## 7. Quick links for an AI

- Full docs index: [docs/INDEX.md](docs/INDEX.md)
- Deployment runbook: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Building/admin assets/releases: [docs/BUILDING.md](docs/BUILDING.md)
- Ethereum URL tracking: [docs/ETHEREUM.md](docs/ETHEREUM.md) · [ethereum/README.md](ethereum/README.md)
- Architecture/code navigation: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Operator config reference: [docs/OPERATORS.md](docs/OPERATORS.md)
- Protocol routes: [docs/PROTOCOL.md](docs/PROTOCOL.md)
- Quickstart (install/first run): [docs/QUICKSTART.md](docs/QUICKSTART.md)
- Static web client / hosting: [distribution/README.md](distribution/README.md)
- Release workflow: [.github/workflows/release.yml](.github/workflows/release.yml) · CI: [.github/workflows/ci.yml](.github/workflows/ci.yml)
- Systemd units: [examples/systemd](examples/systemd)

**Bottom line for an AI:** inspect before editing, keep changes scoped, never commit
unless asked, never delete volumes/PVCs or run destructive prune/delete commands, and
always verify the node reference, admin access and data counts after any deployment
change.
