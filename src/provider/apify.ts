// Apify video-downloader hook for provider URL ingest. Operators can route page URLs
// (social/video sites) through an Apify actor that resolves them to a direct media URL;
// this node then downloads the result with the normal safe-fetch/ingest path. The
// original URL remains the source of the content id; the result URL is never itself
// sent through Apify again.

/** Provider configuration for the optional Apify video-downloader hook. */
export interface ApifyConfig {
  enabled: boolean;
  /**
   * When true, always use the recommended actor/input/result field below, even if the
   * custom fields hold something else. When false, use the custom fields.
   */
  autoConfigure: boolean;
  apiToken: string;
  actorId: string;
  /** JSON input template; `{{url}}` and `{{name}}` are substituted JSON-escaped. */
  input: string;
  /** Dotted path to the media URL in a dataset item. */
  resultField: string;
  maxWaitSeconds: number;
  apiBaseUrl: string;
  pollMs: number;
}

/** The recommended, auto-configured video-downloader actor and input. */
export const APIFY_DEFAULTS: ApifyConfig = {
  enabled: false,
  autoConfigure: true,
  apiToken: '',
  actorId: 'hgservices/video-downloader-converter',
  input: '{"startUrls":[{"url":"{{url}}"}],"format":"mp4","videoQuality":"best"}',
  resultField: 'videoFileUrl',
  maxWaitSeconds: 600,
  apiBaseUrl: 'https://api.apify.com/v2',
  pollMs: 3000,
};

export class ApifyError extends Error {
  /** True when the failure was our own request/max-wait deadline, not an actor error. */
  readonly timedOut: boolean;
  constructor(message: string, timedOut = false) {
    super(message);
    this.name = 'ApifyError';
    this.timedOut = timedOut;
  }
}

/** Settings actually used for a run (autoConfigure overrides the custom fields). */
export interface ApifySettings {
  actorId: string;
  input: string;
  resultField: string;
  apiToken: string;
  apiBaseUrl: string;
  maxWaitSeconds: number;
  pollMs: number;
}

export function resolveApifySettings(config: ApifyConfig): ApifySettings {
  return {
    actorId: config.autoConfigure ? APIFY_DEFAULTS.actorId : config.actorId,
    input: config.autoConfigure ? APIFY_DEFAULTS.input : config.input,
    resultField: config.autoConfigure ? APIFY_DEFAULTS.resultField : config.resultField,
    apiToken: config.apiToken ?? APIFY_DEFAULTS.apiToken,
    apiBaseUrl: config.apiBaseUrl ?? APIFY_DEFAULTS.apiBaseUrl,
    maxWaitSeconds: Number(config.maxWaitSeconds ?? APIFY_DEFAULTS.maxWaitSeconds),
    pollMs: Number(config.pollMs ?? APIFY_DEFAULTS.pollMs),
  };
}

/** JSON-escaped string content for substitution inside an already-quoted JSON template. */
function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/**
 * Renders an operator input template by replacing `{{url}}`/`{{name}}` with
 * JSON-escaped values, then parses it. The template itself must produce a JSON object.
 */
