// Encryption schemes and envelope encryption for VibeShare traffic.
//
// Browser-safe: no Node imports (the wire-boundary test enforces this).
//
// The registry follows current NIST guidance:
//   - FIPS 203 (ML-KEM) is the post-quantum key-encapsulation standard.
//   - NIST IR 8547 (final, October 2026) deprecates RSA, ECDSA, EdDSA and
//     classical DH/ECDH/RSA key establishment after 2030 and disallows them
//     after 2035. Pure RSA/ECC key exchange is therefore not offered at all.
//   - SP 800-56C still allows hybrid key establishment when at least one input
//     is approved (ML-KEM), so hybrid ML-KEM + ECDH suites are offered.
//   - ML-KEM-768 is NIST's recommended default parameter set.
//   - NIST-approved symmetric primitives with >= 128-bit classical security
//     (AES-128/192/256, SHA-2, SHA-3) remain acceptable; AES-256 and SHA-384/512
//     are the strongest choices and are used by the recommended defaults.
//   - The Anthropic/OpenAI joint statement (December 2026) found weaknesses in
//     some classical internet cryptography, but explicitly not in NIST's
//     post-quantum standards. Defaulting to ML-KEM avoids that exposure.
//
// There is no plaintext scheme: nodes communicate only when they share one of
// these encrypted schemes.

