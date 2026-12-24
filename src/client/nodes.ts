import type { AccountResponse, AuthMode, NodeEntry } from '../shared/clientapi.js';
import { RemoteError, type Transport } from '../shared/remote.js';
import { log } from '../shared/node/log.js';
import { EncryptionMismatchError, NodeClient, ProtocolMismatchError, type RequestResult } from '../shared/nodeclient.js';
import { formatNodeRef, normalizeNodeUrl, parseNodeRef, parseNodeRefs, type NodeType } from '../shared/noderef.js';
import type { ProviderInfo, AlgorithmInfo, NodeInfo } from '../shared/protocol.js';
import { selectEncryptionScheme } from '../shared/encryption.js';
import type { ClientStoreLike } from './model.js';
import { NO_TRACES, type TraceLog } from './trace.js';
import type { ClientCore } from './core.js';

export function errorText(error: unknown): string {
  if (error instanceof RemoteError) return error.message;
  return (error as Error)?.message ?? String(error);
}

/**
 * The nodes a user chose to use, in priority order. Each node is one copy-pastable
 * reference; adding, removing, reordering and switching nodes never touches the
 * others, so a slow, offline, expensive or disliked node is swapped out in a click.
 */
export class NodeManager {
  private clients = new Map<string, { auth: AuthMode; client: NodeClient }>();
  /** Highest ledger version (earned + spent) applied per node. */
  private balanceVersions = new Map<string, number>();

