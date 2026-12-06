// The browser implementation of src/shared/crypto.ts: the web build swaps it in (see
// vite.web.config.ts). Same exports, same bytes: keys, signatures and hashes made here
// verify on the Node side and the other way round (tests/webcrypto.test.ts).
import { ed25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha1 as nobleSha1 } from '@noble/hashes/legacy.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { base32Decode, base32Encode, base64url, fromBase64url } from '../../../src/shared/encoding.js';

/** Legacy Ed25519 key ids (`vk1…`), still verified for existing identities. */
export const KEY_PREFIX = 'vk1';
/** Current post-quantum key ids: ML-DSA-87 (FIPS 204), `vk2…`. */
export const PQC_KEY_PREFIX = 'vk2';
export const PQC_PUBLIC_KEY_BYTES = 2592;

export type IdentityAlgorithm = 'ed25519' | 'ml-dsa-87';
export const DEFAULT_IDENTITY_ALGORITHM: IdentityAlgorithm = 'ml-dsa-87';

export interface Identity {
  id: string;
  algorithm: IdentityAlgorithm;
  publicKey: Uint8Array;
  /** The secret key: the Ed25519 seed or the ML-DSA secret key bytes. */
  privateKey: Uint8Array;
  seed: Uint8Array;
}

const encoder = new TextEncoder();

function bytes(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? encoder.encode(data) : data;
}

function random(count: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(count));
}

export function identityFromSeed(seed: Uint8Array, algorithm: IdentityAlgorithm = DEFAULT_IDENTITY_ALGORITHM): Identity {
  if (seed.length !== 32) throw new Error('An identity seed is 32 bytes');
  if (algorithm === 'ml-dsa-87') {
    const pair = ml_dsa87.keygen(seed);
    return {
      id: PQC_KEY_PREFIX + base32Encode(pair.publicKey),
      algorithm,
      publicKey: pair.publicKey,
      privateKey: pair.secretKey,
      seed: new Uint8Array(seed),
    };
  }
  const secret = new Uint8Array(seed);
  const publicKey = new Uint8Array(ed25519.getPublicKey(secret));
  return { id: KEY_PREFIX + base32Encode(publicKey), algorithm, publicKey, privateKey: secret, seed: new Uint8Array(secret) };
}

export function generateIdentity(algorithm: IdentityAlgorithm = DEFAULT_IDENTITY_ALGORITHM): Identity {
  return identityFromSeed(random(32), algorithm);
}

function pseudonymLabel(label: string): string {
  // Same rule as the Node implementation: HKDF info is capped at 1024 bytes.
  const encoded = encoder.encode(label);
  return encoded.length <= 1024 ? label : `sha256:${hex(nobleSha256(encoded))}`;
}

/** See src/shared/crypto.ts: one unlinkable key per node, derived from the main seed. */
export function derivePseudonym(seed: Uint8Array, label: string, algorithm: IdentityAlgorithm = DEFAULT_IDENTITY_ALGORITHM): Identity {
  return identityFromSeed(
    new Uint8Array(hkdf(nobleSha256, new Uint8Array(seed), bytes('vibeshare-pseudonym-v1'), bytes(pseudonymLabel(label)), 32)),
    algorithm
  );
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

export function signData(identity: Identity, data: string | Uint8Array): string {
  if (identity.algorithm === 'ml-dsa-87') return base64url(ml_dsa87.sign(bytes(data), identity.privateKey));
  return base64url(ed25519.sign(bytes(data), identity.privateKey));
}

export function verifySignature(keyId: string, data: string | Uint8Array, signature: string): boolean {
  try {
    if (isPqcKeyId(keyId)) {
      const publicKey = base32Decode(keyId.slice(PQC_KEY_PREFIX.length));
      return ml_dsa87.verify(new Uint8Array(fromBase64url(signature)), bytes(data), publicKey);
    }
    if (!isLegacyKeyId(keyId)) return false;
    const publicKey = new Uint8Array(base32Decode(keyId.slice(KEY_PREFIX.length)));
    // Strict RFC 8032 checks, like Node's verifier.
    return ed25519.verify(new Uint8Array(fromBase64url(signature)), bytes(data), publicKey, { zip215: false });
  } catch {
    return false;
  }
}

export function sha256(data: string | Uint8Array): Uint8Array {
  // The browser has no Buffer — the digest is plain bytes (Node's Buffer is one too).
  return nobleSha256(bytes(data));
}

function hex(data: Uint8Array): string {
  return Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function sha256hex(data: string | Uint8Array): string {
  return hex(nobleSha256(bytes(data)));
}

/** SHA-1 hex digest — what Netlify's deploy files API expects for its file records. */
export function sha1hex(data: string | Uint8Array): string {
  return hex(nobleSha1(bytes(data)));
}

export function hmacHex(secret: string | Buffer, data: string | Uint8Array): string {
  return hex(hmac(nobleSha256, bytes(secret), bytes(data)));
}

export function randomToken(count = 24): string {
  return base64url(random(count));
}

export function randomHex(count = 12): string {
  return hex(random(count));
}

export function randomId(prefix = '', count = 9): string {
  return prefix + base32Encode(random(count));
}

export function safeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

export function leadingZeroBits(hash: Uint8Array): number {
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

export function solveProofOfWork(input: string, bits: number): string {
  if (bits <= 0) return '0';
  for (let nonce = 0; ; nonce++) {
    const candidate = nonce.toString(36);
    if (leadingZeroBits(nobleSha256(bytes(`${input}:${candidate}`))) >= bits) return candidate;
  }
}

export function checkProofOfWork(input: string, nonce: string, bits: number): boolean {
  if (bits <= 0) return true;
  return typeof nonce === 'string' && nonce.length < 32 && leadingZeroBits(nobleSha256(bytes(`${input}:${nonce}`))) >= bits;
}