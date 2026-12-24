import { pathToFileURL } from 'node:url';
import { log } from '../../shared/node/log.js';
import { JsonFile } from '../../shared/node/store.js';
import { currentTraceId } from '../../shared/node/tracecontext.js';
import type { TraceStore } from '../../shared/node/tracing-node.js';
import { TOPICS, type Rating } from '../../shared/taxonomy.js';
import { flickr, openverse, wikimedia, type FlickrConfig, type OpenverseConfig, type WikimediaConfig } from './adapters/images.js';
import { bluesky, lemmy, mastodon, type BlueskyConfig, type LemmyConfig, type MastodonConfig } from './adapters/social.js';
import { archive, dailymotion, peertube, youtube, type ArchiveConfig, type DailymotionConfig, type PeerTubeConfig, type YouTubeConfig } from './adapters/video.js';
import {
  API_ADAPTERS,
  deviantart,
  europeana,
  freesound,
  giphy,
  imgur,
  instagram,
  jamendo,
  pexels,
  reddit,
  spotify,
  tenor,
  tumblr,
  twitch,
  unsplash,
  vimeo,
  x,
} from './adapters/apis/index.js';
import { crawlPage, webDefaults, type WebConfig } from './adapters/web.js';
import { FetchFailed, PoliteFetcher, RobotsDisallowed, SiteBlocked, type PoliteGetOptions } from './fetcher.js';
import { identifyLink } from './oembed.js';
import { creatorQueries, runPool, type CreatorLookup, type CreatorQuery, type CreatorRefreshSummary } from './creators.js';
import { BudgetUsed, type Adapter, type CrawlContext, type Discovered } from './types.js';
import { sourceKeyOf, sourceOfHost } from '../sources.js';

/** The general creator refresh throttle (search-triggered lookups of subscribed creators). */
const DEFAULT_CREATOR_REFRESH_HOURS = 6;
/** The subscriptions job's own throttle: visiting Subscriptions may look up a creator hourly. */
const DEFAULT_SUBSCRIPTIONS_REFRESH_HOURS = 1;

/**
 * Per-adapter robots.txt bypass settings. These are optional on every adapter config;
 * an adapter skips robots checks only when the operator acknowledged the bypass.
 */
export interface RobotsBypassConfig {
  /** Skip robots.txt checks for this adapter's fetches. Defaults to false. */
  ignoreRobots?: boolean;
  /** Operator acknowledges accessing only their own data or fair-use data. Defaults to false. */
  robotsAcknowledged?: boolean;
}

export interface CrawlerConfig {
  /** Discover content continuously in the background. */
  enabled: boolean;
  /** Sent with every request; robots.txt groups are matched against its first word. */
  userAgent: string;
  /** Work units running at the same time. */
  concurrency: number;
  /** Pause after each unit of work, per worker. */
  pauseMs: number;
  /** Minimum time between two requests to the same host (robots.txt Crawl-delay can raise it). */
  hostDelayMs: number;
  timeoutMs: number;
  /** Most entries the crawler keeps; the oldest unvoted ones go first. */
  maxEntries: number;
  /** List what the crawler finds right away (otherwise it waits in Review as "pending"). */
  autoList: boolean;
  /** Age rating of discovered content the platform did not flag. */
  defaultRating: Rating;
  /** Topics and words used to look for new content on platforms. */
  queries: string[];
  /** Also look for what users of this node search for. */
  learnFromSearches: boolean;
  /** Search the platforms too when a client searches this node. */
  searchPlatforms: boolean;
  /** How long a client search waits for platform results. */
  searchTimeoutMs: number;
  searchCacheMinutes: number;
  /** Hours before a subscribed creator is looked up on its platform again. */
  creatorRefreshHours: number;
  /**
   * The bounded background subscriptions job: one run per subscriptions request works
   * through the subscription list a few creators per tick, within these budgets. What
   * one run does not reach stays queued for the next one.
   */
  subscriptionsJob: {
    /** Most creators one run looks up (0 = the job never runs). */
    maxCreatorsPerRun: number;
    /** Most platform calls one run makes (one creator lookup is one call). */
    maxCallsPerRun: number;
    /** How many seconds one run may work before it stops and queues the rest. */
    maxRunSeconds: number;
    /**
     * Hours before the subscriptions job may look up the same creator/platform again
     * (default 1: at most once per hour). Separate from the general creator refresh so a
     * saved `creatorRefreshHours` value cannot slow the Subscriptions tab down.
     */
    refreshHours: number;
  };
  /** Crawl private network addresses (only for tests and intranets). */
  allowPrivateAddresses: boolean;
  /** Spacing of official API calls to one host (their own rate limits apply too). */
  apiDelayMs: number;
  /** Sources (platforms) the crawler must not use; their earlier finds are not served either. */
  blockedSources: string[];
  /** Websites (domains, subdomains included): never fetch `block`; with `allow` set, crawl only those sites' pages. */
  sites: { allow: string[]; block: string[] };
  /**
   * Extra adapter modules of the operator's own (ES module paths, like the custom
   * ranking module): each exports an Adapter (default, or an `adapters` list). They
   * join the built-ins after they load, and win on id collisions.
   */
  modules: string[];
  adapters: CrawlerAdapterConfigs & Record<keyof CrawlerAdapterConfigs, RobotsBypassConfig>;
}

type CrawlerAdapterConfigs = {
  youtube: YouTubeConfig;
  peertube: PeerTubeConfig;
  dailymotion: DailymotionConfig;
  archive: ArchiveConfig;
  wikimedia: WikimediaConfig;
  openverse: OpenverseConfig;
  flickr: FlickrConfig;
  mastodon: MastodonConfig;
  bluesky: BlueskyConfig;
  lemmy: LemmyConfig;
  web: WebConfig;
  vimeo: typeof vimeo.defaults;
  twitch: typeof twitch.defaults;
  unsplash: typeof unsplash.defaults;
  pexels: typeof pexels.defaults;
  giphy: typeof giphy.defaults;
  tenor: typeof tenor.defaults;
  imgur: typeof imgur.defaults;
  deviantart: typeof deviantart.defaults;
  europeana: typeof europeana.defaults;
  reddit: typeof reddit.defaults;
  tumblr: typeof tumblr.defaults;
  x: typeof x.defaults;
  instagram: typeof instagram.defaults;
  spotify: typeof spotify.defaults;
  jamendo: typeof jamendo.defaults;
  freesound: typeof freesound.defaults;
};

type AdapterId = keyof CrawlerConfig['adapters'];

/** The adapters VibeShare ships. Exported so the conformance tests can walk them. */
export const PLATFORM_ADAPTERS = [youtube, peertube, dailymotion, archive, wikimedia, openverse, flickr, mastodon, bluesky, lemmy, ...API_ADAPTERS] as unknown as Adapter[];

type Purpose = 'crawl' | 'search';
/** What a crawl context needs from an adapter: an id (and optional official API info). */
type ContextAdapter = Pick<Adapter, 'id'> & { api?: Adapter['api'] };

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A domain list entry matches the host itself and its subdomains. */
function onList(host: string, list: string[]): boolean {
  const clean = host.toLowerCase().replace(/^www\./, '');
  return list.some((entry) => {
    const domain = entry.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    return domain && (clean === domain || clean.endsWith(`.${domain}`));
  });
}

