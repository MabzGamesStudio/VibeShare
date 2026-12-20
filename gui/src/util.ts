import { formatSource, parseContentId, sourceFromUrl } from '../../src/shared/sources';

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function timeAgo(iso: string | undefined): string {
  if (!iso) return '';
  const seconds = (Date.now() - Date.parse(iso)) / 1000;
  if (seconds < 60) return 'just now';
  const steps: [number, string][] = [
    [60, 'minute'],
    [3600, 'hour'],
    [86400, 'day'],
    [604800, 'week'],
    [2629800, 'month'],
    [31557600, 'year'],
  ];
  let label = 'minute';
  let size = 60;
  for (const [step, name] of steps) {
    if (seconds >= step) {
      size = step;
      label = name;
    }
  }
  const count = Math.floor(seconds / size);
  return `${count} ${label}${count === 1 ? '' : 's'} ago`;
}

export function shortId(id: string | undefined, length = 10): string {
  if (!id) return '';
  return id.length > length + 4 ? `${id.slice(0, length)}…` : id;
}

/** A stable gradient for content without a thumbnail. */
export function gradientFor(text: string): string {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  const hue = Math.abs(hash) % 360;
  return `linear-gradient(135deg, hsl(${hue} 70% 45%), hsl(${(hue + 50) % 360} 75% 35%))`;
}

/**
 * The folder the client is served from ('/' at the root): the folder this script was
 * loaded from, never the route the client is currently on. Every route and share link
 * stays on this one URL, carrying the destination in the query string — so a refresh or
 * a shared deep link always asks a static host for the folder it already serves.
 */
export const APP_BASE = new URL('..', import.meta.url);

/** The same as a pathname ('/' or '/web'): the base the routes mount under. */
export const APP_BASE_PATH = APP_BASE.pathname.replace(/(.)\/+$/, '$1');

/**
 * The trailing-slash folder a slash-less in-app URL should be replaced with, keeping its
 * query and hash, or null when the document is already the folder (or a folder below it).
 * Static hosts can serve the folder without its slash; the router's basename is the folder
 * with its slash, so resolving it there before rendering keeps the same destination while
 * letting relative URLs (service worker, API, streams) resolve inside the app folder.
 */
export function canonicalAppFolder(basePath: string, pathname: string, search: string, hash: string): string | null {
  if (basePath === '/' || pathname !== basePath) return null;
  return `${basePath}/${search}${hash}`;
}

/** The fixed views of the client, all reached through `?view=<name>`. */
export const CLIENT_VIEWS = [
  'search',
  'subscriptions',
  'subscriptions-all',
  'publish',
  'devdata',
  'library',
  'history',
  'nodes',
  'wallet',
  'earn',
  'settings',
] as const;

export type ClientView = (typeof CLIENT_VIEWS)[number];

function isClientView(value: string): value is ClientView {
  return (CLIENT_VIEWS as readonly string[]).includes(value);
}

