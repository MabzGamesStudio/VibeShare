# Deploying, upgrading, backing up and restoring VibeShare nodes

This is the operator runbook for the two server node types — **content provider**
(`7701`) and **search algorithm** (`7702`) — on Docker Compose and Kubernetes. It covers
the data that must survive every upgrade, the exact deploy/update commands, backups,
restores, capacity growth, verification and audit notes. For the codebase and general
node configuration see [ARCHITECTURE.md](ARCHITECTURE.md) and
[OPERATORS.md](OPERATORS.md); for a one-page overview see
[deploy/README.md](../deploy/README.md) and
[deploy/kubernetes/README.md](../deploy/kubernetes/README.md).

> **The short rule:** every node's state is a directory under `/data`. Keep the same
> named volume or PVC mounted there, back it up before changes, and never delete or
> recreate it to "upgrade". Pulling or rebuilding the image only replaces the
> container binary; it does not touch the mounted data.

## 1. What runs and where state lives

| Node | Command | Default port | Data directory in the container |
|---|---|---|---|
| Content provider | `provider` | 7701 | `/data/provider` |
| Search algorithm | `algorithm` | 7702 | `/data/algorithm` |
| Client (not a server deployment) | `client` | 7700 local only | user app-data folder |

The image sets `VIBESHARE_HOME=/data`. `defaultDataDir(kind)` resolves to
`$VIBESHARE_HOME/<kind>` (`src/shared/node/store.ts`), so `provider` defaults to
`/data/provider` and `algorithm` to `/data/algorithm`. The Compose commands and
Kubernetes args pass `--data /data/provider` and `--data /data/algorithm` explicitly,
which matches those defaults. `--data` on the
CLI overrides `VIBESHARE_HOME`; `--config <file>` overrides the config location (keep
such a file persistent and backed up too — the deployments here do not use it).

A container has a writable layer that is replaced whenever the image/container is
recreated. Therefore the **only** durable location is the mounted volume/PVC at
`/data` (or an explicitly configured external storage backend). The image's `VOLUME
/data` and Compose's named volumes / Kubernetes PVCs are what make upgrades safe.

### Shared state (both node types)

Paths are relative to the node's data directory (for example `/data/provider`).

| File / directory | What it holds | Backup notes |
|---|---|---|
| `identity.json` | The node's key (ML-DSA-87, or legacy Ed25519). The node reference (`vs:provider:…@…` / `vs:algorithm:…@…`) is derived from this key and the public URL. | **Critical.** Losing or replacing it changes the node's identity and reference; clients that trusted it will reject the replacement. |
| `encryption-keys.json` | The node's encryption key pairs (ML-KEM/ECDH) used for encrypted node/client traffic. | Critical; keep private. |
| `admin-token` | Token for `/admin` and the admin API, generated on first start (mode 600). | Critical; needed to administer the node. If `VIBESHARE_ADMIN_TOKEN` is set, that environment value is used instead and this file may not exist. |
| `config.json` | Node configuration: name, `publicUrl`, ports, pricing, payments, storage backends, crawler settings, tracing, etc. May contain storage/payment API credentials. | Critical and sensitive. |
| `ledger.json` | Accounts and credit balances. | Critical for balances and pending payments. |
| `ledger-audit.jsonl` | Append-only audit log of credit movements. | Keep with the ledger; not a substitute for it. |
| `payments.json` | Invoices, used transactions, vouchers (stored hashed). | Critical for paid invoices. |
| `moderation.json` | Moderation entries, bans/rate limits, peer sync state. | Keep. |
| `onion-key` | Tor onion service key (mode 600), only when a Tor onion service is enabled. | Keep it to preserve the `.onion` address. |
| `traces.jsonl` | Local trace log, when tracing is enabled in Settings. | Optional for recovery; can grow; not the billing audit trail. |

### Provider-only state

| File / directory | What it holds | Backup notes |
|---|---|---|
| `content-index.json` | Content records, chunk index, manifest texts and backend locations. | **Critical.** Without it the node may not know which chunks belong to which content, even if `blobs/` survives. |
| `blobs/` | Default local chunk storage (`storage.backends` type `local`, relative path `blobs`). This is where hosted content bytes live when using the default backend. | **Critical** if you host local content or use it as a replica. If `storage.backends` uses an absolute path outside the data dir, that path is not inside the volume — back it up and mount it separately. |
| `uploads.json` | Pending chunked uploads (resumable upload metadata). | Keep; allows clients to finish uploads. |
| `storage-service.json` | Storage-service jobs and account assignments. | Keep; running/assigned jobs resume from this record. |
| `tiers.json` | Storage-tier assignments. | Keep. |
| `content-urls.json` | Accepted client/download URL backups. | Keep; part of content availability. |
| `downloads.json` | Content fetched from those URLs (may be large). | Keep; may hold the only locally fetched copy. |
| `download-queue.json` | The ordered provider download queue (operator, client and auto-uploader URL submissions). A row that was downloading/processing/storing at shutdown is reset to `queued` on startup and the worker resumes in order. | Keep; pending queued jobs are not lost on restart. |
| `suggestions.json` | Content/source suggestions from clients. | Keep. |
| `reports.json` | Reported content ids and accounts. | Keep. |
| `removals.json` | Delete-review queue. | Keep. |
| `dev-host.json` | Development-only host uploads (`/v1/dev/host`), if used. | Not relevant to normal production; included in a whole-directory backup. |

Newer releases may add files here; always back up the **entire data directory**, never
a hand-picked list. External storage backends (S3-compatible buckets, WebDAV, IPFS, HTTP mirrors, other
providers) are **not** inside the node volume. Back up their data/configuration
separately and keep their credentials in `config.json` (which is in the volume).

> **Optional Ethereum URL tracking adds no node state files.** Its settings are the
> `urlTracker` block in `config.json`; the contract and URL records live on Ethereum;
> client caches live in the client's own settings. See
> [section 10](#10-ethereum-url-tracking-optional).

### Algorithm-only state

| File / directory | What it holds | Backup notes |
|---|---|---|
| `registry.json` | The catalog: listed/blocked content, metadata, creators, groups, topics. | **Critical.** |
| `thumbnails/` | Stored thumbnail images for catalog entries. | Keep if you care about previews. |
| `contributions.json` | Votes, suggestions, submissions, creator/icon/group/topic proposals and account links. | Keep. |
| `blooms.json` | Seen-content bloom filters. | Rebuildable-ish, but keep for correctness/continuity. |
| `comments.json` | Hash-chained comment logs per content. | Keep; part of public discussion. |
| `censorship.json` | Censored word sets. | Keep. |
| `crawler.json` | Crawler cursors, frontier, queues, budgets and stats. | Keep to resume crawling without starting over. |
| `removals.json` | Delete-review queue. | Keep. |
| `auto-upload.json` | Algorithm-owned auto-upload jobs: configuration, owner/provider/account metadata, enabled/authorized flags, interval/count/creator/platform/transformer settings, schedule timestamps (`nextRunAt`, `lastRunAt`) and last-run summaries, plus each job's private signed delegation. Created lazily on the first saved job. Enabled jobs re-arm from their persisted schedule on start; a run interrupted mid-request is retried as a whole (not URL-by-URL — the provider's `download-queue.json` resumes the actual downloads). Clients manage these jobs from the Subscriptions modal. | Keep; no API view exposes the signed delegation, but the file is sensitive. |

### Intentionally ephemeral

These do not need to survive an upgrade and are expected to be lost or rebuilt after a
restart:

- **Memory storage backend** (`storage.backends` type `memory`): its chunks exist only
  in process memory. Never use it for content that must persist.
- **In-memory chunk cache** (`storage.cacheMiB`): a hot-read cache; misses are re-read
  from backends. A cache-warmed performance graph will start cold.
- **In-flight requests and connections**, including incomplete upload chunks,
  downloads and peer transfers. Clients retry; completed chunks and pending-upload
  metadata are persisted.
- **Provider VVSH staging** for uncommitted `.vvsh` objects from client stream uploads
  (`/v1/vvsh/objects/:hash`) and `/v1/vvsh/convert` jobs lives in a per-node folder under
  the OS temp directory, outside `/data`; uncommitted objects expire after 24 h and are
  swept at startup/GC. They are not content, are not backed up and do not survive
  container recreation. Committing the manifest promotes them into content storage.
  URL-fetch auto-conversion (`/v1/content/fetch`) still commits directly; see
  [NODES.md](NODES.md) for the conversion flow.
- **The provider Download queue is durable**, but the progress inside one attempt is not:
  if a fetch was downloading or encoding VVSH at shutdown, `download-queue.json` puts the
  row back to `queued` on startup and the worker retries it in queue order. The retry may
  start that item's download/encoding from the beginning. Persisted storage-service jobs,
  tier assignments and crawler queues also continue. The algorithm's persisted
  auto-upload jobs (`auto-upload.json`) re-arm from their saved schedule; a run that was
  in flight is retried as a whole, and the provider's Download queue resumes its
  downloads. Standalone VVSH conversion jobs not represented by a queue row are in-memory
  and should be retried by the client.
- **The container's writable layer, `/tmp` and container/Kubernetes logs** (Kubernetes
  `/tmp` is an `emptyDir`; Docker logs are held by the Docker log driver). Do not use
  stdout/stderr as the billing audit trail.
- `*.tmp` files from interrupted atomic writes. JSON files are written to a temporary
  file and renamed into place; on a hard kill an orphan `*.tmp` can remain. `*.corrupt-*`
  files are copies made when an unreadable JSON file had to be preserved — inspect them,
  do not blindly delete them.

> **Graceful stops matter.** JSON state is written atomically shortly after changes and
> the main stores are flushed on a graceful `SIGTERM`/`SIGINT` stop. Docker Compose waits
> up to `stop_grace_period: 30s` and Kubernetes uses `terminationGracePeriodSeconds: 30`.
> Avoid `kill -9` or destroying a pod/container immediately after an admin change; allow a
> normal stop/restart for pending writes to reach disk.

## 2. Admin token and node reference

Both server nodes print their **reference**, dashboard URL and admin token on startup.
The reference format is `vs:<type>:<key>@<public-url>`; clients use it to connect. The
dashboard is at `<public-url>/admin` (or `http://127.0.0.1:<port>/admin` locally), and
the admin token is accepted there and by `/v1/admin/*`.

