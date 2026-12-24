# Deploying VibeShare

This folder holds the deployment entry points for the two server node types —
**content provider** and **search algorithm**. The full deploy/upgrade/backup/restore
runbook, state-file inventory and safety checklist is in
[docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md). The AI/operator quick reference is
[AGENTS.md](../AGENTS.md).

| Path | What it is |
|---|---|
| [../Dockerfile](../Dockerfile) | Multi-stage image for both node types; sets `VIBESHARE_HOME=/data`, runs as uid 1000 (user `node`), installs FFmpeg, and declares `/data` as the persistent volume. |
| [../docker-compose.yml](../docker-compose.yml) | Provider (`:7701`) and algorithm (`:7702`) with explicit named volumes and explicit `--data /data/provider` / `--data /data/algorithm`. |
| [docker.env.example](docker.env.example) | Optional `.env` template: pin `VIBESHARE_IMAGE` to a release tag, set `PUBLIC_HOST`. Copy to the repository root as `.env` (git-ignored). |
| [kubernetes/vibeshare.yaml](kubernetes/vibeshare.yaml) | Provider and algorithm Deployments (Recreate), PVCs mounted at `/data`, ClusterIP Services, probes and non-root security contexts. No Ingress or Secrets. |
| [kubernetes/README.md](kubernetes/README.md) | Kubernetes-specific assumptions, apply/verify steps, snapshot/tar backups and PVC-retention warnings. |

## Persistence in one paragraph

All node state lives under `/data/<kind>`: provider at `/data/provider`, algorithm at
`/data/algorithm` (with `VIBESHARE_HOME=/data`, the default). That includes the node
identity and reference, admin token, encryption keys, config, ledger and audit log,
payments, moderation, provider content index and blobs, algorithm registry and
thumbnails, crawler state and trace log. A container/image upgrade only replaces the
container; it must be started with the **same named volume or PVC** mounted at `/data`.
Never use `docker compose down -v`, `docker volume prune`, `docker system prune
--volumes`, or `kubectl delete -f deploy/kubernetes/vibeshare.yaml` (that deletes the
PVCs). Back up the volumes/PVCs before upgrading and keep the previous image tag for
rollback.

## Docker Compose quick start

```sh
# Optional: pin a release tag and set the host clients use
cp deploy/docker.env.example .env
# edit .env: VIBESHARE_IMAGE=ghcr.io/mabzgamesstudio/vibeshare:<release-tag>
#            PUBLIC_HOST=cdn.example.org (or localhost for local testing)

docker compose pull provider algorithm   # or: docker compose up -d --build
docker compose up -d --no-build
docker compose logs provider algorithm   # prints references, admin URLs and tokens
```

`docker compose up -d` also works from a fresh checkout and builds the image locally
when needed. See [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#3-docker-compose) for
upgrading, backup/restore and verification.

## Kubernetes quick start

Edit [kubernetes/vibeshare.yaml](kubernetes/vibeshare.yaml) first: pin an immutable
image tag/digest, replace both `PUBLIC_URL` placeholder hostnames with the externally
reachable HTTPS origins, and size the PVCs/resources for the cluster. Then:

```sh
kubectl apply -f deploy/kubernetes/vibeshare.yaml
kubectl rollout status deployment/vibeshare-provider
kubectl rollout status deployment/vibeshare-algorithm
kubectl get pods,pvc,svc -l app.kubernetes.io/name=vibeshare
```

The Services are ClusterIP; add an Ingress/LoadBalancer and TLS, and set
`PUBLIC_URL` to that external origin. See
[kubernetes/README.md](kubernetes/README.md) and
[docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md#4-kubernetes).

## Not included

- No TLS certificates, Ingress controller, secrets or backup credentials are shipped.
- No systemd units here; examples are in [examples/systemd](../examples/systemd).
- One process per node and one writer per data directory. Do not run two replicas
  against the same volume/PVC or scale a Deployment above 1; run additional nodes
  with their own volumes and identities instead.
