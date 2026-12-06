# Encryption, identity and tokens

This page explains how VibeShare authenticates nodes and users, how requests and
stored data are protected, and how long each kind of token or key lasts. For the
wire-level details, see [PROTOCOL.md](PROTOCOL.md); for the scheme registry, see
[src/shared/encryption.ts](../src/shared/encryption.ts).

## 1. Identity keys (public/private)

New identities use **ML-DSA-87** (FIPS 204), a post-quantum signature algorithm.
A public key is written as a key id:

```
vk2 + lowercase RFC 4648 base32 (no padding) of the 2592-byte ML-DSA-87 public key
```

**Legacy identities** use Ed25519 (`vk1` + base32 of the 32-byte public key).
They are still accepted so existing nodes, accounts and backups keep working;
new identities are ML-DSA-87. NIST IR 8547 deprecates EdDSA after 2030 and
disallows it after 2035.

A node's identity key is also its **node id**. A node reference pins that key:

```
vs:provider:vk2…@https://cdn.example.org
```

When a client sees a reference with a key, it refuses any node whose signed
`/v1/info` does not verify against that key. A bare URL learns the key on first
contact (trust on first use).

**Pseudonyms.** A client can use a different, unlinkable key per node:

```
seed' = HKDF-SHA256(ikm = main seed, salt = "vibeshare-pseudonym-v1",
                    info = node key id, 32 bytes)
```

The pseudonym is derived with the same algorithm as the main identity. Because
ML-DSA key ids are long, an id longer than 1024 bytes is hashed first
(`sha256:<hex>`) before it is used as HKDF info, so derivation stays
deterministic and works on every platform.

**Backups.** *Settings → Identity* exports a `vibeshare-seed-…` string. New
backups include the key algorithm (`vibeshare-seed-ml-dsa-87-…`); old backups
without that marker are restored as legacy Ed25519 identities.

## 2. How identity is verified for requests and data

Every request and every stored object has a specific proof. Nothing sensitive
is trusted just because it arrived from a node.

| What | Proof | How it is checked |
|---|---|---|
| `GET /v1/info` | The node signs its whole info document (including its encryption schemes and public keys) with its identity key | The client verifies `sig` against the node id, then pins the encryption keys to that signature |
| `POST /v1/auth/session` | The client signs `vibeshare-session\n<nodeId>\n<ts>` with its identity or pseudonym key | The node checks the key id, the signature, a clock window of ±10 minutes, and that the exact signature was not used before (replay cache: 20 minutes) |
| Every account request | `Authorization: Bearer <session or anonymous token>` | The node looks the token up; key sessions map to the key id that opened them |
| Published manifest | The creator signs the manifest with its key (`sig`) | Clients and nodes verify against the creator id; the content id is the SHA-256 hash of the signed manifest |
| Content chunks | Chunk id = `vc1` + base32(SHA-256(bytes)) | The bytes are hashed and rejected if they do not match |
| Comments | Each block is signed and hash-chained (`prev`, `dataHash`, `hash`) | The chain and every signature are verified before display |
| Payment receipts | The node signs the receipt with its identity key | The client verifies against the node id and keeps it locally |
| Node references / peer recommendations | The referenced key id | The node's signed info must match the pinned key |

SHA-256 remains the hash for content ids: NIST IR 8547 classifies SHA-256 as a
category-2 primitive and it is not deprecated, so `vs1…`/`vc1…` ids are still
current.

## 3. Tokens and timing

There are four different tokens. They are not interchangeable.

| Token | Issued by | Sent as | Lifetime | Refresh |
|---|---|---|---|---|
| **Session token** (identity or pseudonym) | The node after a signed `/v1/auth/session` | `Authorization: Bearer …` | **24 hours** (`SESSION_TTL_MS`) | The client opens a new signed session **60 seconds before expiry**; a 401 makes it forget the token and retry once with a fresh session |
| **Anonymous token** | The node after `/v1/auth/anonymous` | `Authorization: Bearer …` | **No expiry** — it is the account | Kept in `accounts.json` (desktop/CLI) or IndexedDB (web). Losing it loses the credits. A 401 clears it so a new anonymous account can be opened |
| **Client API token** | The client daemon at start-up | `x-vs-token` | The daemon process lifetime | Printed at start-up and required by the local GUI/API; a DNS-rebinding host check also applies |
| **Admin token** | The node (file `admin-token` or `VIBESHARE_ADMIN_TOKEN`) | `x-admin-token` | Until the operator changes it | Not refreshed; keep it private |