import { ml_kem1024, ml_kem512, ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import type { CHash } from '@noble/hashes/utils.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha3_256, sha3_384, sha3_512 } from '@noble/hashes/sha3.js';
import { sha256 as nobleSha256, sha384 as nobleSha384, sha512 as nobleSha512 } from '@noble/hashes/sha2.js';
import { base64url, fromBase64url } from './encoding.js';

export type MlKemId = 'ml-kem-512' | 'ml-kem-768' | 'ml-kem-1024';
export type EcdhComponent = 'x25519' | 'ecdh-p256' | 'ecdh-p384' | 'ecdh-p521';
export type KeyExchangeId =
  | 'psk'
  | MlKemId
  | 'ml-kem-512-x25519'
  | 'ml-kem-768-x25519'
  | 'ml-kem-1024-x25519'
  | 'ml-kem-512-p256'
  | 'ml-kem-768-p256'
  | 'ml-kem-768-p384'
  | 'ml-kem-1024-p384'
  | 'ml-kem-1024-p521';

export type CipherId =
  | 'aes-128-gcm'
  | 'aes-192-gcm'
  | 'aes-256-gcm'
  | 'aes-256-cbc'
  | 'aes-256-ctr'
  | 'chacha20-poly1305'
  | 'xchacha20-poly1305';

export type KdfId =
  | 'hkdf-sha256'
  | 'hkdf-sha384'
  | 'hkdf-sha512'
  | 'hkdf-sha3-256'
  | 'hkdf-sha3-384'
  | 'hkdf-sha3-512';

export type EncryptionFamily = 'post-quantum' | 'hybrid' | 'symmetric';

export interface KeyExchangeDef {
  id: KeyExchangeId;
  label: string;
  family: 'psk' | 'kem' | 'hybrid';
  /** Post-quantum security level in bits (0 for PSK, where the cipher sets it). */
  bits: number;
  /** The ML-KEM parameter set of a KEM or hybrid exchange. */
  kem?: MlKemId;
  /** The classical ECDH component of a hybrid exchange (SP 800-56C composite). */
  ecdh?: EcdhComponent;
  description: string;
}

export interface CipherDef {
  id: CipherId;
  label: string;
  /** Key size in bits. */
  bits: 128 | 192 | 256;
  /** IV/nonce size in bytes. */
  ivBytes: number;
  mode: 'gcm' | 'cbc' | 'ctr' | 'chacha';
  /** AEAD ciphers authenticate themselves; CBC/CTR get an encrypt-then-MAC tag. */
  aead: boolean;
  description: string;
}

export interface EncryptionScheme {
  id: string;
  label: string;
  family: EncryptionFamily;
  /** Public/private-key exchange, or a shared symmetric secret. */
  keyType: 'symmetric' | 'public-private';
  /** Effective post-quantum security level in bits. */
  level: number;
  kx: KeyExchangeId;
  cipher: CipherId;
  kdf: KdfId;
  /** Whether this suite needs a pre-shared key configured on both sides. */
  requiresPsk: boolean;
  /** Part of the recommended defaults: ML-KEM-768/1024 with 256-bit ciphers. */
  recommended: boolean;
  /** The standard that defines the key exchange. */
  standard: string;
  description: string;
}

export const ML_KEM_INFO: Record<MlKemId, { label: string; bits: number; standard: string; description: string }> = {
  'ml-kem-512': {
    label: 'ML-KEM-512',
    bits: 128,
    standard: 'FIPS 203',
    description: 'Module-Lattice-Based Key-Encapsulation Mechanism, security category 1 (about 128 bits).',
  },
  'ml-kem-768': {
    label: 'ML-KEM-768',
    bits: 192,
    standard: 'FIPS 203',
    description: "NIST's recommended default ML-KEM parameter set, security category 3 (about 192 bits).",
  },
  'ml-kem-1024': {
    label: 'ML-KEM-1024',
    bits: 256,
    standard: 'FIPS 203',
    description: 'The strongest ML-KEM parameter set, security category 5 (about 256 bits).',
  },
};

const ECDH_INFO: Record<EcdhComponent, { label: string; bits: number; curve: 'X25519' | 'P-256' | 'P-384' | 'P-521'; description: string }> = {
  x25519: {
    label: 'X25519',
    bits: 128,
    curve: 'X25519',
    description: 'Curve25519 Diffie–Hellman, used only as the classical half of a NIST-allowed hybrid.',
  },
  'ecdh-p256': {
    label: 'ECDH P-256',
    bits: 128,
    curve: 'P-256',
    description: 'NIST P-256 Diffie–Hellman, used only as the classical half of a NIST-allowed hybrid.',
  },
  'ecdh-p384': {
    label: 'ECDH P-384',
    bits: 192,
    curve: 'P-384',
    description: 'NIST P-384 Diffie–Hellman, used only as the classical half of a NIST-allowed hybrid.',
  },
  'ecdh-p521': {
    label: 'ECDH P-521',
    bits: 256,
    curve: 'P-521',
    description: 'NIST P-521 Diffie–Hellman, used only as the classical half of a NIST-allowed hybrid.',
  },
};

export const KEY_EXCHANGES: KeyExchangeDef[] = [
  {
    id: 'psk',
    label: 'Pre-shared key',
    family: 'psk',
    bits: 0,
    description: 'A 256-bit secret configured on both nodes; the cipher key comes from it with HKDF.',
  },
  ...(['ml-kem-512', 'ml-kem-768', 'ml-kem-1024'] as MlKemId[]).map((id): KeyExchangeDef => ({
    id,
    label: ML_KEM_INFO[id].label,
    family: 'kem',
    bits: ML_KEM_INFO[id].bits,
    kem: id,
    description: ML_KEM_INFO[id].description,
  })),
  ...([
    ['ml-kem-512-x25519', 'ml-kem-512', 'x25519'],
    ['ml-kem-768-x25519', 'ml-kem-768', 'x25519'],
    ['ml-kem-1024-x25519', 'ml-kem-1024', 'x25519'],
    ['ml-kem-512-p256', 'ml-kem-512', 'ecdh-p256'],
    ['ml-kem-768-p256', 'ml-kem-768', 'ecdh-p256'],
    ['ml-kem-768-p384', 'ml-kem-768', 'ecdh-p384'],
    ['ml-kem-1024-p384', 'ml-kem-1024', 'ecdh-p384'],
    ['ml-kem-1024-p521', 'ml-kem-1024', 'ecdh-p521'],
  ] as [KeyExchangeId, MlKemId, EcdhComponent][]).map(([id, kem, ecdh]): KeyExchangeDef => ({
    id,
    label: `${ML_KEM_INFO[kem].label} + ${ECDH_INFO[ecdh].label} (hybrid)`,
    family: 'hybrid',
    bits: ML_KEM_INFO[kem].bits,
    kem,
    ecdh,
    description: `${ML_KEM_INFO[kem].description} Combined with ${ECDH_INFO[ecdh].label} as a composite key establishment (NIST SP 800-56C): secure as long as either input holds.`,
  })),
];

export const CIPHERS: CipherDef[] = [
  { id: 'aes-128-gcm', label: 'AES-128-GCM', bits: 128, ivBytes: 12, mode: 'gcm', aead: true, description: 'AES-GCM with a 128-bit key (NIST security category 1).' },
  { id: 'aes-192-gcm', label: 'AES-192-GCM', bits: 192, ivBytes: 12, mode: 'gcm', aead: true, description: 'AES-GCM with a 192-bit key (NIST security category 3).' },
  { id: 'aes-256-gcm', label: 'AES-256-GCM', bits: 256, ivBytes: 12, mode: 'gcm', aead: true, description: 'AES-GCM with a 256-bit key (NIST security category 5).' },
  { id: 'aes-256-cbc', label: 'AES-256-CBC + HMAC', bits: 256, ivBytes: 16, mode: 'cbc', aead: false, description: 'AES-CBC with a 256-bit key and an encrypt-then-MAC HMAC tag.' },
  { id: 'aes-256-ctr', label: 'AES-256-CTR + HMAC', bits: 256, ivBytes: 16, mode: 'ctr', aead: false, description: 'AES counter mode with a 256-bit key and an encrypt-then-MAC HMAC tag.' },
  { id: 'chacha20-poly1305', label: 'ChaCha20-Poly1305', bits: 256, ivBytes: 12, mode: 'chacha', aead: true, description: 'RFC 8439 ChaCha20 with a Poly1305 authenticator and a 256-bit key.' },
  { id: 'xchacha20-poly1305', label: 'XChaCha20-Poly1305', bits: 256, ivBytes: 24, mode: 'chacha', aead: true, description: 'ChaCha20-Poly1305 with an extended 192-bit nonce, safe to pick at random.' },
];

/** Kept for wire compatibility with old configs; it is not a usable scheme. */
export const NONE_SCHEME_ID = 'none';

interface SchemeDefinition {
  kx: KeyExchangeId;
  cipher: CipherId;
  kdf: KdfId;
  recommended?: boolean;
}

// A curated set of distinct variations rather than the full cross product:
// pure ML-KEM, ML-KEM/ECDH hybrids, and pre-shared-key suites, each with a
// different cipher and HKDF hash where that adds a useful option.
const SCHEME_DEFINITIONS: SchemeDefinition[] = [
  // Pure post-quantum key encapsulation (FIPS 203).
  { kx: 'ml-kem-512', cipher: 'aes-128-gcm', kdf: 'hkdf-sha256' },
  { kx: 'ml-kem-512', cipher: 'aes-256-gcm', kdf: 'hkdf-sha256' },
  { kx: 'ml-kem-512', cipher: 'chacha20-poly1305', kdf: 'hkdf-sha3-256' },
  { kx: 'ml-kem-768', cipher: 'aes-256-gcm', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-768', cipher: 'aes-192-gcm', kdf: 'hkdf-sha256' },
  { kx: 'ml-kem-768', cipher: 'aes-256-cbc', kdf: 'hkdf-sha256', recommended: true },
  { kx: 'ml-kem-768', cipher: 'aes-256-ctr', kdf: 'hkdf-sha512' },
  { kx: 'ml-kem-768', cipher: 'chacha20-poly1305', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-768', cipher: 'xchacha20-poly1305', kdf: 'hkdf-sha3-384', recommended: true },
  { kx: 'ml-kem-1024', cipher: 'aes-256-gcm', kdf: 'hkdf-sha512', recommended: true },
  { kx: 'ml-kem-1024', cipher: 'aes-256-cbc', kdf: 'hkdf-sha512', recommended: true },
  { kx: 'ml-kem-1024', cipher: 'aes-256-ctr', kdf: 'hkdf-sha3-512', recommended: true },
  { kx: 'ml-kem-1024', cipher: 'chacha20-poly1305', kdf: 'hkdf-sha512', recommended: true },
  { kx: 'ml-kem-1024', cipher: 'xchacha20-poly1305', kdf: 'hkdf-sha3-512', recommended: true },
  // Hybrid ML-KEM + ECDH (NIST SP 800-56C composite).
  { kx: 'ml-kem-512-x25519', cipher: 'aes-256-gcm', kdf: 'hkdf-sha256' },
  { kx: 'ml-kem-768-x25519', cipher: 'aes-256-gcm', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-768-x25519', cipher: 'chacha20-poly1305', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-768-x25519', cipher: 'xchacha20-poly1305', kdf: 'hkdf-sha3-384', recommended: true },
  { kx: 'ml-kem-1024-x25519', cipher: 'aes-256-gcm', kdf: 'hkdf-sha512', recommended: true },
  { kx: 'ml-kem-1024-x25519', cipher: 'chacha20-poly1305', kdf: 'hkdf-sha512', recommended: true },
  { kx: 'ml-kem-512-p256', cipher: 'aes-256-gcm', kdf: 'hkdf-sha256' },
  { kx: 'ml-kem-768-p256', cipher: 'aes-256-gcm', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-768-p256', cipher: 'aes-256-cbc', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-768-p384', cipher: 'aes-256-gcm', kdf: 'hkdf-sha384', recommended: true },
  { kx: 'ml-kem-1024-p384', cipher: 'aes-256-gcm', kdf: 'hkdf-sha512', recommended: true },
  { kx: 'ml-kem-1024-p384', cipher: 'xchacha20-poly1305', kdf: 'hkdf-sha3-512', recommended: true },
  { kx: 'ml-kem-1024-p521', cipher: 'aes-256-gcm', kdf: 'hkdf-sha512', recommended: true },
  // Symmetric pre-shared-key suites.
  { kx: 'psk', cipher: 'aes-128-gcm', kdf: 'hkdf-sha256' },
  { kx: 'psk', cipher: 'aes-192-gcm', kdf: 'hkdf-sha256' },
  { kx: 'psk', cipher: 'aes-256-gcm', kdf: 'hkdf-sha256' },
  { kx: 'psk', cipher: 'aes-256-cbc', kdf: 'hkdf-sha256' },
  { kx: 'psk', cipher: 'aes-256-ctr', kdf: 'hkdf-sha256' },
  { kx: 'psk', cipher: 'chacha20-poly1305', kdf: 'hkdf-sha256' },
  { kx: 'psk', cipher: 'xchacha20-poly1305', kdf: 'hkdf-sha256' },
];

function kdfLabel(kdf: KdfId): string {
  return kdf.replace('hkdf-', 'HKDF-').toUpperCase();
}

function buildSchemes(): EncryptionScheme[] {
  return SCHEME_DEFINITIONS.map(({ kx: kxId, cipher: cipherId, kdf, recommended }) => {
    const kx = keyExchange(kxId)!;
    const def = cipher(cipherId)!;
    const level = kx.family === 'psk' ? def.bits : kx.bits;
    const standard = kx.family === 'psk' ? 'SP 800-132 / RFC 5869' : 'FIPS 203' + (kx.family === 'hybrid' ? ' + SP 800-56C' : '');
    return {
      id: `${kxId}-${cipherId}`,
      label: `${kx.label} + ${def.label}`,
      family: kx.family === 'psk' ? 'symmetric' : kx.family === 'kem' ? 'post-quantum' : 'hybrid',
      keyType: kx.family === 'psk' ? 'symmetric' : 'public-private',
      level,
      kx: kxId,
      cipher: cipherId,
      kdf,
      requiresPsk: kx.family === 'psk',
      recommended: recommended === true,
      standard,
      description: `${kx.description} Payload encryption: ${def.description} Key derivation: ${kdfLabel(kdf)}. Standard: ${standard}.`,
    };
  });
}

/** Every scheme this build offers: curated post-quantum, hybrid and symmetric suites. */
export const ENCRYPTION_SCHEMES: EncryptionScheme[] = buildSchemes();

const SCHEME_BY_ID = new Map(ENCRYPTION_SCHEMES.map((scheme) => [scheme.id, scheme]));

export function keyExchange(id: string): KeyExchangeDef | undefined {
  return KEY_EXCHANGES.find((kx) => kx.id === id);
}

export function cipher(id: string): CipherDef | undefined {
  return CIPHERS.find((entry) => entry.id === id);
}

export function encryptionScheme(id: string): EncryptionScheme | undefined {
  return SCHEME_BY_ID.get(id);
}

export function isEncryptionScheme(id: string): boolean {
  return SCHEME_BY_ID.has(id);
}

export function encryptionSchemes(): EncryptionScheme[] {
  return [...ENCRYPTION_SCHEMES];
}

/** Schemes grouped by family, in registry order. */
export function schemesByFamily(): { id: string; label: string; schemes: EncryptionScheme[] }[] {
  const groups: { id: string; label: string; schemes: EncryptionScheme[] }[] = [
    { id: 'post-quantum', label: 'Post-quantum (ML-KEM, FIPS 203)', schemes: [] },
    { id: 'hybrid', label: 'Hybrid ML-KEM + ECDH (SP 800-56C)', schemes: [] },
    { id: 'symmetric', label: 'Pre-shared key (symmetric)', schemes: [] },
  ];
  for (const scheme of ENCRYPTION_SCHEMES) {
    groups[scheme.family === 'post-quantum' ? 0 : scheme.family === 'hybrid' ? 1 : 2].schemes.push(scheme);
  }
  return groups.filter((group) => group.schemes.length > 0);
}

export interface EncryptionLevelPreset {
  id: string;
  label: string;
  minBits: number;
  recommendedOnly?: boolean;
  description: string;
}

export const ENCRYPTION_LEVELS: EncryptionLevelPreset[] = [
  {
    id: 'recommended',
    label: 'NIST recommended',
    minBits: 0,
    recommendedOnly: true,
    description: 'The default: ML-KEM-768/1024 (NIST’s recommended parameter set and above) with 256-bit ciphers, including hybrid suites.',
  },
  { id: 'maximum', label: 'Maximum (256-bit)', minBits: 256, description: 'Only 256-bit security: ML-KEM-1024 and ML-KEM-1024 hybrids.' },
  { id: 'high', label: 'High (192-bit and up)', minBits: 192, description: 'ML-KEM-768/1024 suites with 192-bit or stronger ciphers.' },
  { id: 'standard', label: 'Standard (128-bit and up)', minBits: 128, description: 'Every suite, including ML-KEM-512 and AES-128.' },
  { id: 'any', label: 'Every scheme', minBits: 0, description: 'Every suite this build supports, including pre-shared-key suites.' },
];

export function schemesAtLeast(
  minBits: number,
  options: { psk?: boolean; recommendedOnly?: boolean } = {}
): string[] {
  return ENCRYPTION_SCHEMES.filter(
    (scheme) =>
      scheme.level >= minBits &&
      (options.psk || !scheme.requiresPsk) &&
      (!options.recommendedOnly || scheme.recommended)
  ).map((scheme) => scheme.id);
}

/**
 * The secure default: NIST-recommended post-quantum and hybrid suites only.
 * No plaintext, no RSA, no pure ECC, no pre-shared-key suites (they need keys),
 * and no AES-128/192 where a 256-bit suite exists.
 */
export const DEFAULT_ENCRYPTION_ALLOWED: string[] = [
  ...schemesAtLeast(0, { recommendedOnly: true }),
  // A symmetric option is available out of the box too. The key is random per
  // installation (not a shared hard-coded secret); copy its id and secret to
  // another node to use it there.
  ...ENCRYPTION_SCHEMES.filter((scheme) => scheme.requiresPsk).map((scheme) => scheme.id),
];

export interface EncryptionConfig {
  /** Allowed scheme ids, in any order; the strongest shared one is used. */
  allowed: string[];
  /** Kept for config compatibility; encryption is always required now. */
  require: boolean;
  /** Pre-shared keys by id (the id travels; the secret never does). */
  preSharedKeys: Record<string, string>;
}

let defaultPsk: Record<string, string> | undefined;
function defaultPreSharedKeys(): Record<string, string> {
  // One random key per process (persisted by the node/client config), so every
  // caller in the same installation sees the same default.
  if (!defaultPsk) {
    const secret = base64url(randomBytes(32));
    const id = `psk-${base64url(nobleSha256(encoder.encode(secret))).slice(0, 12)}`;
    defaultPsk = { [id]: secret };
  }
  return { ...defaultPsk };
}

export function defaultEncryptionConfig(): EncryptionConfig {
  return { allowed: [...DEFAULT_ENCRYPTION_ALLOWED], require: true, preSharedKeys: defaultPreSharedKeys() };
}

/** A config read from disk or a request: unknown values fall back safely. */
export function normalizeEncryptionConfig(
  saved: Partial<EncryptionConfig> | undefined,
  base: EncryptionConfig = defaultEncryptionConfig()
): EncryptionConfig {
  const rawAllowed = Array.isArray(saved?.allowed) ? saved.allowed : null;
  const known = rawAllowed
    ? [...new Set(rawAllowed.filter((id): id is string => typeof id === 'string' && isEncryptionScheme(id)))]
    : null;
  // An old config may name only schemes removed for being quantum-vulnerable
  // (RSA, pure ECDH, plaintext): upgrade it to the secure defaults rather than
  // leaving the node unable to talk at all.
  const allowed =
    known === null ? [...base.allowed] : rawAllowed!.length === 0 ? [] : known.length ? known : [...base.allowed];
  const preSharedKeys: Record<string, string> = {};
  // An empty map from an older config means “use the built-in default key”,
  // which is random per installation and kept in the saved config.
  const source = saved?.preSharedKeys && Object.keys(saved.preSharedKeys).length ? saved.preSharedKeys : base.preSharedKeys;
  if (source && typeof source === 'object') {
    for (const [id, secret] of Object.entries(source)) {
      const key = String(id).trim().slice(0, 64);
      if (key && typeof secret === 'string' && secret.length > 0) preSharedKeys[key] = secret.slice(0, 4096);
    }
  }
  // A PSK suite without a key cannot work: drop it rather than leave a config
  // that would reject every peer.
  if (Object.keys(preSharedKeys).length === 0) {
    for (let i = allowed.length - 1; i >= 0; i--) {
      if (encryptionScheme(allowed[i])?.requiresPsk) allowed.splice(i, 1);
    }
  }
  return {
    allowed,
    // Encryption is not optional: a legacy `require: false` cannot bring plaintext back.
    require: true,
    preSharedKeys,
  };
}

/** Checks a config for the API: returns a message when it cannot be used. */
export function validateEncryptionConfig(config: EncryptionConfig): string | null {
  if (!config.allowed.length) return 'Allow at least one encryption scheme.';
  for (const id of config.allowed) {
    const scheme = encryptionScheme(id);
    if (!scheme) return `Unknown encryption scheme: ${id}`;
    if (scheme.requiresPsk && !Object.keys(config.preSharedKeys).length) {
      return `${scheme.label} needs a pre-shared key.`;
    }
  }
  return null;
}

export interface EncryptionPeerInfo {
  /** Scheme ids the peer allows. Missing on pre-encryption nodes: no shared scheme. */
  schemes?: string[];
  /** The peer requires encryption (always true for nodes running this build). */
  required?: boolean;
  /** Base64url public keys, by key-exchange component id. */
  keys?: Record<string, string>;
  /** Ids of pre-shared keys the peer has (never the secrets). */
  keyIds?: string[];
}

export interface EncryptionPolicy {
  allowed: string[];
  require?: boolean;
  preSharedKeys?: Record<string, string>;
  /** Prefer this pre-shared key id when the peer has it. */
  keyId?: string;
}

export interface EncryptionChoice {
  scheme: EncryptionScheme;
  /** The pre-shared key id both sides have (PSK suites only). */
  keyId?: string;
}

/** The components a key exchange needs (ML-KEM, ECDH, both, or none). */
export function keyExchangeComponents(kx: KeyExchangeDef): string[] {
  if (kx.family === 'psk') return [];
  const components: string[] = [kx.kem!];
  if (kx.ecdh) components.push(kx.ecdh);
  return components;
}

function hasPeerComponent(remote: EncryptionPeerInfo | undefined, component: string): boolean {
  return Boolean(remote?.keys?.[component]);
}

/** The schemes two sides can actually use, strongest first. */
export function commonEncryptionSchemes(local: EncryptionPolicy, remote: EncryptionPeerInfo | undefined): EncryptionChoice[] {
  if (!remote?.schemes?.length) return [];
  const localPsk = local.preSharedKeys ?? {};
  const remoteKeyIds = remote.keyIds ?? [];
  const choices: (EncryptionChoice & { order: number })[] = [];
  local.allowed.forEach((id, order) => {
    if (!remote.schemes!.includes(id)) return;
    const scheme = encryptionScheme(id);
    if (!scheme) return;
    if (scheme.requiresPsk) {
      const keyId =
        (local.keyId && localPsk[local.keyId] !== undefined && remoteKeyIds.includes(local.keyId) && local.keyId) ||
        Object.keys(localPsk).find((id) => remoteKeyIds.includes(id));
      if (!keyId) return;
      choices.push({ scheme, keyId, order });
      return;
    }
    const kx = keyExchange(scheme.kx)!;
    if (!keyExchangeComponents(kx).every((component) => hasPeerComponent(remote, component))) return;
    choices.push({ scheme, order });
  });
  return choices
    .sort((a, b) => b.scheme.level - a.scheme.level || a.order - b.order)
    .map(({ scheme, keyId }) => ({ scheme, ...(keyId ? { keyId } : {}) }));
}

/** The strongest scheme both sides allow, or null when they cannot talk. */
export function selectEncryptionScheme(local: EncryptionPolicy, remote: EncryptionPeerInfo | undefined): EncryptionChoice | null {
  return commonEncryptionSchemes(local, remote)[0] ?? null;
}

// ---------------------------------------------------------------------------
// ML-KEM (FIPS 203) via the audited @noble/post-quantum implementation.

export function mlKem(id: MlKemId) {
  switch (id) {
    case 'ml-kem-512':
      return ml_kem512;
    case 'ml-kem-768':
      return ml_kem768;
    case 'ml-kem-1024':
      return ml_kem1024;
    default:
      throw new EncryptionError('unknown_scheme', `Unknown ML-KEM parameter set ${id}`);
  }
}

export function isMlKemId(id: string): id is MlKemId {
  return id === 'ml-kem-512' || id === 'ml-kem-768' || id === 'ml-kem-1024';
}

// ---------------------------------------------------------------------------
// WebCrypto helpers

type Subtle = (typeof globalThis)['crypto']['subtle'];
export type EncryptionKey = Awaited<ReturnType<Subtle['importKey']>>;
export type EncryptionKeyPair = { publicKey: EncryptionKey; privateKey: EncryptionKey };
type Jwk = Record<string, unknown>;

const encoder = new TextEncoder();

function subtle(): Subtle {
  const value = globalThis.crypto?.subtle;
  if (!value) throw new EncryptionError('unavailable', 'WebCrypto is not available in this environment');
  return value;
}

export class EncryptionError extends Error {
  constructor(
    public code: 'unavailable' | 'unknown_scheme' | 'missing_key' | 'bad_envelope' | 'decrypt_failed' | 'no_shared_scheme',
    message: string
  ) {
    super(message);
    this.name = 'EncryptionError';
  }
}

export function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A fresh ArrayBuffer-backed view: WebCrypto's DOM types require it. */
function web(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(data);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

function readU32be(bytes: Uint8Array, at = 0): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function u64le(value: number): Uint8Array {
  const out = new Uint8Array(8);
  let remaining = value;
  for (let i = 0; i < 8; i++) {
    out[i] = remaining & 255;
    remaining = Math.floor(remaining / 256);
  }
  return out;
}

function importParams(component: EcdhComponent): object {
  return component === 'x25519' ? { name: 'X25519' } : { name: 'ECDH', namedCurve: ECDH_INFO[component].curve };
}

function deriveAlgorithm(component: EcdhComponent, publicKey: EncryptionKey): object {
  if (component === 'x25519') return { name: 'X25519', public: publicKey };
  return { name: 'ECDH', namedCurve: ECDH_INFO[component].curve, public: publicKey };
}

function deriveBitsLength(component: EcdhComponent): number {
  if (component === 'ecdh-p521') return 528;
  if (component === 'ecdh-p384') return 384;
  return 256;
}

/** Generates the long-term ECDH key pair of a hybrid component. */
export async function generateKxKeyPair(component: EcdhComponent): Promise<EncryptionKeyPair> {
  const pair = (await subtle().generateKey(importParams(component) as never, true, ['deriveBits'] as never)) as unknown as EncryptionKeyPair;
  if (!pair.publicKey || !pair.privateKey) throw new EncryptionError('unavailable', `Could not generate a ${component} key`);
  return pair;
}

export async function exportSpki(publicKey: EncryptionKey): Promise<string> {
  return base64url(new Uint8Array(await subtle().exportKey('spki', publicKey)));
}

export async function exportPrivateJwk(privateKey: EncryptionKey): Promise<Jwk> {
  return (await subtle().exportKey('jwk', privateKey)) as unknown as Jwk;
}

export async function importPrivateJwk(component: EcdhComponent, jwk: Jwk): Promise<EncryptionKey> {
  return subtle().importKey('jwk', jwk as never, importParams(component) as never, true, ['deriveBits'] as never);
}

export async function importSpki(component: EcdhComponent, spki: string): Promise<EncryptionKey> {
  return subtle().importKey('spki', web(fromBase64url(spki)), importParams(component) as never, true, [] as never);
}

async function deriveEcdh(component: EcdhComponent, privateKey: EncryptionKey, publicKey: EncryptionKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().deriveBits(deriveAlgorithm(component, publicKey) as never, privateKey, deriveBitsLength(component)));
}

// ---------------------------------------------------------------------------
// HKDF with SHA-2 or SHA-3. Implemented here so the same code runs in Node and
// browsers (WebCrypto has no SHA-3).

function kdfHash(kdf: KdfId): CHash {
  switch (kdf) {
    case 'hkdf-sha256':
      return nobleSha256;
    case 'hkdf-sha384':
      return nobleSha384;
    case 'hkdf-sha512':
      return nobleSha512;
    case 'hkdf-sha3-256':
      return sha3_256;
    case 'hkdf-sha3-384':
      return sha3_384;
    case 'hkdf-sha3-512':
      return sha3_512;
  }
}

function hkdf(secret: Uint8Array, salt: Uint8Array, info: string, length: number, kdf: KdfId): Uint8Array {
  const hash = kdfHash(kdf);
  const actualSalt = salt.length ? salt : new Uint8Array(hash.outputLen);
  const prk = hmac(hash, actualSalt, secret);
  const infoBytes = encoder.encode(info);
  const out = new Uint8Array(length);
  let previous: Uint8Array = new Uint8Array(0);
  let block = 0;
  for (let offset = 0; offset < length; offset += hash.outputLen) {
    block++;
    previous = hmac(hash, prk, concat(previous, infoBytes, new Uint8Array([block])));
    out.set(previous.subarray(0, Math.min(hash.outputLen, length - offset)), offset);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ChaCha20, Poly1305 and the RFC 8439 AEAD. Self-contained so the suites are
// available in browsers too (WebCrypto has no ChaCha20).

function rotl32(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

function quarterRound(state: Uint32Array, a: number, b: number, c: number, d: number): void {
  state[a] = (state[a] + state[b]) | 0;
  state[d] = rotl32(state[d] ^ state[a], 16);
  state[c] = (state[c] + state[d]) | 0;
  state[b] = rotl32(state[b] ^ state[c], 12);
  state[a] = (state[a] + state[b]) | 0;
  state[d] = rotl32(state[d] ^ state[a], 8);
  state[c] = (state[c] + state[d]) | 0;
  state[b] = rotl32(state[b] ^ state[c], 7);
}

function wordsLE(bytes: Uint8Array): Uint32Array {
  const out = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = (bytes[i * 4] | (bytes[i * 4 + 1] << 8) | (bytes[i * 4 + 2] << 16) | (bytes[i * 4 + 3] << 24)) | 0;
  }
  return out;
}

function bytesLE(words: Uint32Array): Uint8Array {
  const out = new Uint8Array(words.length * 4);
  for (let i = 0; i < words.length; i++) {
    out[i * 4] = words[i] & 255;
    out[i * 4 + 1] = (words[i] >>> 8) & 255;
    out[i * 4 + 2] = (words[i] >>> 16) & 255;
    out[i * 4 + 3] = (words[i] >>> 24) & 255;
  }
  return out;
}

function chachaState(key: Uint8Array, counter: number, nonce12: Uint8Array): Uint32Array {
  const state = new Uint32Array(16);
  state[0] = 0x61707865;
  state[1] = 0x3320646e;
  state[2] = 0x79622d32;
  state[3] = 0x6b206574;
  state.set(wordsLE(key), 4);
  state[12] = counter | 0;
  state[13] = nonce12[0] | (nonce12[1] << 8) | (nonce12[2] << 16) | (nonce12[3] << 24);
  state[14] = nonce12[4] | (nonce12[5] << 8) | (nonce12[6] << 16) | (nonce12[7] << 24);
  state[15] = nonce12[8] | (nonce12[9] << 8) | (nonce12[10] << 16) | (nonce12[11] << 24);
  return state;
}

function chachaBlock(key: Uint8Array, counter: number, nonce12: Uint8Array): Uint8Array {
  const initial = chachaState(key, counter, nonce12);
  const working = new Uint32Array(initial);
  for (let round = 0; round < 10; round++) {
    quarterRound(working, 0, 4, 8, 12);
    quarterRound(working, 1, 5, 9, 13);
    quarterRound(working, 2, 6, 10, 14);
    quarterRound(working, 3, 7, 11, 15);
    quarterRound(working, 0, 5, 10, 15);
    quarterRound(working, 1, 6, 11, 12);
    quarterRound(working, 2, 7, 8, 13);
    quarterRound(working, 3, 4, 9, 14);
  }
  for (let i = 0; i < 16; i++) working[i] = (working[i] + initial[i]) | 0;
  return bytesLE(working);
}

function chachaXor(key: Uint8Array, counter: number, nonce12: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length);
  for (let offset = 0; offset < input.length; offset += 64) {
    const block = chachaBlock(key, counter + offset / 64, nonce12);
    const take = Math.min(64, input.length - offset);
    for (let i = 0; i < take; i++) out[offset + i] = input[offset + i] ^ block[i];
  }
  return out;
}

/** HChaCha20: the XChaCha20 subkey (no feed-forward, 20 rounds). */
function hChaCha20(key: Uint8Array, nonce16: Uint8Array): Uint8Array {
  const state = new Uint32Array(16);
  state[0] = 0x61707865;
  state[1] = 0x3320646e;
  state[2] = 0x79622d32;
  state[3] = 0x6b206574;
  state.set(wordsLE(key), 4);
  state.set(wordsLE(nonce16), 12);
  for (let round = 0; round < 10; round++) {
    quarterRound(state, 0, 4, 8, 12);
    quarterRound(state, 1, 5, 9, 13);
    quarterRound(state, 2, 6, 10, 14);
    quarterRound(state, 3, 7, 11, 15);
    quarterRound(state, 0, 5, 10, 15);
    quarterRound(state, 1, 6, 11, 12);
    quarterRound(state, 2, 7, 8, 13);
    quarterRound(state, 3, 4, 9, 14);
  }
  return bytesLE(new Uint32Array([state[0], state[1], state[2], state[3], state[12], state[13], state[14], state[15]]));
}

function leToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function bigIntToLe(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = Number(value & 255n);
    value >>= 8n;
  }
  return out;
}

function poly1305(message: Uint8Array, key: Uint8Array): Uint8Array {
  const r = leToBigInt(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const s = leToBigInt(key.subarray(16, 32));
  const prime = (1n << 130n) - 5n;
  let accumulator = 0n;
  for (let offset = 0; offset < message.length; offset += 16) {
    const block = message.subarray(offset, Math.min(offset + 16, message.length));
    const n = leToBigInt(block) + (1n << BigInt(block.length * 8));
    accumulator = ((accumulator + n) * r) % prime;
  }
  return bigIntToLe((accumulator + s) & ((1n << 128n) - 1n), 16);
}

function pad16(bytes: Uint8Array): Uint8Array {
  const rest = bytes.length % 16;
  return rest === 0 ? new Uint8Array(0) : new Uint8Array(16 - rest);
}

function chachaAeadEncrypt(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const oneTime = chachaBlock(key, 0, nonce).subarray(0, 32);
  const ciphertext = chachaXor(key, 1, nonce, plaintext);
  const mac = poly1305(
    concat(aad, pad16(aad), ciphertext, pad16(ciphertext), u64le(aad.length), u64le(ciphertext.length)),
    oneTime
  );
  return concat(ciphertext, mac);
}

function chachaAeadDecrypt(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array {
  if (sealed.length < 16) throw new EncryptionError('decrypt_failed', 'The encrypted payload is truncated');
  const ciphertext = sealed.subarray(0, sealed.length - 16);
  const tag = sealed.subarray(sealed.length - 16);
  const oneTime = chachaBlock(key, 0, nonce).subarray(0, 32);
  const expected = poly1305(
    concat(aad, pad16(aad), ciphertext, pad16(ciphertext), u64le(aad.length), u64le(ciphertext.length)),
    oneTime
  );
  if (!equalBytes(tag, expected)) throw new EncryptionError('decrypt_failed', 'The encrypted payload failed authentication');
  return chachaXor(key, 1, nonce, ciphertext);
}

function chachaNonce(iv: Uint8Array, extended: boolean): { keyNonce: Uint8Array; nonce12: Uint8Array } {
  if (!extended) return { keyNonce: new Uint8Array(0), nonce12: iv };
  return { keyNonce: iv.subarray(0, 16), nonce12: concat(new Uint8Array(4), iv.subarray(16, 24)) };
}

// ---------------------------------------------------------------------------
// Cipher dispatch

interface CipherKeyMaterial {
  mode: CipherDef['mode'];
  key: Uint8Array;
  macKey?: Uint8Array;
}

async function deriveCipherKey(master: Uint8Array, salt: Uint8Array, scheme: EncryptionScheme, direction: 'request' | 'response'): Promise<CipherKeyMaterial> {
  const def = cipher(scheme.cipher)!;
  const info = `vibeshare-encryption-v2\n${scheme.id}\n${direction}`;
  if (def.mode === 'gcm' || def.mode === 'chacha') {
    return { mode: def.mode, key: hkdf(master, salt, info, def.bits / 8, scheme.kdf) };
  }
  return {
    mode: def.mode,
    key: hkdf(master, salt, `${info}\nenc`, def.bits / 8, scheme.kdf),
    macKey: hkdf(master, salt, `${info}\nmac`, 32, scheme.kdf),
  };
}

async function hmacTag(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await subtle().importKey('raw', web(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', cryptoKey, web(data)));
}

async function cipherEncrypt(material: CipherKeyMaterial, def: CipherDef, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  if (material.mode === 'gcm') {
    const key = await subtle().importKey('raw', web(material.key), { name: 'AES-GCM' }, false, ['encrypt']);
    return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: web(iv), additionalData: web(aad), tagLength: 128 }, key, web(plaintext)));
  }
  if (material.mode === 'chacha') {
    const extended = def.id === 'xchacha20-poly1305';
    const { keyNonce, nonce12 } = chachaNonce(iv, extended);
    const key = extended ? hChaCha20(material.key, keyNonce) : material.key;
    return chachaAeadEncrypt(key, nonce12, aad, plaintext);
  }
  const algorithm = material.mode === 'cbc' ? { name: 'AES-CBC', iv } : { name: 'AES-CTR', counter: iv, length: 64 };
  const key = await subtle().importKey('raw', web(material.key), { name: algorithm.name }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await subtle().encrypt({ ...algorithm, iv: web(iv), counter: web(iv) }, key, web(plaintext)));
  const tag = await hmacTag(material.macKey!, concat(aad, iv, ciphertext));
  return concat(ciphertext, tag);
}

async function cipherDecrypt(material: CipherKeyMaterial, def: CipherDef, iv: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  if (material.mode === 'gcm') {
    const key = await subtle().importKey('raw', web(material.key), { name: 'AES-GCM' }, false, ['decrypt']);
    try {
      return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: web(iv), additionalData: web(aad), tagLength: 128 }, key, web(sealed)));
    } catch {
      throw new EncryptionError('decrypt_failed', 'The encrypted payload failed authentication');
    }
  }
  if (material.mode === 'chacha') {
    const extended = def.id === 'xchacha20-poly1305';
    const { keyNonce, nonce12 } = chachaNonce(iv, extended);
    const key = extended ? hChaCha20(material.key, keyNonce) : material.key;
    return chachaAeadDecrypt(key, nonce12, aad, sealed);
  }
  if (sealed.length < 32) throw new EncryptionError('decrypt_failed', 'The encrypted payload is truncated');
  const ciphertext = sealed.subarray(0, sealed.length - 32);
  const tag = sealed.subarray(sealed.length - 32);
  const expected = await hmacTag(material.macKey!, concat(aad, iv, ciphertext));
  if (!equalBytes(tag, expected)) throw new EncryptionError('decrypt_failed', 'The encrypted payload failed authentication');
  const algorithm = material.mode === 'cbc' ? { name: 'AES-CBC', iv } : { name: 'AES-CTR', counter: iv, length: 64 };
  const key = await subtle().importKey('raw', web(material.key), { name: algorithm.name }, false, ['decrypt']);
  try {
    return new Uint8Array(await subtle().decrypt({ ...algorithm, iv: web(iv), counter: web(iv) }, key, web(ciphertext)));
  } catch {
    throw new EncryptionError('decrypt_failed', 'The encrypted payload could not be decrypted');
  }
}

interface DirectionalCipher {
  def: CipherDef;
  material: CipherKeyMaterial;
}

async function directionalCipher(master: Uint8Array, salt: Uint8Array, scheme: EncryptionScheme, direction: 'request' | 'response'): Promise<DirectionalCipher> {
  const def = cipher(scheme.cipher);
  if (!def) throw new EncryptionError('unknown_scheme', `Unknown cipher ${scheme.cipher}`);
  return { def, material: await deriveCipherKey(master, salt, scheme, direction) };
}

function frameAad(base: string, index: number): Uint8Array {
  return encoder.encode(`${base}\nframe:${index}`);
}

async function sealFrame(cipherState: DirectionalCipher, plaintext: Uint8Array, aadBase: string, index: number): Promise<Uint8Array> {
  const iv = randomBytes(cipherState.def.ivBytes);
  const sealed = await cipherEncrypt(cipherState.material, cipherState.def, iv, frameAad(aadBase, index), plaintext);
  return concat(u32be(iv.length + sealed.length), iv, sealed);
}

async function openFrame(cipherState: DirectionalCipher, framed: Uint8Array, aadBase: string, index: number): Promise<Uint8Array> {
  if (framed.length < 4) throw new EncryptionError('bad_envelope', 'The encrypted payload is truncated');
  const length = readU32be(framed);
  if (length !== framed.length - 4) throw new EncryptionError('bad_envelope', 'The encrypted frame length does not match');
  const iv = framed.subarray(4, 4 + cipherState.def.ivBytes);
  if (iv.length !== cipherState.def.ivBytes) throw new EncryptionError('bad_envelope', 'The encrypted frame has a bad nonce');
  const sealed = framed.subarray(4 + cipherState.def.ivBytes);
  return cipherDecrypt(cipherState.material, cipherState.def, iv, frameAad(aadBase, index), sealed);
}

function frameEncryptor(cipherState: DirectionalCipher, aadBase: string): (plaintext: Uint8Array) => Promise<Uint8Array> {
  let index = 0;
  return (plaintext) => sealFrame(cipherState, plaintext, aadBase, index++);
}

async function openFramed(cipherState: DirectionalCipher, body: Uint8Array, aadBase: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let at = 0;
  let index = 0;
  while (at < body.length) {
    if (body.length - at < 4) throw new EncryptionError('bad_envelope', 'The encrypted payload is truncated');
    const length = readU32be(body, at);
    if (length > body.length - at - 4) throw new EncryptionError('bad_envelope', 'The encrypted frame is incomplete');
    chunks.push(await openFrame(cipherState, body.subarray(at, at + 4 + length), aadBase, index++));
    at += 4 + length;
  }
  return concat(...chunks);
}

/** A TransformStream that decrypts framed ciphertext, one frame per write. */
function frameDecoder(cipherState: DirectionalCipher, aadBase: string): TransformStream<Uint8Array, Uint8Array> {
  let buffer: Uint8Array = new Uint8Array(0);
  let index = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      buffer = concat(buffer, chunk);
      while (buffer.length >= 4) {
        const length = readU32be(buffer);
        if (buffer.length < 4 + length) break;
        const frame = buffer.subarray(0, 4 + length);
        buffer = buffer.subarray(4 + length);
        controller.enqueue(new Uint8Array(await openFrame(cipherState, frame, aadBase, index++)));
      }
    },
    flush(controller) {
      if (buffer.length) controller.error(new EncryptionError('bad_envelope', 'The encrypted response is truncated'));
    },
  });
}

