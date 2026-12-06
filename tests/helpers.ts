import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity } from '../src/shared/crypto.js';
import { log } from '../src/shared/node/log.js';
import { NodeClient, type AuthMode } from '../src/shared/nodeclient.js';
import { RemoteError } from '../src/shared/remote.js';
import { ProviderNode, type ProviderConfig } from '../src/provider/node.js';
import type { DeepPartial } from '../src/node/node.js';

log.setLevel((process.env.VIBESHARE_LOG as 'debug') ?? 'error');

export const ADMIN = 'test-admin-token';

export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'vibeshare-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function startProvider(
  overrides: DeepPartial<ProviderConfig> = {},
  dataDir: string | null = null,
  options: { guiDir?: string | null } = {}
) {
  const node = new ProviderNode({
    dataDir,
    adminToken: ADMIN,
    guiDir: options.guiDir,
    overrides: { host: '127.0.0.1', port: 0, ...overrides } as DeepPartial<ProviderConfig>,
  });
  await node.start();
  return node;
}

export function clientFor(url: string, auth: AuthMode = 'pseudonym', identity = generateIdentity()) {
  return new NodeClient({ url, auth, identity });
}

const publicClients = new Map<string, NodeClient>();

/**
 * A fetch-shaped helper for public node endpoints: requests are encrypted with
 * the node's negotiated scheme but carry no account (auth: false). Tests that
 * used to fetch /v1/* directly go through this now that nodes never serve
 * plaintext.
 */
export async function nodeFetch(base: string, path: string, init: RequestInit = {}): Promise<Response> {
  let client = publicClients.get(base);
  if (!client) {
    client = new NodeClient({ url: base, auth: 'anonymous', identity: generateIdentity() });
    publicClients.set(base, client);
  }
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value;
  });
  let raw: Buffer | undefined;
  if (init.body !== undefined && init.body !== null) {
    raw = typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(init.body as Uint8Array);
  }
  try {
    return await client.fetch(path, { method: init.method ?? (raw ? 'POST' : 'GET'), headers, raw, auth: false });
  } catch (error) {
    // Match fetch(): a non-2xx answer is a response, not a thrown error.
    if (error instanceof RemoteError) {
      const body = error.body === undefined ? null : JSON.stringify(error.body);
      return new Response(body, {
        status: error.status || 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    throw error;
  }
}

export async function admin<T>(url: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body ? 'POST' : 'GET');
  const headers = { 'x-admin-token': ADMIN, 'content-type': 'application/json' };
  const body = init.body ? JSON.stringify(init.body) : undefined;
  // Admin routes stay plaintext (the console is local); tests that use this
  // helper for public node endpoints must still encrypt.
  const response = path.startsWith('/v1/admin')
    ? await fetch(url + path, { method, headers, body })
    : await nodeFetch(url, path, { method, headers, body });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export function randomBytesOf(size: number, seed = 1): Buffer {
  const out = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x >> 16;
  }
  return out;
}

import { AlgorithmNode, type AlgorithmConfig } from '../src/algorithm/node.js';

export async function startAlgorithm(overrides: DeepPartial<AlgorithmConfig> = {}, dataDir: string | null = null) {
  const node = new AlgorithmNode({
    dataDir,
    adminToken: ADMIN,
    // The crawler stays off unless a test turns it on: tests never reach the real internet.
    overrides: { host: '127.0.0.1', port: 0, ...overrides, crawler: { enabled: false, ...overrides.crawler } } as DeepPartial<AlgorithmConfig>,
  });
  await node.start();
  return node;
}

import { ClientNode } from '../src/client/daemon.js';

export async function startClient(dataDir: string) {
  const client = new ClientNode({ dataDir, port: 0, serviceIntervalMs: 3600_000 });
  await client.start();
  const api = async <T>(path: string, init: { method?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}) => {
    const response = await fetch(client.url() + path, {
      method: init.method ?? (init.body || init.raw ? 'POST' : 'GET'),
      headers: { 'x-vs-token': client.token, 'content-type': init.raw ? 'application/octet-stream' : 'application/json', ...init.headers },
      body: init.raw ?? (init.body ? JSON.stringify(init.body) : undefined),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${response.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  };
  return { client, api };
}

export async function waitFor<T>(check: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 10000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
