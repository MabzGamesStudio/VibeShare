// The node's long-term encryption key pairs, one per key-exchange component it
// allows. Kept next to identity.json (0600): the private keys never leave the
// node; the public keys are published in the signed /v1/info so clients can
// encrypt to it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  encryptionScheme,
  exportPrivateJwk,
  exportSpki,
  generateKxKeyPair,
  importPrivateJwk,
  isMlKemId,
  keyExchange,
  keyExchangeComponents,
  mlKem,
  type EcdhComponent,
  type NodePrivateKey,
} from '../encryption.js';
import { base64url, fromBase64url } from '../encoding.js';
import { log } from './log.js';

interface StoredKey {
  /** WebCrypto component: private JWK and SPKI public key. */
  jwk?: Record<string, unknown>;
  spki?: string;
  /** ML-KEM component: raw secret and public key bytes (base64url). */
  secret?: string;
  publicKey?: string;
}

interface StoredKeys {
  v: 2;
  keys: Record<string, StoredKey>;
}

interface LoadedKey {
  /** Public value published in node info (SPKI for ECDH, raw for ML-KEM). */
  publicText: string;
  privateKey: NodePrivateKey;
  stored: StoredKey;
}

export class NodeEncryptionKeys {
  private keys = new Map<string, LoadedKey>();
  private loaded = false;
  private dirty = false;

  constructor(private readonly file: string | null) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file || !existsSync(this.file)) return;
    try {
      const stored = JSON.parse(readFileSync(this.file, 'utf8')) as StoredKeys;
      if (stored?.v !== 2 || !stored.keys) return;
      for (const [id, entry] of Object.entries(stored.keys)) {
        if (!entry) continue;
        if (entry.secret && entry.publicKey) {
          this.pending.set(id, entry);
        } else if (entry.jwk && entry.spki) {
          this.pending.set(id, entry);
        }
      }
    } catch {
      // A corrupt key file is replaced by freshly generated keys.
    }
  }

  private pending = new Map<string, StoredKey>();

  /** Generates keys for every component of every allowed scheme that has none yet. */
  async ensure(allowed: string[]): Promise<void> {
    this.load();
    for (const [id, entry] of this.pending) {
      try {
        if (entry.secret && entry.publicKey) {
          this.keys.set(id, {
            publicText: entry.publicKey,
            privateKey: fromBase64url(entry.secret),
            stored: entry,
          });
        } else if (entry.jwk && entry.spki) {
          this.keys.set(id, {
            publicText: entry.spki,
            privateKey: await importPrivateJwk(id as EcdhComponent, entry.jwk),
            stored: entry,
          });
        }
      } catch {
        // An unreadable key is regenerated below.
      }
    }
    this.pending.clear();
    const needed = new Set<string>();
    for (const id of allowed) {
      const scheme = encryptionScheme(id);
      if (!scheme) continue;
      for (const component of keyExchangeComponents(keyExchange(scheme.kx)!)) needed.add(component);
    }
    for (const component of needed) {
      if (this.keys.has(component)) continue;
      try {
        if (isMlKemId(component)) {
          const pair = mlKem(component).keygen();
          const publicKey = base64url(pair.publicKey);
          const stored: StoredKey = { publicKey, secret: base64url(pair.secretKey) };
          this.keys.set(component, { publicText: publicKey, privateKey: pair.secretKey, stored });
        } else {
          const pair = await generateKxKeyPair(component as EcdhComponent);
          const [spki, jwk] = await Promise.all([exportSpki(pair.publicKey), exportPrivateJwk(pair.privateKey)]);
          const stored: StoredKey = { spki, jwk };
          this.keys.set(component, { publicText: spki, privateKey: pair.privateKey, stored });
        }
        this.dirty = true;
      } catch (error) {
        log.warn(`Could not generate a ${component} encryption key: ${(error as Error).message}`);
      }
    }
    this.flush();
  }

  /** The public keys to publish, by component id (only those `allowed` uses). */
  publicKeys(allowed?: string[]): Record<string, string> {
    const wanted = new Set<string>();
    if (allowed) {
      for (const id of allowed) {
        const scheme = encryptionScheme(id);
        if (!scheme) continue;
        for (const component of keyExchangeComponents(keyExchange(scheme.kx)!)) wanted.add(component);
      }
    }
    const out: Record<string, string> = {};
    for (const [id, entry] of this.keys) {
      if (allowed && !wanted.has(id)) continue;
      out[id] = entry.publicText;
    }
    return out;
  }

  privateKey(component: string): NodePrivateKey | undefined {
    return this.keys.get(component)?.privateKey;
  }

  has(component: string): boolean {
    return this.keys.has(component);
  }

  /** The allowed schemes this node can actually use right now. */
  availableSchemes(allowed: string[], preSharedKeyIds: string[]): string[] {
    return allowed.filter((id) => {
      const scheme = encryptionScheme(id);
      if (!scheme) return false;
      if (scheme.requiresPsk) return preSharedKeyIds.length > 0;
      return keyExchangeComponents(keyExchange(scheme.kx)!).every((component) => this.keys.has(component));
    });
  }

  flush(): void {
    if (!this.dirty || !this.file) return;
    const keys: Record<string, StoredKey> = {};
    for (const [id, entry] of this.keys) keys[id] = entry.stored;
    writeFileSync(this.file, JSON.stringify({ v: 2, keys } satisfies StoredKeys, null, 2), { mode: 0o600 });
    this.dirty = false;
  }
}