// ---------------------------------------------------------------------------
// Client side: build the cipher for one request and the matching response reader.

export interface RequestCipher {
  scheme: EncryptionScheme;
  /** False only for a legacy plaintext node; never used by this build. */
  encrypted: boolean;
  /** Headers to send with the request (scheme, KEM ciphertext, ephemeral key, salt, key id). */
  headers: Record<string, string>;
  /** Encrypts a request body (frames) — the caller sets the content type. */
  sealBody(plaintext: Uint8Array, aadBase: string): Promise<Uint8Array>;
  /** Decrypts a whole response body (used when a response is buffered). */
  openBody(ciphertext: Uint8Array, aadBase: string): Promise<Uint8Array>;
  /** Streaming response decoder. */
  decoder(aadBase: string): TransformStream<Uint8Array, Uint8Array>;
}

export interface RequestCipherOptions {
  schemeId: string;
  /** The peer's published keys, by key-exchange component id. */
  publicKeys?: Record<string, string>;
  /** Local pre-shared keys, by id. */
  preSharedKeys?: Record<string, string>;
  /** Ids of pre-shared keys the peer has. */
  remoteKeyIds?: string[];
  /** Prefer this pre-shared key id. */
  keyId?: string;
}

/** The symmetric key established by a KEM, ECDH or hybrid exchange. */
async function clientMasterSecret(kx: KeyExchangeDef, options: RequestCipherOptions, headers: Record<string, string>): Promise<Uint8Array> {
  if (kx.family === 'psk') {
    const local = options.preSharedKeys ?? {};
    const remoteIds = options.remoteKeyIds ?? Object.keys(local);
    const keyId =
      (options.keyId && local[options.keyId] !== undefined && remoteIds.includes(options.keyId) && options.keyId) ||
      Object.keys(local).find((id) => remoteIds.includes(id));
    if (!keyId) throw new EncryptionError('missing_key', `No pre-shared key shared with the peer for ${kx.label}`);
    headers['x-vs-encryption-key'] = keyId;
    return encoder.encode(local[keyId]);
  }
  const peerKem = options.publicKeys?.[kx.kem!];
  if (!peerKem) throw new EncryptionError('missing_key', `The peer has no ${kx.kem} public key`);
  const { cipherText, sharedSecret } = mlKem(kx.kem!).encapsulate(fromBase64url(peerKem));
  headers['x-vs-encryption-key'] = base64url(cipherText);
  if (kx.family === 'kem') return sharedSecret;
  const component = kx.ecdh!;
  const peerEcdh = options.publicKeys?.[component];
  if (!peerEcdh) throw new EncryptionError('missing_key', `The peer has no ${component} public key`);
  const pair = await generateKxKeyPair(component);
  headers['x-vs-encryption-epk'] = await exportSpki(pair.publicKey);
  const ecdhSecret = await deriveEcdh(component, pair.privateKey, await importSpki(component, peerEcdh));
  // SP 800-56C composite: the two shared secrets are concatenated, then HKDF
  // (with the scheme id in its info) derives the directional keys.
  return concat(sharedSecret, ecdhSecret);
}