Additional timing rules:

- A session signature's `ts` must be within **±10 minutes** of the node clock.
- A session signature is **single-use** (replay cache kept for 20 minutes).
- Opening an account may require **proof of work** (`signup.powBits`), and
  `signup.perIpPerHour` limits signups per address.
- Session tokens are pruned server-side once expired; clients also treat them
  as expired one minute early.
- A node's signed info is read on first contact and refreshed whenever the
  node is refreshed. Cached info from a node that did not support encryption
  is re-read automatically before the next request.

## 4. Encryption keys and request encryption

Identity keys sign; they do not encrypt traffic. Each node keeps separate
encryption key pairs in `encryption-keys.json` (mode 600):

- ML-KEM-512/768/1024 public keys (FIPS 203) for post-quantum key exchange.
- X25519/P-256/P-384/P-521 keys for the classical half of hybrid suites.
- A random per-installation **pre-shared symmetric key** (id `psk-…`) so every
  node has a symmetric option. It is not a hard-coded shared secret: copy its
  id and secret to another node to use it there.

`/v1/info` publishes the public components and the allowed scheme list. The
client picks the strongest scheme both sides allow and sends:

- `x-vs-encryption: <scheme>` and `x-vs-encryption-salt`
- `x-vs-encryption-key`: ML-KEM ciphertext (KEM suites) or a pre-shared key id
- `x-vs-encryption-epk`: an ephemeral ECDH public key (hybrid suites)

The two directions use different keys:

```
master = KEM shared secret [|| ephemeral ECDH secret]
request key  = HKDF(master, salt, "vibeshare-encryption-v2\n<scheme>\nrequest")
response key = HKDF(master, salt, "vibeshare-encryption-v2\n<scheme>\nresponse")
```

Bodies are encrypted in frames (`uint32 length || iv || ciphertext`) with an
AEAD tag (AES-GCM, ChaCha20-Poly1305) or an encrypt-then-HMAC tag
(AES-CBC/CTR). Every frame is authenticated with the HTTP method/path and its
position, so frames cannot be reordered, replayed into another request, or
modified. There is **no plaintext scheme**: a peer that cannot negotiate an
encrypted scheme is refused with `encryption_required` or
`encryption_mismatch`.

`/v1/info`, `/v1/admin/*` (the local operator console), `/v1/syndication/*`,
`/.well-known/vibeshare` and payment webhook callbacks stay unencrypted; they
are public web surfaces or third-party integrations, not node-to-node traffic.

## 5. Catalog lifetime and YouTube API data

YouTube's API Services Developer Policies (III.E.4) limit non-authorized API
data to **30 calendar days**. A listing found through the YouTube Data API
therefore gets an `expiresAt` 30 days ahead. Seeing it again through the API
refreshes that lifetime; when it passes, the listing is deleted. RSS/Atom
feeds and web pages are not API data, and other listings are **indefinite**
unless the operator sets a lifetime.

In the algorithm console, *Content → Edit* shows the listing's lifetime (and
the catalog list shows the date). You can switch between **Indefinite** and
**Expires on**, and you can change the listing's content id/link — the listing,
its votes, metadata, and lifetime move to the new id.

API keys are supplied by the operator and used only by the node's crawler.
They are not embedded in the repository, not sent to clients, and not exposed
in `/v1/info`. Use your own Google Cloud project, restrict the key, and keep
within the quota (10,000 units/day by default; a YouTube search costs 100).

## 6. Sources

- [NIST IR 8547 — Transition to Post-Quantum Cryptography Standards](https://csrc.nist.gov/pubs/ir/8547/final)
- [FIPS 203 — ML-KEM](https://csrc.nist.gov/pubs/fips/203/final),
  [FIPS 204 — ML-DSA](https://csrc.nist.gov/pubs/fips/204/final),
  [FIPS 205 — SLH-DSA](https://csrc.nist.gov/pubs/fips/205/final)
- [Anthropic/OpenAI joint statement on recent advances in cryptography](https://www.anthropic.com/news/joint-statement-cryptography)
- [CISA joint statement on cryptographic and cybersecurity capabilities](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities)
- [YouTube API Services Developer Policies](https://developers.google.com/youtube/terms/developer-policies)
