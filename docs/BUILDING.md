# Building, releasing and deploying the UI

This page explains what each build output is for, how the client and the admin console
are built, and why a running node can still show an old "page built" timestamp after a
change. Deployment and data-safety procedures are in
[DEPLOYMENT.md](DEPLOYMENT.md); hosting the static client is covered in
[distribution/README.md](../distribution/README.md).

## 1. Where the outputs live

| Path | Built from | What it is | Committed? |
|---|---|---|---|
| `src/` | — | Server/CLI/client sources: provider, algorithm, client daemon, shared code, demo and CLI. | Yes |
| `gui/` | — | React client (`gui/index.html`, `gui/src/**`) and the node admin console (`gui/admin.html`, `gui/src/admin/**`). | Yes |
| `dist/` | `src/` via `npm run build:node` | Compiled server/CLI JavaScript (`dist/cli.js` is the `vibeshare` bin). | No (git-ignored) |
| `gui/dist/` | `gui/` via Vite | Node-served client + admin bundle: `index.html`, `admin.html`, `assets/*`, `favicon.svg`. | No (git-ignored) |
| `distribution/web/` | `gui/` + `distribution/config.json` via `npm run build:web` | The **checked-in** static web client for GitHub Pages and other static hosts: `index.html`, `assets/*`, `sw.js`, `config.json`, `.nojekyll`, `favicon.svg`, optional `404.html`. | Yes — CI checks it matches the sources |
| `desktop/core/`, `desktop/gui/` | `npm run build`, then `desktop`'s `prepare-app` | Copies of `dist/` and `gui/dist/` placed in the Electron app. | No (git-ignored) |
| `desktop/release/` | Electron Builder | Desktop installers (`.dmg`, `.zip`, `.exe`, `.AppImage`, `.deb`, `.tar.gz`). | No (git-ignored) |
| `release/` | `npm run binaries` | Local standalone binaries and server archives for Linux/macOS/Windows, plus `SHA256SUMS-<version>.txt`. | No (git-ignored) |
| `desktop/` | — | Electron app source. | Yes |
| `deploy/` | — | Docker Compose and Kubernetes deployment files. | Yes |
| `ethereum/` | — | Optional URL-tracker Solidity contract and deployment guide. | Yes |
| `scripts/` | — | Build, release, icon and helper scripts. | Yes |
| `out/` | — | Removed. It was the iOS workflow's artifact directory. | No |
| `mobile/` | — | Removed. There is no native iOS/Xcode app; the client is used in a mobile browser. | No |

The static web client is a different artifact from the node-served GUI. Docker images
and local nodes use `gui/dist/`; the checked-in site in `distribution/web/` is what the
Pages workflow publishes. They are built from the same GUI sources but have different
base paths and entry points.

## 2. Build commands

Install once from the repository root:

```bash
npm ci
npm --prefix gui ci
```

Then, depending on what changed:

```bash
npm run typecheck     # root, tests and GUI, no output
npm run build:node    # src/ -> dist/
npm run build:gui     # gui/ -> gui/dist/ (client + admin)
npm run build:web     # gui/ -> distribution/web/ (static site, checked in)
npm run build         # all three; parallel stages where safe
npm run clean         # removes dist/, gui/dist/, desktop build copies/caches, not distribution/
```

`npm run build` runs through [`scripts/build-all.ts`](../scripts/build-all.ts) and
[`scripts/build-lib.ts`](../scripts/build-lib.ts). The server compile and GUI type-check
run first; the GUI and static web bundles wait for them and can build in parallel. The
web build writes the service worker after the page so the page's clean output cannot
delete `sw.js`.

- `npm run build` and `npm run build:web` rebuild `distribution/web/`. **Commit that
  directory with the source change.** CI's *Web client is built* job rebuilds with the
  committed build stamp and fails if `distribution/web/` differs.
- `VIBESHARE_WEB_OUT=/path` and `npm run build:web -- /path` write the static site
  somewhere else (for a trial or another publishing folder) without changing the
  repository's artifact.
