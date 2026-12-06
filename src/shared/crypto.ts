import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign as edSign,
  timingSafeEqual,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { base32Decode, base32Encode, base64url, fromBase64url } from './encoding.js';

// The Node implementation. Browser builds swap in src/web/crypto.ts, which has the same
// exports (keep the two in step).

/** Legacy Ed25519 key ids (`vk1…`), still verified for existing identities. */
export const KEY_PREFIX = 'vk1';
/** Current post-quantum key ids: ML-DSA-87 (FIPS 204), `vk2…`. */
export const PQC_KEY_PREFIX = 'vk2';
/** ML-DSA-87 public key length in bytes. */
export const PQC_PUBLIC_KEY_BYTES = 2592;

export type IdentityAlgorithm = 'ed25519' | 'ml-dsa-87';
export const DEFAULT_IDENTITY_ALGORITHM: IdentityAlgorithm = 'ml-dsa-87';

// DER prefixes that wrap a raw 32-byte Ed25519 seed / public key.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface Identity {
  id: string;
  algorithm: IdentityAlgorithm;
  publicKey: Uint8Array;
  /** Ed25519: a KeyObject; ML-DSA: the raw secret key bytes. */
  privateKey: KeyObject | Uint8Array;
  seed: Uint8Array;
}

function ed25519Identity(seed: Uint8Array): Identity {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer;
  const publicKey = Buffer.from(spki.subarray(spki.length - 32));
  return { id: KEY_PREFIX + base32Encode(publicKey), algorithm: 'ed25519', publicKey, privateKey, seed };
}

function mlDsaIdentity(seed: Uint8Array): Identity {
  const pair = ml_dsa87.keygen(seed);
  return {
    id: PQC_KEY_PREFIX + base32Encode(pair.publicKey),
    algorithm: 'ml-dsa-87',
    publicKey: pair.publicKey,
    privateKey: pair.secretKey,
    seed,
  };
}

/**
 * Builds an identity from its 32-byte seed. New identities are ML-DSA-87
 * (post-quantum, FIPS 204); pass 'ed25519' for a legacy identity that existing
 * nodes and clients already trust.
 */
export function identityFromSeed(seed: Uint8Array, algorithm: IdentityAlgorithm = DEFAULT_IDENTITY_ALGORITHM): Identity {
  if (seed.length !== 32) throw new Error('An identity seed is 32 bytes');
  return algorithm === 'ed25519' ? ed25519Identity(seed) : mlDsaIdentity(seed);
}

export function generateIdentity(algorithm: IdentityAlgorithm = DEFAULT_IDENTITY_ALGORITHM): Identity {
  return identityFromSeed(randomBytes(32), algorithm);
}

/**
 * A pseudonym is a separate key derived from the main seed for one label (a node id).
 * Each node sees a different, unlinkable key, yet the user can always re-derive it
 * from their one backup, so credits on every node survive a reinstall.
 */
function pseudonymLabel(label: string): string {
  // HKDF info is capped at 1024 bytes by Node's crypto; ML-DSA key ids are
  // longer, so long labels are hashed to a fixed-size, deterministic string.
  return Buffer.byteLength(label, 'utf8') <= 1024 ? label : `sha256:${createHash('sha256').update(label).digest('hex')}`;
}

export function derivePseudonym(seed: Uint8Array, label: string, algorithm: IdentityAlgorithm = DEFAULT_IDENTITY_ALGORITHM): Identity {
  const derived = Buffer.from(hkdfSync('sha256', seed, 'vibeshare-pseudonym-v1', pseudonymLabel(label), 32));
  return identityFromSeed(derived, algorithm);
}

export function isKeyId(id: string): boolean {
  return keyAlgorithmOfId(id) !== undefined;
}

export function isLegacyKeyId(id: string): boolean {
  if (!id.startsWith(KEY_PREFIX)) return false;
  try {
    return base32Decode(id.slice(KEY_PREFIX.length)).length === 32;
  } catch {
    return false;
  }
}

export function isPqcKeyId(id: string): boolean {
  if (!id.startsWith(PQC_KEY_PREFIX)) return false;
  try {
    return base32Decode(id.slice(PQC_KEY_PREFIX.length)).length === PQC_PUBLIC_KEY_BYTES;
  } catch {
    return false;
  }
}

export function keyAlgorithmOfId(id: string): IdentityAlgorithm | undefined {
  if (isLegacyKeyId(id)) return 'ed25519';
  if (isPqcKeyId(id)) return 'ml-dsa-87';
  return undefined;
}

function publicKeyObject(keyId: string): KeyObject {
  if (!isLegacyKeyId(keyId)) throw new Error(`Not an Ed25519 key id: ${keyId}`);
  const raw = base32Decode(keyId.slice(KEY_PREFIX.length));
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function signData(identity: Identity, data: string | Uint8Array): string {
  const bytes = typeof data === 'string' ? Buffer.from(data) : data;
  if (identity.algorithm === 'ml-dsa-87') {
    return base64url(ml_dsa87.sign(bytes, identity.privateKey as Uint8Array));
  }
  return base64url(edSign(null, bytes, identity.privateKey as KeyObject));
}

export function verifySignature(keyId: string, data: string | Uint8Array, signature: string): boolean {
  try {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    if (isPqcKeyId(keyId)) {
      const publicKey = base32Decode(keyId.slice(PQC_KEY_PREFIX.length));
      return ml_dsa87.verify(fromBase64url(signature), bytes, publicKey);
    }
    if (!isLegacyKeyId(keyId)) return false;
    return edVerify(null, bytes, publicKeyObject(keyId), fromBase64url(signature));
  } catch {
    return false;
  }
}

export function sha256(data: string | Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

export function sha256hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** SHA-1 hex digest — what Netlify's deploy files API expects for its file records. */
export function sha1hex(data: string | Uint8Array): string {
  return createHash('sha1').update(data).digest('hex');
}

export function hmacHex(secret: string | Buffer, data: string | Uint8Array): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

export function randomToken(bytes = 24): string {
  return base64url(randomBytes(bytes));
}

export function randomHex(bytes = 12): string {
  return randomBytes(bytes).toString('hex');
}

export function randomId(prefix = '', bytes = 9): string {
  return prefix + base32Encode(randomBytes(bytes));
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Number of leading zero bits of a hash: the proof-of-work score of an input. */
export function leadingZeroBits(hash: Buffer): number {
  let bits = 0;
  for (const byte of hash) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

/**
 * Hashcash-style proof of work. Nodes can require one before creating an account,
 * so handing out free signup credits does not invite millions of throwaway accounts.
 */
export function solveProofOfWork(input: string, bits: number): string {
  if (bits <= 0) return '0';
  for (let nonce = 0; ; nonce++) {
    const candidate = nonce.toString(36);
    if (leadingZeroBits(sha256(`${input}:${candidate}`)) >= bits) return candidate;
  }
}

export function checkProofOfWork(input: string, nonce: string, bits: number): boolean {
  if (bits <= 0) return true;
  return typeof nonce === 'string' && nonce.length < 32 && leadingZeroBits(sha256(`${input}:${nonce}`)) >= bits;
}