export function renderApifyInput(template: string, values: { url: string; name?: string }): Record<string, unknown> {
  if (typeof template !== 'string' || !template.trim()) throw new ApifyError('Apify input must be a non-empty JSON string');
  const substituted = template.replace(/\{\{\s*(url|name)\s*\}\}/g, (_match, key: string) => jsonEscaped(key === 'name' ? values.name ?? '' : values.url));
  let parsed: unknown;
  try {
    parsed = JSON.parse(substituted);
  } catch (error) {
    throw new ApifyError(`Apify input is not valid JSON after placeholder substitution: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApifyError('Apify input must be a JSON object');
  return parsed as Record<string, unknown>;
}

/** Reads a simple dotted path (`data.media.url`); missing branches yield undefined. */
export function readDotted(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const key of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function resultUrlOf(item: unknown, resultField: string): string | undefined {
  const raw = readDotted(item, resultField);
  const value =
    typeof raw === 'string'
      ? raw.trim()
      : raw && typeof raw === 'object' && typeof (raw as { url?: unknown }).url === 'string'
        ? String((raw as { url: string }).url).trim()
        : '';
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/**
 * Picks the media URL from dataset items. A matching item (same `url`/`startUrl` as the
 * source) wins when present; otherwise the first item with a truthy, valid HTTP(S)
 * result at the dotted field is used. No result is an explicit error.
 */
export function findApifyResultUrl(items: unknown, resultField: string, sourceUrl?: string): string {
  const list = Array.isArray(items)
    ? items
    : items && typeof items === 'object' && Array.isArray((items as { items?: unknown }).items)
      ? ((items as { items: unknown[] }).items)
      : null;
  if (!list) throw new ApifyError('Apify dataset did not return a list of items');
  const matching = sourceUrl
    ? list.find((item) => {
        if (!item || typeof item !== 'object') return false;
        const record = item as Record<string, unknown>;
        return [record.url, record.startUrl, record.inputUrl, record.sourceUrl].some((value) => typeof value === 'string' && value.trim() === sourceUrl);
      })
    : undefined;
  const ordered = matching ? [matching, ...list.filter((item) => item !== matching)] : list;
  for (const item of ordered) {
    const url = resultUrlOf(item, resultField);
    if (url) return url;
  }
  throw new ApifyError(`Apify dataset has no downloadable HTTP(S) URL in field "${resultField}"`);
}

/** Replaces the token in anything that might end up in an error message or trace. */
function redact(text: string, token: string): string {
  return token ? text.split(token).join('[redacted]') : text;
}

function actorPath(actorId: string): string {
  return encodeURIComponent(actorId.trim().replace(/\//g, '~'));
}

interface ApifyRunData {
  id?: string;
  status?: string;
  defaultDatasetId?: string;
  statusMessage?: string;
}

function runData(raw: unknown): ApifyRunData {
  const data = raw && typeof raw === 'object' && 'data' in raw ? (raw as { data?: unknown }).data : raw;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ApifyError('Apify returned no actor-run data');
  return data as ApifyRunData;
}

const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT', 'TIMED_OUT']);

export interface ApifyResult {
  /** Direct media URL found in the dataset; fetch this with the normal safe-fetch path. */
  resultUrl: string;
  runId: string;
  datasetId: string;
}

export interface ApifyOptions {
  /** Display name for the `{{name}}` placeholder. */
  name?: string;
  /** The original URL, used to prefer the matching dataset item. */
  sourceUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A JSON request to Apify with the token only in the Authorization header. */
async function apifyJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  token: string,
  what: string,
  timeoutMs: number
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
    });
  } catch (error) {
    const name = (error as Error).name;
    const message = (error as Error).message;
    if (name === 'TimeoutError' || name === 'AbortError' || /aborted due to timeout|operation was aborted/i.test(message)) {
      throw new ApifyError(`Apify ${what} timed out`, true);
    }
    throw new ApifyError(`Apify ${what} request failed: ${redact(message, token)}`);
  }
  let text = '';
  try {
    text = await response.text();
  } catch (error) {
    throw new ApifyError(`Apify ${what} response could not be read: ${redact((error as Error).message, token)}`);
  }
  if (!response.ok) {
    const detail = redact(text.replace(/\s+/g, ' ').trim(), token).slice(0, 300);
    throw new ApifyError(`Apify ${what} failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
  }
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApifyError(`Apify ${what} returned invalid JSON`);
  }
}

/**
 * Runs the configured Apify actor for one original URL and resolves the direct media
 * URL from its default dataset. Polls the async actor run until it succeeds, fails,
 * is aborted/timed out, or `maxWaitSeconds` elapses. Throws `ApifyError` (never with
 * the token) when no usable result is produced.
 */
