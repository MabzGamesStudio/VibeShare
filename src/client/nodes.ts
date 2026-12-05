import type { AccountResponse, AuthMode, NodeEntry } from '../shared/clientapi.js';
import { RemoteError, type Transport } from '../shared/remote.js';
import { log } from '../shared/node/log.js';
import { NodeClient, type RequestResult } from '../shared/nodeclient.js';
import { formatNodeRef, parseNodeRef, parseNodeRefs, type NodeType } from '../shared/noderef.js';
import type { ProviderInfo, AlgorithmInfo } from '../shared/protocol.js';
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
    });
    if (node.info) client.info = node.info;
    this.clients.set(node.id, { auth: node.auth, client });
    return client;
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
    if (result.balance !== undefined && result.balance !== node.balance) {
      node.balance = result.balance;
      material = true;
    }
    if (material) this.changed();
  }

  /** Forgets cached sessions (after the identity changed). */
  resetSessions(): void {
    this.clients.clear();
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
    }
    if ('maxPrice' in patch) {
      const value = patch.maxPrice;
      node.maxPrice = value === null || value === undefined || Number.isNaN(Number(value)) ? undefined : Math.max(0, Number(value));
    }
    this.changed();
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
      const response = await this.client(node).json<AccountResponse>('/v1/account');
      node.balance = response.account.balance;
      node.accountId = response.account.id;
      this.changed();
    } catch (error) {
      log.debug(`Balance of ${node.name}: ${errorText(error)}`);
    }
  }

  setBalance(nodeId: string, balance: number | undefined): void {
    const node = this.get(nodeId);
    if (node && balance !== undefined && node.balance !== balance) {
      node.balance = balance;
      this.changed();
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
        if (typeof candidate !== 'string' || candidate.length > 2048) continue;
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