Docker Compose, while the nodes are running:

```sh
docker compose logs provider algorithm | sed -n '/Reference/,/Config:/p'
# or ask the CLI directly (prints reference + admin token):
docker compose exec provider node dist/cli.js info --data /data/provider
docker compose exec algorithm node dist/cli.js info --data /data/algorithm
# the token is also in the data volume:
docker compose exec -T provider cat /data/provider/admin-token
```

Kubernetes (examples use namespace `vibeshare`; omit `-n vibeshare` if you used the
default namespace):

```sh
kubectl -n vibeshare logs deploy/vibeshare-provider
kubectl -n vibeshare exec deploy/vibeshare-provider -- node dist/cli.js info --data /data/provider
kubectl -n vibeshare exec deploy/vibeshare-algorithm -- node dist/cli.js info --data /data/algorithm
kubectl -n vibeshare exec -T deploy/vibeshare-provider -- cat /data/provider/admin-token
```

For a local check without an Ingress, port-forward the Service and open the dashboard:

```sh
kubectl -n vibeshare port-forward svc/vibeshare-provider 7701:7701
# then open http://127.0.0.1:7701/admin and paste the token
# and curl http://127.0.0.1:7701/v1/info (public, unauthenticated)
```

`/v1/info` is public and exempt from the encrypted-node protocol, which is why it is
used for readiness/liveness probes. Admin routes are likewise exempt from the encryption
guard, so a plain `curl -H "x-admin-token: $TOKEN" http://127.0.0.1:7701/v1/admin/status`
works for local checks. Keep the token secret: it appears in startup logs. If you set
`VIBESHARE_ADMIN_TOKEN`, the environment value takes precedence over `admin-token`; use
a Kubernetes Secret/Docker secret mechanism for that value and do not commit it.

## 3. Docker Compose

Files: [docker-compose.yml](../docker-compose.yml), [Dockerfile](../Dockerfile), optional
[deploy/docker.env.example](../deploy/docker.env.example). The compose services are
`provider` and `algorithm`; their data lives in the named volumes `provider-data` and
`algorithm-data`, mounted at `/data` inside each container.

### 3.1 First deployment

1. From the repository root, optionally copy the environment template and edit it:

   ```sh
   cp deploy/docker.env.example .env
   # edit: VIBESHARE_IMAGE=ghcr.io/mabzgamesstudio/vibeshare:<release-tag>
   #       PUBLIC_HOST=cdn.example.org   # or localhost for local testing
   ```

   `VIBESHARE_IMAGE` defaults to `:latest`; pin a release tag (or digest) for
   predictable upgrades. `.env` is git-ignored. Do not put node secrets in it.

2. For a real deployment, use the public HTTPS addresses clients will use in each
   service's `--public-url`. The default command builds
   `http://${PUBLIC_HOST:-localhost}:<port>`; either edit the `command` lines in
   compose, or change `publicUrl` later under **Settings**. Put a TLS reverse proxy
   (Caddy, nginx, Traefik, …) in front and set `trustProxy: true` in Settings so
   per-IP limits see client addresses. Do not expose 7701/7702 directly to the
   internet when using a proxy unless that is your intended front door.

