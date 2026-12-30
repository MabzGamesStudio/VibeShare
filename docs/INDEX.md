# Documentation index

Every document in the repository, in reading order. Start with the README for
the overview; pick the guide that matches what you are doing.

| Document | What it covers | For whom |
|---|---|---|
| [README.md](../README.md) | What VibeShare is, the three node types, install and run in one page, links to everything else | Everyone, first contact |
| [QUICKSTART.md](QUICKSTART.md) | Installing and first run per OS (desktop app, command line, Docker, from source, the demo network) | New users and operators |
| [BUILDING.md](BUILDING.md) | Build outputs (`dist/`, `gui/dist/`, `distribution/web/`, `desktop/`, `release/`), how the admin page is built and served, the build stamp, favicon fallbacks, release tags/CI and stale admin builds | Contributors, release managers, operators |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Deploying, upgrading, backing up and restoring provider and algorithm nodes on Docker Compose and Kubernetes: persistent data layout, state-file inventory, image updates, volumes/PVCs, snapshots, restore tests, verification checklist and audit/secrets notes | Node operators, AI assistants |
| [CLIENT.md](CLIENT.md) | The client app: pages, watch, publish, earning credits, settings, profiles, privacy features, and the web client for desktop and mobile browsers | Users |
| [NODES.md](NODES.md) | Running provider and algorithm nodes: configuration, the admin console, storage, tiers, peering, payments, crawling | Node operators |
| [OPERATORS.md](OPERATORS.md) | The operator's reference: every configuration key, Tor, payment methods, storage backends and the storage service in detail, the crawler and platform APIs, the security checklist | Node operators, deep dives |
| [ETHEREUM.md](ETHEREUM.md) | Optional Ethereum URL tracking: the public registry contract, how nodes advertise it in signed info, wallet-based publishing/locking, and how clients cache URLs and enforce a trust delay | Operators, client users, developers |
| [ENCRYPTION.md](ENCRYPTION.md) | Identity keys (ML-DSA-87), request/data verification, token lifetimes and refresh, encryption schemes, YouTube API listing lifetime | Users, operators, implementers |
| [PROTOCOL.md](PROTOCOL.md) | The wire protocol: identifiers, node info, accounts, credits, every route of every node type and the client daemon, as tables | Client/node implementers |
| [ARCHITECTURE.md](ARCHITECTURE.md) | The codebase: module map, import graph, the browser/Node boundary, where each kind of change goes, a navigation guide for AI assistants | Contributors |
| [AGENTS.md](../AGENTS.md) | AI/operator guide at the repository root: architecture map, commands (test/typecheck/build), data directories, node types/ports, deployment files, admin UI tabs, upgrade safety rules and the no-auto-commit policy | AI assistants, new maintainers and operators |
| [EXTENDING.md](EXTENDING.md) | Every extension point with a worked example: ranking modules, storage backends, payment methods, crawler adapters, hosting platforms, page presets, moderation | Contributors, tinkerers |

## Elsewhere in the repository

| Document | What it covers |
|---|---|
| [deploy/README.md](../deploy/README.md) | Deployment file map and quick starts; links to the Compose image/env template and Kubernetes manifests (`deploy/kubernetes/README.md`, `deploy/kubernetes/vibeshare.yaml`) |
| [ethereum/README.md](../ethereum/README.md) | Deploying the optional URL tracker contract (Remix, Hardhat, Foundry), RPC/network choices, wallet/URL publishing and locking, and client setup; source contract is `ethereum/UrlTracker.sol` |
| [distribution/README.md](../distribution/README.md) | Building and hosting the static web client (`distribution/config.json`, `npm run build:web`) |
| [examples/](../examples) | Example node configs, a custom ranking module (`examples/ranking/ranker.mjs`), systemd units |
| [docs/images/](images) | Screenshots used by the documentation |

## Quick answers

- *How do I install it?* → [QUICKSTART.md](QUICKSTART.md)
- *What do the client pages do?* → [CLIENT.md](CLIENT.md)
- *How do I run a node?* → [NODES.md](NODES.md) · *What is every config key?* → [OPERATORS.md](OPERATORS.md)
- *How do I deploy, upgrade, back up and restore nodes?* → [DEPLOYMENT.md](DEPLOYMENT.md) · [deploy/README.md](../deploy/README.md)
- *How are the client, admin page and releases built?* → [BUILDING.md](BUILDING.md)
- *How do I publish or move a node's URL through Ethereum?* → [ETHEREUM.md](ETHEREUM.md) · [ethereum/README.md](../ethereum/README.md)
- *I am an AI or a new operator — where do I start?* → [AGENTS.md](../AGENTS.md) · [ARCHITECTURE.md](ARCHITECTURE.md)
- *What is the API?* → [PROTOCOL.md](PROTOCOL.md)
- *Where in the code do I add X?* → [ARCHITECTURE.md](ARCHITECTURE.md) · [EXTENDING.md](EXTENDING.md)
