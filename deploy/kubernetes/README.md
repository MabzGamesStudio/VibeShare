# VibeShare on Kubernetes

[`vibeshare.yaml`](vibeshare.yaml) runs one content-provider node and one algorithm
node, each as a single-replica Deployment with its own persistent data. The manifests
are deliberately small and portable: they use the cluster's default StorageClass, no
Ingress controller and no Secret objects.

For the image layout and general operator guidance, see
[`docs/DEPLOYMENT.md`](../../docs/DEPLOYMENT.md).

## What is created

| Object | Name | Notes |
|---|---|---|
| PVC | `vibeshare-provider-data` | 20Gi, `ReadWriteOnce`, mounted at `/data` (node data at `/data/provider`) |
| Deployment | `vibeshare-provider` | 1 replica, strategy `Recreate`, `--port 7701`, `--data /data/provider` |
| Service | `vibeshare-provider` | `ClusterIP`, port 7701 |
| PVC | `vibeshare-algorithm-data` | 5Gi, `ReadWriteOnce`, mounted at `/data` (node data at `/data/algorithm`) |
| Deployment | `vibeshare-algorithm` | 1 replica, strategy `Recreate`, `--port 7702`, `--data /data/algorithm` |
| Service | `vibeshare-algorithm` | `ClusterIP`, port 7702 |

Both containers use `VIBESHARE_HOME=/data`, the image `ghcr.io/mabzgamesstudio/vibeshare:latest`
(placeholder — pin a version or digest before production), arguments
`--host 0.0.0.0 --port <7701|7702> --public-url $(PUBLIC_URL)`, and a readiness/liveness
probe on `GET /v1/info`. `/v1/info` is public, unauthenticated and exempt from the
encrypted peer protocol, so it is safe for probes.

## Before applying

1. **Image.** Change both `image:` values to an immutable tag or digest. The manifests
   default to `:latest`; a restart may otherwise reuse a cached copy. If the registry is
   private, add `imagePullSecrets` to both Pod specs.
2. **Public URLs.** The Services are `ClusterIP` only. Expose them through an Ingress or
   a `LoadBalancer`, then set `PUBLIC_URL` in each Deployment to the externally reachable
   **HTTPS origin** clients use, for example `https://cdn.example.com` (provider) and
   `https://feed.example.com` (algorithm). The container args read the env value through
   Kubernetes `$(PUBLIC_URL)` expansion. Do not include a path or trailing slash; use a
   separate hostname per node if possible. If TLS ends at a reverse proxy, also decide
   whether `trustProxy` should be enabled in the node's `config.json` on the PVC.
3. **Storage.** The default sizes are 20Gi for content and 5Gi for the algorithm node.
   Adjust `spec.resources.requests.storage` before first use if you need more. Both PVCs
   use the default StorageClass; uncomment `storageClassName` if the cluster has no
   default or you need a class with snapshots/expansion. Most classes allow expansion
   later, but never shrinking.
4. **Resources.** No CPU/memory requests or limits are set. Provider conversions and
   VVSH encoding can be CPU- and memory-heavy; set `resources` for your node size before
   production. A small starting point is shown commented in the YAML.
5. **Security context.** The image runs as the Debian `node` user, uid/gid **1000**.
   The Pods set `runAsNonRoot`, `runAsUser: 1000`, `runAsGroup: 1000`, `fsGroup: 1000`
   (`fsGroupChangePolicy: OnRootMismatch`) and `seccompProfile: RuntimeDefault`; the
   containers drop all capabilities and use a read-only root filesystem. The provider's
   FFmpeg and upload staging use `TMPDIR=/tmp`, which is a writable `emptyDir`; `HOME` is
   also `/tmp`. If you use a custom image with another user, update these IDs.
6. **Secrets.** There are no admin tokens, storage credentials or other plaintext
   secrets in the manifest. The node generates `admin-token` under its data directory
   on first start; identity and encryption keys live there too. Treat the PVCs as
   sensitive: restrict cluster access and encrypt volumes/snapshots at rest. If you
   explicitly inject an admin token or backend credentials, use a Kubernetes Secret
   (for example a `secretKeyRef`) — do not paste them into this file.

## Apply and verify

```sh
# Optional, if you want a dedicated namespace:
# kubectl create namespace vibeshare
# kubectl apply -n vibeshare -f deploy/kubernetes/vibeshare.yaml
# Use `-n vibeshare` on the commands below too.

kubectl apply -f deploy/kubernetes/vibeshare.yaml
kubectl rollout status deployment/vibeshare-provider
kubectl rollout status deployment/vibeshare-algorithm
kubectl get pods,pvc,svc -l app.kubernetes.io/name=vibeshare
```

Check the nodes locally without exposing them:

```sh
kubectl port-forward svc/vibeshare-provider 7701:7701
# in another shell:
curl -fsS http://127.0.0.1:7701/v1/info
```

Print each node's reference and admin token from inside the running pod (the token is
never put in the manifest):

```sh
kubectl exec deploy/vibeshare-provider -- node dist/cli.js info --data /data/provider
kubectl exec deploy/vibeshare-algorithm -- node dist/cli.js info --data /data/algorithm
```