3. Choose the image source:

   ```sh
   # Registry image (pinned in .env):
   docker compose pull provider algorithm
   docker compose up -d --no-build

   # Or build from the current source tree:
   docker compose up -d --build
   ```

   On a fresh checkout, `docker compose up -d` alone builds the image if it is not
   present. `docker compose pull` only downloads the new image; `up -d` is what
   recreates containers. Use `--no-build` after a pull so Compose does not build over
   the freshly pulled image.

4. Check the result and copy the references/tokens shown in the logs:

   ```sh
   docker compose ps
   docker compose logs provider algorithm | sed -n '/Reference/,/Config:/p'
   ```

   Open the dashboard at `http://<host>:7701/admin` (provider) and
   `http://<host>:7702/admin` (algorithm), or use the `info` command above. Firewall
   ports 7701/7702 as appropriate (or only the reverse proxy's 80/443).

### 3.2 Finding the persistent volumes

Compose prefixes volume names with the project name (normally the checkout directory
name, lowercased). If the checkout directory is `VibeShare`, the default volumes are
typically `vibeshare_provider-data` and `vibeshare_algorithm-data`. Keep the checkout
directory and Compose project name stable (`-p <project>` if you use it), or volumes
from an older project name will be detached from the new containers.

List and inspect them:

```sh
docker volume ls | grep -E 'provider-data|algorithm-data'
docker compose ps -a -q provider            # container id (works while stopped too)
docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' \
  "$(docker compose ps -a -q provider)"
```

Both services mount the same-named volume every time they are recreated. Do **not**
rename, delete or recreate volumes to upgrade. If you use host bind mounts instead of
named volumes, keep the same host path, make it writable by uid 1000 (`node`) and back
up that path; never switch from a named volume to an empty bind mount and expect old
data to appear.

### 3.3 Upgrading Docker Compose

Upgrading means replacing the container/image while keeping the two volumes. The
shipped `stop_grace_period` is 30s and the image handles `SIGTERM` gracefully.

1. **Record the current image tag** (from `.env`/`docker compose config --images`) and
   **back up both volumes** using section 5.1. A rollback without a backup is not safe.
2. Choose the new version:
   - **Registry image:** edit `.env` so `VIBESHARE_IMAGE` points at the new release
     tag/digest, then:
     ```sh
     docker compose pull provider algorithm
     docker compose up -d --no-build
     ```
   - **Local source build:** check out the release/source revision, then:
     ```sh
     docker compose build --pull provider algorithm
     docker compose up -d --no-build
     ```
     (`docker compose up -d --build` also works, but keep it separate when you want to
     review the build output.)
3. Compose recreates the containers against the **same** `provider-data` and
   `algorithm-data` volumes. Do not run `docker compose down -v`, `docker volume rm`,
   `docker volume prune` or `docker system prune --volumes`. Plain `docker compose down`
   (without `-v`) is safe but unnecessary for an update.
4. Follow the verification checklist in section 7. Confirm the **node references are
   unchanged**. If a reference changed, stop and investigate — most likely the container
   is mounting a new/empty volume, or `identity.json` was lost/restored from the wrong
   backup.

Roll back by setting `VIBESHARE_IMAGE` back to the previously recorded tag, pulling,
and running `docker compose up -d --no-build` again. Restore the pre-upgrade backup if
the newer version wrote state that the older version cannot read.

### 3.4 Docker capacity and scaling

- **Do not scale these Compose services horizontally** (`docker compose up --scale
  provider=2`). One node = one identity + one data directory; two writers on the same
  volume can lose updates. Run additional provider/algorithm nodes as separate services
  with separate volumes and references, then add those references to clients.
- Named Docker volumes have no size field in Compose. Capacity is the host/Docker
  storage disk. `docker run --rm -v <volume>:/data:ro alpine:3.20 df -h /data` shows the
  filesystem; grow the host/VM disk as needed. For large provider collections use
  S3/WebDAV/IPFS backends or a host bind mount on a spacious filesystem. Back up before
  any migration. For Kubernetes, expand the PVC (section 4.4).
- The provider may run FFmpeg/VVSH conversions; size CPU/RAM and `/tmp` accordingly.
  Docker does not impose memory limits unless you configure them on the service.
- The image declares `EXPOSE 7700 7701 7702`; only provider 7701 and algorithm 7702 are
  published by Compose. Client port 7700 is not a server deployment here.

## 4. Kubernetes

Manifest: [deploy/kubernetes/vibeshare.yaml](../deploy/kubernetes/vibeshare.yaml).
Kubernetes-specific assumptions and short instructions are in
[deploy/kubernetes/README.md](../deploy/kubernetes/README.md). The manifest contains six
objects:

| Kind | Name | Notes |
|---|---|---|
| PVC | `vibeshare-provider-data` | 20Gi default, ReadWriteOnce, mounted at `/data` |
| Deployment | `vibeshare-provider` | 1 replica, `Recreate`, container `provider`, port 7701, `--data /data/provider` |
| Service | `vibeshare-provider` | ClusterIP, port 7701 |
| PVC | `vibeshare-algorithm-data` | 5Gi default, ReadWriteOnce, mounted at `/data` |
| Deployment | `vibeshare-algorithm` | 1 replica, `Recreate`, container `algorithm`, port 7702, `--data /data/algorithm` |
| Service | `vibeshare-algorithm` | ClusterIP, port 7702 |

Both pods run as uid/gid 1000 (`node`) with `fsGroup: 1000`, read-only root filesystems,
`/tmp` as an `emptyDir`, and startup/readiness/liveness probes against the public
`/v1/info`. There is **no Ingress, no TLS certificate and no Secret** in the manifest.

### 4.1 Prepare and apply

1. **Pin the image:** change both `image:` values from `:latest` to an immutable release
   tag or digest, for example `ghcr.io/mabzgamesstudio/vibeshare:0.1.0` (the bare semver
   tag from a tagged release) or `...:v0.1.0` (the effective tag). `:latest` always exists
   but is mutable; after it changes, Compose needs a recreate and Kubernetes needs a
   rollout restart.
2. **Set public URLs:** replace both `PUBLIC_URL` placeholder values
   (`https://provider.example.com`, `https://algorithm.example.com`) with the external
   HTTPS origins clients will use. The container args read `$(PUBLIC_URL)`. There is no
   path/trailing slash in an origin. `PUBLIC_URL` is the origin clients use for the
   reference; `/admin` is served on the same origin/host.
3. **Storage:** set PVC sizes (20Gi/5Gi placeholders) and, if needed, uncomment
   `storageClassName`. One RWO PVC per node. Keep these PVCs for the life of the node.
4. **Resources:** the manifest has no requests/limits (commented examples only). Size
   the provider for FFmpeg/VVSH encoding and content; size the algorithm for catalog
   indexing/crawling.
5. **Private registry:** add the `imagePullSecrets` entries if needed.
6. **Namespace:** the manifest does not set one. Either apply to `default`, or create a
   dedicated namespace and pass `-n` on every command:

   ```sh
   kubectl create namespace vibeshare
   ```

   The rest of this Kubernetes section uses `-n vibeshare`. If you apply to the
   `default` namespace instead, omit `-n vibeshare` from every command.

7. Apply and watch readiness:

   ```sh
   kubectl -n vibeshare apply -f deploy/kubernetes/vibeshare.yaml
   kubectl -n vibeshare rollout status deployment/vibeshare-provider
   kubectl -n vibeshare rollout status deployment/vibeshare-algorithm
   kubectl -n vibeshare get pods,pvc,svc -l app.kubernetes.io/name=vibeshare
   ```

   `kubectl apply` creates the PVCs if they do not exist and leaves existing PVCs
   untouched. `Recreate` ensures the old pod releases the RWO volume before the new one
   mounts it, so a rollout has a brief downtime.

8. Expose the ClusterIP Services through your Ingress/LoadBalancer with TLS. Point
   `PUBLIC_URL` at that external origin. Port-forward for local checks as shown in
   section 2. Set `trustProxy` in the node config when TLS ends in front of the pod.

### 4.2 Upgrading Kubernetes

1. Record the current image tag/digest (keep a copy of the previous manifest or Git
   revision) and **back up both PVCs** (section 5.2).
2. Change the image tag/digest in `vibeshare.yaml` and apply:

   ```sh
   kubectl -n vibeshare apply -f deploy/kubernetes/vibeshare.yaml
   kubectl -n vibeshare rollout status deployment/vibeshare-provider
   kubectl -n vibeshare rollout status deployment/vibeshare-algorithm
   ```

   Existing PVCs are reused; the data paths stay `/data/provider` and `/data/algorithm`.
   Do not change PVC names, `claimName`, mount paths or the `--data` arguments.
3. If you use a mutable tag (`:latest`) and `kubectl apply` reports no change (the pod
   template is unchanged), roll explicitly:
   ```sh
   kubectl -n vibeshare rollout restart deployment/vibeshare-provider deployment/vibeshare-algorithm
   ```
   Prefer immutable tags/digests so the change is visible and reviewable.
4. Run the verification checklist in section 7. The references must be unchanged.

**Never run `kubectl delete -f deploy/kubernetes/vibeshare.yaml` to upgrade** — the file
contains the PVCs, so that command deletes them and destroys node identity, ledger and
content. Do not delete the namespace either; namespace deletion deletes its PVCs. To
remove just the workloads while keeping data:

```sh
kubectl -n vibeshare delete deployment/vibeshare-provider deployment/vibeshare-algorithm
kubectl -n vibeshare delete service/vibeshare-provider service/vibeshare-algorithm
```

Roll back by re-applying the previous image tag/digest and watching the rollouts. Keep
the previous tag; restore from backup if a newer version made data unreadable to the old
version.

### 4.3 Scaling and resources

- **Do not set `replicas` above 1** for either Deployment. There is one identity and one
  ReadWriteOnce volume; a second pod on the same PVC on another node will not start, and
  two writers to the same JSON state are unsupported. Scale out by running additional
  provider/algorithm nodes with their own PVCs and references.
- **Vertical scaling:** edit the commented `resources` stanza, then `kubectl apply`.
  Provider VVSH conversion is CPU-heavy; leave enough memory for FFmpeg and native
  codecs. `/tmp` is the writable scratch area (`emptyDir`); large conversions may need
  enough node ephemeral storage for `/tmp`.
- **Storage:** default provider PVC is 20Gi and algorithm 5Gi. Use external storage
  backends (S3/WebDAV/IPFS) for content growth beyond the PVC; see section 4.4 before
  expanding.
- **Disruption:** with one replica the node is briefly unavailable during a rollout.
  Do upgrades in a maintenance window and keep clients aware.

### 4.4 PVC expansion and snapshots

The PVCs are ordinary ReadWriteOnce claims. Their lifecycle is independent of the
Deployment: deleting a Deployment does not delete its PVC. Deleting a **namespace** or
running `kubectl delete -f` that includes the PVCs **does**. Never delete a PVC unless
you have a verified backup and intentionally want a fresh identity/content.

**Expand** (if the StorageClass has `allowVolumeExpansion: true`):

```sh
kubectl -n vibeshare patch pvc vibeshare-provider-data \
  -p '{"spec":{"resources":{"requests":{"storage":"40Gi"}}}}'
kubectl -n vibeshare get pvc vibeshare-provider-data -w
# wait for the capacity to reach the new size; some CSI drivers need a pod restart
kubectl -n vibeshare rollout restart deployment/vibeshare-provider
```

Use the same pattern for `vibeshare-algorithm-data` with its own size. PVCs can be
expanded but never shrunk. If expansion is unsupported, add a larger PVC and migrate
data, or move content to an external backend. Check free space inside the pod:

```sh
kubectl -n vibeshare exec deploy/vibeshare-provider -- df -h /data
```

**Snapshots** (preferred when a CSI VolumeSnapshotClass exists):

1. Quiesce the node to get a consistent point-in-time image:
   ```sh
   kubectl -n vibeshare scale deployment/vibeshare-provider --replicas=0
   until [ -z "$(kubectl -n vibeshare get pods -l app.kubernetes.io/component=provider -o name)" ]; do sleep 2; done
   ```
2. Create a VolumeSnapshot for `vibeshare-provider-data` (use your cluster's snapshot
   class; see the example in `deploy/kubernetes/README.md`), wait until
   `readyToUse: true`, then scale back to 1.
3. Repeat for `vibeshare-algorithm-data`. Keep snapshots/backups outside the cluster and
   encrypt them; they contain the node keys, admin token, config and ledger.

Restore from a snapshot into a PVC. The replacement PVC may keep a different name if you
also update `claimName` in the Deployment manifest; otherwise restore it under the
name the Deployment expects (`vibeshare-provider-data` / `vibeshare-algorithm-data`).
Never run the Deployment and another pod against the same RWO claim on different
nodes, and do not overwrite a live node's files without stopping it first.

## 5. Backups

A backup must contain the **whole data directory** for each node, not just
`ledger.json`/`identity.json`. The quickest safe rule is: stop the node, copy/tar the
volume, verify the archive, start the node again. For CSI volumes, use VolumeSnapshot
while the node is quiesced. For Docker Desktop, use the helper-container commands below
(or a VM/storage snapshot of the Docker data disk).

Backups contain private keys, encryption keys, admin tokens, payment/config credentials,
accounts and content. Encrypt them at rest, restrict access, store them off-host, and do
not commit them. `backups/` is not required by the repository and should be excluded
from source control.

### 5.1 Docker Compose backup

```sh
mkdir -p backups
docker compose stop provider algorithm

# Runtime volume names (works while the containers are stopped):
PROVIDER_VOLUME=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$(docker compose ps -a -q provider)")
ALGORITHM_VOLUME=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$(docker compose ps -a -q algorithm)")
test -n "$PROVIDER_VOLUME" -a -n "$ALGORITHM_VOLUME"

docker run --rm -v "$PROVIDER_VOLUME:/data:ro" -v "$PWD/backups:/backup" alpine:3.20 \
  tar czf "/backup/provider-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .
docker run --rm -v "$ALGORITHM_VOLUME:/data:ro" -v "$PWD/backups:/backup" alpine:3.20 \
  tar czf "/backup/algorithm-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .

docker compose up -d --no-build
```

Notes:

- If `docker volume ls` shows differently named volumes, use section 3.2 to inspect the
  container mounts and substitute those names. Do not guess a volume name.
- The archive is created by a root container and may be root-owned; use `sudo` if you
  need to move/delete it from the host. A small `busybox` image with `tar` works too if
  `alpine:3.20` cannot be pulled.
- If only one node changed and you stop only it, back up at least that node; keeping the
  pair consistent is easiest by stopping both.
- A live tar of a running Docker volume is **not** a consistent backup. For a
  consistent live backup, use a host/VM filesystem snapshot of the volume's storage.

### 5.2 Kubernetes backup

**Option A — CSI VolumeSnapshot (preferred):** quiesce the node, create the snapshot,
verify `readyToUse`, scale back; see section 4.4. Keep snapshot objects and their
StorageClass/snapshot class under version control or documented. Restoring into a new
PVC also gives you a clean restore test before touching production.

**Option B — quiesced tar with a maintenance Pod.** This uses the same `/data` volume
mapping and node user (uid 1000); the pod mounts `/data` read-only and archives
`/data/provider` (or `/data/algorithm`). Repeat for the algorithm with its names.

```sh
kubectl -n vibeshare scale deployment/vibeshare-provider --replicas=0
until [ -z "$(kubectl -n vibeshare get pods -l app.kubernetes.io/component=provider -o name)" ]; do sleep 2; done

kubectl -n vibeshare apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  name: vibeshare-provider-backup
spec:
  restartPolicy: Never
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
  containers:
    - name: helper
      image: alpine:3.20
      command: ["sh", "-c", "sleep 3600"]
      volumeMounts:
        - name: data
          mountPath: /data
          readOnly: true
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: vibeshare-provider-data
YAML

kubectl -n vibeshare wait --for=condition=Ready pod/vibeshare-provider-backup --timeout=120s
kubectl -n vibeshare exec -T vibeshare-provider-backup -- \
  tar -C /data/provider -czf - . > "backups/provider-$(date +%Y%m%d-%H%M%S).tar.gz"
kubectl -n vibeshare delete pod vibeshare-provider-backup
kubectl -n vibeshare scale deployment/vibeshare-provider --replicas=1
kubectl -n vibeshare rollout status deployment/vibeshare-provider
```

For a best-effort backup of a running pod (not point-in-time consistent), the simpler
`kubectl -n vibeshare exec deployment/vibeshare-provider -- tar -C /data/provider -czf -
. > backups/provider-$(date +%F).tgz` command is documented in
`deploy/kubernetes/README.md`; use it only when a stop is impossible and accept that a
chunk/index write may be caught mid-update.

### 5.3 Verify every backup

```sh
tar -tzf backups/provider-YYYYMMDD-HHMMSS.tar.gz | head
tar -tzf backups/provider-YYYYMMDD-HHMMSS.tar.gz | grep -E '/(identity\.json|admin-token|config\.json|content-index\.json)$'
tar -tzf backups/algorithm-YYYYMMDD-HHMMSS.tar.gz | grep -E '/(identity\.json|registry\.json)$'
```

The archive should contain `provider/identity.json`, `provider/admin-token`,
`provider/content-index.json`, and `provider/blobs/` for the provider (from the Compose
tar rooted at `/data`), or the same paths relative to `/data/provider` for the
Kubernetes maintenance-Pod archive; the algorithm archive should contain
`identity.json`/`registry.json`/`thumbnails/`. If the provider has queued downloads,
`download-queue.json` is included; if the algorithm has auto-upload jobs,
`auto-upload.json` is included (it is created lazily, so it may be absent when no jobs
exist). Compare the backed-up identity/reference with the running node. Store at least
one copy off-host; periodically restore-test it.

## 6. Restores

Restoring replaces the node's data directory. It restores identity, admin token,
balances, registry/content and settings **as of the backup**. Anything that happened
after the backup is lost. Do not restore a provider backup onto a different node's
volume: you would clone the identity and references; start a separate node instead.

### 6.1 Docker Compose restore

1. **Make a safety copy of the current volume** using section 5.1, even if it is
   broken. Keep both archives.
2. Stop both nodes and locate the runtime volume names as in section 5.1.
3. Restore the provider archive (after the nodes are stopped):

   ```sh
   # Replace PROVIDER_VOLUME and the filename with the real values.
   docker run --rm -v "$PROVIDER_VOLUME:/data" -v "$PWD/backups:/backup:ro" alpine:3.20 \
     sh -c 'rm -rf /data/* /data/.[!.]* /data/..?* 2>/dev/null; tar xzf /backup/provider-YYYYMMDD-HHMMSS.tar.gz -C /data'
   ```

   The command intentionally clears the volume before extracting; run it only when you
   mean to replace the data. Restore the algorithm volume the same way into
   `$ALGORITHM_VOLUME` with its archive.
4. Start the nodes and verify: `docker compose up -d --no-build`, then run the
   verification checklist in section 7. The provider and algorithm references must match
   the backup. If not, you restored the wrong archive/volume or the archive lacks
   `identity.json`; stop and correct before exposing the node.

### 6.2 Kubernetes restore

**From a VolumeSnapshot:** quiesce the node, create a replacement PVC from the snapshot
contents, and ensure the Deployment's `claimName` points at that PVC (or give it the
same claim name the Deployment already uses). Start the Deployment and verify. To avoid
ever overwriting a live volume, prefer a new PVC plus a temporary changed `claimName`,
then make it permanent once verified.