- `npm run binaries` builds standalone executables and small 32-bit server archives into
  `release/`. It embeds `gui/dist/` in the standalone binaries and requires the GUI to be
  built first (it builds it if missing).
- The Electron app needs `npm run build` first; `desktop/scripts/prepare.mjs` copies
  `dist/` to `desktop/core/` and `gui/dist/` to `desktop/gui/`; Electron Builder then
  writes installers to `desktop/release/`.

## 3. How the admin page is built and served

The admin console is a second HTML entry point in the same GUI build:

```text
gui/admin.html  ->  /src/admin/main.tsx  ->  gui/src/admin/** (AdminApp, tabs, panels)
                                                |
                                     Vite (gui/vite.config.ts, inputs main + admin)
                                                v
                          gui/dist/admin.html + gui/dist/assets/admin-<hash>.js + CSS
```

`gui/package.json`'s `build` script runs `tsc --noEmit` and then `vite build`.
`gui/vite.config.ts` declares both `index.html` and `admin.html` as Rollup inputs, so one
build produces:

- `gui/dist/index.html` — the client app, served by the client daemon at `/` or embedded
  in a standalone binary.
- `gui/dist/admin.html` — the provider/algorithm operator console, served at `/admin`.
- `gui/dist/assets/*` — hashed JS/CSS, including `admin-<hash>.js`.
- `gui/dist/favicon.svg` — the built-in favicon fallback.

The Dockerfile's **build stage** runs `npm run build` after copying `src/`, `gui/`,
`scripts/`, `tsconfig.json` and the package manifests. The runtime image copies the built artifacts:

```text
/src/dist      -> /app/dist       (server/CLI)
/src/gui/dist  -> /app/gui/dist   (client index + admin.html + hashed assets + favicon)
```

`src/shared/node/assets.ts` locates `gui/dist` relative to the server module; in the image
that is `/app/gui/dist`. Provider and algorithm nodes keep their landing page at `/`
(with an *Operator dashboard* link) and serve `/admin` from `gui/dist/admin.html`,
`/assets/*` from `gui/dist/assets`, and `/favicon.svg` from `gui/dist/favicon.svg`. The
client daemon (`vibeshare client`) serves `gui/dist/index.html` at `/` and its assets from
the same directory. This is why a local `npm run build` does **not** change a running
container: it writes `gui/dist/` and `dist/` in the working tree, not inside the image or
a running container.

## 4. Build stamp and a stale admin page

Both the admin header and the client Settings page show **`page built <timestamp>`**. The
value comes from Vite's `__VS_BUILD__` define:

- `gui/vite.config.ts` computes the GUI stamp from `VIBESHARE_BUILD_STAMP` if set, else
  the current UTC minute.
- `gui/vite.web.config.ts` does the same for the static web client. CI reads the stamp
  already baked into `distribution/web/assets/main-*.js` and rebuilds with it so the
  committed artifact is reproducible.
- `gui/src/admin/AdminApp.tsx` displays it in the admin header; `gui/src/pages/Settings.tsx`
  displays it in the client. It is a **build time**, not a start/deploy time.

If the header shows an old build after you changed the admin UI, check these in order:

1. **Local build only?** `npm run build` updated local `gui/dist/`; a running container or
   a published image still has the old files. Pull/build and recreate the container, or
   update the Kubernetes image and roll out.
2. **Uncommitted or unpushed source?** The release workflow checks out the repository.
   Uncommitted edits in your working tree are never in a GitHub release image. Commit and
   push the change, then create the image from that commit (push a new tag or run the
   release workflow for the right ref).
3. **Tag on the wrong commit?** A tag release builds the commit the tag points to, not
   the latest branch head. Check with `git rev-parse <tag>^{commit}` and compare it with
   the commit containing the fix. A manual dispatch builds the selected ref; the optional
   tag input only sets the release/image tag, it does not choose a different commit. If
   that tag already exists, GitHub keeps it at its old commit when attaching the release,
   so use a new tag or make sure the selected ref matches the existing tag.
