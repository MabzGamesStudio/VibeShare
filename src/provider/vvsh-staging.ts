// Ephemeral staging for .vvsh objects that a client uploaded or a provider conversion
// produced, but whose manifest has not been committed yet. Bytes live under the OS temp
// directory (never the content storage backends, never the content index), keyed by the
// authenticated account, until `PUT /v1/vvsh/manifest` promotes them. Uncommitted bytes
// expire after a TTL; a commit failure or a crash cannot turn them into content.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomId } from '../shared/crypto.js';
import { chunkIdOf } from '../shared/content.js';

/** Uncommitted VVSH objects are discarded after this long without a manifest commit. */
export const VVSH_STAGING_TTL_MS = 24 * 3600_000;

/** Where a node's staging area lives: a per-node directory under the OS temp dir. */
export function vvshStagingRoot(key: string): string {
  const tag = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(tmpdir(), 'vibeshare-vvsh-staging', tag);
}

export interface VvshStagingOptions {
  /** Node-scoped key (its data dir, or its identity for an in-memory node). */
  key?: string;
  /** Explicit staging root (tests); otherwise derived from `key` with `vvshStagingRoot`. */
  rootDir?: string;
  ttlMs?: number;
  now?: () => number;
}

/** A file staging area for one account's uncommitted VVSH objects. */
export class VvshStaging {
  readonly rootDir: string;
  readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: VvshStagingOptions = {}) {
    this.rootDir = options.rootDir ?? vvshStagingRoot(options.key ?? 'default');
    this.ttlMs = options.ttlMs ?? VVSH_STAGING_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private accountDir(account: string): string {
    return join(this.rootDir, createHash('sha256').update(account).digest('hex').slice(0, 32));
  }

  private objectPath(account: string, hash: string): string {
    // Chunk ids are base32; reject anything that could escape the account directory.
    if (!/^[A-Za-z0-9_-]+$/.test(hash)) throw new Error('Invalid VVSH object hash');
    return join(this.accountDir(account), hash);
  }

  /** Stages one verified object for an account. Re-uploading the same hash is idempotent. */
  async put(account: string, hash: string, data: Buffer): Promise<string> {
    if (chunkIdOf(data) !== hash) throw new Error('VVSH object bytes do not match the hash');
    const target = this.objectPath(account, hash);
    await mkdir(this.accountDir(account), { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.${randomId('tmp-', 6)}.tmp`;
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return target;
  }

  /** Reads a staged object, or null when absent/corrupt. Never reads the content store. */
  async read(account: string, hash: string): Promise<Buffer | null> {
    try {
      const bytes = await readFile(this.objectPath(account, hash));
      return chunkIdOf(bytes) === hash ? bytes : null;
    } catch {
      return null;
    }
  }

  async has(account: string, hash: string): Promise<boolean> {
    try {
      const info = await stat(this.objectPath(account, hash));
      return info.isFile();
    } catch {
      return false;
    }
  }

  async remove(account: string, hash: string): Promise<void> {
    await rm(this.objectPath(account, hash), { force: true }).catch(() => undefined);
    // Best effort: leave the account directory only when it is empty.
    await rmdir(this.accountDir(account)).catch(() => undefined);
  }

  /** Deletes staged files older than the TTL (and empty account directories). */
  async cleanup(): Promise<number> {
    let accounts: string[];
    try {
      accounts = (await readdir(this.rootDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      return 0;
    }
    const cutoff = this.now() - this.ttlMs;
    let removed = 0;
    for (const account of accounts) {
      const dir = join(this.rootDir, account);
      let files: string[];
      try {
        files = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
      } catch {
        continue;
      }
      for (const file of files) {
        const path = join(dir, file);
        try {
          const info = await stat(path);
          if (info.mtimeMs > cutoff) continue;
          await rm(path, { force: true });
          removed++;
        } catch {
          // A concurrent commit may have moved/removed it; nothing else to do.
        }
      }
      await rmdir(dir).catch(() => undefined);
    }
    await rmdir(this.rootDir).catch(() => undefined);
    return removed;
  }
}