**From a tar archive with a maintenance Pod:**

1. Back up the current PVC first (section 5.2) and scale the Deployment to 0; wait until
   its pods are gone.
2. Start a helper Pod with the same uid/gid/fsGroup (1000), the same PVC mounted
   read-write at `/data`, and `sleep 3600` (copy the YAML from section 5.2, remove
   `readOnly: true`, and name it `vibeshare-provider-restore`).
3. Wait for it to be Ready, then stream the archive into `/data/provider`:

   ```sh
   kubectl -n vibeshare wait --for=condition=Ready pod/vibeshare-provider-restore --timeout=120s
   kubectl -n vibeshare exec -i -T vibeshare-provider-restore -- \
     sh -c 'mkdir -p /data/provider; rm -rf /data/provider/* /data/provider/.[!.]* /data/provider/..?* 2>/dev/null; tar -C /data/provider -xzf -' \
     < backups/provider-YYYYMMDD-HHMMSS.tar.gz
   ```

   Use `-C /data/algorithm` and the algorithm Pod/PVC for the algorithm node. The tar
   command above is relative to `/data/provider`; a whole-`/data` archive from Docker
   Compose would instead be extracted at `/data` (verify with `tar -tzf` first).
4. Delete the helper Pod, scale the Deployment back to 1, and verify.