4. **Old image still running?** A registry release image is built from the pushed commit
   by GitHub Actions. `docker compose pull` only downloads it; `docker compose up -d`
   (or `--no-build` after a pull) is what recreates the containers. On Kubernetes,
   applying a manifest with a mutable tag such as `:latest` may not start a new ReplicaSet;
   use an immutable tag/digest, or update the tag and run `kubectl rollout restart`.
5. **Pinned stamp?** If you deliberately built with `VIBESHARE_BUILD_STAMP`, the visible
   timestamp is the pinned one, not the hour you ran the build. This is for reproducible
   CI artifacts, not a sign of an old image.

### Verify what a container actually contains

Open `<public-url>/admin` and read the header, then compare it with the image and the
files in the container:

```bash
# The image's creation time (registry or local image)
docker image inspect ghcr.io/mabzgamesstudio/vibeshare:<tag> --format '{{.Created}}'

# The page-built stamps in the admin/client assets inside the running provider
docker compose exec -T provider sh -c \
  "grep -RhoE '20[0-9]{2}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} UTC' /app/gui/dist/assets | sort -u"

# Which image/tag the Compose service is using
docker compose images provider
```

For Kubernetes, use `kubectl -n vibeshare exec deploy/vibeshare-provider -- sh -c
"grep -RhoE '20[0-9]{2}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} UTC' /app/gui/dist/assets"`
and `kubectl -n vibeshare describe pod ...` or the manifest's `image:` value. The header
stamp is UTC; the image's `Created` time should be at or shortly after that stamp from the
same build run. If the header is much older than the image, you are looking at stale
assets or an older copied bundle.