/** Builds the client half of one encrypted exchange. */
export async function createRequestCipher(options: RequestCipherOptions): Promise<RequestCipher> {
  const scheme = encryptionScheme(options.schemeId);
  if (!scheme) throw new EncryptionError('unknown_scheme', `Unknown encryption scheme ${options.schemeId}`);
  const kx = keyExchange(scheme.kx)!;
  const salt = randomBytes(16);
  const headers: Record<string, string> = {
    'x-vs-encryption': scheme.id,
    'x-vs-encryption-salt': base64url(salt),
  };
  const master = await clientMasterSecret(kx, options, headers);
  const requestCipher = await directionalCipher(master, salt, scheme, 'request');
  const responseCipher = await directionalCipher(master, salt, scheme, 'response');
  return {
    scheme,
    encrypted: true,
    headers,
    sealBody: (plaintext, aadBase) => sealFrame(requestCipher, plaintext, aadBase, 0),
    openBody: (ciphertext, aadBase) => openFramed(responseCipher, ciphertext, aadBase),
    decoder: (aadBase) => frameDecoder(responseCipher, aadBase),
  };
}

// ---------------------------------------------------------------------------
// Server side: open a request and build the matching response cipher.

export interface ServerCipher {
  scheme: EncryptionScheme;
  encrypted: boolean;
  openRequestBody(body: Uint8Array, aadBase: string): Promise<Uint8Array>;
  sealResponseBody(plaintext: Uint8Array, aadBase: string): Promise<Uint8Array>;
  /** One frame per call; the index advances, so streamed replies stay ordered. */
  responseEncoder(aadBase: string): (plaintext: Uint8Array) => Promise<Uint8Array>;
}

