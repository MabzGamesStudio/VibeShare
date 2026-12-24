# Ethereum URL tracker

VibeShare provider and algorithm nodes can publish their current public URL(s) in a tiny
Ethereum registry contract. A client that opts in reads the contract, caches URL lists,
waits a configurable trust delay and then moves the node's connection to the new URL
while keeping the node's cryptographic identity. This lets an operator move a node to a
new domain or mirror list without clients manually editing their node list.

This directory contains the contract and deployment tooling:

| File | What it is |
|---|---|
| [`UrlTracker.sol`](UrlTracker.sol) | The registry contract (Solidity 0.8.20+, MIT). One contract, no constructor arguments, no owner/admin. |
| [`scripts/deploy.mjs`](scripts/deploy.mjs) | Optional command-line deploy helper for an already-compiled Hardhat/Foundry artifact (uses the repository's `ethers` dependency). |

The ABI used by the nodes and clients is in
[`src/shared/ethereum.ts`](../src/shared/ethereum.ts) (`URL_TRACKER_ABI`). The general
Ethereum overview is in [`docs/ETHEREUM.md`](../docs/ETHEREUM.md); node/operator
configuration is in [`docs/OPERATORS.md`](../docs/OPERATORS.md); deployment/backup notes
are in [`docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md).

## What the contract does — and does not do

Each Ethereum address owns exactly one record:

```solidity
mapping(address => Entry) // Entry { string urls; uint64 updatedAt; bool locked; }
```

- `setUrls(string commaSeparatedUrls)` stores the **caller's own** comma-separated URL
  string, sets `updatedAt` to the block timestamp and emits
  `UrlsUpdated(address indexed account, string urls, uint64 updatedAt)`. There is no
  parameter for another account.
- `lockEdits()` permanently sets the caller's `locked` flag and emits
  `EditLocked(address indexed account)`. There is no unlock and no admin override.
- `getEntry(address account)` returns `(urls, updatedAt, locked)`. An address that never
  wrote has `("", 0, false)`.
- There is **no owner, admin or operator** who can edit another address's record.
  Deploying the contract gives no ongoing privileges; the deploying wallet only pays the
  deployment gas.
- **No ETH enters or leaves the contract.** There are no payable functions, no
  `receive`/`fallback` that accepts ETH, and no transfer function. Writes only cost
  transaction gas in the chain's native token. Do not send ETH to the contract address.
- The record is tied to the **Ethereum address** (derived from its secp256k1 public key).
  To change keys, use a new address, set URLs from it and lock the old address.
- The contract stores the URL string verbatim; it does not validate or fetch URLs and
  **does not prove control of the URL's content**. Clients still verify the node's signed
  identity/info and content hashes. Treat the record as one signal among those checks.
- **Everything on-chain is public and permanent.** Never put secrets, private paths or
  private tracking URLs in the list.

The full Solidity source is one file, so it is easy to verify on a block explorer.

## 1. Deploy the contract

You only need to deploy it once per chain. Multiple VibeShare nodes can share the same
contract address; each node is identified by its own Ethereum address record. Changing
URLs later is a transaction to this same contract — no contract redeploy and no node
redeploy is required.

Use a testnet (Sepolia, Base Sepolia, …) first. Deployment and every write cost gas;
L2s are usually much cheaper than Ethereum mainnet. The contract has **no constructor
arguments**.

### Option A — Remix (no local tooling; recommended for a first deployment)

1. Open [remix.ethereum.org](https://remix.ethereum.org) in a browser with MetaMask (or
   another EIP-1193 wallet) installed.
2. Create a new file `UrlTracker.sol` in the Remix file explorer and paste the entire
   contents of [`UrlTracker.sol`](UrlTracker.sol) from this repository.
3. In the **Solidity compiler** panel choose compiler **0.8.20 or newer** (for example
   0.8.20). Compile `UrlTracker.sol`; there should be no errors and no constructor
   arguments.
4. In **Deploy & run transactions**, choose **Injected Provider - MetaMask** (or your
   wallet). Make sure the wallet is on the network where you want the contract (for a
   first test, a testnet such as Sepolia, chain id `11155111`).
5. Select the `UrlTracker` contract and click **Deploy** (no arguments). Confirm the
   transaction in the wallet. Wait for the deployment receipt. The deployed contract
   address appears in Remix under *Deployed Contracts* and in the wallet/explorer
   transaction details.
6. Copy the contract address (`0x…`, 40 hex digits) and the chain id. You will paste
   both into each node's Settings.
7. **Verify the source** on the chain's block explorer when possible:
   - Open the contract address in the explorer's *Contract → Verify and Publish* flow.
   - Use the same compiler version and optimizer settings you used in Remix; paste the
     single `UrlTracker.sol` source (SPDX MIT); there are no constructor arguments.
   - Verification is optional for the contract to work, but makes the deployment
     auditable for users. If you deploy from Hardhat/Foundry, use their verify commands
     instead (below).

The deploying account needs a small amount of the chain's native token for gas. Do not
send ETH to the contract after deployment; it cannot be recovered.

### Option B — Hardhat (JavaScript, local tooling)

Run this in a **separate scratch directory**, not in this repository, so Hardhat's
dependencies do not change VibeShare's package files.

```sh
mkdir vibeshare-url-tracker && cd vibeshare-url-tracker
npm init -y
npm install --save-dev hardhat @nomicfoundation/hardhat-toolbox
npx hardhat init          # choose "Create a JavaScript project" (or use an existing Hardhat 2 project)
mkdir -p contracts
cp /path/to/VibeShare/ethereum/UrlTracker.sol contracts/UrlTracker.sol
```

Example `hardhat.config.js` (keep secrets in environment variables):

```js
require('@nomicfoundation/hardhat-toolbox');

module.exports = {
  solidity: '0.8.20',
  networks: {
    deploy: {
      url: process.env.RPC_URL,
      chainId: Number(process.env.CHAIN_ID || 11155111),
      accounts: [process.env.DEPLOYER_PRIVATE_KEY],
    },
  },
};
```

Example deploy script `scripts/deploy-url-tracker.js` (no constructor arguments):

```js
const hre = require('hardhat');

async function main() {
  const factory = await hre.ethers.getContractFactory('UrlTracker');
  const contract = await factory.deploy(); // UrlTracker has no constructor args
  await contract.waitForDeployment();
  console.log('UrlTracker deployed to:', await contract.getAddress());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
```

Compile, deploy and verify. Set the RPC URL for the target network and a **dedicated
deployer key** in the environment; never commit it or put it in a tracked `.env` file:

```sh
export RPC_URL="https://sepolia.example-rpc-provider"
export CHAIN_ID=11155111          # e.g. Sepolia; use the chain id of RPC_URL's network
export DEPLOYER_PRIVATE_KEY="0x..."  # keep this secret
npx hardhat compile
npx hardhat run scripts/deploy-url-tracker.js --network deploy
npx hardhat verify --network deploy <contract-address>
```

`hardhat verify` takes no constructor arguments for this contract. If your network is
not predefined, use the `deploy` network above with the correct `CHAIN_ID`; verification
without constructor arguments works the same way.

After compiling with Hardhat you can also use this repository's optional helper from the
VibeShare repo root (it reads the compiled artifact and uses the already-installed
`ethers`; run from the Hardhat scratch directory or set `ARTIFACT` to its full path):

```sh
RPC_URL="$RPC_URL" DEPLOYER_PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" \
  ARTIFACT="artifacts/contracts/UrlTracker.sol/UrlTracker.json" \
  node /path/to/VibeShare/ethereum/scripts/deploy.mjs
```

### Option C — Foundry (forge)

In a separate Foundry project:

```sh
forge init vibeshare-url-tracker && cd vibeshare-url-tracker
cp /path/to/VibeShare/ethereum/UrlTracker.sol src/UrlTracker.sol
export RPC_URL="https://sepolia.example-rpc-provider"
export DEPLOYER_PRIVATE_KEY="0x..."   # keep this secret
forge build
forge create --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" src/UrlTracker.sol:UrlTracker
```

`forge create` uses no constructor arguments here. To verify with Foundry, run
`forge verify-contract <contract-address> src/UrlTracker.sol:UrlTracker --chain-id <chain-id> --rpc-url "$RPC_URL" --etherscan-api-key "$ETHERSCAN_API_KEY"` (with the matching explorer settings for your chain; API keys are secrets and stay in env variables). You can also deploy a Foundry artifact with the optional helper above:

```sh
RPC_URL="$RPC_URL" DEPLOYER_PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" \
  ARTIFACT="out/UrlTracker.sol/UrlTracker.json" \
  node /path/to/VibeShare/ethereum/scripts/deploy.mjs
```

### RPC providers, networks and chain IDs

Any EVM chain with a reliable JSON-RPC endpoint works, provided nodes, clients and the
wallet all use the same chain and contract address. Common choices:

| Network | Chain ID | Notes |
|---|---|---|
| Ethereum mainnet | 1 | Highest gas cost; verify the contract on Etherscan. |
| Sepolia | 11155111 | Recommended first testnet for Remix/Hardhat/Foundry. |
| Base | 8453 | Cheap L2; BaseScan verification. |
| Base Sepolia | 84532 | Base testnet. |
| OP Mainnet | 10 | Cheap L2. |
| OP Sepolia | 11155420 | Optimism testnet. |
| Arbitrum One | 42161 | Cheap L2. |
| Arbitrum Sepolia | 421614 | Arbitrum testnet. |
| Polygon PoS | 137 | Polygon mainnet. |
| Polygon Amoy | 80002 | Polygon testnet. |
| BNB Smart Chain | 56 | BSC mainnet. |
| Gnosis | 100 | Gnosis Chain. |

For RPC, use the provider your wallet/team already trusts — for example Alchemy, Infura,
QuickNode, Ankr, a public RPC for the chain, or your own node. RPC URLs often contain API
keys; keep them in environment variables or the node's Settings (which are stored in the
node's data directory), never in Git or screenshots. The node requires an **http(s)** RPC
URL when tracking is enabled. Reads are cheap free calls; writes (`setUrls`, `lockEdits`)
are transactions paid in gas from the wallet you connect in the admin console.

The contract is chain-specific: deploying on Sepolia gives an address that means nothing
on Base. Record the **chain id** alongside the **contract address**.

## 2. Configure a VibeShare node

Both provider and algorithm nodes support this. URL tracking is **off by default** and
is edited in **Settings → Ethereum URL tracker** (the same group on both node kinds).
Changes apply immediately in the admin UI and are persisted in `config.json`; no new
state files are created.

### Find your Ethereum address

- In MetaMask (or another wallet), switch to the account that will manage the node's
  URL list and copy its **account address** (`0x` + 40 hex digits).
- The node also accepts a compressed/uncompressed secp256k1 **public key** for
  `ethereumAddress`; it derives the address from it. Private keys and seed phrases are
  **not** accepted and must never be pasted anywhere in VibeShare.
- This address is the key of the on-chain record. The wallet account you connect in the
  admin panel must be the same address (or the node must be configured with that wallet's
  address), otherwise you will read/write a different record than the one clients read.

### Settings fields

In **Settings → Ethereum URL tracker** (or the equivalent `urlTracker` object in
`config.json`), the fields are:

| Field in the Settings form | `urlTracker` key | Meaning |
|---|---|---|
| **Track this node’s public URL on Ethereum** | `enabled` | Advertise URL tracking in the node's signed `/v1/info`. Off by default. |
| **Ethereum address (public key)** | `ethereumAddress` | Your wallet address (or secp256k1 public key) whose record clients read. Normalized to checksummed form. |
| **URL tracker contract address** | `contractAddress` | The deployed `UrlTracker` address on `chainId`. |
| **Ethereum RPC URL** | `rpcUrl` | Required while enabled (http/https). Advertised in the signed info; clients may use their own RPC. |
| **Ethereum chain ID** | `chainId` | Positive integer chain id where the contract lives (default `1`; must match the RPC/network). |

```json
"urlTracker": {
  "enabled": true,
  "ethereumAddress": "0xYourWalletAddress",
  "contractAddress": "0xDeployedContractAddress",
  "rpcUrl": "https://sepolia.example-rpc-provider",
  "chainId": 11155111
}
```

Enabling requires a valid address, contract and RPC. Disabled nodes may keep the fields
empty. The node advertises `urlTracker` in signed info only while enabled. The provider/algorithm node
**never sees or stores a private key**; the panel below the Settings fields uses your
EIP-1193 wallet (MetaMask, etc.) to send Ethereum transactions, and the node only
advertises the public facts. The Settings form is saved with the normal Settings save
action; the URL tracker panel reads the node's configured values from that saved config
and re-reads them when the saved config changes.

### Publish URLs, save, and lock

Under **Settings → Ethereum URL tracker** there is a wallet panel (heading **Ethereum URL
tracker**) below the fields. The panel reads the configured address's record through the
configured RPC even before a wallet is connected. **It is usable even while “Track this
node’s public URL on Ethereum” is off**, as long as the four fields are complete: the node
does not advertise `urlTracker` in signed info in that state, but you can still inspect,
publish and lock the on-chain record. If fields are missing or invalid the panel shows a
"URL tracking is not ready" warning and disables reading, saving and locking.

1. Fill the five fields above and save the Settings.
2. Click **Connect wallet** (MetaMask or another EIP-1193 wallet; the button becomes
   **Reconnect wallet** once connected, and is disabled if no injected wallet is
   available). The panel shows the connected account and chain. **The wallet account must
   match the configured Ethereum address and the wallet's chain must match the configured
   chain id**; otherwise the panel warns you and disables saving/locking. It reads the
   current on-chain record automatically (a **Read on-chain record** button is also
   available); a new address shows no URLs and "Never updated".
3. Enter the node's **public URL(s)** in **URLs to publish (comma-separated http/https
   links)**, primary first, for example:
   ```text
   https://cdn.example.org, https://mirror.example.net
   ```
   **Use this node's public URL** appends the node's configured `publicUrl`. The panel
   rejects non-http(s) entries and removes duplicates before asking the wallet. The
   contract stores the resulting comma-separated string verbatim. These values are
   public forever: **do not include tokens, private paths or secrets**. Clearing the list
   is allowed until the record is locked. Put the primary URL first: the current client
   applies only the first valid URL and does not fail over, and it leaves a node on its
   current URL if that URL appears anywhere in the list. To move a node, publish the new
   URL first and remove the old URL from the list (keep the old host serving during the
   transition; see below).
4. Click **Save URLs on-chain** and confirm the transaction in your wallet. The panel
   waits for one confirmation, reports the transaction hash, and reads the record back;
   `updatedAt` becomes the block timestamp and `UrlsUpdated` is emitted. Clients will not
   immediately trust a changed URL: see the trust delay below.
5. Optionally lock the record. Check **I understand that locking permanently removes the
   ability to edit this URL record on-chain. This cannot be undone.**, then click **Lock
   edit privileges permanently** and confirm the browser confirmation (which names the
   address, contract and chain) and the wallet transaction. The panel waits for one
   confirmation, reports the hash and re-reads the record. `lockEdits()` sets `locked =
   true`, emits `EditLocked`, and no one can call `setUrls` for that address again. There
   is no unlock. After locking, the URL field is read-only, Save/Lock are disabled and a
   locked banner remains; reading the record is still allowed. Clients can still read the
   last record, but you can never change its URLs. Only lock after the final URL list is
   set, unless you intend to move to a new address immediately.

**If a key is exposed or you want to rotate wallets:** from a safe wallet, call
`lockEdits()` on the old address (if not already locked), create a new wallet/address
(record), set the node's URLs from the new address, update the node's
`ethereumAddress` setting to the new address, and publish that. The old address remains
locked and can no longer redirect clients. Keep the wallet's seed phrase/private key out
of the node data and out of this repository; the node's own identity key
(`identity.json`) is separate and must also be backed up.

**Changing URLs later** is just another `setUrls` transaction from the same wallet
against the same contract, as long as the record is not locked. No contract redeploy, no
node redeploy and no config change are needed. Only the gas fee applies; no ETH enters
the contract.

## 3. Configure clients

URL tracking is a **client setting**, **off by default**. Open the client's **Nodes**
tab and find the **Ethereum URL tracker** card. It only reads chain data; no wallet is
needed for checks, and no ETH moves. Only **enabled nodes** in the client's node list are
checked.

- **Enable Ethereum URL tracking** — turn contract checks on. While off, nodes keep using
  the URLs in their node entries/signed info and no tracker RPC calls are made. While on,
  the client checks due records once when state loads and then every 5 minutes; the
  daemon also refreshes them on the configured schedule.
- **Contract address** (optional) — leave blank to use each node's advertised contract
  from its signed `/v1/info`; enter an address to use that contract for all nodes (useful
  for a private/test deployment).
- **RPC URL** — http(s) JSON-RPC endpoint used for reads. Blank uses the RPC a node
  advertises, if any. No wallet is needed for reads. Use an RPC you trust; the provider
  sees the contract reads you make.
- **Chain ID** — the EVM chain the contract is deployed on (`1` = Ethereum mainnet,
  `11155111` = Sepolia, …), default `1`. With no contract/RPC override and the default
  chain id, the client follows each node's advertised chain id; if you set a contract or
  RPC override, or a non-default chain id, set this to the chain where that contract
  lives. The RPC, contract and chain must match.
- **Refresh interval (hours)** — how often due records are rechecked; default **24
  hours**, range 1–8760.
- **Trust delay (minutes)** — a changed URL must be this old before the client uses it;
  default **60 minutes**, range 0–525600. `0` trusts a change immediately. This gives the
  operator time to notice and lock a compromised address, and protects clients from
  immediately following a fresh malicious change.
- **Wallet** — optional for reads. Connect a wallet only to identify your account (and to
  manage a node's record in the admin panel); the card itself only reads.
- **Check now** — forces an immediate check and refresh even when the refresh interval
  has not elapsed. Automatic checks never force one.
- **Tracked nodes** — lists nodes that advertise tracking or have a cached record, with
  a status badge (`Advertised`, `Cached` or `Pending trust`), the applied URL, cached URL
  count, record update time, last check time, pending-trust countdown and any error.

How caching and the trust delay work:

- The client stores per-node results in its own settings (`urlTracker.cache`): the last
  on-chain URLs, `updatedAt` (Unix seconds from the contract), last successful check
  time, the currently applied URL and any error. This cache lives on the client, not on
  the node; there are no node state files for URL tracking.
- A record is read from the contract at the node's advertised Ethereum address (or the
  contract override), using the configured RPC (or the node's advertised RPC). The node's
  address/contract facts are signed as part of `/v1/info`; `updatedAt` is part of the
  contract record.
- URL selection: the client parses the record's comma/newline-separated list, keeps
  valid http(s) URLs (deduplicated; invalid entries ignored) and compares the **node's
  current URL** (trailing-slash-normalized) with the whole list. If the current URL is
  present anywhere in the list, the node's URL is left alone (`appliedUrl` is the current
  URL). Otherwise the client selects the **first valid URL** in the list and relocates
  the node to it (same node identity/key; only the URL/ref URL changes). The current
  client does **not** try later URLs if the first is unreachable.
- Trust: after reading the record, the client stores the URLs and `updatedAt` in its
  cache and compares the latest **block timestamp** (`chainTime`, with local clock as a
  fallback) with `updatedAt`. While `chainTime - updatedAt` is less than the trust delay,
  the node URL is not changed and the node is reported as **Pending trust**. Later checks
  re-evaluate the cached record without re-fetching and apply it once it is old enough.
  A lock (`locked = true`) does not delete the record or invalidate the last URLs; it
  only prevents further edits.
- A read failure (RPC down, wrong chain/contract, bad response) records the error and
  leaves the node URL unchanged; it does not silently move the node. Only records due for
  refresh (by the refresh interval) are re-read; **Check now** forces a check.
- Clients learn a node's tracker address/contract from its signed info; if a node's info
  is unavailable, the client can fall back to cached address/contract facts. **Keep the
  old URL reachable long enough for clients to refresh and for the trust delay to pass
  before shutting it down.** A client that has never seen the node (or never cached its
  record) cannot discover a new URL after the old host is gone.
- **To move a node to a new URL, publish the new primary URL first and remove the old URL
  from the list.** If the old URL stays anywhere in the list, clients that currently use
  it will leave the node URL unchanged. Keep the old host itself serving the node during
  the transition window; remove it from the on-chain list, not from DNS, until clients
  have refreshed and the trust delay has passed. The list is ordered: put the primary URL
  first. Later URLs are stored on-chain but this client version does not use them as
  failover.

URL tracking is a relocation aid, not a replacement for the node's identity: clients
still verify `/v1/info` signatures and every content hash. The contract record only says
which URLs the Ethereum address published, and when.

## 4. Security, privacy and limitations

- **No ETH in the contract.** Only gas is spent on deploy/`setUrls`/`lockEdits`; never
  send ETH to the contract address. There is no withdrawal path.
- **No admin, no recovery.** There is no owner who can edit an entry for you, undo a
  lock or recover the contract. The private key/seed phrase for the Ethereum address is
  the sole control; if it is lost or exposed, lock the old record and move to a new
  address promptly. Back up the wallet safely, separate from the node.
- **Public and permanent.** On-chain data is visible to everyone and cannot be erased.
  Do not store private URLs, tokens or personal data. A URL list reveals that an address
  operates a VibeShare node and when it changed.
- **The contract does not verify URL contents.** An address can publish any URL; the node
  may move or be seized; clients still verify the node's signed identity and hashes and
  should use the trust delay and RPC they trust.
- **RPC trust and availability.** The client/node may use third-party RPC providers; those
  providers see read requests and can be unavailable or rate-limited. Use a provider you
  trust and a chain where the contract is actually deployed. A wrong chain ID/contract
  address is a read error, not a silent fallback.
- **Not a name service.** It does not register domains or store arbitrary metadata; it
  is only a per-address comma-separated URL list with a timestamp and lock.
- **Gas costs vary.** Test on a testnet and watch gas estimates before mainnet writes;
  L2s are cheaper. Reads (`getEntry`) are view calls and cost no gas.

## 5. Quick reference

- Contract: [`UrlTracker.sol`](UrlTracker.sol) — functions `setUrls(string)`,
  `lockEdits()`, `getEntry(address) → (string, uint64, bool)`; events `UrlsUpdated`,
  `EditLocked`; no constructor args; no payable/ETH code.
- ABI: `URL_TRACKER_ABI` in [`src/shared/ethereum.ts`](../src/shared/ethereum.ts).
- Node fields: `urlTracker.enabled`, `ethereumAddress`, `contractAddress`, `rpcUrl`,
  `chainId` (Settings → Ethereum URL tracker; chain id must match the deployed chain).
- Clients: Nodes → Ethereum URL tracker (off by default; contract override, RPC, chain
  id, refresh default 24h, trust delay default 60m; cache in client settings).
- Locking: irreversible; eliminate an exposed address's edit ability, then use a new
  address. Record URL changes are on-chain transactions; no node redeploy or contract
  redeploy needed.
