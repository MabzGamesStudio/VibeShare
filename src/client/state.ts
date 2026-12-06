import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateIdentity, identityFromSeed, type Identity, type IdentityAlgorithm } from '../shared/crypto.js';
import { normalizeSettings } from '../shared/clientdefaults.js';
import { emptyClientData, formatSeed, parseSeed, type ClientData, type ClientStoreLike } from './model.js';
import type { StoredReceipt } from './receipts.js';
import type { StoredAccount } from '../shared/nodeclient.js';
import { JsonFile } from '../shared/node/store.js';

export type { ClientData } from './model.js';
export { defaultSettings } from '../shared/clientdefaults.js';
export { formatSeed, parseSeed } from './model.js';

/** Everything the client keeps on disk: identity, nodes, settings, accounts, library. */
export class ClientStore implements ClientStoreLike {
  readonly data: JsonFile<ClientData>;
  readonly accounts: JsonFile<{ accounts: Record<string, StoredAccount> }>;
  /** Payment receipts, signed by the nodes that issued them. */
  readonly receipts: JsonFile<{ receipts: StoredReceipt[] }>;
  identity: Identity;

  constructor(
    private readonly dir: string | null,
    private readonly identityAlgorithm?: IdentityAlgorithm
  ) {
    this.identity = this.loadIdentity();
    this.data = new JsonFile<ClientData>(this.path('client.json'), emptyClientData);
    this.data.data.settings = normalizeSettings(this.data.data.settings);
    // Persist defaults (including the generated pre-shared key) on first run.
    this.data.changed();
    this.accounts = new JsonFile(this.path('accounts.json'), () => ({ accounts: {} }));
    this.receipts = new JsonFile<{ receipts: StoredReceipt[] }>(this.path('receipts.json'), () => ({ receipts: [] }));
  }

  path(name: string): string | null {
    return this.dir ? join(this.dir, name) : null;
  }

  private loadIdentity(): Identity {
    const file = this.path('identity.json');
    if (file && existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8')) as { seed?: string; id?: string; algorithm?: IdentityAlgorithm };
        if (saved.seed) {
          const algorithm = this.identityAlgorithm ?? saved.algorithm ?? (saved.id?.startsWith('vk1') ? 'ed25519' : 'ml-dsa-87');
          const identity = identityFromSeed(parseSeed(saved.seed), algorithm);
          if (identity.id !== saved.id || identity.algorithm !== saved.algorithm) this.saveIdentity(identity);
          return identity;
        }
      } catch {
        // fall through to a fresh identity
      }
    }
    const identity = generateIdentity(this.identityAlgorithm);
    this.saveIdentity(identity);
    return identity;
  }

  private saveIdentity(identity: Identity): void {
    const file = this.path('identity.json');
    if (file) {
      writeFileSync(file, JSON.stringify({ seed: formatSeed(identity.seed, identity.algorithm), id: identity.id, algorithm: identity.algorithm }, null, 2), {
        mode: 0o600,
      });
    }
  }

  replaceIdentity(seed: Uint8Array, algorithm?: IdentityAlgorithm): Identity {
    this.identity = identityFromSeed(seed, algorithm ?? this.identity.algorithm);
    this.saveIdentity(this.identity);
    // Anonymous tokens stay valid; key-based sessions are re-opened with the new key.
    return this.identity;
  }

  /** While a hidden profile is active, its identity is not kept in the clear at rest. */
  hideIdentity(): void {
    const file = this.path('identity.json');
    if (file) writeFileSync(file, JSON.stringify({ sealed: true }), { mode: 0o600 });
  }

  changed(): void {
    this.data.changed();
  }

  flush(): void {
    this.data.flush();
    this.accounts.flush();
    this.receipts.flush();
  }
}