The public URL you configured is used in the node reference. Clients need the provider
reference and algorithm reference; the admin token is only for `/admin`.

## Upgrades and restarts

- **An image upgrade keeps the PVCs.** Change the image tag/digest in `vibeshare.yaml`
  and run `kubectl apply -f deploy/kubernetes/vibeshare.yaml`. Because the strategy is
  `Recreate`, the old pod is terminated before the new one mounts the same RWO claim.
  The PVC and everything under `/data` remain.
- If you use a mutable tag such as `:latest` and do not change the Deployment template,
  `kubectl apply` is a no-op and nodes are not rolled. Use immutable tags/digests, or
  run `kubectl rollout restart deployment/vibeshare-provider` (and the algorithm
  deployment) after updating the image.
- Do **not** change the PVC names or delete/recreate the PVCs to upgrade. A fresh PVC
  creates a new node identity (and therefore a new node reference); it does not restore
  old content or reputation.
- Roll back by re-applying the previous image tag/digest. Take a backup first; node data
  formats may change between versions.
- A node cannot be horizontally scaled with these manifests: there is one node identity
  and one ReadWriteOnce volume. Running two pods against the same claim/data is not
  supported.

## Backup

The PVCs hold the only copy of the node identity, admin token, ledger, config, hosted
content and algorithm registry/thumbnails. Back them up independently of the Pods.
For a consistent backup, briefly quiesce the node (scale its Deployment to 0), or take
the backup through storage snapshots with the application's write pattern in mind.

### Volume snapshot (preferred when the CSI driver supports it)

```sh
kubectl scale deployment/vibeshare-provider --replicas=0
kubectl get volumesnapshotclass
# Create a VolumeSnapshot for PVC vibeshare-provider-data using your snapshot class,
# then scale the node back to 1:
kubectl scale deployment/vibeshare-provider --replicas=1
```

A minimal snapshot object (install/choose `volumeSnapshotClassName` for your cluster):

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: vibeshare-provider-data-2026-12-24
spec:
  volumeSnapshotClassName: <your-csi-snapshot-class>
  source:
    persistentVolumeClaimName: vibeshare-provider-data
```

Repeat for `vibeshare-algorithm-data`. Restore by creating a PVC from the snapshot
contents; it must end up with the same claim name as the Deployment expects
(`vibeshare-provider-data` / `vibeshare-algorithm-data`), or update `claimName` in the
YAML and re-apply. Do not run the Deployment and the restore/backup pod against the same
RWO claim on different nodes.

### Portable tar (works without CSI snapshots)

For a best-effort backup of a running node:

```sh
kubectl exec deployment/vibeshare-provider -- \
  tar -C /data/provider -czf - . > "provider-data-$(date +%F).tgz"
kubectl exec deployment/vibeshare-algorithm -- \
  tar -C /data/algorithm -czf - . > "algorithm-data-$(date +%F).tgz"
```

For a quiesced backup, scale the Deployment to 0 first, run a maintenance Pod that
mounts the same PVC at `/data` with the same uid/gid/fsGroup (1000) and read-only root
filesystem, and stream `tar -C /data/provider -czf - .` out of it. Then scale the
Deployment back to 1. Store the archives and snapshots outside the cluster.

Restore tar data the same way: scale the node to 0, mount a fresh PVC in a maintenance
Pod with the same security context, `tar -C /data/provider -xzf -` the archive into the
mounted `/data`, then scale the node back to 1. Restore both directories if you are
rebuilding the pair; a node whose identity and data are lost cannot be recreated from
another node's data.

## Removing or replacing data

```sh
# Delete only the workloads, keeping the PVCs:
kubectl delete deployment/vibeshare-provider deployment/vibeshare-algorithm
kubectl delete service/vibeshare-provider service/vibeshare-algorithm
```

`kubectl delete -f deploy/kubernetes/vibeshare.yaml` also deletes **both PVCs** and
permanently destroys node identities and content. Do not use it for upgrades or routine
maintenance. Only delete a PVC after a verified backup and when you intentionally want
that node to start from an empty identity.

## Assumptions and limitations

- A Kubernetes cluster with dynamic provisioning for `ReadWriteOnce` volumes, a default
  StorageClass (or one set explicitly), and a CNI that allows Pod-to-Service traffic.
- One provider node and one algorithm node; each is a single-writer process. Peering
  and node-to-node networking are configured as usual in each node's config, not by
  these manifests.
- The manifest creates no Ingress, TLS certificate, network policy or monitoring.
  Expose the Services with your platform's normal ingress/load-balancer and TLS setup,
  and set `PUBLIC_URL` to the resulting HTTPS origins.
- The read-only root filesystem assumes the shipped image only writes to `/data` and
  `/tmp`; if you add a backend or tool that writes elsewhere, add a volume for it.
- Kubernetes variable expansion (`$(PUBLIC_URL)`) is used in container arguments. If
  you copy these args into another system, expand the URL yourself.
- YAML syntax and structure are checked before commit; run
  `kubectl apply --dry-run=server -f deploy/kubernetes/vibeshare.yaml` against your
  cluster and confirm the CSI snapshot class / StorageClass names before production.
