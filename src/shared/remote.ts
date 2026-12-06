// Calls to other nodes over HTTP(S) with fetch. Browser-safe.
import { requestAad, responseAad, type RequestCipher } from './encryption.js';

export class RemoteError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body?: unknown
  ) {
    super(message);
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  raw?: Buffer | Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** How to send it (default: fetch). Clients route requests through Tor this way. */
  transport?: Transport;
  /**
   * The encrypted channel for this request, when the peer and this node share a
   * scheme. Built per request: it carries the ephemeral key of the exchange.
   */
  cipher?: RequestCipher;
}

export interface Transport {
  fetch: typeof fetch;
  /** Multiplies timeouts (requests through Tor take longer). */
  timeoutFactor?: number;
}

/** Swaps the framed ciphertext of an encrypted reply for its plaintext stream. */
async function decryptResponse(response: Response, cipher: RequestCipher | undefined, aad: string): Promise<Response> {
  if (!cipher?.encrypted || !response.body || response.headers.get('x-vs-encrypted') !== '1') return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.set('x-vs-decrypted', '1');
  return new Response(response.body.pipeThrough(cipher.decoder(aad)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function request(url: string, options: RequestOptions = {}): Promise<Response> {
  const cipher = options.cipher;
  const headers: Record<string, string> = { ...cipher?.headers, ...options.headers };
  const path = new URL(url).pathname;
  let body: Uint8Array<ArrayBuffer> | string | undefined;
  if (options.raw) {
    // (A copy on its own ArrayBuffer, which is what fetch's types ask for everywhere.)
    body = new Uint8Array(options.raw);
    headers['content-type'] ??= 'application/octet-stream';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  const method = options.method ?? (body ? 'POST' : 'GET');
  if (cipher?.encrypted && body !== undefined) {
    const plaintext = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
    headers['x-vs-encryption-type'] = headers['content-type'] ?? 'application/octet-stream';
    headers['content-type'] = 'application/x-vibeshare-encrypted';
    headers['x-vs-encrypted'] = '1';
    body = new Uint8Array(await cipher.sealBody(plaintext, requestAad(method, path)));
  }
  let response: Response;
  try {
    const send = options.transport?.fetch ?? fetch;
    response = await send(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout((options.timeoutMs ?? 15000) * (options.transport?.timeoutFactor ?? 1)),
    });
  } catch (error) {
    const name = (error as Error).name;
    const cause = name === 'TimeoutError' ? ' timed out' : name === 'TorError' ? `: ${(error as Error).message}` : ` ${(error as Error).message}`;
    throw new RemoteError(0, 'unreachable', `${new URL(url).host}${cause}`);
  }
  response = await decryptResponse(response, cipher, responseAad(method, path));
  // 304 is a valid answer to a conditional request, not a failure.
  if (response.status === 304) return response;
  if (!response.ok) {
    let parsed: unknown;
    let message = `${response.status} ${response.statusText}`;
    let code = `http_${response.status}`;
    try {
      parsed = await response.json();
      const error = (parsed as { error?: { code?: string; message?: string } }).error;
      if (error?.message) message = error.message;
      if (error?.code) code = error.code;
    } catch {
      // not JSON
    }
    throw new RemoteError(response.status, code, message, parsed);
  }
  return response;
}

export async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const response = await request(url, options);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}