### 6.3 Restore test (do this before you need it)

**Docker Compose:** restore a backup into a throwaway named volume and read its
identity with the image's `info` command. Nothing running touches the test volume.

```sh
docker volume create vibeshare-provider-restore-test
docker run --rm -v vibeshare-provider-restore-test:/data -v "$PWD/backups:/backup:ro" alpine:3.20 \
  tar xzf /backup/provider-YYYYMMDD-HHMMSS.tar.gz -C /data
docker run --rm -v vibeshare-provider-restore-test:/data \
  ghcr.io/mabzgamesstudio/vibeshare:<release-tag> info --data /data/provider
docker volume rm vibeshare-provider-restore-test
```

`info` prints the reference and admin token stored in the restored files. Compare them
with the values you recorded from the running node before the backup. For a fuller test,
start the restored copy on a spare local port with `--public-url` pointing at that port
(do not expose it publicly), open `/admin`, and check accounts/content; then remove the
test container and volume. Do the same for the algorithm archive/volume. Only then rely
on the backup.

**Kubernetes:** restore a snapshot/tar into a **new temporary PVC** (not the live claim),
run a one-shot probe Pod using the same image and `info --data /data/provider` against
that PVC, and compare the printed reference/token with the running node. Run the probe
only after the live Deployment is scaled down or the temporary PVC is on a different
node; RWO claims cannot be attached to two pods on different nodes. Delete the probe
Pod and temporary PVC afterwards. Snapshot restoration should also be tested this way
before replacing the live claim.