export function crawlerDefaults(): CrawlerConfig {
  return {
    enabled: true,
    userAgent: 'VibeShareBot/0.1 (+https://github.com/MabzGamesStudio/VibeShare)',
    concurrency: 2,
    pauseMs: 4000,
    hostDelayMs: 2000,
    timeoutMs: 15000,
    maxEntries: 20000,
    autoList: true,
    defaultRating: '13+',
    queries: ['science', 'music', 'nature', 'art', 'travel', 'cooking', 'gaming', 'history', 'technology', 'comedy'],
    learnFromSearches: true,
    searchPlatforms: true,
    searchTimeoutMs: 3000,
    searchCacheMinutes: 30,
    creatorRefreshHours: DEFAULT_CREATOR_REFRESH_HOURS,
    subscriptionsJob: { maxCreatorsPerRun: 24, maxCallsPerRun: 48, maxRunSeconds: 20, refreshHours: DEFAULT_SUBSCRIPTIONS_REFRESH_HOURS },
    allowPrivateAddresses: false,
    apiDelayMs: 250,
    blockedSources: [],
    sites: { allow: [], block: [] },
    modules: [],
    adapters: {
      youtube: youtube.defaults as YouTubeConfig,
      peertube: peertube.defaults as PeerTubeConfig,
      dailymotion: dailymotion.defaults as DailymotionConfig,
      archive: archive.defaults as ArchiveConfig,
      wikimedia: wikimedia.defaults as WikimediaConfig,
      openverse: openverse.defaults as OpenverseConfig,
      flickr: flickr.defaults as FlickrConfig,
      mastodon: mastodon.defaults as MastodonConfig,
      bluesky: bluesky.defaults as BlueskyConfig,
      lemmy: lemmy.defaults as LemmyConfig,
      web: webDefaults,
      vimeo: vimeo.defaults,
      twitch: twitch.defaults,
      unsplash: unsplash.defaults,
      pexels: pexels.defaults,
      giphy: giphy.defaults,
      tenor: tenor.defaults,
      imgur: imgur.defaults,
      deviantart: deviantart.defaults,
      europeana: europeana.defaults,
      reddit: reddit.defaults,
      tumblr: tumblr.defaults,
      x: x.defaults,
      instagram: instagram.defaults,
      spotify: spotify.defaults,
      jamendo: jamendo.defaults,
      freesound: freesound.defaults,
    },
  };
}

export interface AdapterStats {
  runs: number;
  found: number;
  added: number;
  errors: number;
  blocked: number;
  lastRun?: string;
  lastError?: string;
}

/** Official API calls of one adapter today, by kind of work. */
interface ApiUsage {
  day: string;
  crawl: number;
  search: number;
  /** After a 429 (too many requests): no calls until then. */
  pausedUntil?: number;
}

interface CrawlerState {
  usage: Record<string, ApiUsage>;
  cursors: Record<string, number>;
  frontier: { url: string; depth: number; seed: string }[];
  identify: { url: string; title?: string }[];
  seen: string[];
  searches: Record<string, { count: number; last: number }>;
  stats: Record<string, AdapterStats>;
  /** `creatorId|adapterId` → when that platform lookup last completed (refresh throttle). */
  creatorChecks: Record<string, number>;
  /** Creators whose refresh did not finish: looked up first the next time. */
  creatorPending: string[];
  /** The subscriptions job's queue: creators still to look up (its persisted progress). */
  subscriptionsQueue: string[];
  /**
   * Per-creator, per-platform completion for the current queue pass. A creator stays
   * queued until every platform query has `done` here (or leaves for lack of any
   * platform). Errors and budget/TTL skips leave no `done`, so they keep it queued.
   */
  subscriptionsProgress: Record<string, Record<string, SubscriptionPlatformProgress>>;
}

/** One platform lookup's outcome in the current subscriptions queue pass. */
interface SubscriptionPlatformProgress {
  status: 'done' | 'error';
  /** When the attempt finished. */
  at: number;
  /** Why the lookup failed (only for `error`). */
  error?: string;
}

/** Hands discovered content to the registry; returns how many entries were new. */
export type Ingest = (items: Discovered[]) => number;

const MAX_FRONTIER = 20_000;
const MAX_IDENTIFY = 5_000;
const MAX_SEEN = 50_000;
/** Creators the subscriptions job works through per tick. */
const SUBSCRIPTIONS_BATCH = 4;

/**
 * The algorithm node's crawler. It cycles through units of work — a PeerTube instance,
 * a Mastodon hashtag, a YouTube channel feed, a topic search on Openverse, a page of a
 * seed site, a platform link to identify — politely (robots.txt, per-host delays), and
 * hands everything it finds to the registry. Client searches also fan out to platforms.
 */
export class Crawler {
  readonly fetcher: PoliteFetcher;
  private store: JsonFile<CrawlerState>;
  private seen: Set<string>;
  private timer: NodeJS.Timeout | null = null;
  private active = 0;
  private searchCache = new Map<string, number>();
  private searching = new Map<string, Promise<number>>();
  private readonly ctx: CrawlContext;
  private tokens = new Map<string, { token: string; expires: number; credentials: string }>();
  /** The operator's own adapter modules (crawler.modules), loaded once and cached. */
  private external: Adapter[] | null = null;
  private loading: Promise<Adapter[]> | null = null;
  /** The bounded background subscriptions job: one run at a time (requestSubscriptionsJob). */
  private jobRun: Promise<void> | null = null;
  private jobSummary: CreatorRefreshSummary = { checked: 0, added: 0, pending: 0 };
  private jobTick: NodeJS.Timeout | null = null;
  private jobCancelled = false;
  /** Creators in the current batch (shown as working; removed from the queue only when complete). */
  private jobActive = new Set<string>();
  /** Queue entries deleted while their lookup is in flight: do not put them back. */
  private subscriptionsCancelled = new Set<string>();

  constructor(
    private readonly config: () => CrawlerConfig,
    statePath: string | null,
    private readonly ingest: Ingest,
    /** A fetch through Tor for this URL when the node sends the crawler through Tor. */
    transport?: (url: URL) => typeof fetch | undefined,
    /** The node's trace log, when it keeps one: cycles, adapter fetches and failures. */
    private readonly traces?: TraceStore,
    /** Resolves a subscribed creator id to its record (accounts, name), when known. */
    private readonly resolveCreator?: (id: string) => CreatorLookup | undefined
  ) {
    this.fetcher = new PoliteFetcher({
      userAgent: config().userAgent,
      defaultDelayMs: () => this.config().hostDelayMs,
      timeoutMs: () => this.config().timeoutMs,
      allowPrivate: () => this.config().allowPrivateAddresses,
      apiDelayMs: () => this.config().apiDelayMs,
      blocked: (host) => this.hostBlocked(host),
      transport,
    });
    this.ctx = this.contextFor(null, 'crawl');
    this.store = new JsonFile<CrawlerState>(
      statePath,
      () => ({
        usage: {},
        cursors: {},
        frontier: [],
        identify: [],
        seen: [],
        searches: {},
        stats: {},
        creatorChecks: {},
        creatorPending: [],
        subscriptionsQueue: [],
        subscriptionsProgress: {},
      }),
      5000
    );
    this.store.data.usage ??= {};
    this.store.data.creatorChecks ??= {};
    this.store.data.creatorPending ??= [];
    this.store.data.subscriptionsQueue ??= [];
    this.store.data.subscriptionsProgress ??= {};
    this.seen = new Set(this.store.data.seen);
  }

