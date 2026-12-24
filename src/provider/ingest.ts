// Fetching arbitrary http(s) URLs into a provider: URL/source validation, a bounded
// read of the response, and the metadata probe that decides whether a video gets the
// automatic .vvsh treatment. Kept apart from the node so it can be tested without a
// running node, and so nothing here reaches for a network or an encoder by itself.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ALL_FORMATS, BufferSource, Input } from 'mediabunny';
import { mimeFromName } from '../shared/content.js';
import { badRequest, HttpError } from '../shared/node/http.js';
import { parseSource } from '../shared/sources.js';

/** One validated fetch target: the canonical URL and the source id that carries it. */
export interface FetchTarget {
  url: URL;
  /** The canonical URL as it is requested. */
  text: string;
  /** `url:<percent-encoded canonical URL>` — part of the content id and manifest sources. */
  source: string;
}

/**
 * Turns a user-supplied URL into a fetch target. Only http(s) is accepted, the URL is
 * canonicalised the way sources are (`new URL(...).toString()`), and the whole thing
 * must fit in a source id. The generic `url:` scheme is used even for hosts that have a
 * dedicated scheme (YouTube etc.) because the requested URL itself has to be part of
 * the content id. `~` is escaped so the composite id separator stays unambiguous.
 */
export function fetchTarget(value: unknown): FetchTarget {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('url is required');
  if (value.length > 4096) throw badRequest('url is too long');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw badRequest('url must be a valid http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badRequest('url must be a valid http(s) URL');
  const text = url.toString();
  const source = `url:${encodeURIComponent(text).replace(/~/g, '%7E')}`;
  if (!parseSource(source)) throw badRequest('url is too long to be part of a content id');
  return { url, text, source };
}

/**
 * Same private-address rules as the crawler's fetcher: loopback, RFC1918, CGNAT,
 * link-local, multicast and IPv6 private/ULA ranges are refused, as are local-only
 * hostnames. Kept here as a pure helper because the crawler's guard is tied to its
 * PoliteFetcher; both classify addresses identically.
 */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(lower);
}

/** Refuses local/private targets before any request is made. */
export async function assertFetchable(url: URL, allowPrivateAddresses: boolean): Promise<void> {
  if (allowPrivateAddresses) return;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new HttpError(403, 'forbidden', 'Refusing to fetch a private or local address', { host });
    return;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new HttpError(403, 'forbidden', 'Refusing to fetch a local address', { host });
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    return; // unresolvable: the fetch below reports the failure
  }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new HttpError(403, 'forbidden', 'Refusing to fetch a host that resolves to a private address', { host });
  }
}

export interface SafeFetchOptions {
  /** Operator override for tests/intranets; off by default so this is never an open proxy. */
  allowPrivateAddresses: boolean;
  timeoutMs: number;
  maxRedirects: number;
}

export interface SafeFetchResult {
  response: Response;
  /** The URL that actually answered after redirects. */
  url: URL;
  /** How many redirects were followed. */
  redirects: number;
}

/**
 * One bounded GET: every hop (including redirects) is re-validated against the
 * private-address rules, redirects are capped and the whole chain shares one timeout.
 * Credentials are not forwarded across origins and no non-http(s) hop is allowed.
 */
export async function safeFetch(target: FetchTarget, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const signal = AbortSignal.timeout(Math.max(1, options.timeoutMs));
  let current = new URL(target.text);
  let redirects = 0;
  for (;;) {
    await assertFetchable(current, options.allowPrivateAddresses);
    let response: Response;
    try {
      response = await fetch(current, { redirect: 'manual', signal });
    } catch (error) {
      const name = (error as Error)?.name ?? '';
      if (name === 'TimeoutError' || name === 'AbortError') throw new HttpError(504, 'timeout', 'The URL did not answer in time');
      throw new HttpError(502, 'bad_gateway', `Could not fetch the URL: ${(error as Error).message}`);
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: current, redirects };
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (!location) return { response, url: current, redirects };
    if (redirects >= options.maxRedirects) throw new HttpError(502, 'too_many_redirects', `The URL redirected more than ${options.maxRedirects} times`);
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new HttpError(502, 'bad_gateway', 'The URL redirected to an invalid address');
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new HttpError(502, 'bad_gateway', 'The URL redirected to a non-http(s) address');
    redirects++;
    current = next;
  }
}