### 6.4 After any restore

- Check the reference didn't change from the expected backup value; if it did, clients
  will not recognize the node. Do not distribute the new reference as if it were the old
  node — investigate first.
- Verify the admin token, ledger/accounts, `config.json`, content/registry and (for the
  provider) storage backend health. The node may need to re-fetch chunks from external
  backends or peers if `blobs/` was not part of the backup.
- Check logs for corrupted/unreadable JSON warnings (`*.corrupt-*` files). Preserve those
  files for inspection.
- Re-enable tracing if it was on and delete only temporary restore-test resources.

## 7. Upgrade verification checklist

Use this after every image upgrade, volume move or restore.

- [ ] `docker compose ps` shows both services running and healthy (or
      `kubectl -n vibeshare get pods -l app.kubernetes.io/name=vibeshare` shows ready pods).
- [ ] Startup logs have no uncaught errors, port conflicts, EACCES on `/data`, or
      "Could not read …; keeping a copy at …". `docker compose logs --tail=100
      provider algorithm` / `kubectl -n vibeshare logs deploy/... --tail=100`.
- [ ] `node dist/cli.js info --data /data/provider` and `--data /data/algorithm` return
      the **same node references** as before the change, and the admin token still
      works.
- [ ] `/v1/info` returns 200 (readiness probe), and `/admin` loads with the token.
      The admin header shows the expected `page built <timestamp>` for this image/build; if
      it is old, the running container/image is old or the release was built from an older
      commit. See [BUILDING.md](BUILDING.md#4-build-stamp-and-a-stale-admin-page) for the
      image/tag/rollout check and the in-container stamp command.
- [ ] Admin status works:
      ```sh
      ADMIN=$(docker compose exec -T provider cat /data/provider/admin-token)
      curl -fsS -H "x-admin-token: $ADMIN" http://127.0.0.1:7701/v1/admin/status | head -c 500
      ```
      (For Kubernetes, port-forward the Service and use the token from the pod.)
  Check that accounts/ledger figures, content/registry counts and pending queues are in
  the expected ranges (not zero after an upgrade).
- [ ] Provider: Storage page lists the same backends with `ok` status; opening an
      existing content's details shows its chunks/objects and at least one existing
      content can still be fetched by a client. `storage.backends` local path is still
      under the mounted volume (or an external backend is reachable).
- [ ] Provider Download queue: pending/queued rows are present (`Content → Download
      queue`); a row that was in-flight at shutdown is back to `queued` and resumes in
      order. Other persisted jobs/assignments and the crawler queue are also present.
- [ ] Algorithm: Catalog/creators/groups/topics and thumbnails are present; listed and
      blocked content counts look right; crawler state/queue and auto-upload jobs
      (`auto-upload.json`) are present, enabled jobs have been re-armed from their
      schedule, and any interrupted run was retried.
- [ ] `blobs/`/thumbnails from a known content are present on disk (or the relevant
      external backend is available).
- [ ] If Ethereum URL tracking is enabled: `/v1/info` advertises the expected
      `urlTracker` (and clients can read the contract after refresh/trust delay). See
      section 10 for the full URL-tracking checks.
- [ ] The previous image tag and pre-upgrade backup are recorded and retained for
      rollback.
- [ ] No volume/PVC was deleted, renamed or recreated; the same mount name and `/data`
      path are in use.

## 8. Logs, audit and secrets

- **Billing audit:** `ledger.json` + append-only `ledger-audit.jsonl` are the durable
  record of credit movements; `payments.json` records invoices/payments. Back them up
  together; do not edit them by hand while a node is running. Keep copies offline.
- **Trace logs:** `traces.jsonl` under each data directory is the optional local trace
  log (off by default). It is for debugging, can grow, and is pruned by its configured
  expiration; it is not a substitute for the ledger audit log. The admin **Tracing** tab
  reads it.
- **Container logs:** Docker writes stdout/stderr through its log driver; Kubernetes
  keeps pod logs according to cluster policy. Startup logs include the admin token and
  node reference. Configure log rotation/shipping if you need retention; do not treat
  ephemeral container logs as an audit trail. A journald/CloudWatch/ELK/SIEM pipeline (or
  Docker `json-file` rotation and backup) is an operator choice outside this repo.
- **Secrets:** `identity.json`, `encryption-keys.json`, `admin-token`, `config.json`
  (payment/storage credentials) and backups are sensitive. Do not copy them into chat,
  tickets, CI logs or Git. Use `VIBESHARE_ADMIN_TOKEN` only through a secret store
  (Kubernetes Secret, Docker secret) when needed; never put it in a committed Compose
  file. Admin tokens are printed in startup logs, so restrict log access.
- **No secrets in deployment manifests:** `docker-compose.yml` and
  `deploy/kubernetes/vibeshare.yaml` contain no admin tokens, node keys or storage
  credentials. `.env` (ignored) and the node volumes hold environment/config values;
  Kubernetes Secret files are optional and operator-managed.

## 9. Image tags, rollback and compatibility

- Release images are published to `ghcr.io/mabzgamesstudio/vibeshare` by the release
  workflow. Until a tagged release has been published, the registry may contain only
  `:latest` (the default in `deploy/docker.env.example`); publish a tagged release before
  pinning a version tag. On a pushed `v*` tag (for example `v0.2.0`) the image is tagged
  with the effective tag `v0.2.0`, the bare semver tag `0.2.0`, and `:latest`. A manual
  **Release → Run workflow** uses its optional `tag` input, or `v<package.json version>`
  when empty, and tags the image with that effective tag and `:latest` (a manual run from
  a branch has no semver tag from the ref). Pin an immutable tag or an image digest in
  `.env`/the Kubernetes manifest. Keep the previous tag recorded for rollback. The
  release's publish job waits for binaries, desktop packages and the Docker image.
  Tag/commit selection and stale-build checks are in [BUILDING.md](BUILDING.md).
- **Docker Compose:** set `VIBESHARE_IMAGE=ghcr.io/mabzgamesstudio/vibeshare:<tag>` in
  `.env`, then `docker compose pull provider algorithm && docker compose up -d
  --no-build`. If the tag itself did not change (for example `:latest` was moved and then
  pulled), Compose may report the container is up to date; use `up -d --no-build
  --force-recreate` to recreate it. For a source build, check out the revision and run
  `docker compose build --pull provider algorithm && docker compose up -d --no-build`.
- **Kubernetes:** update both `image:` lines in `vibeshare.yaml`, `kubectl apply -f …`,
  and watch the rollouts. With `Recreate`, expect a short downtime. `:latest` alone
  will not trigger a rollout when applied; use an immutable tag/digest or
  `kubectl rollout restart` after updating the image.
- There is no automatic data migration tool in this repository. State is JSON plus
  content blobs; upgrades generally keep it readable, but always back up before
  changing versions, and test a restore. If a rollback needs an older data format,
  restore the pre-upgrade backup rather than mixing versions.
- Node references are stable only while `identity.json` and `publicUrl` stay the same.
  Changing the public URL intentionally changes the reference; tell clients before
  doing it.

## 10. Ethereum URL tracking (optional)

Provider and algorithm nodes can optionally advertise their current public URL(s)
through `urlTracker` fields in their signed `/v1/info`. Clients that opt in read a small
Ethereum registry contract, cache the URLs and wait a trust delay before relocating the
node. The contract source is [`ethereum/UrlTracker.sol`](../ethereum/UrlTracker.sol);
step-by-step deployment, wallet and client instructions are in
[`ethereum/README.md`](../ethereum/README.md); the concise overview is
[`docs/ETHEREUM.md`](ETHEREUM.md).

### Deployment impact: none on volumes or containers

- **No new node state files.** URL tracking is configured by the `urlTracker` object in
  the node's persisted `config.json` under `/data/<kind>` (provider or algorithm). The
  contract bytecode/state and URL records live on Ethereum, not in the node volume.
  client caches live in each client's own settings, not on the node. The state inventory
  in section 1 is unchanged.
- **No new volumes, PVCs, ports, probes or container arguments.** Docker Compose and
  Kubernetes stay exactly as documented above. `urlTracker` is edited in the admin UI
  (or `config.json`) and takes effect without a container rebuild.
- **No wallet key or RPC secret in the node.** The provider/algorithm node holds only public facts
  and never signs Ethereum transactions or contacts the RPC itself. The admin browser
  connects an EIP-1193 wallet (MetaMask, etc.) to read/write the contract; clients use
  the advertised RPC or their own. Keep the wallet seed/private key separate from the
  node data and backups.
- **No node redeploy for URL changes.** Publishing a new comma-separated URL list is a
  transaction against the same contract; only gas is spent. Re-deploying the node or
  the contract is not required while the address is unlocked.
- **Backups remain volume-based.** The node backup still needs `identity.json`, ledger,
  config, content/registry, etc. The on-chain URL record and wallet are separate: the
  contract address and chain id are in `config.json`; changing to a new contract or
  Ethereum address means updating `urlTracker` on the node (and clients' override or
  cached records as applicable). On-chain data is not included in a `/data` tar or PVC
  snapshot; the wallet is the only control and must be backed up separately and securely.
- With Kubernetes, none of the manifests need to change; use the same Settings group in
  the admin console. With Docker Compose, no extra service/port is needed. If you use a
  private RPC, make it reachable to the **admin browser and clients** that need it, not
  to the node container.

### Node configuration

```jsonc
"urlTracker": {
  "enabled": true,                         // advertise in signed /v1/info
  "ethereumAddress": "0xYourWalletAddress", // address or public key; record owner
  "contractAddress": "0xDeployedContract",  // UrlTracker deployment on chainId
  "rpcUrl": "https://sepolia.example-rpc",  // http(s); required while enabled
  "chainId": 11155111                       // chain where the contract is deployed
}
```

All fields are editable in **Settings → Ethereum URL tracker** on both node kinds
(and via `/v1/admin/config`). Defaults: `enabled: false`, empty addresses/RPC,
`chainId: 1`. Enabling requires a valid `ethereumAddress` (address or secp256k1 public
key), `contractAddress` and `rpcUrl`; the address and contract are normalized to
checksummed form. The node includes `urlTracker` in signed `/v1/info` only while
enabled. The `rpcUrl` is advertised for clients (which may use their own); it is
validated as http(s) and must match `chainId` for contract reads/writes.

### Publish URLs and lock

1. Deploy `UrlTracker` on the chosen chain and verify it if possible — use the Remix,
   Hardhat or Foundry steps in [`ethereum/README.md`](../ethereum/README.md). No
   constructor arguments; no ETH is held by the contract.
2. In the node's admin console open **Settings → Ethereum URL tracker** and fill the
   fields: **Track this node’s public URL on Ethereum**, **Ethereum address (public
   key)**, **URL tracker contract address**, **Ethereum RPC URL** and **Ethereum chain
   ID**. Save the Settings. The panel below still lets you inspect, publish and lock the
   on-chain record if the fields are complete but tracking is left disabled; the node only
   advertises `urlTracker` in signed info while tracking is enabled. Missing/invalid fields
   show "URL tracking is not ready" and disable reading, saving and locking.
3. In the **Ethereum URL tracker** panel below, click **Connect wallet** and use the
   wallet account matching `ethereumAddress` on the configured chain. Click **Read
   on-chain record** if you want to refresh it. Enter the node's URL list in **URLs to
   publish (comma-separated http/https links)**, primary first (for example
   `https://cdn.example.org, https://mirror.example.net`); **Use this node's public URL**
   adds the configured `publicUrl`. The current client applies only the **first valid
   URL** and does not fail over; it leaves a node on its current URL if that URL appears
   anywhere in the list. This list is public forever; never include secrets. Click **Save
   URLs on-chain** and confirm the wallet transaction. The panel waits for the receipt;
   `updatedAt` is the block timestamp and `UrlsUpdated` is emitted.
4. Clients do not immediately trust a changed URL. A changed URL is shown as **Pending
   trust** and is not used until the client's trust delay (default 60 minutes) from
   `updatedAt` has passed; clients refresh due records on their own schedule (default 24
   hours, with a **Check now** action on the card). To move a node, publish the **new
   primary URL first and remove the old URL from the list**; if the old URL remains
   anywhere in the list, clients keep using it. Keep the old host itself serving the node
   long enough for clients to refresh and for the delay to pass. A client that never
   cached the node's record cannot discover a new URL after the old host is gone. Retire
   the old host only after the transition window.
5. `lockEdits()` permanently disables future updates for that address. Tick **I
   understand that locking permanently removes the ability to edit this URL record
   on-chain. This cannot be undone.**, then click **Lock edit privileges permanently**
   and confirm the browser dialog (naming the address, contract and chain) and wallet
   transaction. The panel waits for one confirmation, reports the hash and re-reads the
   record. There is no unlock and no admin override. After locking, the URL field is
   read-only, Save/Lock are disabled and a locked banner remains; reading is still
   allowed. Lock only after the final URL list is set, unless you intend to move to a new
   address. If the wallet key is exposed, lock the old address promptly from a safe
   wallet, create a new address record, set the node's `ethereumAddress` to the new one
   and publish from it. The old record stays readable but can no longer be changed.
6. Changing URLs later is another `setUrls` transaction from the same unlocked wallet
   and contract; no node or contract redeploy is needed. Only gas is spent.

The contract has **no payable functions, no receive/fallback and no ETH transfer**; do
not send ETH to its address. On-chain data is public and permanent, and the contract
does not prove control of URL content — clients still verify the node's signed identity
and content hashes. Details and caveats are in [`ethereum/README.md`](../ethereum/README.md)
and [`docs/ETHEREUM.md`](ETHEREUM.md).

### Verify URL tracking (after enabling)

- [ ] Signed `/v1/info` includes the expected `urlTracker` (`enabled`, normalized
      address/contract, `rpcUrl`, `chainId`); disabled nodes omit it.
- [ ] The admin panel reads the same record (`urls`, `updatedAt`, `locked`) from the
      contract, and the configured wallet address matches the node's
      `ethereumAddress`.
- [ ] A URL update is visible after the client refreshes (default 24h, or **Check now**)
      and after the trust delay (default 60m); before then the old URL stays applied.
- [ ] After locking, a new `setUrls` from the same address reverts; the record is still
      readable. A locked address cannot be unlocked.
- [ ] No wallet private key/seed phrase is present in `/data`, the container, logs or
      backups; no ETH was sent to the contract.

## 11. Quick reference (do / do not)

**Do**

- Keep one persistent volume/PVC at `/data` per node across every rebuild and upgrade.
- Pin the image tag/digest and record the previous one for rollback.
- Back up both `/data` directories (or snapshot the PVCs) before upgrades or risky
  changes; verify the archive and practice a restore into a temporary volume/PVC.
- Use the admin `info` command/logs to record the reference and admin token; store them
  securely.
- Use HTTPS reverse proxies and `trustProxy` for public nodes; set `publicUrl` to the
  externally reachable origin.
- Keep `storage.backends` local paths relative (inside `/data`) or mount/back up
  external storage separately.
- Remember the provider's persisted Download queue (`download-queue.json`): queued URL
  jobs resume in order after a restart; active storage/crawler jobs are persisted too.
- Keep an Ethereum URL tracker's wallet/seed phrase separate from the node volume and
  backups; it holds public on-chain records and signs URL updates/`lockEdits()`.
- After an admin/client change, rebuild and recreate the container (or roll out the new
  image); the header "page built" time is the Vite build time, and a local `npm run build`
  does not update a running container or a published image ([BUILDING.md](BUILDING.md)).
- Scale out with additional independent nodes/volumes, never replicas on one volume.

**Do not**

- Run `docker compose down -v`, `docker volume rm`/`prune`, `docker system prune
  --volumes`, or `kubectl delete -f deploy/kubernetes/vibeshare.yaml` (it includes
  PVCs), or delete a namespace holding the PVCs, to update or troubleshoot.
- Rename the Compose project/volume or change `claimName`, `--data`, or the `/data`
  mount path during an upgrade.
- Edit `identity.json` by hand or restore another node's identity onto this volume.
- Put admin tokens, node keys, payment private data or storage credentials in Git,
  `.env` committed files, Kubernetes ConfigMaps/YAML or CI logs.
- Run two provider/algorithm processes against the same data directory, or expose port
  7701/7702 directly if a TLS proxy is intended to front them.
- Put an Ethereum wallet's private key/seed phrase in the node data, config, logs or
  backup; the node never needs it. Do not send ETH to the URL tracker contract, and do
  not lock an address before its final URL list is set.
- Trust a backup you have not test-restored.
- Expect a local `npm run build` to update a running container/published image, or a
  tag whose commit predates the admin fix to produce a new build stamp. The release
  image comes from the pushed commit; pull/recreate or update the image and roll out.

For per-key configuration, storage backends, Tor, payments and crawler options see
[OPERATORS.md](OPERATORS.md) and [NODES.md](NODES.md); for build outputs, admin-page
diagnostics, favicons and releases see [BUILDING.md](BUILDING.md); for Ethereum URL
tracking see [ETHEREUM.md](ETHEREUM.md) and [ethereum/README.md](../ethereum/README.md);
for the code map see [ARCHITECTURE.md](ARCHITECTURE.md); for systemd units see
[examples/systemd](../examples/systemd).