/** A node's private key: a WebCrypto key for ECDH, raw bytes for ML-KEM. */
export type NodePrivateKey = EncryptionKey | Uint8Array;

export interface ServerCipherOptions {
  schemeId: string;
  getHeader(name: string): string | undefined;
  privateKey(component: string): Promise<NodePrivateKey | undefined>;
  preSharedKeys?: Record<string, string>;
}

async function serverMasterSecret(kx: KeyExchangeDef, options: ServerCipherOptions): Promise<Uint8Array> {
  if (kx.family === 'psk') {
    const keyId = options.getHeader('x-vs-encryption-key');
    const secret = keyId ? options.preSharedKeys?.[keyId] : undefined;
    if (!keyId || secret === undefined) throw new EncryptionError('missing_key', 'No pre-shared key with that id');
    return encoder.encode(secret);
  }
  const kemPrivate = await options.privateKey(kx.kem!);
  if (!(kemPrivate instanceof Uint8Array)) throw new EncryptionError('missing_key', `This node has no ${kx.kem} private key`);
  const wrappedHeader = options.getHeader('x-vs-encryption-key');
  if (!wrappedHeader) throw new EncryptionError('bad_envelope', 'The encrypted request has no KEM ciphertext');
  let kemSecret: Uint8Array;
  try {
    kemSecret = mlKem(kx.kem!).decapsulate(fromBase64url(wrappedHeader), kemPrivate);
  } catch {
    throw new EncryptionError('decrypt_failed', 'The ML-KEM ciphertext could not be decapsulated');
  }
  if (kx.family === 'kem') return kemSecret;
  const component = kx.ecdh!;
  const ecdhPrivate = await options.privateKey(component);
  if (!ecdhPrivate || ecdhPrivate instanceof Uint8Array) {
    throw new EncryptionError('missing_key', `This node has no ${component} private key`);
  }
  const epk = options.getHeader('x-vs-encryption-epk');
  if (!epk) throw new EncryptionError('bad_envelope', 'The encrypted request has no ephemeral public key');
  let peer: EncryptionKey;
  try {
    peer = await importSpki(component, epk);
  } catch {
    throw new EncryptionError('bad_envelope', 'The ephemeral public key is not valid');
  }
  const ecdhSecret = await deriveEcdh(component, ecdhPrivate, peer);
  return concat(kemSecret, ecdhSecret);
}