  private listeners = new Set<(nodes: NodeEntry[]) => void>();
  private announcing: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly store: ClientStoreLike,
    /** How requests to a node are sent (the daemon routes them through Tor); plain fetch when undefined. */
    private readonly transport?: (target: { url: string; onion?: string }) => Transport | undefined,
    private readonly traces: TraceLog = NO_TRACES
  ) {}

  /**
   * Calls the listener with the node list whenever a node, its status or a balance changes
   * (the GUI shows credits live this way). Returns the function that stops it.
   */
  subscribe(listener: (nodes: NodeEntry[]) => void): () => void {
    // A burst of changes is announced once, on a short timer. A new listener has
    // just been sent the current list by the caller, so a timer left over from
    // before it connected would only deliver a stale duplicate: cancel it, and
    // bring the listeners that were already here up to date instead.
    if (this.announcing) {
      clearTimeout(this.announcing);
      this.announcing = null;
      const nodes = this.list();
      for (const existing of this.listeners) existing(nodes);
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Saves the node list and tells the listeners (a burst of changes is told once). */
  private changed(): void {
    this.store.changed();
    if (this.announcing || !this.listeners.size) return;
    this.announcing = setTimeout(() => {
      this.announcing = null;
      const nodes = this.list();
      for (const listener of this.listeners) listener(nodes);
    }, 50);
  }

  private get nodes(): NodeEntry[] {
    return this.store.data.data.nodes;
  }

  list(type?: NodeType): NodeEntry[] {
    return this.nodes.filter((node) => !type || node.type === type);
  }

  /** Enabled nodes of a type in priority order; nodes known to be offline go last. */
  active(type: NodeType): NodeEntry[] {
    const enabled = this.list(type).filter((node) => node.enabled);
    return [...enabled.filter((node) => node.status.online !== false), ...enabled.filter((node) => node.status.online === false)];
  }

  get(id: string): NodeEntry | undefined {
    return this.nodes.find((node) => node.id === id);
  }

  require(id: string): NodeEntry {
    const node = this.get(id);
    if (!node) throw new RemoteError(404, 'not_found', 'Unknown node');
    return node;
  }

  client(node: NodeEntry): NodeClient {
    const cached = this.clients.get(node.id);
    if (cached && cached.auth === node.auth) {
      cached.client.options.identity = this.store.identity;
      return cached.client;
    }
    const accounts = this.store.accounts;
    const key = `${node.id}:${node.auth}`;
    const client = new NodeClient({
      url: node.url,
      expectedId: node.id,
      expectedType: node.type,
      auth: node.auth,
      identity: this.store.identity,
      account: node.auth === 'anonymous' ? accounts.data.accounts[key] : undefined,
      onAccount: (account) => {
        accounts.data.accounts[key] = account;
        accounts.changed();
      },
      onResult: (result) => this.observe(node.id, result),
      transport: () => this.transport?.({ url: node.url, onion: node.info?.onion }),
      encryption: () => this.store.data.data.settings.encryption,
    });
    if (node.info) client.info = node.info;
    this.clients.set(node.id, { auth: node.auth, client });
    return client;
  }

  /** The strongest scheme this client and the node both allow. */
  private encryptionFor(info: NodeInfo): string | undefined {
    return selectEncryptionScheme(this.store.data.data.settings.encryption, info.encryption)?.scheme.id;
  }

  /** Recomputes the negotiated scheme shown for every node after a settings change. */
  refreshEncryption(): void {
    let changed = false;
    for (const node of this.nodes) {
      if (!node.info) continue;
      const scheme = this.encryptionFor(node.info);
      if (node.encryption !== scheme) {
        node.encryption = scheme;
        changed = true;
      }
    }
    if (changed) this.changed();
  }

  /**
   * What a request to a node showed: online or not, and the balance when the node sent
   * it. Status and credits stay current without the client polling anyone.
   */
  private observe(id: string, result: RequestResult): void {
    const node = this.get(id);
    if (!node) return;
    const checkedAt = new Date().toISOString();
    let material = false;
    if (result.reachable) {
      material = node.status.online !== true;
      node.status = { online: true, latencyMs: result.latencyMs ?? node.status.latencyMs, checkedAt };
    } else {
      material = node.status.online !== false;
      node.status = { online: false, checkedAt, error: result.error };
    }
    if (this.applyBalance(id, result.balance, result.balanceVersion)) material = true;
    if (material) this.changed();
  }

  /**
   * Applies a balance when its ledger version (earned + spent) is at least as new
   * as the last one applied. Requests finish out of order; the version is what
   * makes an old answer recognisable instead of the order it happened to arrive in.
   */
  private applyBalance(id: string, balance: number | undefined, version: number | undefined): boolean {
    if (balance === undefined) return false;
    const node = this.get(id);
    if (!node) return false;
    const known = version !== undefined && Number.isFinite(version) ? version : undefined;
    const last = this.balanceVersions.get(id);
    if (known !== undefined && last !== undefined && known < last) return false;
    const changed = node.balance !== balance;
    node.balance = balance;
    if (known !== undefined) this.balanceVersions.set(id, known);
    return changed;
  }

  /**
   * Fetches a URL that may be a VibeShare node (a client's hosted copy, a
   * provider's dev host) or an ordinary web server. /v1/ URLs are tried through
   * the encrypted NodeClient first; anything else uses plain fetch.
   */
  async fetchExternal(rawUrl: string, timeoutMs: number): Promise<Response> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error('Not a URL');
    }
    if (url.pathname.startsWith('/v1/')) {
      const client = new NodeClient({
        url: url.origin,
        auth: 'anonymous',
        identity: this.store.identity,
        timeoutMs: Math.min(timeoutMs, 5000),
        transport: () => this.transport?.({ url: url.origin }),
        encryption: () => this.store.data.data.settings.encryption,
      });
      try {
        await client.fetchInfo();
      } catch (error) {
        // A real node that cannot negotiate is an error, not a plaintext fallback.
        if (error instanceof EncryptionMismatchError || error instanceof ProtocolMismatchError) throw error;
      }
      if (client.info) return client.fetch(`${url.pathname}${url.search}`, { auth: false, timeoutMs });
    }
    return fetch(rawUrl, { signal: AbortSignal.timeout(timeoutMs) });
  }

  /** Forgets cached sessions (after the identity changed). */
  resetSessions(): void {
    this.clients.clear();
    this.balanceVersions.clear();
  }

  async add(text: string): Promise<{ added: NodeEntry[]; errors: { ref: string; error: string }[] }> {
    const { refs, invalid } = parseNodeRefs(text);
    const errors = invalid.map((ref) => ({ ref, error: 'Not a node reference or http(s) URL' }));
    // Nodes are checked in parallel but added in the pasted order, which is their priority.
    const results = await Promise.all(
      refs.map(async (ref) => {
        const label = ref.id ? formatNodeRef(ref as Required<typeof ref>) : ref.url;
        try {
          if (ref.id && this.get(ref.id)) throw new Error('Already added');
          const probe = new NodeClient({
            url: ref.url,
            expectedId: ref.id,
            expectedType: ref.type,
            auth: 'anonymous',
            identity: this.store.identity,
            transport: () => this.transport?.({ url: ref.url }),
            encryption: () => this.store.data.data.settings.encryption,
          });
          const started = Date.now();
          const info = await probe.fetchInfo();
          return { ok: true as const, ref, info, latencyMs: Date.now() - started };
        } catch (error) {
          return { ok: false as const, label, error: errorText(error) };
        }
      })
    );
    const added: NodeEntry[] = [];
    for (const result of results) {
      if (!result.ok) {
        errors.push({ ref: result.label, error: result.error });
        continue;
      }
      const { ref, info, latencyMs } = result;
      if (this.get(info.id)) {
        errors.push({ ref: formatNodeRef({ type: info.type, id: info.id, url: ref.url }), error: 'Already added' });
        continue;
      }
      const entry: NodeEntry = {
        id: info.id,
        type: info.type,
        url: ref.url,
        name: info.name,
        description: info.description,
        enabled: true,
        auth: this.store.data.data.settings.defaultAuth,
        addedAt: new Date().toISOString(),
        info,
        status: { online: true, latencyMs, checkedAt: new Date().toISOString() },
        ref: formatNodeRef({ type: info.type, id: info.id, url: ref.url }),
        encryption: this.encryptionFor(info),
      };
      this.nodes.push(entry);
      added.push(entry);
    }
    this.changed();
    await Promise.all(added.map((node) => this.refreshBalance(node)));
    this.traces.trace('basic', 'nodes', 'nodes added', { data: { added: added.length, errors: errors.length } });
    return { added, errors };
  }

  remove(id: string): void {
    const index = this.nodes.findIndex((node) => node.id === id);
    if (index < 0) return;
    this.nodes.splice(index, 1);
    this.clients.delete(id);
    this.balanceVersions.delete(id);
    this.changed();
    this.traces.trace('basic', 'nodes', 'node removed', { message: id });
  }

  update(id: string, patch: Partial<Pick<NodeEntry, 'enabled' | 'auth' | 'maxPrice' | 'name'>>): NodeEntry {
    const node = this.require(id);
    if (patch.enabled !== undefined) node.enabled = Boolean(patch.enabled);
    if (patch.name !== undefined) node.name = String(patch.name).slice(0, 80) || node.info?.name || node.name;
    if (patch.auth !== undefined && ['identity', 'pseudonym', 'anonymous'].includes(patch.auth)) {
      node.auth = patch.auth;
      node.balance = undefined;
      node.accountId = undefined;
      this.balanceVersions.delete(id);
    }
    if ('maxPrice' in patch) {
      const value = patch.maxPrice;
      node.maxPrice = value === null || value === undefined || Number.isNaN(Number(value)) ? undefined : Math.max(0, Number(value));
    }
    this.changed();
    return node;
  }

  /**
   * Moves a node to a new URL without changing its key identity: the reference is rebuilt
   * (so shares and future requests use the new address) and the cached NodeClient is
   * dropped. The node's auth, accounts and signed identity stay the same; the caller can
   * refresh its signed info from the new URL.
   */
  relocate(id: string, url: string): NodeEntry {
    const node = this.require(id);
    const next = normalizeNodeUrl(url);
    if (!next) throw new RemoteError(400, 'bad_request', 'Not a node URL');
    if (next === normalizeNodeUrl(node.url)) return node;
    node.url = next;
    node.ref = formatNodeRef({ type: node.type, id: node.id, url: next });
    // The cached client carries the old URL and old expected address behaviour.
    this.clients.delete(id);
    this.changed();
    this.traces.trace('basic', 'nodes', 'node relocated', { message: node.name, data: { node: node.id, url: next } });
    return node;
  }

  /** Sets the priority order of one node type. */
  reorder(type: NodeType, ids: string[]): void {
    const ofType = this.list(type);
    const ordered = [
      ...ids.map((id) => ofType.find((node) => node.id === id)).filter((node): node is NodeEntry => Boolean(node)),
      ...ofType.filter((node) => !ids.includes(node.id)),
    ];
    const others = this.nodes.filter((node) => node.type !== type);
    this.store.data.data.nodes = type === 'provider' ? [...ordered, ...others] : [...others, ...ordered];
    this.changed();
  }

  async refresh(node: NodeEntry): Promise<NodeEntry> {
    const client = this.client(node);
    const started = Date.now();
    try {
      node.info = await client.fetchInfo();
      node.encryption = this.encryptionFor(node.info);
      node.name = node.name || node.info.name;
      node.description = node.info.description;
      node.status = { online: true, latencyMs: Date.now() - started, checkedAt: new Date().toISOString() };
      await this.refreshBalance(node);
      this.traces.trace('basic', 'nodes', 'node refreshed', { message: node.name, data: { node: node.id, latencyMs: node.status.latencyMs } });
    } catch (error) {
      node.status = { online: false, checkedAt: new Date().toISOString(), error: errorText(error) };
      // The failure shows on the node's row in the GUI — worth an error line when tracing.
      this.traces.trace('error', 'nodes', 'node refresh failed', { message: node.name, data: { node: node.id }, error: errorText(error) });
    }
    this.changed();
    return node;
  }

  async refreshAll(): Promise<void> {
    await Promise.all(this.nodes.map((node) => this.refresh(node)));
  }

  async refreshBalance(node: NodeEntry): Promise<void> {
    try {
      const client = this.client(node);
      const response = await client.fetch('/v1/account');
      const body = (await response.json()) as AccountResponse;
      const accountChanged = node.accountId !== body.account.id;
      node.accountId = body.account.id;
      // The same request is observed by `observe`; applying the body here too is
      // for nodes that do not send x-vs-balance on /v1/account. The ledger version
      // (earned + spent) keeps a slow refresh from overwriting a newer balance.
      const version = Number(body.account.earned) + Number(body.account.spent);
      if (accountChanged || this.applyBalance(node.id, body.account.balance, Number.isFinite(version) ? version : undefined)) this.changed();
    } catch (error) {
      log.debug(`Balance of ${node.name}: ${errorText(error)}`);
    }
  }

  /**
   * Applies a balance learned outside a NodeClient response (a storage task, an
   * API answer). `announce: false` is for background jobs: the state is saved, but
   * no live nodes event is emitted, so a background earning cannot push a stale
   * snapshot of every other node into the GUI's event stream.
   */
  setBalance(nodeId: string, balance: number | undefined, options: { version?: number; announce?: boolean } = {}): void {
    if (balance === undefined) return;
    if (this.applyBalance(nodeId, balance, options.version)) {
      if (options.announce === false) this.store.changed();
      else this.changed();
    }
  }

  providerPrice(node: NodeEntry): number {
    return (node.info as ProviderInfo | undefined)?.pricing?.perMiB ?? 0;
  }

  /** Whether the user's spending limit allows this node. */
  affordable(node: NodeEntry, price: number): boolean {
    return node.maxPrice === undefined || price <= node.maxPrice;
  }

  algorithmPrice(node: NodeEntry, kind: 'feed' | 'search' | 'lookup' | 'submission'): number {
    return (node.info as AlgorithmInfo | undefined)?.pricing?.[kind] ?? 0;
  }

  exportRefs(type?: NodeType): string {
    return this.list(type)
      .map((node) => node.ref)
      .join('\n');
  }

  /**
   * Asks the enabled nodes which nodes they peer with or recommend. The answer is only
   * a small review list: adding one still goes through add(), which checks its signed
   * info and key before it joins the user's node list.
   */
  async discoverPeers(limitPerType = 5): Promise<{
    refs: string[];
    errors: { node: string; name: string; error: string }[];
  }> {
    const limit = Math.min(16, Math.max(1, Math.floor(Number(limitPerType) || 5)));
    const sources = this.nodes.filter((node) => node.enabled);
    const answers = await Promise.all(
      sources.map(async (node) => {
        // Signed-info recommendations also make this work with nodes that predate the
        // public peer-directory route. Newer nodes add their operational peers to them.
        const candidates = [...(node.info?.peers ?? [])];
        try {
          const answer = await nodesDirectory(this.client(node));
          for (const ref of [answer.self, ...(Array.isArray(answer.peers) ? answer.peers : [])]) {
            if (typeof ref === 'string') candidates.push(ref);
          }
          return { node, candidates, error: undefined };
        } catch (error) {
          // A 404 is an older node: its signed-info recommendations are the fallback,
          // not a discovery failure. Network and server errors remain visible to the UI.
          const oldNode = error instanceof RemoteError && error.status === 404;
          return {
            node,
            candidates,
            error: oldNode ? undefined : { node: node.id, name: node.name, error: errorText(error) },
          };
        }
      })
    );

    const known = new Set(this.nodes.map((node) => node.id));
    const seen = new Set(known);
    const providers: string[] = [];
    const algorithms: string[] = [];
    for (const answer of answers) {
      for (const candidate of answer.candidates.slice(0, 100)) {
        if (typeof candidate !== 'string' || candidate.length > 16384) continue;
        const ref = candidate.trim();
        const parsed = parseNodeRef(ref);
        if (!parsed?.id || seen.has(parsed.id)) continue;
        if (parsed.type === 'provider' && providers.length < limit) {
          providers.push(ref);
          seen.add(parsed.id);
        } else if (parsed.type === 'algorithm' && algorithms.length < limit) {
          algorithms.push(ref);
          seen.add(parsed.id);
        }
      }
    }
    const errors = answers.flatMap((answer) => (answer.error ? [answer.error] : []));
    const refs = [...providers, ...algorithms];
    this.traces.trace('basic', 'nodes', 'peers discovered', {
      data: { sources: sources.length, found: refs.length, errors: errors.length },
    });
    return { refs, errors };
  }
}

