# Ethereum URL tracking (optional)

VibeShare provider and algorithm nodes can optionally publish their current public
URL(s) in a small public Ethereum registry contract. Clients that opt in read the
contract, cache the URL list and move the node to a newly published URL only after a
configurable **trust delay**. The node's cryptographic identity (its reference key, its
signed `/v1/info` and content hashes) does not change; this is a relocation signal, not a
replacement for identity verification.

The feature is **off by default** for both nodes and clients. It adds **no new node state
files** and no change to Docker/Kubernetes volumes: node settings are the `urlTracker`
block in `config.json`, the contract and URL records live on Ethereum, and the client's
cache lives in the client's own settings.

- Contract source: [`ethereum/UrlTracker.sol`](../ethereum/UrlTracker.sol)
- Step-by-step deployment + wallet + client guide: [`ethereum/README.md`](../ethereum/README.md)
- ABI and helpers: [`src/shared/ethereum.ts`](../src/shared/ethereum.ts) (`URL_TRACKER_ABI`)
- Operator config reference: [`OPERATORS.md`](OPERATORS.md#ethereum-url-tracker)
- Deployment/backup notes: [`DEPLOYMENT.md`](DEPLOYMENT.md#10-ethereum-url-tracking-optional)

## The contract

`UrlTracker` is a single Solidity 0.8.20+ (MIT) contract with no constructor arguments
and no owner/admin. Each Ethereum address owns one record:

```solidity
struct Entry {
    string urls;       // comma-separated URL string, stored verbatim
    uint64 updatedAt;  // block timestamp (Unix seconds) of the last setUrls; 0 = never
    bool locked;       // irreversible after lockEdits()
}
mapping(address => Entry) // private; read via getEntry
```

The contract exposes exactly three functions and two events:

- `setUrls(string commaSeparatedUrls)` — stores only `msg.sender`'s record, requires it
  is not locked, updates `updatedAt = uint64(block.timestamp)`, emits
  `UrlsUpdated(indexed account, urls, updatedAt)`.
- `lockEdits()` — sets only `msg.sender`'s `locked = true`, requires not already locked,
  emits `EditLocked(indexed account)`. **Irreversible**; no unlock and no admin override.
- `getEntry(address account) view returns (string urls, uint64 updatedAt, bool locked)`
  — an address that never wrote returns `("", 0, false)`.

There are **no payable functions, no receive/fallback accepting ETH and no ETH
transfer**. The contract never holds ETH; only transaction gas is spent on deployment,
`setUrls` and `lockEdits`. Data is stored verbatim (the contract does not validate or
fetch URLs). On-chain values are **public and permanent** — never put secrets there.
The contract proves only who published a URL list and when; it **does not prove control
of the URL's content**.

The record is tied to the Ethereum **address** derived from its public key. To change
keys, use a new address for a new record and lock the old address.

## How it fits together

1. **Operator deploys the contract once** on a chain (Ethereum mainnet, an L2 or a
   testnet). Many nodes can share the same contract; each node is identified by its own
   Ethereum address. The deploying wallet gets no special privileges.
2. **Node advertises public facts** in its signed `/v1/info` while enabled:
   `urlTracker: { enabled, ethereumAddress, contractAddress, rpcUrl?, chainId }`.
   The node stores only public configuration; it never holds an Ethereum private key and
   never signs Ethereum transactions. The node's normal `publicUrl`/reference and its
   identity key are separate.
3. **Operator publishes URLs** from the admin console. The Settings group **Ethereum URL
   tracker** contains the fields and an EIP-1193 wallet panel (MetaMask or compatible).
   The wallet is the browser's signer: it sends `setUrls` and optionally `lockEdits` to
   the contract. The node does not relay the transaction.
4. **Clients opt in** under the **Nodes** tab's **Ethereum URL tracker** card. A client
   reads the contract, caches the result in its own settings and only applies a changed
   URL after the trust delay. The node's signed info tells the client which Ethereum
   address/contract to read (unless the client configured a contract override).

## Data and persistence

| Data | Where it lives | In the node `/data` volume? |
|---|---|---|
| `urlTracker.enabled`, `ethereumAddress`, `contractAddress`, `rpcUrl`, `chainId` | Node's persisted `config.json` | Yes (ordinary config; no new file) |
| Deployed contract and URL records (`urls`, `updatedAt`, `locked`) | On the Ethereum chain | No — on-chain, not in backups |
| Wallet private key / seed phrase | Operator's wallet, separate from the node | No — never store in node data, config, logs or backups |
| Client cache (`urls`, `updatedAt`, `checkedAt`, `appliedUrl`, `error`, per node) | Client settings | No — client-side only |
| Signed advertisement (`urlTracker` in `/v1/info`) | Generated from node config on each info request | No extra file |

No new state files are created and backup/restore volumes/PVCs are unchanged. The provider/algorithm node
never contacts the RPC endpoint itself; the admin browser and clients perform reads and
the wallet performs writes. A self-hosted RPC must therefore be reachable from those
clients/browsers, not necessarily from the node container.

## For node operators

### 1. Deploy `UrlTracker`

Follow [`ethereum/README.md`](../ethereum/README.md). The short version:

- **Remix:** open the contract, compile with Solidity 0.8.20+, deploy with MetaMask (no
  constructor arguments) on the chosen chain, copy the contract address and chain id,
  verify the source on the explorer.
- **Hardhat / Foundry:** use the concise configs/commands in the README (or the optional
  `ethereum/scripts/deploy.mjs` with a Hardhat/Foundry artifact). Keep RPC URLs and the
  deployer key in environment variables, never in Git.
- First test on Sepolia (`11155111`) or another testnet. Deployment and writes cost gas
  in the chain's native token; L2s are usually cheaper. No ETH is sent to or held by the
  contract.
- Deploy once per chain. The same contract can serve many nodes. Record both the
  **contract address** and **chain id**.

### 2. Configure the node

In **Settings → Ethereum URL tracker** on a provider or algorithm node (or in
`config.json`):

```json
"urlTracker": {
  "enabled": true,
  "ethereumAddress": "0xYourWalletAddress",
  "contractAddress": "0xDeployedContract",
  "rpcUrl": "https://sepolia.example-rpc",
  "chainId": 11155111
}
```

- `enabled` — off by default; when true, the node advertises the object in signed
  `/v1/info`.
- `ethereumAddress` — the wallet account address (`0x` + 40 hex) or a compressed/
  uncompressed secp256k1 public key (the node derives the address). Private keys and
  seed phrases are never accepted. The wallet you connect must control this address.
- `contractAddress` — the deployed `UrlTracker` address. `chainId` — the chain where it
  lives (default `1`; must match the RPC). `rpcUrl` — required while enabled, http(s);
  advertised in signed info. Clients may use their own RPC.
- Enabling requires a valid address, contract and RPC; disabled nodes may keep them
  empty. Settings are saved in `config.json` and apply without a container rebuild or
  node restart.

### 3. Publish URLs and optionally lock

The **Ethereum URL tracker** wallet panel sits below the Settings fields and reads the
configured address's record through the configured RPC even before a wallet is
connected. It works even while tracking is **disabled** if the four fields are complete:
the node just does not advertise the record in signed info until `enabled` is true, while
the panel can still inspect, publish and lock the on-chain entry. Missing/invalid fields
show "URL tracking is not ready" and disable reading, saving and locking.

Click **Connect wallet** (EIP-1193/MetaMask); the wallet account must match the configured
`ethereumAddress` and its chain must match `chainId`, or the panel warns and disables
writes. **Read on-chain record** refreshes the record (it is also read automatically on
load and after connecting).

Enter the node's public URL(s) in **URLs to publish (comma-separated http/https links)**,
primary first; **Use this node's public URL** appends the configured `publicUrl`. Invalid
entries are rejected before the wallet is asked to send anything. For example:

```text
https://cdn.example.org, https://mirror.example.net
```

Click **Save URLs on-chain** and confirm the transaction. The panel waits for one
confirmation, reports the hash and re-reads the record; `updatedAt` becomes the block
timestamp. Changing the list later is another transaction to the same contract; no node
redeploy, config change or contract redeploy is needed while the address is unlocked.
Only gas is spent. Keep secrets out of the list — it is public forever.

To lock, tick **I understand that locking permanently removes the ability to edit this URL
record on-chain. This cannot be undone.**, then click **Lock edit privileges permanently**
and confirm the browser dialog (it names the address, contract and chain) and the wallet
transaction. The panel waits for one confirmation, reports the hash and re-reads the
record. `lockEdits()` is **irreversible** and stops all future `setUrls` for that address.
It does not delete the record or change its URLs; clients keep reading it. After locking,
the URL field is read-only, Save/Lock are disabled and the panel shows a locked banner;
reading remains available. Lock only after the final URL list is set. If the wallet key is
exposed:

1. From a safe wallet, call `lockEdits()` for the old address immediately so it can never
   redirect clients again.
2. Create a new wallet/address, set its record from the new wallet and update the node's
   `ethereumAddress` setting to the new address. Publish from the new address. Clients
   see the new address in the node's signed info; keep the old record locked.
3. Never reuse the exposed address or its key.

### 4. Plan the transition

Clients do **not** switch immediately. They refresh on their schedule (default 24h) and
only trust a changed URL after the trust delay (default 60m) measured from `updatedAt`.
URL selection in the current client is important:

- It compares the node's current URL with the whole comma-separated list. If the current
  URL appears **anywhere** in the list, the node URL is left unchanged.
- Otherwise it applies the **first valid URL** in the list. It does **not** fail over to
  later URLs if the first is unreachable.

Therefore, to move a node: publish the new URL first and **remove the old URL from the
list**. Keep the old host serving the node (DNS/TLS/host) during the transition so clients
can still reach it to learn the change; remove it only after clients have refreshed and
the trust delay has passed. A client that has never cached the node's record cannot
discover the new URL if the old host is already gone. The node still serves its signed
identity and content; the tracker only tells clients where to find it.

See [DEPLOYMENT.md § Ethereum URL tracking](DEPLOYMENT.md#10-ethereum-url-tracking-optional)
for how this fits into a container upgrade and backup routine.

## For client users

In the client app, open **Nodes** and the **Ethereum URL tracker** card. It is **off by
default** and only checks **enabled nodes** in the node list.

- **Enable Ethereum URL tracking** — start contract checks. While off, nodes keep their
  node-list/signed-info URLs and no tracker RPC calls are made. While on, the client
  checks due records once when state loads and then every 5 minutes; the daemon also
  refreshes them on its configured schedule.
- **Contract address** — optional; blank uses each node's advertised contract, or enter a
  contract address to use that contract for all nodes (useful for a private/test
  deployment).
- **RPC URL** — http(s) endpoint used for reads; blank uses the RPC a node advertises, if
  any. No wallet is needed for checks. Use an RPC you trust.
- **Chain ID** — the EVM chain the contract is deployed on (`1` mainnet, `11155111`
  Sepolia, …), default `1`. With no contract/RPC override and the default chain id, the
  client follows each node's advertised chain id; if you set a contract or RPC override,
  or a non-default chain id, set this to that contract's chain. RPC, contract and chain
  must match.
- **Refresh interval (hours)** — how often due records are rechecked; default **24
  hours**, range 1–8760.
- **Trust delay (minutes)** — a changed URL must be this old before the client uses it;
  default **60 minutes**, range 0–525600 (0 trusts immediately). This gives the operator a
  window to lock a compromised address and prevents immediately following a fresh
  malicious change.
- **Wallet** — optional for reads; connect only to identify your account (and to manage a
  node's record in its admin panel).
- **Check now** — force an immediate check and refresh even if the refresh interval has
  not elapsed.
- **Tracked nodes** — shows nodes that advertise tracking or have a cached record, with
  status (`Advertised`, `Cached`, `Pending trust`), applied URL, cached URLs, record
  update time, last check time, pending-trust countdown and any error.

How the client resolves and caches records:

- It reads a node's Ethereum address from signed `/v1/info` (refreshing the node's info
  if needed); if that fails it can fall back to the cached address. If the node's info has
  no tracker address and there is no cached address, the node is skipped. The node's
  Ethereum address, contract address and RPC come from signed info unless you set a
  client override (contract and RPC are the override fields above); an explicit override
  wins. The chain id follows the rule above.
- The client stores per-node results in client settings: parsed URLs, `updatedAt` (Unix
  seconds from the contract), last check time, the currently applied URL and any error.
  This is not node data; there are no node state files for URL tracking.
- URL selection: it compares the node's current URL (trailing-slash-normalized) with the
  whole list. If the current URL is present anywhere, the node URL stays unchanged.
  Otherwise it selects the **first valid URL** and relocates the node to it (same node
  identity/key; only the URL/reference URL changes). It does **not** try later URLs if the
  first is unreachable.
- Trust: the client compares the latest **block timestamp** (`chainTime`, with local clock
  fallback) with `updatedAt`. While the record is younger than the trust delay, the node
  URL stays unchanged and the node shows **Pending trust**. Later checks re-evaluate the
  cached record without re-fetching and apply it once old enough. A lock (`locked = true`)
  only prevents edits; it does not invalidate the last URLs.
- A read failure (RPC down, wrong chain/contract, bad response) records the error and
  leaves the node URL unchanged; it does not silently move the node. Only records due by
  the refresh interval are re-read; **Check now** forces one.

Because the client keeps a node on its current URL if that URL appears anywhere in the
list, **publish the new primary URL first and remove the old URL from the list** when you
move a node, while keeping the old host serving until clients refresh and the delay
passes (see the operator transition notes above). URL tracking complements the node's
signed `/v1/info` and content-hash verification; it does not replace them, and it is not a
general name service or a guarantee that the URL content is honest.

## Security, privacy and limits

- **No ETH in the contract.** No payable functions, no receive/fallback, no transfer.
  Only gas is paid. Never send ETH to the contract address.
- **No owner/admin.** Nobody can edit another address's record or unlock it. The wallet
  key/seed phrase is the sole control; back it up separately and keep it off the node and
  out of node backups. If it is lost, create a new address; if exposed, lock the old one
  and move.
- **Public and permanent.** URLs and their timestamps are visible to everyone forever.
  Do not put tokens, private paths or personal data on-chain. The list reveals that an
  address runs a VibeShare node and when it changed.
- **The contract does not prove URL content.** It only records who published a list and
  when. Clients still verify the node's signed info and content hashes; the trust delay
  gives the operator a window to react to a compromised key.
- **RPC dependency.** Reads go through a JSON-RPC endpoint (node-advertised, client-local
  or override). The provider sees the addresses queried and can be down or rate-limited.
  Use a provider and chain you trust.
- **Not a domain registry.** It stores only a comma-separated URL string, a timestamp
  and a lock flag for each address.

## Related

- [`ethereum/README.md`](../ethereum/README.md) — deploy with Remix, Hardhat or Foundry;
  wallet, publishing, locking and client setup step-by-step.
- [`ethereum/UrlTracker.sol`](../ethereum/UrlTracker.sol) — the contract.
- [`OPERATORS.md`](OPERATORS.md#ethereum-url-tracker) — `urlTracker` config fields.
- [`DEPLOYMENT.md`](DEPLOYMENT.md#10-ethereum-url-tracking-optional) — optional feature
  in the deploy/upgrade/backup runbook.
- [`CLIENT.md`](CLIENT.md) — the client app; [`PROTOCOL.md`](PROTOCOL.md) — `/v1/info` and
  the wire contract.