export async function createServerCipher(options: ServerCipherOptions): Promise<ServerCipher> {
  const scheme = encryptionScheme(options.schemeId);
  if (!scheme) throw new EncryptionError('unknown_scheme', `Unknown encryption scheme ${options.schemeId}`);
  const kx = keyExchange(scheme.kx)!;
  const saltHeader = options.getHeader('x-vs-encryption-salt');
  if (!saltHeader) throw new EncryptionError('bad_envelope', 'The encrypted request has no key-derivation salt');
  const salt = fromBase64url(saltHeader);
  const master = await serverMasterSecret(kx, options);
  const requestCipher = await directionalCipher(master, salt, scheme, 'request');
  const responseCipher = await directionalCipher(master, salt, scheme, 'response');
  return {
    scheme,
    encrypted: true,
    openRequestBody: (body, aadBase) => openFramed(requestCipher, body, aadBase),
    sealResponseBody: (plaintext, aadBase) => sealFrame(responseCipher, plaintext, aadBase, 0),
    responseEncoder: (aadBase) => frameEncryptor(responseCipher, aadBase),
  };
}

/** The request/response associated-data labels both sides derive from. */
export function requestAad(method: string, path: string): string {
  return `vibeshare-request\n${method.toUpperCase()} ${path}`;
}

export function responseAad(method: string, path: string): string {
  return `vibeshare-response\n${method.toUpperCase()} ${path}`;
}