/** Reads a response body, refusing to buffer more than `limit` bytes. */
export async function readResponseBytes(
  response: Response,
  limit: number,
  onProgress?: (received: number, total: number | undefined) => void
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? NaN);
  const total = Number.isFinite(declared) && declared > 0 ? declared : undefined;
  if (Number.isFinite(declared) && declared > limit) {
    await cancelBody(response);
    throw new HttpError(413, 'too_large', `This node fetches at most ${Math.floor(limit / (1024 * 1024))} MiB at a time`);
  }
  if (!response.body) {
    onProgress?.(0, total);
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > limit) throw new HttpError(413, 'too_large', `This node fetches at most ${Math.floor(limit / (1024 * 1024))} MiB at a time`);
    onProgress?.(data.length, total);
    return data;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  onProgress?.(0, total);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      size += value.length;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'too_large', `This node fetches at most ${Math.floor(limit / (1024 * 1024))} MiB at a time`);
      }
      chunks.push(Buffer.from(value));
      onProgress?.(size, total);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** The MIME to store: a clean response Content-Type when sane, else the name's MIME. */
export function fetchMime(contentType: string | null, name: string): string {
  const declared = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (/^[\w.+-]+\/[\w.+-]+$/.test(declared)) return declared;
  return mimeFromName(name);
}

/** A display/upload name for the fetched bytes: explicit, else the URL's last path part. */
export function fetchName(input: unknown, url: URL): string {
  let name = typeof input === 'string' ? input.trim() : '';
  if (!name) {
    const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
    try {
      name = decodeURIComponent(last);
    } catch {
      name = last;
    }
  }
  name = name.split(/[\\/]/).filter(Boolean).pop() ?? 'content';
  if (!name || name === '.' || name === '..') name = 'content';
  return name.slice(0, 255);
}

/** True when the response says (by Content-Type or file name) that these bytes are video. */
export function looksLikeVideo(mime: string, name: string): boolean {
  return mime.startsWith('video/') || mimeFromName(name).startsWith('video/');
}

/** The parsed facts the automatic .vvsh build needs beyond the raw bytes. */
export interface VideoProbe {
  totalSeconds: number;
  width: number;
  height: number;
  rotation: number;
  codec?: string;
}

/**
 * Reads a video's container metadata without decoding it (Mediabunny's demuxer is
 * pure JS). Returns null for anything that is not a readable video; callers keep the
 * raw bytes and skip the conversion instead of failing the whole fetch.
 */
export async function probeVideo(data: Uint8Array): Promise<VideoProbe | null> {
  let input: Input | undefined;
  try {
    input = new Input({ source: new BufferSource(data), formats: ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    if (!video || !(await input.canRead())) return null;
    let seconds = 0;
    try {
      seconds = Number(await input.computeDuration());
    } catch {
      seconds = 0;
    }
    if (!(seconds > 0)) {
      try {
        seconds = Number(await video.computeDuration());
      } catch {
        seconds = 0;
      }
    }
    if (!(seconds > 0) || !Number.isFinite(seconds)) return null;
    const width = Number(await video.getDisplayWidth());
    const height = Number(await video.getDisplayHeight());
    const rotation = Number(await video.getRotation());
    let codec: string | undefined;
    try {
      codec = (await video.getCodec()) ?? undefined;
    } catch {
      codec = undefined;
    }
    return {
      totalSeconds: seconds,
      width: Number.isFinite(width) ? width : 0,
      height: Number.isFinite(height) ? height : 0,
      rotation: Number.isFinite(rotation) ? rotation : 0,
      codec,
    };
  } catch {
    return null;
  } finally {
    input?.dispose();
  }
}

/** The name of the generated .vvsh stream, beside the fetched original. */
export function vvshNameFor(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${stem.slice(0, 251)}.vvsh`;
}