/** The public peer-directory shape shared by provider and algorithm nodes. */
async function nodesDirectory(client: NodeClient): Promise<{ self?: string; peers?: string[] }> {
  return client.json('/v1/peers/peers', { auth: false, timeoutMs: 10_000 });
}

/**
 * Asks a node on the account only when it charges for the answer. When the node says
 * "this node charges …" to an anonymous request, its cached price was stale: the
 * question is asked again with the account and the node's info is refreshed in the
 * background, so the next question carries the account right away.
 */
export async function askJson<T>(core: ClientCore, node: NodeEntry, path: string, body: unknown, auth: boolean, timeoutMs?: number): Promise<T> {
  const client = core.nodes.client(node);
  // One dependency line per request, with where it went and how long it took: the
  // pieces are collected here and only built into an event when tracing would record.
  const call = (extra: Record<string, unknown>, error?: string) => {
    if (!core.traces.recorder.shouldLog(error ? 'error' : 'dependency')) return;
    core.traces.trace('dependency', 'core', `ask ${path}`, {
      message: node.name,
      data: core.traces.summarize({ node: node.id, url: `${client.url}${path}`, method: 'POST', auth, ...extra }),
      error,
    });
  };
  try {
    const started = Date.now();
    const result = await client.json<T>(path, { body, auth, timeoutMs });
    call({ ms: Date.now() - started });
    return result;
  } catch (error) {
    if (auth || !(error instanceof RemoteError) || error.status !== 401) {
      call({ status: error instanceof RemoteError ? error.status : undefined }, errorText(error));
      throw error;
    }
    void core.nodes.refresh(node);
    try {
      const started = Date.now();
      const result = await client.json<T>(path, { body, auth: true, timeoutMs });
      call({ ms: Date.now() - started, auth: true });
      return result;
    } catch (error) {
      call({ auth: true, status: error instanceof RemoteError ? error.status : undefined }, errorText(error));
      throw error;
    }
  }
}