function hashSuffix(hash: string | undefined): string {
  const bare = (hash ?? '').replace(/^#/, '');
  return bare ? `#${bare}` : '';
}

function encodeQuery(pairs: readonly (readonly [string, string])[]): string {
  return pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
}

/**
 * The canonical address of a client destination. All query-string routes live on the
 * served folder (`/?watch=…`, `/?view=settings&tab=…`), never on a path below it, so a
 * static host has no extra path to resolve. Undefined and empty values are omitted and
 * the hash (without its leading `#`) is appended after the query.
 */
export function queryPath(params: Record<string, string | undefined>, hash?: string): string {
  const pairs = Object.entries(params)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
    .map(([key, value]) => [key, value] as const);
  return `/${pairs.length ? `?${encodeQuery(pairs)}` : ''}${hashSuffix(hash)}`;
}

/** A fixed client view, with `view` first and any extra parameters in caller order. */
export function viewPath(view: ClientView, params?: Record<string, string | undefined>, hash?: string): string {
  const { view: _ignored, ...rest } = params ?? {};
  return queryPath({ view, ...rest }, hash);
}

/** The search view with an optional query. */
export function searchPath(q?: string): string {
  return viewPath('search', q ? { q } : undefined);
}

export function watchPath(id: string): string {
  return queryPath({ watch: id });
}

export function creatorPath(id: string): string {
  return queryPath({ creator: id });
}

export function groupPath(id: string): string {
  return queryPath({ group: id });
}

export function topicPath(id: string): string {
  return queryPath({ topic: id });
}

/** The page of the user's configuration: the video home page is `/`, the rest `?page=<id>`. */
export function pagePath(pageId: string): string {
  return pageId === 'videos' || pageId === 'home' ? '/' : queryPath({ page: pageId });
}

/**
 * The page a creator, group or topic opens on. Groups and topics are creators to a
 * reader: a group has its own page, everything else opens like a creator.
 */
export function profilePath(kind: string | undefined, id: string): string {
  if (kind === 'group') return groupPath(id);
  if (kind === 'topic') return topicPath(id);
  return creatorPath(id);
}

const ROUTE_PARAMS = new Set(['watch', 'creator', 'group', 'topic', 'page', 'view']);

const LEGACY_VIEWS: Record<string, ClientView> = {
  '/search': 'search',
  '/subscriptions': 'subscriptions',
  '/subscriptions/all': 'subscriptions-all',
  '/publish': 'publish',
  '/devdata': 'devdata',
  '/library': 'library',
  '/history': 'history',
  '/nodes': 'nodes',
  '/wallet': 'wallet',
  '/earn': 'earn',
  '/settings': 'settings',
};

function decodePathPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function decodeQueryPart(part: string): string {
  try {
    return decodeURIComponent(part.replace(/\+/g, ' '));
  } catch {
    return part;
  }
}

function parseQuery(search: string | undefined): [string, string][] {
  const source = (search ?? '').replace(/^[?#]/, '').replace(/#.*$/, '');
  const pairs: [string, string][] = [];
  for (const part of source.split('&')) {
    if (!part) continue;
    const at = part.indexOf('=');
    const key = decodeQueryPart(at < 0 ? part : part.slice(0, at));
    const value = at < 0 ? '' : decodeQueryPart(part.slice(at + 1));
    pairs.push([key, value]);
  }
  return pairs;
}

function queryString(pairs: readonly (readonly [string, string])[]): string {
  return pairs.length ? `?${encodeQuery(pairs)}` : '';
}

/**
 * The canonical query address of a route the old client served on a path. It is used for
 * the `*` fallback and for old `#/…` hashes: a bookmark or a stale in-page link arrives at
 * a path the static host does not serve, the app loads at its folder, and this rewrites
 * the address to `/?<route>` without reloading. The destination's query parameters (for
 * example `p`, `q` or `tab`) and any `#fragment` are kept.
 */
export function legacyRoute(pathname: string, search = '', hash = ''): string {
  let routePath = pathname || '/';
  let routeSearch = search ?? '';
  let routeHash = (hash ?? '').replace(/^#/, '');

  // Old hash routes (#/watch/…, #/settings?tab=…) are relative to the served folder. A
  // hash route's own query wins; without one the address's query is kept.
  if (routeHash.startsWith('/')) {
    let rest = routeHash.slice(1);
    const fragmentAt = rest.indexOf('#');
    if (fragmentAt >= 0) {
      routeHash = rest.slice(fragmentAt + 1);
      rest = rest.slice(0, fragmentAt);
    } else {
      routeHash = '';
    }
    const queryAt = rest.indexOf('?');
    if (queryAt >= 0) {
      routeSearch = rest.slice(queryAt + 1);
      rest = rest.slice(0, queryAt);
    }
    routePath = rest;
  }

  const pathQueryAt = routePath.indexOf('?');
  if (pathQueryAt >= 0) {
    routeSearch = routePath.slice(pathQueryAt + 1);
    routePath = routePath.slice(0, pathQueryAt);
  }

  const segments = routePath
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .map(decodePathPart);

  let destination: [string, string] | null = null;
  if (segments.length === 2 && segments[1] && ['watch', 'creator', 'group', 'topic'].includes(segments[0])) {
    destination = [segments[0], segments[1]];
  } else if (segments.length === 2 && segments[1] && segments[0] === 'p') {
    destination = ['page', segments[1]];
  } else if (segments.length === 1 || segments.length === 2) {
    const view = LEGACY_VIEWS[`/${segments.join('/')}`];
    if (view) destination = ['view', view];
  }

  const parsed = parseQuery(routeSearch);
  if (!destination) {
    // The root and unknown paths keep whatever query they arrived with.
    return `/${queryString(parsed)}${hashSuffix(routeHash)}`;
  }
  const params = [destination, ...parsed.filter(([key]) => !ROUTE_PARAMS.has(key))];
  return `/${queryString(params)}${hashSuffix(routeHash)}`;
}

/**
 * The identity of the destination a query string points at. Active navigation compares
 * these keys instead of pathnames, because every client destination shares the `/` path.
 */

/**
 * What the search box does with pasted text: a content id opens as-is; a plain web URL
 * becomes its source id (`url:…`, or the platform's own id for a recognized site) so the
 * nodes can resolve content ingested from it before falling back to an external embed;
 * anything else is a search. Kept here so the routing contract has a unit test.
 */
export function pastedWatchId(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (parseContentId(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    const source = sourceFromUrl(trimmed);
    return source ? formatSource(source) : null;
  }
  return null;
}

export function routeKey(search: string): string {
  const params = parseQuery(search);
  const get = (key: string) => params.find(([name]) => name === key)?.[1] ?? '';
  const watch = get('watch');
  if (watch) return `watch:${watch}`;
  const creator = get('creator');
  if (creator) return `creator:${creator}`;
  const group = get('group');
  if (group) return `group:${group}`;
  const topic = get('topic');
  if (topic) return `topic:${topic}`;
  const page = get('page');
  if (page) return `page:${page}`;
  const view = get('view');
  if (isClientView(view)) return `view:${view}`;
  return 'page:videos';
}

/** The active-navigation key of a link, understanding both query links and old paths. */
export function routeKeyOf(to: string): string {
  let url: URL;
  try {
    url = new URL(to, 'http://vibeshare.invalid');
  } catch {
    return 'page:videos';
  }
  const canonical = new URL(legacyRoute(url.pathname, url.search, url.hash), 'http://vibeshare.invalid');
  return routeKey(canonical.search);
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
}

export function splitList(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}