To update a local/source deployment, run `npm run build`. For a container, use the
[image upgrade steps](DEPLOYMENT.md#3-docker-compose) (Compose) or
[Kubernetes steps](DEPLOYMENT.md#4-kubernetes). In short, after the new image/tag is
published:

```bash
# Docker Compose: download the new image and recreate from it
docker compose pull provider algorithm
docker compose up -d --no-build
# If the tag itself did not change (for example :latest), add --force-recreate
```

For Kubernetes, change both `image:` values (prefer an immutable tag/digest), apply the
manifest and watch the rollout; if a mutable tag did not change, restart the Deployments:

```bash
kubectl -n vibeshare apply -f deploy/kubernetes/vibeshare.yaml
kubectl -n vibeshare rollout status deployment/vibeshare-provider
kubectl -n vibeshare rollout status deployment/vibeshare-algorithm
# when the tag did not change:
kubectl -n vibeshare rollout restart deployment/vibeshare-provider deployment/vibeshare-algorithm
```

Never delete or recreate the `/data` volume/PVC to make a new image take effect.

## 5. Static web client and favicon

`distribution/web/index.html` is built with `base: './'` and is meant to live in a
subfolder such as `https://mabzgamesstudio.github.io/WebPages/pages/vibeShare/`. Its
favicon chain is relative to that page:

1. `../../favicons/vibeShare/favicon.ico` — the shared icon in the Pages repository's
   `favicons/vibeShare/` folder (this is why no `.ico` copy is needed in this project).
2. `../../favicons/Mabz/favicon.ico` — the fallback shared icon.
3. `./favicon.svg` — the icon bundled in this project.

The link is rewritten for client builds by `clientFavicon()` in
[`gui/vite.web.config.ts`](../gui/vite.web.config.ts), after Vite's own URL rewriting.
A small inline script starts with the first candidate and sends a `HEAD` request for
each entry in that fixed list; it moves to the next candidate on a non-OK or failed
response and probes each URL at most once (no loop). When the client is served by a node
at the origin root (`/`), the script goes directly to `./favicon.svg`, because there is
no parent `favicons/` folder there. The admin page is deliberately not changed:
`gui/admin.html` keeps its own `/favicon.svg`.

Do not replace this with an absolute `/favicon.svg` for the static client: under
`/WebPages/pages/vibeShare/` that would look for the wrong origin-root file. The generated
`distribution/web/index.html` contains the two `../../favicons/...` paths and the
`./favicon.svg` fallback; `gui/admin.html` keeps `/favicon.svg`. If you change the
favicon links or client sources, rebuild and commit `distribution/web/`:

```bash
npm run build:web
git status --short distribution/web
```

Publishing is described in [distribution/README.md](../distribution/README.md); the
[Web client workflow](../.github/workflows/web.yml) builds the artifact and can publish it
to the Pages repository when run by hand. The static site is for desktop and mobile
browsers alike.

## 6. Releases, tags and CI

The [Release workflow](../.github/workflows/release.yml) builds the standalone binaries,
the Electron packages and the Docker image, then creates the GitHub release. It runs on:

- **A pushed tag** matching `v*`: the effective tag is the pushed tag (for example
  `v0.2.0`). Docker gets `v0.2.0`, the bare semver tag `0.2.0` and `latest`, plus the
  release assets.
- **Manual dispatch** from the Actions tab: an optional `tag` input is used when given;
  otherwise the effective tag is `v<package.json version>`. The image is built from the
  selected ref's commit, and the release is created/updated under the explicit effective
  tag. A new tag is created at that commit; an existing tag keeps its own commit. A manual
  run no longer fails with GitHub's "Releases requires a tag" error.

```bash
# Normal tagged release
git tag v0.2.0
git push origin v0.2.0
```

Until a tagged release has run, GHCR may contain only `:latest` (the current default in
`deploy/docker.env.example`); publish a tagged release before relying on a version tag.
`:latest` always exists but is mutable: after it moves, Compose needs a recreate
(`docker compose up -d --force-recreate` or a fresh pull/recreate) and Kubernetes needs a
rollout restart; pinning an immutable tag or digest is safer.

The release's publish job waits for the binaries, desktop packages and Docker image, so a
release is not published with a missing download. GitHub Actions permissions include
`contents: write` for creating the release/tag and `packages: write` for GHCR.

CI (`.github/workflows/ci.yml`) runs the test matrix, checks the static site and smoke
tests a binary. The full test suite uses `node:test` through `tsx`; `npm test` sets:

```text
--test-force-exit            exit after all tests, even if a handle is left open
--test-timeout=180000        fail and report the hanging test/file after 3 minutes
```

The matrix test job also has `timeout-minutes: 30`, so a stuck Linux worker cannot occupy
the default six-hour limit. A timeout now reports the hanging test/file instead of waiting
indefinitely; if a test genuinely hangs, fix that test or its open server/timer rather
than raising the limit. Local usage is the same as CI:

```bash
npm test                                  # full suite
npx tsx --test --test-force-exit --test-timeout=180000 tests/gui/favicon.test.ts
```

## 7. No native iOS build

The native Capacitor/Xcode project, the *iOS app* workflow and the `out/` artifact
directory were removed. There is no iOS `.ipa` or TestFlight build. Use the client in a
mobile browser (the web client or a node's GUI); iOS/Safari-specific playback and input
support in the GUI remains. The repository no longer contains the `mobile/` project or
the old iOS-only build docs (the rows above are shown only to say they were removed).

## 8. Quick checklist

- Changed `src/`? `npm run build:node` (or `npm run build`); commit source, not `dist/`.
- Changed `gui/`? `npm run build` (and `npm run build:web` if the static client changed);
  commit source and `distribution/web/`; rebuild/restart containers.
- Changed `distribution/config.json`? It applies to new visitors before the next build and
  is copied into `distribution/web/config.json` by `build:web`; keep both in sync when
  publishing.
- Building an image? The Dockerfile runs `npm run build` inside the image; it does not
  read your local `gui/dist/` or `dist/`. A registry release image is built from the
  pushed commit by GitHub Actions.
- Admin header says old timestamp? Check commit/tag, image tag, pull/rollout, then compare
  the in-container stamp with the image.
- Links: [DEPLOYMENT.md](DEPLOYMENT.md) · [QUICKSTART.md](QUICKSTART.md) ·
  [distribution/README.md](../distribution/README.md) · [AGENTS.md](../AGENTS.md).