  private get state(): CrawlerState {
    return this.store.data;
  }

  private stats(id: string): AdapterStats {
    return (this.state.stats[id] ??= { runs: 0, found: 0, added: 0, errors: 0, blocked: 0 });
  }

  start(): void {
    void this.loadModules();
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // A subscriptions run in flight stops cleanly at its next tick; a request after
    // that starts a fresh run (tests drive the job by request with the ticker off).
    this.jobCancelled = true;
    if (this.jobTick) clearTimeout(this.jobTick);
    this.jobTick = null;
    this.flush();
  }

  flush(): void {
    this.state.seen = [...this.seen].slice(-MAX_SEEN);
    this.store.flush();
  }

  private tick(): void {
    const config = this.config();
    if (!config.enabled || this.active >= Math.max(1, config.concurrency)) return;
    this.active++;
    void this.runOnce()
      .catch((error) => log.debug(`crawler: ${(error as Error).message}`))
      .finally(() => {
        const release = setTimeout(() => this.active--, this.config().pauseMs);
        release.unref?.();
      });
  }

  /** Discovery queries: configured topics plus what people searched for lately. */
  queries(): string[] {
    const config = this.config();
    const base = config.queries.length ? config.queries : [...TOPICS];
    if (!config.learnFromSearches) return base;
    const week = Date.now() - 7 * 86400_000;
    const learnt = Object.entries(this.state.searches)
      .filter(([, entry]) => entry.last > week)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 10)
      .map(([query]) => query);
    return [...new Set([...base, ...learnt])];
  }

  // ------------------------------------------------------------------ sources and sites

  private sourceBlocked(key: string): boolean {
    return this.config().blockedSources.includes(key);
  }

  /** Sites the operator blocked, and the hosts of blocked platforms. */
  private hostBlocked(host: string): boolean {
    const config = this.config();
    if (onList(host, config.sites.block)) return true;
    const source = sourceOfHost(host);
    return Boolean(source && this.sourceBlocked(source));
  }

  /** Pages the web crawler may visit: with an allow list, only those sites. */
  private pageAllowed(url: string): boolean {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      return false;
    }
    const allow = this.config().sites.allow;
    return !this.hostBlocked(host) && (!allow.length || onList(host, allow));
  }

  // ------------------------------------------------------------------ official APIs

  /** Whether an API adapter has every credential it needs. */
  configured(adapter: Adapter): boolean {
    if (!adapter.api) return true;
    const config = this.adapterConfig(adapter.id);
    return adapter.api.credentials.every((field) => typeof config[field.key] === 'string' && (config[field.key] as string).trim() !== '');
  }

  private usage(id: string): ApiUsage {
    const usage = this.state.usage[id];
    if (!usage || usage.day !== today()) return (this.state.usage[id] = { day: today(), crawl: 0, search: 0, pausedUntil: usage?.pausedUntil });
    return usage;
  }

  /**
   * Whether `units` more API work fits today's budget: crawling stays within its share,
   * client searches may use what is left of the whole day's budget.
   */
  budgetLeft(id: string, purpose: Purpose, units = 1): boolean {
    const config = this.adapterConfig(id);
    const limit = Math.max(0, Number(config.dailyLimit ?? 0));
    const share = Math.min(1, Math.max(0, Number(config.searchShare ?? 0.5)));
    const usage = this.usage(id);
    if ((usage.pausedUntil ?? 0) > Date.now()) return false;
    const used = usage.crawl + usage.search;
    if (purpose === 'search') return used + units <= limit;
    return usage.crawl + units <= limit * (1 - share) && used + units <= limit;
  }

  /**
   * The shared fetcher, or an adapter-local facade for an acknowledged robots.txt bypass.
   * The facade changes only `get` (forcing robots:false); every other fetcher method and
   * the host rate limiting, private-address guard and redirect bound stay shared.
   */
  private adapterFetcher(id: string): PoliteFetcher {
    const settings = this.adapterConfig(id);
    if (!(settings.ignoreRobots === true && settings.robotsAcknowledged === true)) return this.fetcher;
    const fetcher = this.fetcher;
    return new Proxy(fetcher, {
      get(target, property, receiver) {
        if (property === 'get') {
          return (url: string, options: PoliteGetOptions = {}) => target.get(url, { ...options, robots: false });
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  /** The tools an adapter works with; API calls count against its budget for `purpose`. */
  private contextFor(adapter: ContextAdapter | null, purpose: Purpose): CrawlContext {
    const id = adapter?.id ?? 'none';
    return {
      fetcher: this.adapterFetcher(id),
      traces: this.traces,
      api: async (url, request = {}) => {
        const units = Math.max(1, request.units ?? 1);
        if (!this.budgetLeft(id, purpose, units)) throw new BudgetUsed(id);
        this.usage(id)[purpose] += units;
        this.store.changed();
        try {
          return await this.fetcher.api(url, request);
        } catch (error) {
          if (error instanceof FetchFailed && error.status === 429) {
            // Too many requests: wait as long as asked (an hour when it does not say).
            this.usage(id).pausedUntil = Date.now() + (error.retryAfter ?? 3600) * 1000;
          }
          throw error;
        }
      },
      token: async (get) => {
        const credentials = JSON.stringify(adapter?.api?.credentials.map((field) => this.adapterConfig(id)[field.key]) ?? []);
        const cached = this.tokens.get(id);
        if (cached && cached.credentials === credentials && cached.expires > Date.now()) return cached.token;
        const fresh = await get();
        this.tokens.set(id, { token: fresh.token, credentials, expires: Date.now() + Math.max(60, (fresh.expiresIn ?? 3600) - 60) * 1000 });
        return fresh.token;
      },
    };
  }

  /**
   * Loads the operator's adapter modules (crawler.modules): the same dynamic import
   * the custom ranking module uses. Failures are logged and skipped — one broken
   * module must not stop the built-ins — and the result is cached.
   */
  async loadModules(): Promise<Adapter[]> {
    if (this.external) return this.external;
    this.loading ??= (async () => {
      const out: Adapter[] = [];
      for (const path of this.config().modules ?? []) {
        try {
          const module = (await import(pathToFileURL(String(path)).href)) as { default?: Adapter | Adapter[]; adapters?: Adapter[] };
          const found = [...(Array.isArray(module.default) ? module.default : module.default ? [module.default] : []), ...(module.adapters ?? [])];
          for (const adapter of found) {
            if (!adapter || typeof adapter.id !== 'string' || typeof adapter.label !== 'string' || typeof adapter.defaults !== 'object') {
              throw new Error('the module does not export an Adapter');
            }
            out.push(adapter);
          }
        } catch (error) {
          log.error(`Crawler module ${path}: ${(error as Error).message}`);
        }
      }
      this.external = out;
      return out;
    })();
    return this.loading;
  }

  /** Every adapter: the built-ins, with the operator's modules winning on id collisions. */
  private adapters(): Adapter[] {
    const external = this.external ?? [];
    const ids = new Set(external.map((adapter) => adapter.id));
    return [...PLATFORM_ADAPTERS.filter((adapter) => !ids.has(adapter.id)), ...external];
  }

  /** Adapters that may work now: switched on, source not blocked, credentials present. */
  private enabledAdapters(): Adapter[] {
    const adapters = this.config().adapters as unknown as Record<string, { enabled?: boolean }>;
    return this.adapters().filter(
      (adapter) => adapters[adapter.id]?.enabled !== false && !this.sourceBlocked(adapter.id) && (adapter.api?.optional || this.configured(adapter))
    );
  }

  private adapterConfig(id: string): Record<string, unknown> {
    return (this.config().adapters as unknown as Record<string, Record<string, unknown>>)[id] ?? {};
  }

  /** The kinds of work available right now, in rotation order. */
  private lanes(): string[] {
    // API adapters whose crawling budget is spent for today wait until tomorrow.
    const lanes = this.enabledAdapters()
      .filter((adapter) => !adapter.api || adapter.api.optional || this.budgetLeft(adapter.id, 'crawl'))
      .map((adapter) => adapter.id);
    const web = this.config().adapters.web;
    if (web.enabled && !this.sourceBlocked('web') && (this.state.frontier.length || web.seeds.some((seed) => !this.seen.has(seed)))) lanes.push('web');
    if (this.state.identify.length) lanes.push('identify');
    return lanes;
  }

  private remember(url: string): boolean {
    if (this.seen.has(url)) return false;
    this.seen.add(url);
    if (this.seen.size > MAX_SEEN * 1.2) this.seen = new Set([...this.seen].slice(-MAX_SEEN));
    return true;
  }

  private queueLinks(identify: { url: string; title?: string }[], pages: { url: string; depth: number; seed: string }[]): void {
    identify = identify.filter((link) => this.pageAllowed(link.url));
    pages = pages.filter((page) => this.pageAllowed(page.url));
    for (const link of identify) {
      if (this.state.identify.length >= MAX_IDENTIFY) break;
      if (this.remember(`identify:${link.url}`)) this.state.identify.push(link);
    }
    for (const page of pages) {
      if (this.state.frontier.length >= MAX_FRONTIER) break;
      if (this.remember(page.url)) this.state.frontier.push(page);
    }
    this.store.changed();
  }

  private take(items: Discovered[], adapter: string): number {
    // What lives on a blocked source is dropped, whoever found it (a Reddit post of a YouTube video…).
    items = items.filter((item) => !this.sourceBlocked(sourceKeyOf(item)));
    const stats = this.stats(adapter);
    stats.found += items.length;
    const added = items.length ? this.ingest(items) : 0;
    stats.added += added;
    return added;
  }

  /** Runs one unit of work: the next in rotation, or a given adapter/target. */
  async runOnce(adapterId?: string, target?: string): Promise<{ adapter: string; target?: string; found: number; added: number }> {
    await this.loadModules();
    const lanes = this.lanes();
    if (!lanes.length) return { adapter: 'none', found: 0, added: 0 };
    const lane = adapterId ?? lanes[(this.state.cursors._lane = ((this.state.cursors._lane ?? -1) + 1) % lanes.length)];
    const stats = this.stats(lane);
    stats.runs++;
    stats.lastRun = new Date().toISOString();
    this.store.changed();
    // One timeline per unit of crawl work (joining the request's own when an operator
    // runs one by hand), so the start, the fetch outcome and the finish sit together.
    const traceId = this.traces ? (currentTraceId() ?? this.traces.recorder.start({ kind: 'api', label: `crawl:${lane}` })) : undefined;
    const started = Date.now();
    this.traces?.trace('basic', 'algorithm.crawler', 'crawl cycle start', {
      traceId,
      message: `${lane}${target ? ` · ${target.slice(0, 60)}` : ''}`,
      data: { adapter: lane, target: (target ?? '').slice(0, 120) || undefined },
    });
    let found = 0;
    let added = 0;
    let unit: string | undefined = target;
    try {
      if (lane === 'web') {
        const web = this.config().adapters.web;
        const fresh = web.seeds.find((seed) => !this.seen.has(seed) && this.pageAllowed(seed));
        const next = target
          ? { url: target, depth: 0, seed: target }
          : fresh
            ? { url: fresh, depth: 0, seed: fresh }
            : this.state.frontier.shift();
        if (!next) return { adapter: lane, found: 0, added: 0 };
        this.remember(next.url);
        unit = next.url;
        // The web lane is its own adapter for robots policy (and the only generic crawl
        // path); identify/oEmbed stays on this.ctx and follows normal robots rules.
        const result = await crawlPage(this.contextFor({ id: 'web' }, 'crawl'), web, next.url, next.depth, next.seed);
        this.queueLinks(result.identify, (result.links ?? []).map((link) => ({ url: link.url, depth: link.depth ?? next.depth + 1, seed: next.seed })));
        found = result.items.length;
        added = this.take(result.items, lane);
      } else if (lane === 'identify') {
        const next = target ? { url: target } : this.state.identify.shift();
        if (!next) return { adapter: lane, found: 0, added: 0 };
        unit = next.url;
        const item = await identifyLink(this.ctx, next.url, next as { title?: string });
        found = item ? 1 : 0;
        added = item ? this.take([item], lane) : 0;
      } else {
        const adapter = this.adapters().find((candidate) => candidate.id === lane);
        if (!adapter?.discover || !adapter.targets) return { adapter: lane, found: 0, added: 0 };
        const config = this.adapterConfig(adapter.id);
        const targets = adapter.targets(config, this.queries());
        if (!targets.length) return { adapter: lane, found: 0, added: 0 };
        unit = target ?? targets[(this.state.cursors[lane] = ((this.state.cursors[lane] ?? -1) + 1) % targets.length)];
        const result = await adapter.discover(this.contextFor(adapter, 'crawl'), config, unit);
        found = result.items.length;
        added = this.take(result.items, lane);
        if (result.links?.length) this.queueLinks(result.links.map((link) => ({ url: link.url })), []);
      }
      // The adapter's fetch outcome for this unit (one per platform fetch).
      this.traces?.trace('dependency', 'algorithm.crawler', 'fetch outcome', {
        traceId,
        message: `${lane} · ${(unit ?? '').slice(0, 60)} · ${found} found`,
        data: this.traces.summarize({ adapter: lane, url: unit, method: 'GET', ms: Date.now() - started, found, added }),
      });
    } catch (error) {
      // A spent budget is not a failure: that adapter rests until tomorrow.
      if (error instanceof BudgetUsed) return { adapter: lane, target: unit, found: 0, added: 0 };
      if (error instanceof RobotsDisallowed || error instanceof SiteBlocked) stats.blocked++;
      else stats.errors++;
      stats.lastError = `${unit ?? ''}: ${this.explain(error)}`.slice(0, 300);
      this.traces?.trace('error', 'algorithm.crawler', 'fetch outcome', {
        traceId,
        message: `${lane} · ${(unit ?? '').slice(0, 60)}`,
        error: this.explain(error),
        data: this.traces.summarize({ adapter: lane, url: unit, method: 'GET', ms: Date.now() - started, blocked: error instanceof RobotsDisallowed || error instanceof SiteBlocked }),
      });
      throw error;
    } finally {
      this.store.changed();
      this.traces?.trace('basic', 'algorithm.crawler', 'crawl cycle finish', {
        traceId,
        message: `${lane} · ${found} found · ${added} added · ${Date.now() - started} ms`,
        data: { adapter: lane, target: (unit ?? '').slice(0, 120), units: 1, found, added, ms: Date.now() - started },
      });
    }
    return { adapter: lane, target: unit, found, added };
  }

  /**
   * Searches the platforms for a client's query, waiting at most `searchTimeoutMs`.
   * Results that arrive later are still kept for the next searches.
   */
  async search(query: string): Promise<number> {
    await this.loadModules();
    const config = this.config();
    const key = query.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 100);
    if (!config.enabled || !config.searchPlatforms || key.length < 2) return 0;
    const entry = (this.state.searches[key] ??= { count: 0, last: 0 });
    entry.count++;
    entry.last = Date.now();
    const keys = Object.keys(this.state.searches);
    if (keys.length > 500) {
      for (const old of keys.sort((a, b) => this.state.searches[a].last - this.state.searches[b].last).slice(0, keys.length - 500)) {
        delete this.state.searches[old];
      }
    }
    this.store.changed();
    if ((this.searchCache.get(key) ?? 0) > Date.now()) return 0;
    const running = this.searching.get(key);
    const all =
      running ??
      (async () => {
        const text = key.replace(/^[#@]/, '');
        const results = await Promise.all(
          this.enabledAdapters()
            // Official APIs are searched while today's budget has room.
            .filter((adapter) => adapter.search && (!adapter.api || adapter.api.optional || this.budgetLeft(adapter.id, 'search')))
            .map(async (adapter) => {
              const stats = this.stats(adapter.id);
              const searchStarted = Date.now();
              try {
                const items = await adapter.search!(this.contextFor(adapter, 'search'), this.adapterConfig(adapter.id), text);
                const added = this.take(items, adapter.id);
                // One outcome per platform the query fanned out to.
                this.traces?.trace('dependency', 'algorithm.crawler', 'search outcome', {
                  message: `${adapter.id} · "${text.slice(0, 40)}" · ${added} added`,
                  data: this.traces.summarize({ adapter: adapter.id, url: `search:${adapter.id}`, method: 'SEARCH', ms: Date.now() - searchStarted, query: text.slice(0, 60), found: items.length, added }),
                });
                return added;
              } catch (error) {
                if (error instanceof BudgetUsed) return 0;
                if (error instanceof RobotsDisallowed || error instanceof SiteBlocked) stats.blocked++;
                else stats.errors++;
                stats.lastError = `search "${text}": ${this.explain(error)}`.slice(0, 300);
                this.traces?.trace('error', 'algorithm.crawler', 'search outcome', {
                  message: `${adapter.id} · "${text.slice(0, 40)}"`,
                  error: this.explain(error),
                  data: this.traces.summarize({ adapter: adapter.id, url: `search:${adapter.id}`, method: 'SEARCH', ms: Date.now() - searchStarted, query: text.slice(0, 60), blocked: error instanceof RobotsDisallowed || error instanceof SiteBlocked }),
                });
                return 0;
              }
            })
        );
        this.searchCache.set(key, Date.now() + config.searchCacheMinutes * 60_000);
        if (this.searchCache.size > 1000) this.searchCache.delete(this.searchCache.keys().next().value!);
        const total = results.reduce((sum, count) => sum + count, 0);
        this.traces?.trace('basic', 'algorithm.crawler', 'function:search', {
          message: `"${text.slice(0, 40)}" · ${total} added from ${results.length} platforms`,
          data: { query: key.slice(0, 60), adapters: results.length, added: total },
        });
        return total;
      })().finally(() => this.searching.delete(key));
    if (!running) this.searching.set(key, all);
    const timeout = new Promise<number>((resolve) => {
      const timer = setTimeout(() => resolve(0), config.searchTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([all, timeout]);
  }

  // ------------------------------------------------------------- creator refresh

  /**
   * Best-effort lookups of subscribed creators on their own platforms, so a
   * subscriptions feed carries what is new there — the local catalog alone only
   * knows what this node has already crawled. Returns `done` (the totals once every
   * lookup settled) and `wait(ms)` (whatever has landed by then; the rest keeps
   * running in the background and shows on the next request).
   */
  refreshCreators(ids: string[]): { done: Promise<CreatorRefreshSummary>; wait: (ms: number) => Promise<CreatorRefreshSummary> } {
    const summary: CreatorRefreshSummary = { checked: 0, added: 0, pending: 0 };
    const done = this.runCreatorRefresh([...new Set(ids)], summary).catch((error) => {
      // Best-effort all the way: an unexpected failure is traced and swallowed.
      this.traces?.trace('error', 'algorithm.crawler', 'function:refreshCreators', { error: (error as Error).message });
      return summary;
    });
    return {
      done,
      wait: async (ms) => {
        await Promise.race([
          done,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.max(0, ms));
            timer.unref?.();
          }),
        ]);
        return { ...summary };
      },
    };
  }

  private async runCreatorRefresh(ids: string[], summary: CreatorRefreshSummary): Promise<CreatorRefreshSummary> {
    if (!this.config().enabled || !ids.length) return summary;
    await this.loadModules();
    const ttl = Math.max(0, Number(this.config().creatorRefreshHours ?? DEFAULT_CREATOR_REFRESH_HOURS)) * 3_600_000;
    const now = Date.now();
    // Creators whose last refresh did not finish come first, so the whole subscriber
    // list gets covered across requests.
    const pending = this.state.creatorPending;
    const ordered = [...ids].sort((a, b) => Number(pending.includes(b)) - Number(pending.includes(a)));
    const work: { creatorId: string; pair: string; query: CreatorQuery }[] = [];
    for (const creatorId of ordered) {
      const queries = creatorQueries(creatorId, this.resolveCreator?.(creatorId), this.enabledAdapters(), (adapter) => this.adapterConfig(adapter.id));
      for (const query of queries) {
        // Recently checked creators and spent budgets are skipped quietly.
        const pair = `${creatorId}|${query.adapter.id}`;
        if ((this.state.creatorChecks[pair] ?? 0) + ttl > now) continue;
        if (!this.budgetLeft(query.adapter.id, 'search')) continue;
        work.push({ creatorId, pair, query });
      }
    }
    const failed = new Set<string>();
    await runPool(work, 4, async (job) => {
      try {
        const result = await this.runCreatorLookup(job.query);
        summary.checked++;
        summary.added += result.added;
        // Only a lookup that completed counts as checked: a failed one is retried.
        this.state.creatorChecks[job.pair] = Date.now();
        this.store.changed();
      } catch (error) {
        // One failing creator never stops the batch (a spent budget is not a failure).
        failed.add(job.creatorId);
        if (!(error instanceof BudgetUsed)) {
          this.traces?.trace('error', 'algorithm.crawler', 'creator refresh', {
            message: `${job.query.adapter.id} · ${job.creatorId.slice(0, 32)}`,
            error: (error as Error).message,
            data: { adapter: job.query.adapter.id, creator: job.creatorId.slice(0, 32) },
          });
        }
      }
    });
    const left = pending.filter((id) => !ids.includes(id) || failed.has(id));
    for (const id of ids) if (failed.has(id) && !left.includes(id)) left.push(id);
    this.state.creatorPending = left.slice(-500);
    summary.pending = this.state.creatorPending.length;
    this.store.changed();
    this.traces?.trace('basic', 'algorithm.crawler', 'function:refreshCreators', {
      message: `${ids.length} creators · ${summary.checked} checked · ${summary.added} added`,
      data: { creators: ids.length, checked: summary.checked, added: summary.added, pending: summary.pending },
    });
    return summary;
  }

  private async runCreatorLookup(query: CreatorQuery): Promise<{ found: number; added: number }> {
    const config = this.adapterConfig(query.adapter.id);
    const started = Date.now();
    const raw =
      query.target && query.adapter.discover
        ? (await query.adapter.discover(this.contextFor(query.adapter, 'search'), config, query.target)).items
        : query.search && query.adapter.search
          ? await query.adapter.search(this.contextFor(query.adapter, 'search'), config, query.search)
          : [];
    // Findings are tagged with the id the client subscribed to, so the subscriptions
    // feed lists them under its own creator.
    const items: Discovered[] = raw.map((item) => ({
      ...item,
      creator: { id: query.creatorId, name: item.creator?.name ?? query.name ?? query.creatorId, url: item.creator?.url },
    }));
    const added = items.length ? this.ingest(items) : 0;
    this.traces?.trace('dependency', 'algorithm.crawler', 'creator refresh', {
      message: `${query.adapter.id} · ${query.creatorId.slice(0, 32)} · ${items.length} found`,
      data: {
        adapter: query.adapter.id,
        creator: query.creatorId.slice(0, 32),
        via: query.target ?? query.search ?? '',
        found: items.length,
        added,
        ms: Date.now() - started,
      },
    });
    return { found: items.length, added };
  }

  /**
   * The bounded background subscriptions job: when a client loads its subscriptions
   * tab, every subscription is queued and worked through a few creators per tick —
   * within one run's budgets (creators looked up, platform calls, wall clock) — while
   * the page answers with whatever has landed within `wait()`. The queue persists, so
   * a huge subscription list continues across requests instead of restarting; the
   * subscriptionsJob.refreshHours throttle skips recently checked creators, and the ones a run
   * could not finish come first in the next one. One run at a time: concurrent
   * requests merge into the queue the running job is working through.
   */
  /**
   * The bounded background subscriptions job: when a client loads its subscriptions
   * tab (or the operator adds creators), everyone in the queue is worked through a few
   * creators per tick, within the run's budgets while the page answers with whatever
   * has landed. The queue order persists, so a huge subscription list continues across
   * requests/restarts. A creator is removed only after every platform query for it has
   * completed successfully in this queue pass; errors, budget/TTL waits and partial
   * platforms keep it in place for the next run. One run at a time: concurrent requests
   * merge into the queue the running job is working through.
   */
  requestSubscriptionsJob(ids: string[]): { wait: (ms: number) => Promise<CreatorRefreshSummary> } {
    // Unfinished creators from a search refresh come first, then new ones in input order.
    const unique = [...new Set(ids.map(String).filter(Boolean))];
    unique.sort((a, b) => Number(this.state.creatorPending.includes(b)) - Number(this.state.creatorPending.includes(a)));
    this.queueSubscriptions(unique, true);
    this.startSubscriptionsJob();
    return {
      wait: async (ms) => {
        await Promise.race([
          this.jobRun ?? Promise.resolve(),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.max(0, ms));
            timer.unref?.();
          }),
        ]);
        return { ...this.jobSummary };
      },
    };
  }

  /** The platform lookups for one creator under the current registry and adapter config. */
  private subscriptionQueries(id: string): CreatorQuery[] {
    return creatorQueries(id, this.resolveCreator?.(id), this.enabledAdapters(), (adapter) => this.adapterConfig(adapter.id));
  }

  /** The subscriptions job's own refresh window, independent of the general creator refresh. */
  private subscriptionsRefreshHours(): number {
    const configured = (this.config().subscriptionsJob as { refreshHours?: unknown } | undefined)?.refreshHours;
    const hours = configured === undefined ? DEFAULT_SUBSCRIPTIONS_REFRESH_HOURS : Number(configured);
    return Math.max(0, Number.isFinite(hours) ? hours : DEFAULT_SUBSCRIPTIONS_REFRESH_HOURS);
  }

  private subscriptionsRefreshTtl(): number {
    return this.subscriptionsRefreshHours() * 3_600_000;
  }

  /** Whether any platform look is due for this creator (the subscriptions refresh window). */
  private creatorDue(id: string): boolean {
    const now = Date.now();
    const ttl = this.subscriptionsRefreshTtl();
    return this.subscriptionQueries(id).some((query) => (this.state.creatorChecks[`${id}|${query.adapter.id}`] ?? 0) + ttl <= now);
  }

  /** The subscriptions job's per-run budgets (0 turns the job off for that part). */
  private subscriptionJobLimits(): { maxCreatorsPerRun: number; maxCallsPerRun: number; maxRunSeconds: number } {
    const job = (this.config().subscriptionsJob ?? {}) as Record<string, unknown>;
    const num = (value: unknown, fallback: number) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
    return {
      maxCreatorsPerRun: Math.floor(num(job.maxCreatorsPerRun, 24)),
      maxCallsPerRun: Math.floor(num(job.maxCallsPerRun, 48)),
      maxRunSeconds: num(job.maxRunSeconds, 20),
    };
  }

  /**
   * Adds ids to the queue (no duplicates, existing order kept). `dueOnly` is the client
   * subscription behaviour (skip recently-checked creators); the admin queue adds
   * explicitly requested creators and lets the refresh window hold them pending.
   */
  private queueSubscriptions(
    ids: string[],
    dueOnly: boolean
  ): { added: string[]; alreadyQueued: string[]; skipped: { id: string; reason: string }[] } {
    const queue = this.state.subscriptionsQueue;
    const added: string[] = [];
    const alreadyQueued: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const raw of ids) {
      const id = String(raw ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (queue.includes(id)) {
        alreadyQueued.push(id);
        continue;
      }
      if (!this.subscriptionQueries(id).length) {
        skipped.push({ id, reason: 'no platform to look up' });
        continue;
      }
      if (dueOnly && !this.creatorDue(id)) {
        skipped.push({ id, reason: 'recently checked' });
        continue;
      }
      queue.push(id);
      // A new queue pass starts with no platform completed yet.
      delete this.state.subscriptionsProgress[id];
      this.subscriptionsCancelled.delete(id);
      added.push(id);
    }
    this.store.changed();
    return { added, alreadyQueued, skipped };
  }

  private startSubscriptionsJob(): void {
    this.jobCancelled = false;
    if (!this.jobRun) {
      this.jobSummary = { checked: 0, added: 0, pending: 0 };
      this.jobRun = this.runSubscriptions(this.jobSummary)
        .catch((error) => {
          // Best-effort all the way: an unexpected failure is traced and swallowed.
          this.traces?.trace('error', 'algorithm.crawler', 'function:runSubscriptions', { error: (error as Error).message });
        })
        .finally(() => {
          this.jobRun = null;
          this.jobActive.clear();
        });
    }
  }

  /**
   * Admin enqueue: adds explicit creators regardless of the refresh window (the window
   * still holds them pending until due) and starts the job if it is idle.
   */
  enqueueSubscriptions(ids: string[]): { added: string[]; alreadyQueued: string[]; skipped: { id: string; reason: string }[] } {
    const result = this.queueSubscriptions(ids, false);
    this.startSubscriptionsJob();
    return result;
  }

  /** Removes one creator from the queue (and cancels retention if its lookup is in flight). */
  removeSubscription(id: string): boolean {
    const queue = this.state.subscriptionsQueue;
    const at = queue.indexOf(String(id));
    if (at >= 0) queue.splice(at, 1);
    delete this.state.subscriptionsProgress[id];
    if (this.jobRun) this.subscriptionsCancelled.add(String(id));
    this.store.changed();
    return at >= 0;
  }

  /**
   * Reorders the queue. The given ids go first in that order; queued ids not mentioned
   * keep their relative order after them, and unknown/already-removed ids are ignored.
   * This keeps an in-progress delete from being undone by a stale reorder request.
   */
  reorderSubscriptions(ids: string[]): string[] {
    const current = this.state.subscriptionsQueue;
    const seen = new Set<string>();
    const order: string[] = [];
    for (const raw of ids) {
      const id = String(raw ?? '').trim();
      if (!id || seen.has(id) || !current.includes(id)) continue;
      seen.add(id);
      order.push(id);
    }
    for (const id of current) if (!seen.has(id)) order.push(id);
    this.state.subscriptionsQueue = order;
    this.store.changed();
    return order;
  }

  private subscriptionItem(id: string): {
    id: string;
    name: string;
    kind: string;
    group: boolean;
    blocked: boolean;
    accounts: { platform: string; handle: string; url?: string }[];
    platforms: {
      platform: string;
      label: string;
      status: 'pending' | 'error' | 'done';
      lastFetchedAt?: string;
      readyAt?: string;
      error?: string;
    }[];
    done: number;
    total: number;
    status: 'pending' | 'error' | 'done' | 'no-platforms';
    working: boolean;
  } {
    const now = Date.now();
    const ttl = this.subscriptionsRefreshTtl();
    const record = this.resolveCreator?.(id) as (CreatorLookup & { kind?: string; status?: 'listed' | 'blocked' }) | undefined;
    const queries = this.subscriptionQueries(id);
    const progress = this.state.subscriptionsProgress[id] ?? {};
    const platforms = queries.map((query) => {
      const pair = `${id}|${query.adapter.id}`;
      const result = progress[query.adapter.id];
      const checked = this.state.creatorChecks[pair];
      const last = result?.status === 'done' ? result.at : checked;
      const readyAt = checked && checked + ttl > now ? new Date(checked + ttl).toISOString() : undefined;
      return {
        platform: query.adapter.id,
        label: query.adapter.label,
        status: (result?.status === 'done' ? 'done' : result?.status === 'error' ? 'error' : 'pending') as 'pending' | 'error' | 'done',
        ...(last ? { lastFetchedAt: new Date(last).toISOString() } : {}),
        ...(result?.status !== 'done' && readyAt ? { readyAt } : {}),
        ...(result?.error ? { error: result.error } : {}),
      };
    });
    const done = platforms.filter((platform) => platform.status === 'done').length;
    const status = !platforms.length
      ? 'no-platforms'
      : done === platforms.length
        ? 'done'
        : platforms.some((platform) => platform.status === 'error')
          ? 'error'
          : 'pending';
    return {
      id,
      name: record?.name ?? id,
      kind: record?.kind ?? 'unknown',
      group: record?.kind === 'group',
      blocked: record?.status === 'blocked',
      accounts: record?.accounts ?? [],
      platforms,
      done,
      total: platforms.length,
      status,
      working: this.jobActive.has(id),
    };
  }

  /** Search budgets per usable adapter, for the admin queue header. */
  private subscriptionsBudgetView(): {
    maxCreatorsPerRun: number;
    maxCallsPerRun: number;
    maxRunSeconds: number;
    refreshHours: number;
    adapters: {
      id: string;
      label: string;
      dailyLimit: number;
      used: number;
      crawl: number;
      search: number;
      remaining: number;
      pausedUntil?: string;
    }[];
  } {
    const limits = this.subscriptionJobLimits();
    const adapters = this.enabledAdapters()
      .filter((adapter) => adapter.search || adapter.creatorTarget || adapter.api)
      .map((adapter) => {
        const config = this.adapterConfig(adapter.id);
        const dailyLimit = Math.max(0, Number(config.dailyLimit ?? adapter.api?.defaultDailyLimit ?? 0));
        const usage = this.usage(adapter.id);
        const used = usage.crawl + usage.search;
        const pausedUntil = usage.pausedUntil && usage.pausedUntil > Date.now() ? new Date(usage.pausedUntil).toISOString() : undefined;
        return {
          id: adapter.id,
          label: adapter.label,
          dailyLimit,
          used,
          crawl: usage.crawl,
          search: usage.search,
          remaining: Math.max(0, dailyLimit - used),
          ...(pausedUntil ? { pausedUntil } : {}),
        };
      });
    return { ...limits, refreshHours: this.subscriptionsRefreshHours(), adapters };
  }

  /** The admin queue view: ordered items with per-platform progress, plus job state/budgets. */
  subscriptionsStatus(): {
    items: ReturnType<Crawler['subscriptionItem']>[];
    order: string[];
    running: boolean;
    working: string[];
    summary: CreatorRefreshSummary;
    budgets: ReturnType<Crawler['subscriptionsBudgetView']>;
    enabled: boolean;
  } {
    const items = this.state.subscriptionsQueue.map((id) => this.subscriptionItem(id));
    return {
      items,
      order: items.map((item) => item.id),
      running: Boolean(this.jobRun),
      working: [...this.jobActive],
      summary: { ...this.jobSummary },
      budgets: this.subscriptionsBudgetView(),
      enabled: this.config().enabled,
    };
  }

  /**
   * One bounded run of the subscriptions job: batches of a few creators at a time
   * within the run's budgets, until the queue empties or a budget runs out. Every
   * platform query for a creator must complete successfully for that creator to leave
   * the queue. Errors, TTL/budget skips and partial platforms keep it in place for the
   * next run; only a creator with no platform at all is dropped explicitly.
   */
  private async runSubscriptions(summary: CreatorRefreshSummary): Promise<void> {
    const limits = this.subscriptionJobLimits();
    if (!this.config().enabled || !limits.maxCreatorsPerRun || !limits.maxCallsPerRun || !limits.maxRunSeconds) return;
    await this.loadModules();
    const startedAt = Date.now();
    const ttl = this.subscriptionsRefreshTtl();
    // Creators already attempted in this run: incomplete ones stay queued but are not
    // retried in a tight loop; the next run/request picks them up again.
    const attempted = new Set<string>();
    let creators = 0;
    let calls = 0;
    while (!this.jobCancelled) {
      if (creators >= limits.maxCreatorsPerRun || calls >= limits.maxCallsPerRun || Date.now() - startedAt >= limits.maxRunSeconds * 1000) break;
      const batch = this.state.subscriptionsQueue.filter((id) => !attempted.has(id)).slice(0, SUBSCRIPTIONS_BATCH);
      if (!batch.length) break;
      for (const id of batch) attempted.add(id);
      this.jobActive = new Set(batch);

      const work: { creatorId: string; pair: string; query: CreatorQuery }[] = [];
      for (const creatorId of batch) {
        if (this.subscriptionsCancelled.has(creatorId)) continue;
        const queries = this.subscriptionQueries(creatorId);
        if (!queries.length) continue; // no platform: removed when the batch settles
        const progress = (this.state.subscriptionsProgress[creatorId] ??= {});
        const stillNeeded = queries.filter((query) => progress[query.adapter.id]?.status !== 'done');
        if (!stillNeeded.length) continue;
        const now = Date.now();
        // Recently checked (TTL) and budget-spent platforms are skipped but NOT complete:
        // the creator stays queued so the skipped platform is fetched when it can be.
        const eligible = stillNeeded.filter(
          (query) =>
            (this.state.creatorChecks[`${creatorId}|${query.adapter.id}`] ?? 0) + ttl <= now && this.budgetLeft(query.adapter.id, 'search')
        );
        if (!eligible.length) continue;
        if (creators >= limits.maxCreatorsPerRun) continue;
        creators++;
        for (const query of eligible) {
          if (calls >= limits.maxCallsPerRun) break;
          calls++;
          work.push({ creatorId, pair: `${creatorId}|${query.adapter.id}`, query });
        }
      }

      await runPool(work, SUBSCRIPTIONS_BATCH, async (job) => {
        if (this.jobCancelled || this.subscriptionsCancelled.has(job.creatorId)) return;
        const progress = (this.state.subscriptionsProgress[job.creatorId] ??= {});
        try {
          const result = await this.runCreatorLookup(job.query);
          summary.checked++;
          summary.added += result.added;
          // Only a lookup that completed counts as checked: a failed one is retried.
          this.state.creatorChecks[job.pair] = Date.now();
          progress[job.query.adapter.id] = { status: 'done', at: Date.now() };
          this.store.changed();
        } catch (error) {
          progress[job.query.adapter.id] = { status: 'error', at: Date.now(), error: this.explain(error) };
          this.store.changed();
          // One failing creator never stops the batch.
          if (!(error instanceof BudgetUsed)) {
            this.traces?.trace('error', 'algorithm.crawler', 'subscriptions job', {
              message: `${job.query.adapter.id} · ${job.creatorId.slice(0, 32)}`,
              error: (error as Error).message,
              data: { adapter: job.query.adapter.id, creator: job.creatorId.slice(0, 32) },
            });
          }
        }
      });
      this.jobActive = new Set();

      // Settle the batch: remove creators whose every current platform is done (or that
      // have no platform at all); leave all others exactly where they are in the queue.
      for (const creatorId of batch) {
        if (this.subscriptionsCancelled.has(creatorId)) {
          delete this.state.subscriptionsProgress[creatorId];
          this.subscriptionsCancelled.delete(creatorId);
          continue;
        }
        const queries = this.subscriptionQueries(creatorId);
        const progress = this.state.subscriptionsProgress[creatorId] ?? {};
        const complete = queries.length > 0 && queries.every((query) => progress[query.adapter.id]?.status === 'done');
        if (!complete && queries.length) continue;
        delete this.state.subscriptionsProgress[creatorId];
        const at = this.state.subscriptionsQueue.indexOf(creatorId);
        if (at >= 0) this.state.subscriptionsQueue.splice(at, 1);
      }
      this.store.changed();
      // Yield to the event loop between ticks; the timer is unref'd and cleared on stop.
      await new Promise<void>((resolve) => {
        this.jobTick = setTimeout(resolve, 0);
        this.jobTick.unref?.();
      });
      this.jobTick = null;
    }
    summary.pending = this.state.subscriptionsQueue.length;
    this.store.changed();
    this.traces?.trace('basic', 'algorithm.crawler', 'function:runSubscriptions', {
      message: `${summary.checked} checked · ${summary.added} added · ${summary.pending} still queued`,
      data: { checked: summary.checked, added: summary.added, queued: summary.pending, creators, calls, ms: Date.now() - startedAt },
    });
  }

  /** An error, with a hint when an API refused the credentials. */
  private explain(error: unknown): string {
    const message = (error as Error).message;
    if (error instanceof FetchFailed && (error.status === 401 || error.status === 403)) return `${message} (check the API key)`;
    if (error instanceof FetchFailed && error.status === 429) return `${message} (rate limited; paused)`;
    return message;
  }

  addSeed(url: string): void {
    const web = this.config().adapters.web;
    if (!web.seeds.includes(url)) web.seeds.push(url);
  }

  status() {
    const config = this.config();
    const adapters = config.adapters as unknown as Record<string, { enabled?: boolean }>;
    const describe = (adapter: Adapter) => {
      const settings = this.adapterConfig(adapter.id);
      const usage = this.usage(adapter.id);
      return {
        id: adapter.id,
        label: adapter.label,
        description: adapter.description,
        enabled: adapters[adapter.id]?.enabled !== false,
        blocked: this.sourceBlocked(adapter.id),
        targets: adapter.targets ? adapter.targets(settings, this.queries()).length : 0,
        search: Boolean(adapter.search),
        stats: this.stats(adapter.id),
        api: adapter.api
          ? {
              ...adapter.api,
              configured: this.configured(adapter),
              dailyLimit: Number(settings.dailyLimit ?? adapter.api.defaultDailyLimit),
              searchShare: Number(settings.searchShare ?? 0.5),
              usedToday: { crawl: usage.crawl, search: usage.search },
              pausedUntil: usage.pausedUntil && usage.pausedUntil > Date.now() ? new Date(usage.pausedUntil).toISOString() : undefined,
            }
          : undefined,
      };
    };
    return {
      enabled: config.enabled,
      userAgent: config.userAgent,
      autoList: config.autoList,
      searchPlatforms: config.searchPlatforms,
      blockedSources: config.blockedSources,
      sites: config.sites,
      adapters: [
        ...this.adapters().map(describe),
        {
          id: 'web',
          label: 'Web pages',
          description: 'Seed sites: video and photo pages, and links to platforms found on them.',
          enabled: config.adapters.web.enabled,
          blocked: this.sourceBlocked('web'),
          targets: config.adapters.web.seeds.length,
          search: false,
          stats: this.stats('web'),
          api: undefined,
        },
        {
          id: 'identify',
          label: 'Platform links',
          description: 'Links to YouTube, Vimeo, TikTok… found while crawling, identified through oEmbed.',
          enabled: true,
          blocked: false,
          targets: this.state.identify.length,
          search: false,
          stats: this.stats('identify'),
          api: undefined,
        },
      ],
      queues: { frontier: this.state.frontier.length, identify: this.state.identify.length, seen: this.seen.size },
      subscriptionsJob: { queued: this.state.subscriptionsQueue.length, running: Boolean(this.jobRun) },
      queries: this.queries(),
      recentSearches: Object.entries(this.state.searches)
        .sort((a, b) => b[1].last - a[1].last)
        .slice(0, 20)
        .map(([query, entry]) => ({ query, count: entry.count, last: new Date(entry.last).toISOString() })),
      hosts: [...this.fetcher.hosts.entries()]
        .sort((a, b) => b[1].requests - a[1].requests)
        .slice(0, 30)
        .map(([host, stats]) => ({ host, ...stats })),
    };
  }
}

export type { AdapterId };
