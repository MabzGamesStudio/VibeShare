// Node preview thumbnails are served under /v1/thumbnails/<key> on the node that
// keeps them, and that endpoint is encrypted just like the rest of /v1. A browser
// cannot put the raw URL in an <img> (the node refuses plaintext and answers 403
// encryption_required), so this module fetches and decrypts the bytes through the
// ordinary NodeClient protocol and hands the caller a Blob to show through an
// object URL. It is deliberately free of React and DOM types, so the protocol and
// URL classification can be tested outside a browser; gui/src/media.ts wraps it in
// hooks and startNodeThumbnailLoad owns the object URL's lifetime for them.
import { defaultEncryptionConfig, type EncryptionPolicy } from '../../src/shared/encryption.js';
import { NodeClient } from '../../src/shared/nodeclient.js';
import type { Identity } from '../../src/shared/crypto.js';
import type { Transport } from '../../src/shared/remote.js';

export interface ThumbnailTarget {
  /** The full URL this thumbnail was referenced by (query and all). */
  href: string;
  /** Root of the VibeShare node that serves it, without a trailing slash. */
  root: string;
  /** Absolute path to fetch from that node, starting at /v1/thumbnails/. */
  path: string;
  /** The opaque thumbnail key as it appears in the URL. */
  key: string;
  /** True for a root-relative /v1/thumbnails/<key> reference. */
  relative: boolean;
}

/** A dummy identity: the thumbnail route needs no account, so auth is never opened. */
const ANONYMOUS_IDENTITY: Identity = {
  id: '',
  algorithm: 'ed25519',
  publicKey: new Uint8Array(),
  privateKey: new Uint8Array(),
  seed: new Uint8Array(),
};

const clients = new Map<string, NodeClient>();
const blobs = new Map<string, Promise<Blob>>();

/** Forgets cached node info, clients and decrypted thumbnails (mostly for tests). */
export function resetThumbnailCache(): void {
  clients.clear();
  blobs.clear();
}

function browserHref(): string | undefined {
  const location = (globalThis as { location?: { href?: string } }).location;
  return typeof location?.href === 'string' ? location.href : undefined;
}

/**
 * Recognises a VibeShare node thumbnail URL. Returns undefined for anything else:
 * external thumbnails, data/blob URLs, daemon /api/thumb/... links and plain image
 * URLs are left exactly as they are. A query string is accepted on the reference
 * but is not part of the fetch path (the request cipher authenticates the path
 * alone, and the thumbnail route takes no query).
 */