export async function fetchApifyMediaUrl(config: ApifyConfig, url: string, options: ApifyOptions = {}): Promise<ApifyResult> {
  const settings = resolveApifySettings(config);
  const token = settings.apiToken.trim();
  if (!token) throw new ApifyError('Apify downloader is enabled but no API token is configured');
  const base = settings.apiBaseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new ApifyError('Apify apiBaseUrl is empty');
  const actor = actorPath(settings.actorId);
  if (!actor) throw new ApifyError('Apify actorId is empty');
  const input = renderApifyInput(settings.input, { url, name: options.name });
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const maxWaitMs = Math.max(0, Number(settings.maxWaitSeconds) || 0) * 1000;
  const pollMs = Math.max(1, Number(settings.pollMs) || APIFY_DEFAULTS.pollMs);
  const deadline = now() + maxWaitMs;
  const remaining = () => deadline - now();

  const actorTimeout = () => new ApifyError(`Apify actor run did not finish within ${settings.maxWaitSeconds} seconds`, true);
  let created: unknown;
  try {
    created = await apifyJson(
      fetchImpl,
      `${base}/acts/${actor}/runs`,
      { method: 'POST', body: JSON.stringify(input) },
      token,
      'actor run',
      Math.max(1, remaining())
    );
  } catch (error) {
    if (error instanceof ApifyError && error.timedOut) throw actorTimeout();
    throw error;
  }
  let run = runData(created);
  let runId = typeof run.id === 'string' ? run.id : '';
  let datasetId = typeof run.defaultDatasetId === 'string' ? run.defaultDatasetId : '';
  let status = String(run.status ?? '').toUpperCase();
  let statusMessage = typeof run.statusMessage === 'string' ? run.statusMessage : '';

  while (!TERMINAL.has(status)) {
    if (!runId) throw new ApifyError('Apify actor run response had no run id');
    if (remaining() <= 0) throw new ApifyError(`Apify actor run did not finish within ${settings.maxWaitSeconds} seconds`);
    await sleep(Math.max(0, Math.min(pollMs, remaining())));
    if (remaining() <= 0) throw new ApifyError(`Apify actor run did not finish within ${settings.maxWaitSeconds} seconds`);
    let polled: unknown;
    try {
      polled = await apifyJson(
        fetchImpl,
        `${base}/actor-runs/${encodeURIComponent(runId)}`,
        { method: 'GET' },
        token,
        'actor run status',
        remaining()
      );
    } catch (error) {
      if (error instanceof ApifyError && error.timedOut) throw actorTimeout();
      throw error;
    }
    run = runData(polled);
    if (typeof run.id === 'string' && run.id) runId = run.id;
    if (typeof run.defaultDatasetId === 'string' && run.defaultDatasetId) datasetId = run.defaultDatasetId;
    status = String(run.status ?? status).toUpperCase();
    if (typeof run.statusMessage === 'string') statusMessage = run.statusMessage;
  }

  if (status !== 'SUCCEEDED') {
    const detail = statusMessage ? `: ${redact(statusMessage, token)}` : '';
    throw new ApifyError(`Apify actor run ${status || 'FAILED'}${detail}`);
  }
  if (!runId) throw new ApifyError('Apify actor run response had no run id');
  if (!datasetId) throw new ApifyError('Apify actor run succeeded without a default dataset id');
  const items = await apifyJson(
    fetchImpl,
    `${base}/datasets/${encodeURIComponent(datasetId)}/items?clean=true`,
    { method: 'GET' },
    token,
    'dataset items',
    Math.max(1, remaining())
  );
  const resultUrl = findApifyResultUrl(items, settings.resultField, options.sourceUrl ?? url);
  return { resultUrl, runId, datasetId };
}

/** JSON-escaped value helper exposed for tests of the input template. */
export const apifyJsonEscaped = jsonEscaped;