export function parseNodeThumbnailUrl(src: string | undefined | null, baseUrl?: string): ThumbnailTarget | undefined {
  if (typeof src !== 'string' || !src) return undefined;
  if (src.startsWith('data:') || src.startsWith('blob:')) return undefined;
  // Root-relative references come from the admin console's own node. Resolve them
  // against an explicit base in tests, or the page itself in the browser.
  const base = baseUrl ?? browserHref();
  if (src.startsWith('/') && !src.startsWith('//') && !base) return undefined;
  let url: URL;
  try {
    url = new URL(src, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const match = /^(.*)\/v1\/thumbnails\/([^/]+)$/.exec(url.pathname);
  if (!match) return undefined;
  const prefix = match[1];
  const key = match[2];
  if (!key) return undefined;
  return {
    href: url.href,
    root: `${url.origin}${prefix}`,
    path: `/v1/thumbnails/${key}`,
    key,
    relative: src.startsWith('/') && !src.startsWith('//'),
  };
}

export interface ThumbnailLoadOptions {
  /**
   * Encryption policy to negotiate with. Defaults to the client's built-in one;
   * the static web client has no settings store of its own for this.
   */
  policy?: EncryptionPolicy;
  /** How to send requests; tests use this to observe or redirect them. */
  transport?: () => Transport | undefined;
  timeoutMs?: number;
}

function clientFor(root: string, options: ThumbnailLoadOptions): NodeClient {
  let client = clients.get(root);
  if (!client) {
    client = new NodeClient({
      url: root,
      auth: 'anonymous',
      identity: ANONYMOUS_IDENTITY,
      timeoutMs: options.timeoutMs ?? 15_000,
      transport: options.transport,
      encryption: () => options.policy ?? defaultEncryptionConfig(),
    });
    clients.set(root, client);
  }
  return client;
}


/** The state a hook renders for one thumbnail source. */
export interface ThumbnailLoadedState {
  src: string | undefined;
  resolved: string | undefined;
  failed: boolean;
}

/** Object URL operations, injectable so the lifetime rules can be tested. */
export interface ThumbnailObjectUrls {
  create(blob: Blob): string;
  revoke(url: string): void;
}

export interface ThumbnailLoadDependencies {
  /** Replaces the load step in tests that need to control its timing. */
  load?: (target: ThumbnailTarget, options: ThumbnailLoadOptions) => Promise<Blob | undefined>;
  /** Replaces the browser object URL API in tests. */
  objectUrls?: ThumbnailObjectUrls;
}

const browserObjectUrls: ThumbnailObjectUrls = {
  create: (blob) => URL.createObjectURL(blob),
  revoke: (url) => URL.revokeObjectURL(url),
};

/**
 * Runs one thumbnail load and owns the object URL it produces. The returned
 * canceller is the effect cleanup: a late answer is dropped without creating a URL,
 * and an already-created URL is revoked exactly once. This is also where browser
 * callers get the blob URL that must never be the raw node thumbnail URL.
 */
export function startNodeThumbnailLoad(
  src: string,
  target: ThumbnailTarget,
  options: ThumbnailLoadOptions = {},
  setState: (state: ThumbnailLoadedState) => void,
  dependencies: ThumbnailLoadDependencies = {}
): () => void {
  const load = dependencies.load ?? loadNodeThumbnail;
  const objectUrls = dependencies.objectUrls ?? browserObjectUrls;
  let cancelled = false;
  let objectUrl: string | undefined;
  load(target, options)
    .then((blob) => {
      if (cancelled) return;
      if (!blob) {
        // A signed VibeShare node that does not support encryption yet: its
        // thumbnail route is plaintext, so the original URL is the picture.
        setState({ src, resolved: src, failed: false });
        return;
      }
      objectUrl = objectUrls.create(blob);
      setState({ src, resolved: objectUrl, failed: false });
    })
    .catch(() => {
      if (!cancelled) setState({ src, resolved: undefined, failed: true });
    });
  return () => {
    cancelled = true;
    if (objectUrl) {
      const url = objectUrl;
      objectUrl = undefined;
      objectUrls.revoke(url);
    }
  };
}

/**
 * Fetches a recognisable node thumbnail and decrypts it. Resolves to undefined
 * when the node is an old, plaintext-only VibeShare node (its signed info says it
 * has no encryption, so the caller may show the raw URL). Any other failure —
 * an unreachable node, a bad signature, a node that requires encryption with no
 * shared scheme, or an encryption_required answer — is thrown; the raw URL is
 * never used in those cases because it would be refused or would leak a request
 * the node explicitly will not serve in plaintext.
 */
export async function loadNodeThumbnail(target: ThumbnailTarget, options: ThumbnailLoadOptions = {}): Promise<Blob | undefined> {
  const client = clientFor(target.root, options);
  if (!client.info) {
    try {
      await client.fetchInfo();
    } catch (error) {
      // fetchInfo only assigns info after checking the signature. A signed node
      // that predates encryption is a legitimate plaintext fallback; bad signatures
      // and protocol mismatches are not.
      const described = client.info as { encryption?: unknown } | null;
      if (!described || described.encryption) throw error;
      return undefined;
    }
  }
  if (!client.info) throw new Error('The node did not describe itself');
  if (!client.info.encryption) return undefined;

  const cacheKey = `${target.root}${target.path}`;
  let pending = blobs.get(cacheKey);
  if (!pending) {
    pending = client
      .fetch(target.path, { auth: false, timeoutMs: options.timeoutMs })
      .then((response) => response.blob())
      .then((blob) => {
        if (!blob.size) throw new Error('The node returned an empty thumbnail');
        return blob;
      });
    blobs.set(cacheKey, pending);
    pending.catch(() => {
      // A failed load may be transient: let the next attempt ask the node again.
      if (blobs.get(cacheKey) === pending) blobs.delete(cacheKey);
    });
  }
  return pending;
}

/** Loads a thumbnail URL if it is a node thumbnail; undefined for every other URL. */
export async function fetchNodeThumbnail(src: string, options: ThumbnailLoadOptions = {}): Promise<Blob | undefined> {
  const target = parseNodeThumbnailUrl(src);
  if (!target) return undefined;
  return loadNodeThumbnail(target, options);
}
