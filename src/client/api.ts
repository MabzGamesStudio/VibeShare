// The client's local API (what the GUI calls), as a table of routes on top of
// ClientCore. The daemon mounts it on its HTTP server; the web client answers the same
// routes in a service worker. Browser-safe.
import { API_VERSION } from '../shared/api-version.js';
import type { CommentPostRequest, ExternalPublishRequest, NodeEntry, PublishRequest, Settings } from '../shared/clientapi.js';
import type { ProfileExportField } from '../shared/profile-export.js';
import { MiB, type Manifest, type ManifestMeta } from '../shared/content.js';
import { isDevBuild } from '../shared/node/devbuild.js';
import { base64url, fromBase64url } from '../shared/encoding.js';
import { badRequest, notFound } from '../shared/errors.js';
import type { RouteEntry } from '../shared/node/routes.js';
import type {
  AccountView,
  AutoUploadCreateResponse,
  AutoUploadJob,
  AutoUploadJobInput,
  AutoUploadJobPatch,
  AutoUploadJobsResponse,
  AutoUploadTransformRequest,
  AutoUploadTransformResult,
  Invoice,
  PaymentReceipt,
  Preferences,
  ProviderDownloadQueueAddResponse,
} from '../shared/protocol.js';
import type { CreatorKind } from '../shared/taxonomy.js';
import type { VvshBuildConfig } from '../shared/vvsh-encode.js';
import type { VvshConvertQuote, VvshFile } from '../shared/vvsh.js';
import type { ClientCore } from './core.js';
import { AUTO_UPLOAD_PATCH_FIELDS, signedAutoUploadJob } from './autoUpload.js';
import type { UrlTrackerCheckReport, UrlTrackerStatus } from './urlTracker.js';
import { SCOPES_OF_EVENT } from './bloom.js';
import { formatSeed, parseSeedInfo } from './model.js';
import { listReceipts, recordReceipt, removeReceipt } from './receipts.js';

export interface ApiRequest {
  params: Record<string, string>;
  query: URLSearchParams;
  /** The JSON body ({} when empty); larger bodies than `limit` bytes are refused. */
  json<T = Record<string, unknown>>(limit?: number): Promise<T>;
}

// The client's routes use the same declarative shape as every other server's table;
// only the request type differs (the daemon and the web backend adapt it to the Router).
export type ApiRoute = RouteEntry<ApiRequest>;

/** A finished upload's background work: what the GUI polls `/api/vvsh/session/:id` for. */
interface VvshJobState {
  status: 'running' | 'done' | 'error';
  /** How many times the whole job ran (one automatic retry after a total failure). */
  attempts: number;
  warnings: string[];
  cid?: string;
  manifest?: Manifest;
  listed?: number;
  quote?: VvshConvertQuote;
  error?: string;
  /** Provider-side processing progress, 0–100 (convert mode). */
  progress?: number;
  updatedAt: number;
}

export function clientRoutes(core: ClientCore): ApiRoute[] {
  const { nodes } = core;
  const routes: ApiRoute[] = [];
  const on = (method: ApiRoute['method'], path: string, handler: ApiRoute['handler']) => routes.push({ method, path, handler });
  const node = (request: ApiRequest) => nodes.require(request.params.id);

  /** Resolve an explicitly named node and check it is the kind the operation needs. */
  const nodeOfType = (id: unknown, type: NodeEntry['type'], label: string): NodeEntry => {
    if (typeof id !== 'string' || !id.trim()) throw badRequest(`${label} is required`);
    const entry = nodes.require(id.trim());
    if (entry.type !== type) throw badRequest(`${label} must be a ${type} node`);
    return entry;
  };

  /**
   * The user's account id on an algorithm node for the auto-upload delegation. Key-based
   * accounts know it from their key; an anonymous token account only learns it once the
   * node has created its account, so ask the node (which creates it on first use).
   */
  const algorithmAccountId = async (entry: NodeEntry, client = nodes.client(entry)): Promise<string> => {
    let id: string | undefined;
    try {
      id = await client.accountId();
    } catch {
      id = undefined;
    }
    if (!id) {
      try {
        const result = await client.json<{ account?: { id?: string } }>('/v1/account');
        id = result.account?.id;
      } catch {
        // A node that cannot answer leaves whatever the node entry cached as the last resort.
      }
    }
    return id || entry.accountId || '';
  };

  /**
   * Fetches the node's signed receipt for an invoice and keeps it on this device:
   * the operator's payment request, the client's transfer proof and the credits.
   */
  const saveReceipt = async (entry: NodeEntry, invoiceId: string | undefined): Promise<void> => {
    if (!invoiceId) return;
    try {
      const { receipt } = await nodes
        .client(entry)
        .json<{ receipt: PaymentReceipt }>(`/v1/payments/invoices/${encodeURIComponent(invoiceId)}/receipt`);
      recordReceipt(core.store, receipt);
      core.traces.trace('basic', 'payments', 'receipt kept', { message: invoiceId, data: { node: entry.id } });
    } catch {
      // A node that does not sign receipts (an older build) simply has none to keep.
    }
  };

  // The contract version of this API: both implementations answer it from the one
  // shared constant, so the daemon and the web backend can never disagree.
  on('GET', '/api/version', () => ({ version: API_VERSION }));

  on('GET', '/api/state', () => core.state());
  // Ethereum URL tracking: safe status and a manual due check. The tracker itself never
  // runs when the setting is off, so the check answers an all-zero report without network.
  on('GET', '/api/url-tracker', () => core.urlTracker.status() satisfies UrlTrackerStatus);
  on('POST', '/api/url-tracker/check', async (request) => {
    const body = await request.json<{ force?: boolean }>();
    return core.urlTracker.checkDue({ force: body.force === true }) satisfies Promise<UrlTrackerCheckReport>;
  });

  // Nodes: add by pasting references, remove, reorder, enable/disable, account mode, price limit.
  on('POST', '/api/nodes', async (request) => {
    const body = await request.json<{ text?: string }>();
    if (!body.text?.trim()) throw badRequest('Paste one or more node references');
    return nodes.add(body.text);
  });
  on('GET', '/api/nodes/export', (request) => ({ text: nodes.exportRefs((request.query.get('type') as 'provider') ?? undefined) }));
  on('GET', '/api/nodes/discover', (request) => nodes.discoverPeers(Number(request.query.get('limit') ?? 5)));
  on('PATCH', '/api/nodes/:id', async (request) => {
    const body = await request.json<Partial<NodeEntry>>();
    const updated = nodes.update(request.params.id, body);
    if (body.auth) void nodes.refreshBalance(updated);
    return updated;
  });
  on('DELETE', '/api/nodes/:id', async (request) => {
    await core.removeNode(request.params.id, request.query.get('release') === '1');
    return { ok: true };
  });
  on('POST', '/api/nodes/order', async (request) => {
    const body = await request.json<{ type?: 'provider' | 'algorithm'; ids?: string[] }>();
    if (body.type !== 'provider' && body.type !== 'algorithm') throw badRequest('type is provider or algorithm');
    nodes.reorder(body.type, (body.ids ?? []).map(String));
    return { nodes: nodes.list() };
  });
  on('POST', '/api/nodes/:id/refresh', (request) => nodes.refresh(node(request)));
  on('POST', '/api/nodes/refresh', async () => {
    await nodes.refreshAll();
    return { nodes: nodes.list() };
  });
  on('GET', '/api/nodes/:id/account', async (request) => {
    const entry = node(request);
    const result = await nodes.client(entry).json<{ account: AccountView }>('/v1/account');
    nodes.setBalance(entry.id, result.account.balance, { version: result.account.earned + result.account.spent });
    return result;
  });
  // Downloadable content copies: offer a provider download URLs (with their cid) or base
  // URLs; it pays per download whose bytes hash to the cid exactly.
  on('GET', '/api/nodes/:id/content-urls', (request) => nodes.client(node(request)).json('/v1/content-urls/mine'));
  // Storage tiers: what tier one content is on, its lifecycle, and paying to raise it.
  on('GET', '/api/nodes/:id/tier/:cid', (request) => nodes.client(node(request)).json(`/v1/content/${encodeURIComponent(request.params.cid)}/tier`));
  on('POST', '/api/nodes/:id/tier/:cid', async (request) => {
    const body = await request.json<{ tier?: string; extendDays?: number }>();
    return nodes.client(node(request)).json(`/v1/content/${encodeURIComponent(request.params.cid)}/tier`, { method: 'POST', body });
  });
  // Open storage jobs of a provider — each names the content id it wants stored. The
  // Earn → Provider jobs tab fills its content id field from these.
  on('GET', '/api/nodes/:id/storage-jobs', async (request) => {
    const client = nodes.client(node(request));
    const [offers, mine] = await Promise.all([
      client.json<{ offers: { id: string; cid?: string; title?: string; bytes: number }[] }>('/v1/services/storage/offers'),
      client.json<{ assignments: { id: string; jobId: string; cid?: string; title?: string; bytes: number; status: string; earned?: number }[] }>(
        '/v1/services/storage/assignments'
      ),
    ]);
    const cids = new Map<string, { cid: string; title?: string; bytes: number; jobId: string; source: 'open job' | 'your assignment'; earned?: number }>();
    for (const offer of offers.offers ?? []) {
      if (offer.cid) cids.set(offer.cid, { cid: offer.cid, title: offer.title, bytes: offer.bytes, jobId: offer.id, source: 'open job' });
    }
    // Jobs this account already holds are never in the offers list — they come from the
    // assignments themselves (each names the content it stores).
    for (const assignment of mine.assignments ?? []) {
      if (assignment.cid && !cids.has(assignment.cid)) {
        cids.set(assignment.cid, {
          cid: assignment.cid,
          title: assignment.title,
          bytes: assignment.bytes,
          jobId: assignment.jobId,
          source: 'your assignment',
          earned: assignment.earned ?? 0,
        });
      }
    }
    return { items: [...cids.values()] };
  });
  on('POST', '/api/nodes/:id/content-urls', async (request) => {
    const entry = node(request);
    const body = await request.json<{ items?: { cid?: string; url?: string; baseUrl?: string }[] }>();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) throw badRequest('Add at least one content URL or base URL');
    const results: unknown[] = [];
    for (const item of items) {
      results.push(await nodes.client(entry).json('/v1/content-urls', { body: item }));
    }
    return { results };
  });
  // Pull a copy now — the provider downloads from the offered URL and pays for it. With
  // the dev host below, the whole URL → credits round trip can be tested on one machine.
  on('POST', '/api/nodes/:id/content-urls/fetch', async (request) => {
    const entry = node(request);
    const body = await request.json<{ cid?: string }>();
    return nodes.client(entry).json('/v1/content-urls/fetch', { body: { cid: body.cid } });
  });
  // Provider manual download queue: the Nodes provider section submits URLs for the
  // provider to download (and encode video into .vvsh). Per-URL refusals come back in
  // `skipped`; a missing account or malformed request is still an error.
  on('POST', '/api/nodes/:id/content-queue', async (request) => {
    const entry = nodeOfType(request.params.id, 'provider', 'Provider node');
    const body = await request.json<{ urls?: unknown }>();
    // The provider validates the list and reports per-URL refusals in `skipped`; keep the
    // hand-off transparent so an empty or bad URL is answered the same way it is there.
    if (!Array.isArray(body.urls)) throw badRequest('urls must be a list of http(s) URLs');
    return nodes.client(entry).json<ProviderDownloadQueueAddResponse>('/v1/content/queue', { body: { urls: body.urls } });
  });
  // Auto-upload jobs: an algorithm node runs the schedule, a provider account pays for the
  // downloads, and the user signs a delegation with that provider account's key. The
  // signed job, validate call, job CRUD and run-now go to the algorithm node.
  on('POST', '/api/auto-upload/validate', async (request) => {
    const body = await request.json<{ algorithmNodeId?: string } & AutoUploadTransformRequest>();
    const algorithm = nodeOfType(body.algorithmNodeId, 'algorithm', 'Algorithm node');
    return nodes.client(algorithm).json<AutoUploadTransformResult>('/v1/auto-upload/validate', {
      method: 'POST',
      body: { code: body.code, input: body.input },
      auth: true,
    });
  });
  on('GET', '/api/auto-upload/jobs', (request) => {
    const algorithm = nodeOfType(request.query.get('algorithmNodeId'), 'algorithm', 'Algorithm node');
    return nodes.client(algorithm).json<AutoUploadJobsResponse>('/v1/auto-upload/jobs', { auth: true });
  });
  on('POST', '/api/auto-upload/jobs', async (request) => {
    const body = await request.json<{ algorithmNodeId?: string; providerNodeId?: string } & Omit<AutoUploadJobInput, 'id' | 'providerRef' | 'delegation'>>();
    const algorithm = nodeOfType(body.algorithmNodeId, 'algorithm', 'Algorithm node');
    const provider = nodeOfType(body.providerNodeId, 'provider', 'Provider node');
    if (provider.auth === 'anonymous') {
      throw badRequest('The auto-uploader needs a key-based account on the provider node: choose identity or pseudonym auth for that node');
    }
    const providerClient = nodes.client(provider);
    const key = await providerClient.key();
    const algorithmClient = nodes.client(algorithm);
    const algorithmAccount = await algorithmAccountId(algorithm, algorithmClient);
    const job = signedAutoUploadJob(
      {
        providerId: provider.id,
        providerRef: provider.ref,
        providerAccount: key.id,
        algorithmId: algorithm.id,
        algorithmAccount,
        creators: Array.isArray(body.creators) ? body.creators.map((creator) => String(creator)) : [],
        platforms: body.platforms,
        intervalHours: body.intervalHours,
        count: body.count,
        skipNativeCid: body.skipNativeCid,
        transformer: body.transformer,
        authorized: body.authorized === true,
        enabled: body.enabled,
      },
      key
    );
    return algorithmClient.json<AutoUploadCreateResponse>('/v1/auto-upload/jobs', { method: 'POST', body: job, auth: true });
  });
  on('PATCH', '/api/auto-upload/jobs/:id', async (request) => {
    const body = await request.json<{ algorithmNodeId?: string } & AutoUploadJobPatch>();
    const algorithm = nodeOfType(body.algorithmNodeId, 'algorithm', 'Algorithm node');
    // Provider, account and delegation fields are fixed after creation; forward only the
    // fields the algorithm node allows a job update to change.
    const patch: Record<string, unknown> = {};
    for (const key of AUTO_UPLOAD_PATCH_FIELDS) if (key in body) patch[key] = body[key];
    return nodes.client(algorithm).json<{ job: AutoUploadJob }>(`/v1/auto-upload/jobs/${encodeURIComponent(request.params.id)}`, {
      method: 'PATCH',
      body: patch,
      auth: true,
    });
  });
  on('DELETE', '/api/auto-upload/jobs/:id', (request) => {
    const algorithm = nodeOfType(request.query.get('algorithmNodeId'), 'algorithm', 'Algorithm node');
    return nodes.client(algorithm).json<{ ok: true }>(`/v1/auto-upload/jobs/${encodeURIComponent(request.params.id)}`, {
      method: 'DELETE',
      auth: true,
    });
  });
  on('POST', '/api/auto-upload/jobs/:id/run', async (request) => {
    const body = await request.json<{ algorithmNodeId?: string }>();
    const algorithm = nodeOfType(body.algorithmNodeId, 'algorithm', 'Algorithm node');
    return nodes.client(algorithm).json<{ job: AutoUploadJob }>(`/v1/auto-upload/jobs/${encodeURIComponent(request.params.id)}/run`, {
      method: 'POST',
      body: {},
      auth: true,
    });
  });
  // Developer builds only: a static data host on the provider, so a full or base URL can
  // be offered and fetched locally. Production builds do not carry these endpoints.
  on('GET', '/api/dev/info', () => ({ dev: isDevBuild() }));
  on('GET', '/api/nodes/:id/dev-host', (request) => nodes.client(node(request)).json('/v1/dev/host'));
  on('POST', '/api/nodes/:id/dev-host', async (request) => {
    const entry = node(request);
    const body = await request.json<{ cid?: string; data?: string }>(64 * 1024 * 1024);
    const data = fromBase64url(String(body.data ?? ''));
    return nodes.client(entry).json(`/v1/dev/host/${encodeURIComponent(String(body.cid ?? ''))}`, { method: 'PUT', raw: data });
  });
  on('GET', '/api/nodes/:id/payments', (request) => nodes.client(node(request)).json('/v1/payments', { auth: false }));
  on('POST', '/api/nodes/:id/invoices', async (request) => {
    const body = await request.json<{ method?: string; credits?: number }>();
    const entry = node(request);
    const path = `/v1/payments/${encodeURIComponent(String(body.method))}/invoices`;
    const client = nodes.client(entry);
    const started = Date.now();
    const invoice = await client.json<Invoice>(path, {
      body: { credits: body.credits },
    });
    core.traces.trace('dependency', 'payments', `POST /v1/payments/${String(body.method)}/invoices`, {
      message: entry.name,
      data: core.traces.summarize({ node: entry.id, url: `${client.url}${path}`, method: 'POST', ms: Date.now() - started, credits: body.credits }),
    });
    // The operator's payment request is a receipt of its own — kept on this device.
    await saveReceipt(entry, invoice.id);
    return invoice;
  });
  on('GET', '/api/nodes/:id/invoices/:invoice', (request) =>
    nodes.client(node(request)).json<Invoice>(`/v1/payments/invoices/${encodeURIComponent(request.params.invoice)}`)
  );
  on('POST', '/api/nodes/:id/claim', async (request) => {
    const entry = node(request);
    const { method, ...rest } = await request.json<Record<string, unknown> & { method?: string }>();
    const path = `/v1/payments/${encodeURIComponent(String(method))}/claim`;
    const client = nodes.client(entry);
    const started = Date.now();
    const result = await client.json<{ balance: number; version?: number }>(path, {
      body: rest,
      timeoutMs: 30000,
    });
    nodes.setBalance(entry.id, result.balance, { version: result.version });
    core.traces.trace('dependency', 'payments', `POST /v1/payments/${String(method)}/claim`, {
      message: entry.name,
      data: core.traces.summarize({ node: entry.id, url: `${client.url}${path}`, method: 'POST', ms: Date.now() - started, balance: result.balance }),
    });
    // Save what the node granted (and the transfer proof) as the receipt for this payment.
    await saveReceipt(entry, typeof rest.invoiceId === 'string' ? rest.invoiceId : undefined);
    return result;
  });
  // Receipts: the payment requests this device has seen and the credits they bought.
  on('GET', '/api/receipts', () => ({ receipts: listReceipts(core.store) }));
  on('DELETE', '/api/receipts/:id', (request) => ({ removed: removeReceipt(core.store, request.params.id) }));

  // Whether the algorithm search nodes know a content id: Earn only accepts a provider's
  // job for content at least one of them can vouch for.
  on('POST', '/api/lookup', async (request) => {
    const body = await request.json<{ ids?: string[] }>();
    const ids = (body.ids ?? []).slice(0, 50).map(String);
    const known: Record<string, boolean> = {};
    for (const id of ids) known[id] = false;
    for (const algorithm of nodes.list().filter((entry) => entry.type === 'algorithm' && entry.enabled)) {
      if (Object.values(known).every(Boolean)) break;
      try {
        const answer = await nodes.client(algorithm).json<{ items: { id?: string; status?: string }[] }>('/v1/lookup', { body: { ids } });
        for (const item of answer.items ?? []) {
          // 'unknown' is the node never having heard of it; anything else means it exists.
          if (item.id && item.status && item.status !== 'unknown' && item.id in known) known[item.id] = true;
        }
      } catch {
        // This node is not answering right now — the next one may know.
      }
    }
    return { known };
  });

  // Discovery
  on('POST', '/api/feed', async (request) => {
    const body = await request.json<{ cursor?: string; seed?: string; formats?: Preferences['formats'] }>();
    const preferences = body.formats?.length ? { ...core.settings.preferences, formats: body.formats } : core.settings.preferences;
    return core.collect('feed', { preferences, seed: body.seed }, body.cursor);
  });
  on('POST', '/api/search', async (request) => {
    const body = await request.json<{ query?: string; filters?: Preferences & { creator?: string; platform?: string }; sort?: string; cursor?: string; seed?: string; trace?: string }>();
    const given = Object.entries(body.filters ?? {}).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length));
    const filters = { ...core.settings.preferences, ...Object.fromEntries(given) };
    return core.collect(
      'search',
      { query: String(body.query ?? ''), filters, sort: body.sort, seed: body.seed, trace: body.trace },
      body.cursor
    );
  });
  on('POST', '/api/browse', async (request) => core.browse(await request.json()));
  // Content played from outside the network: nodes reward reports of ids they did not have.
  on('POST', '/api/report', async (request) => {
    const body = await request.json<{ id?: string }>();
    if (!body.id) throw badRequest('id is required');
    return core.report(String(body.id));
  });
  on('POST', '/api/claim', async (request) => {
    const body = await request.json<{ id?: string; source?: string; metrics?: Record<string, number>; publishedAt?: string }>();
    if (!body.id || !body.metrics) throw badRequest('id and metrics are required');
    return core.claim(String(body.id), body.metrics, body.source, body.publishedAt);
  });
  on('POST', '/api/subscriptions/feed', async (request) => {
    const body = await request.json<{ cursor?: string }>();
    return core.browse({ source: 'subscriptions', cursor: body.cursor });
  });
  on('GET', '/api/content/:id', (request) => core.content(request.params.id));
  on('GET', '/api/creators/:id', (request) => core.creator(request.params.id));

  // Comments on a content page: the hash-chained history the node holds (the GUI verifies
  // it itself), and writing to it — a comment, a reply, an edit, a vote, a removal ask.
  on('GET', '/api/comments/:id', (request) =>
    core.comments(request.params.id, {
      order: request.query.get('order') ?? undefined,
      offset: Number(request.query.get('offset') ?? 0) || 0,
      limit: Number(request.query.get('limit') ?? 0) || undefined,
    })
  );
  on('POST', '/api/comments/:id', async (request) => core.comment(request.params.id, await request.json<CommentPostRequest>()));
  on('POST', '/api/comments/:id/:comment/vote', async (request) => {
    const body = await request.json<{ vote?: number }>();
    const vote = body.vote === 1 || body.vote === -1 ? body.vote : 0;
    return core.voteComment(request.params.id, request.params.comment, vote);
  });
  on('POST', '/api/comments/:id/:comment/remove', (request) => core.removeComment(request.params.id, request.params.comment));

  // Creators: searching them (Explore), linking their platform accounts (proven with the
  // creator key), and suggesting content that is related to one.
  on('GET', '/api/creators', (request) => core.searchCreators(request.query.get('q') ?? '', (request.query.get('kind') as CreatorKind | 'group' | null) ?? undefined));
  on('GET', '/api/groups/:id', (request) => core.group(request.params.id));
  on('GET', '/api/topics', (request) => core.searchTopics(request.query.get('q') ?? ''));
  on('GET', '/api/topics/:id', (request) => core.topic(request.params.id));
  // A client brings a topic: the node keeps it under the hash of its name.
  on('POST', '/api/topics', async (request) => {
    const body = await request.json<{ nodeId?: string; name?: string; description?: string }>();
    return core.createTopic(nodes.require(String(body.nodeId ?? '')), { name: String(body.name ?? ''), description: body.description });
  });
  // Changes to a group (members, name, description, links, icon) the user asks for.
  on('POST', '/api/groups/suggestions', async (request) => {
    const body = await request.json<{
      nodeId?: string;
      group?: string;
      add?: string[];
      remove?: string[];
      name?: string;
      description?: string;
      links?: string[];
      icon?: string;
      reason?: string;
    }>();
    const { nodeId, group, ...rest } = body;
    return core.suggestGroup(nodes.require(String(nodeId ?? '')), String(group ?? ''), rest);
  });
  on('GET', '/api/groups/suggestions/:id', (request) => core.myGroupSuggestions(node(request)));
  // A topic description or icon the user suggests.
  on('POST', '/api/topics/suggestions', async (request) => {
    const body = await request.json<{ nodeId?: string; topic?: string; description?: string; icon?: string; reason?: string }>();
    const { nodeId, topic, ...rest } = body;
    return core.suggestTopic(nodes.require(String(nodeId ?? '')), String(topic ?? ''), rest);
  });
  on('GET', '/api/topics/suggestions/:id', (request) => core.myTopicSuggestions(node(request)));
  on('PUT', '/api/creators/accounts', async (request) => {
    const body = await request.json<{
      nodeId?: string;
      creator?: string;
      accounts?: { platform: string; handle: string; url?: string; creator?: string; subscribers?: number }[];
      name?: string;
      kind?: string;
      sign?: boolean;
      symmetric?: boolean;
    }>();
    return core.linkCreatorAccounts(nodes.require(String(body.nodeId ?? '')), body);
  });
  // Sending credits to another account of one node: the amount and the recipient as the
  // user typed it (a vk2… key, a creator id like yt:…, or a link to one).
  on('POST', '/api/credits/transfer', async (request) => {
    const body = await request.json<{ nodeId?: string; to?: string; amount?: number }>();
    const transfer = await core.transferCredits({ nodeId: String(body.nodeId ?? ''), to: String(body.to ?? ''), amount: Math.round(Number(body.amount)) });
    return { transfer };
  });
  on('GET', '/api/account-links/:id', (request) => core.myAccountLinks(node(request)));
  on('POST', '/api/creator-suggestions', async (request) => {
    const body = await request.json<{
      nodeId?: string;
      creator?: string;
      id?: string;
      message?: string;
      title?: string;
      platform?: string;
      metrics?: Record<string, number>;
    }>();
    return core.suggestCreatorContent(nodes.require(String(body.nodeId ?? '')), String(body.creator ?? ''), body);
  });
  on('GET', '/api/creator-suggestions/:id', (request) => core.myCreatorSuggestions(node(request)));
  on('POST', '/api/creator-icons', async (request) => {
    const body = await request.json<{ nodeId?: string; creator?: string; icon?: string }>();
    return core.suggestCreatorIcon(nodes.require(String(body.nodeId ?? '')), String(body.creator ?? ''), String(body.icon ?? ''));
  });
  on('GET', '/api/creator-icons/:id', (request) => core.myIconSuggestions(node(request)));

  // Contributions to algorithm nodes (they pay credits for these)
  on('POST', '/api/vote', async (request) => {
    const body = await request.json<{ nodeId?: string; id?: string; vote?: number }>();
    const entry = nodes.require(String(body.nodeId));
    return nodes.client(entry).json<{ credited: number }>('/v1/votes', { body: { id: body.id, vote: body.vote } });
  });
  on('GET', '/api/vote/:id', (request) =>
    nodes.client(node(request)).json(`/v1/votes/${encodeURIComponent(request.query.get('content') ?? '')}`)
  );
  on('POST', '/api/suggest', async (request) => {
    const body = await request.json<{ nodeId?: string; id?: string; kind?: string; value?: string; reason?: string; timestamp?: number; platform?: string }>();
    const entry = nodes.require(String(body.nodeId));
    const { nodeId: _node, ...rest } = body;
    return nodes.client(entry).json<{ status: string }>('/v1/suggestions', { body: rest });
  });
  // Missing data suggestions to a content provider node (sources, duplicates, absent data).
  on('POST', '/api/suggest/provider', async (request) => {
    const body = await request.json<{ nodeId?: string; id?: string; kind?: string; sources?: { platform: string; url: string }[]; duplicateOf?: string; note?: string }>();
    const entry = nodes.require(String(body.nodeId));
    const { nodeId: _node, ...rest } = body;
    return nodes.client(entry).json('/v1/suggestions', { body: rest });
  });
  on('GET', '/api/contributions', () => core.contributions());

  // Subscriptions
  on('GET', '/api/subscriptions', () => ({ subscriptions: core.store.data.data.subscriptions }));
  on('POST', '/api/subscriptions', async (request) => core.subscribe(await request.json()));
  on('DELETE', '/api/subscriptions/:id', (request) => core.unsubscribe(request.params.id));
  // A creator icon cached onto its subscription record: the carousel shows it on every
  // later visit without asking the nodes for it again.
  on('PATCH', '/api/subscriptions/:id', async (request) => {
    const body = await request.json<{ icon?: string }>();
    const entry = core.store.data.data.subscriptions.find((subscription) => subscription.id === request.params.id);
    if (!entry) throw notFound('No such subscription');
    if (body.icon) entry.icon = String(body.icon).slice(0, 400_000);
    core.store.changed();
    return { subscription: entry };
  });

  // Publishing (uploads arrive through a route of each host: files or browser memory)
  on('POST', '/api/publish', async (request) => core.publisher.publish(await request.json<PublishRequest>(2 * MiB)));
  // The content id an upload will have, computed before publishing (fills the suggest form).
  on('POST', '/api/publish/preview', async (request) => core.previewPublish(await request.json<PublishRequest>(2 * MiB)));
  // Pulls the data behind a URL into this client as a file to publish (the id is computed here).
  on('POST', '/api/upload/url', async (request) => {
    const body = await request.json<{ url?: string }>();
    if (!body.url) throw badRequest('url is required');
    return core.uploadFromUrl(String(body.url));
  });
  // Fetch content from a link a provider offered; accepted only on an exact cid match.
  on('POST', '/api/content-link', async (request) => {
    const body = await request.json<{ url?: string; cid?: string }>();
    if (!body.url || !body.cid) throw badRequest('url and cid are required');
    return core.fetchContentLink(String(body.url), String(body.cid));
  });
  on('POST', '/api/publish/external', async (request) => core.publisher.publishExternal(await request.json<ExternalPublishRequest>(2 * MiB)));
  on('GET', '/api/jobs', () => ({ jobs: core.publisher.listJobs() }));
  on('GET', '/api/jobs/:id', (request) => core.publisher.getJob(request.params.id));
  on('PATCH', '/api/jobs/:id', async (request) => core.publisher.patchJob(request.params.id, await request.json<{ retries?: unknown }>()));
  on('POST', '/api/jobs/:id/retry', (request) => core.publisher.retryJob(request.params.id));
  on('DELETE', '/api/jobs/:id', (request) => core.publisher.deleteJob(request.params.id));

  // Library and history
  on('GET', '/api/library', () => ({ published: core.store.data.data.library, history: core.store.data.data.history }));
  // Taking one item out of the published library this device keeps ("delete locally").
  on('DELETE', '/api/library/:id', (request) => core.removePublished(request.params.id));
  // Asking the chosen nodes to remove or hide one content — each answers for itself.
  on('POST', '/api/removals', async (request) => core.requestRemoval(await request.json<{ nodeIds: string[]; id: string; message?: string }>()));
  on('POST', '/api/history', async (request) => core.remember(await request.json()));
  on('DELETE', '/api/history', () => core.forgetHistory());
  // Search history: what the search bar suggests from — viewable and clearable in History
  on('GET', '/api/search-history', () => ({ items: core.searchHistoryItems() }));
  on('DELETE', '/api/search-history', async (request) =>
    core.clearSearchHistory((await request.json<{ query?: string }>().catch(() => ({ query: undefined }))).query)
  );
  // Toast messages: saved on request (Settings → History → Toast messages) and just as
  // searchable and deletable as the histories above.
  on('GET', '/api/toasts', (request) => core.toastsItems(request.query.get('q') ?? undefined));
  on('POST', '/api/toasts', async (request) => core.rememberToast(await request.json<{ text?: string; kind?: string; at?: string }>()));
  on('DELETE', '/api/toasts', () => core.forgetToasts());
  on('DELETE', '/api/toasts/:id', (request) => core.forgetToasts(request.params.id));
  // Saved cids and the collections the user sorts them into (a cid may be in several)
  on('GET', '/api/saved', () => core.savedState());
  on('POST', '/api/saved', async (request) => core.saveCid(await request.json()));
  on('PATCH', '/api/saved/:id', async (request) => core.assignSavedCid(request.params.id, await request.json()));
  on('DELETE', '/api/saved/:id', (request) => core.unsaveCid(request.params.id));
  on('POST', '/api/cid-collections', async (request) => core.addCidCollection(await request.json()));
  on('PATCH', '/api/cid-collections/:id', async (request) => core.renameCidCollection(request.params.id, await request.json()));
  on('DELETE', '/api/cid-collections/:id', (request) => core.removeCidCollection(request.params.id));

  // Seen-content bloom filters: what was selected, what was previewed on screen, and the
  // copy whose bits go to search algorithm nodes (so they stop suggesting what collides).
  on('GET', '/api/bloom', () => core.bloomStatus());
  on('POST', '/api/bloom/mark', async (request) => {
    const body = await request.json<{ scope?: string; id?: string; contentId?: string; link?: string }>();
    if (body.scope === 'selected') return { added: core.blooms.mark(body, SCOPES_OF_EVENT.selected) };
    return core.markPreviewed(body);
  });
  on('POST', '/api/bloom/reset', async (request) => core.resetBloom(String((await request.json<{ scope?: string }>()).scope ?? '')));
  // Keeping the filter on a search node for a while: the node sets the prices and durations.
  on('GET', '/api/bloom/offers/:id', (request) => core.bloomOffers(node(request)));
  on('POST', '/api/bloom/storage/:id', async (request) =>
    core.buyBloomStorage(node(request), String((await request.json<{ tier?: string }>()).tier ?? ''))
  );
  on('DELETE', '/api/bloom/storage/:id', (request) => core.dropBloomStorage(node(request)));
  // The account filter: the much larger copy kept long term on search nodes. The settings
  // button submits it (to every search node at once, or one), the job redoes that on its
  // schedule, and any of them can drop what a node keeps.
  on('GET', '/api/bloom/account/:id', (request) => core.accountFilterState(node(request)));
  on('POST', '/api/bloom/account', async () => ({ results: await core.submitAccountFilters() }));
  on('POST', '/api/bloom/account/:id', async (request) => core.submitAccountFilter(node(request)));
  on('DELETE', '/api/bloom/account/:id', (request) => core.dropAccountFilter(node(request)));

  // .vvsh verifiable video streams. The video goes up in pieces — never one huge body —
  // then either this client calculates and publishes the stream, or the provider does.
  on('GET', '/api/vvsh/encoder', () => core.encoderInfo());
  const vvshSessions = new Map<
    string,
    {
      mode: 'publish' | 'convert';
      nodeId: NodeEntry;
      options: {
        name: string;
        totalSeconds: number;
        config?: VvshBuildConfig;
        meta?: ManifestMeta;
        sourceMime?: string;
        previews?: string[];
        encoder?: 'ffmpeg';
        sources?: string[];
        algorithms?: string[];
        sign?: boolean;
        thumbnail?: string;
        createdAt?: string;
      };
      pieces: (Uint8Array | undefined)[];
      bytes: number;
    }
  >();
  const concatBytes = (pieces: (Uint8Array | undefined)[]): Uint8Array => {
    const parts = pieces.filter((piece): piece is Uint8Array => Boolean(piece));
    const out = new Uint8Array(parts.reduce((total, piece) => total + piece.length, 0));
    let at = 0;
    for (const piece of parts) {
      out.set(piece, at);
      at += piece.length;
    }
    return out;
  };

  on('POST', '/api/vvsh/session', async (request) => {
    const body = await request.json<{
      mode?: string;
      nodeId?: string;
      name?: string;
      totalSeconds?: number;
      config?: VvshBuildConfig;
      meta?: ManifestMeta;
      sourceMime?: string;
      previews?: string[];
      encoder?: 'ffmpeg';
      sources?: string[];
      algorithms?: string[];
      sign?: boolean;
      thumbnail?: string;
      createdAt?: string;
    }>();
    const mode = body.mode === 'convert' ? 'convert' : 'publish';
    const jobId = `${mode}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    vvshSessions.set(jobId, {
      mode,
      nodeId: nodes.require(String(body.nodeId ?? '')),
      options: {
        name: String(body.name ?? 'video.vvsh'),
        totalSeconds: Number(body.totalSeconds ?? 0),
        config: body.config,
        meta: body.meta,
        sourceMime: body.sourceMime,
        previews: body.previews,
        encoder: body.encoder,
        sources: body.sources,
        algorithms: body.algorithms,
        sign: body.sign,
        thumbnail: body.thumbnail,
        createdAt: body.createdAt,
      },
      pieces: [],
      bytes: 0,
    });
    return { jobId };
  });

  on('POST', '/api/vvsh/session/:id/piece', async (request) => {
    const session = vvshSessions.get(String(request.params.id));
    if (!session) throw notFound('No such vvsh upload');
    const body = await request.json<{ data?: string; index?: number }>(5 * MiB);
    const piece = fromBase64url(String(body.data ?? ''));
    if (!piece.length) throw badRequest('The piece carries no bytes');
    const index = Number(body.index ?? -1);
    if (Number.isInteger(index) && index >= 0) {
      if (index > 100_000) throw badRequest('Piece index is outside the upload');
      const previous = session.pieces[index];
      if (previous) {
        if (previous.length !== piece.length || previous.some((byte, at) => byte !== piece[at])) {
          throw badRequest('A different piece was already uploaded at this index');
        }
        return { bytes: session.bytes, duplicate: true };
      }
      session.pieces[index] = piece;
    } else {
      session.pieces.push(piece);
    }
    session.bytes = session.pieces.reduce((total, part) => total + (part?.length ?? 0), 0);
    return { bytes: session.bytes };
  });

  // Finishing starts the heavy work (encoding and uploading to the provider) as a
  // background job and answers at once — a large upload never holds one HTTP request
  // open. The GUI polls the session below. If the job fails entirely it is retried once,
  // with a warning kept for the GUI to show; only a second failure ends the job.
  const vvshJobs = new Map<string, VvshJobState>();
  const vvshJobView = (id: string, job: VvshJobState) => ({
    jobId: id,
    status: job.status,
    attempts: job.attempts,
    warnings: job.warnings,
    cid: job.cid,
    manifest: job.manifest,
    listed: job.listed,
    quote: job.quote,
    error: job.error,
    progress: job.progress,
  });

  on('GET', '/api/vvsh/session/:id', (request) => {
    const id = String(request.params.id);
    const job = vvshJobs.get(id);
    if (!job) throw notFound('No such vvsh upload');
    return vvshJobView(id, job);
  });

  on('POST', '/api/vvsh/session/:id/finish', async (request) => {
    const id = String(request.params.id);
    const existing = vvshJobs.get(id);
    if (existing) return vvshJobView(id, existing);
    const session = vvshSessions.get(id);
    if (!session) throw notFound('No such vvsh upload');
    vvshSessions.delete(id);
    if (Array.from({ length: session.pieces.length }, (_, at) => session.pieces[at]).some((piece) => !piece)) {
      throw badRequest('The video is not fully uploaded');
    }
    const source = concatBytes(session.pieces);
    session.pieces.length = 0;
    for (const [key, job] of vvshJobs) if (job.status !== 'running' && Date.now() - job.updatedAt > 3_600_000) vvshJobs.delete(key);
    const job: VvshJobState = { status: 'running', attempts: 0, warnings: [], updatedAt: Date.now() };
    vvshJobs.set(id, job);
    const work = (): Promise<{ cid: string; manifest: Manifest; listed: number; quote?: VvshConvertQuote; warnings?: string[] }> =>
      session.mode === 'publish'
        ? core.publishVvshStream(session.nodeId, source, session.options)
        : core.convertVvshOn(session.nodeId, {
            data: source,
            ...session.options,
            onProgress: (percent) => {
              job.progress = percent;
              job.updatedAt = Date.now();
            },
          });
    void (async () => {
      for (let attempt = 1; attempt <= 2; attempt++) {
        job.attempts = attempt;
        job.updatedAt = Date.now();
        try {
          const result = await work();
          job.status = 'done';
          job.cid = result.cid;
          job.manifest = result.manifest;
          job.listed = result.listed;
          job.quote = result.quote;
          if (result.warnings?.length) job.warnings.push(...result.warnings);
          job.updatedAt = Date.now();
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (attempt === 1) {
            job.warnings.push(`The upload failed (${message}). Retrying once.`);
            continue;
          }
          job.status = 'error';
          job.error = message;
          job.updatedAt = Date.now();
        }
      }
    })();
    return vvshJobView(id, job);
  });

  on('POST', '/api/vvsh/quote', async (request) => {
    const body = await request.json<{ nodeId?: string; bytes?: number; totalSeconds?: number; config?: VvshBuildConfig }>();
    return core.quoteVvshConvert(nodes.require(String(body.nodeId ?? '')), {
      bytes: Number(body.bytes ?? 0),
      totalSeconds: Number(body.totalSeconds ?? 0),
      config: body.config,
    });
  });

  on('POST', '/api/vvsh/chunk', async (request) => {
    const body = await request.json<{
      nodeId?: string;
      root?: string;
      chunkCount?: number;
      /** Older players sent the whole file; keep accepting that request shape. */
      file?: VvshFile;
      index?: number;
      rendition?: string;
      from?: { hash: string; depth: number };
    }>();
    const chunk = await core.vvshChunk(
      nodes.require(String(body.nodeId ?? '')),
      {
        root: String(body.root ?? body.file?.root ?? ''),
        chunkCount: Number(body.chunkCount ?? body.file?.meta.chunkCount ?? 0),
        from: body.from,
      },
      Number(body.index ?? 0),
      String(body.rendition ?? '')
    );
    return { data: base64url(chunk.data), frames: chunk.frames, path: chunk.path, pathDepth: chunk.pathDepth };
  });

  on('POST', '/api/vvsh/export', async (request) => {
    const body = await request.json<{ nodeId?: string; file?: VvshFile; rendition?: string; name?: string }>();
    const data = await core.exportVvsh(nodes.require(String(body.nodeId ?? '')), body.file as VvshFile, String(body.rendition ?? ''));
    return { data: base64url(data), name: body.name ?? 'video' };
  });

  on('POST', '/api/vvsh/object', async (request) => {
    const body = await request.json<{ nodeId?: string; hash?: string }>();
    const data = await core.vvshObject(nodes.require(String(body.nodeId ?? '')), String(body.hash ?? ''));
    return { data: base64url(data) };
  });

  on('PUT', '/api/vvsh/object', async (request) => {
    const body = await request.json<{ nodeId?: string; hash?: string; data?: string }>(8 * MiB);
    await core.storeVvshObject(nodes.require(String(body.nodeId ?? '')), String(body.hash ?? ''), fromBase64url(String(body.data ?? '')));
    return { ok: true };
  });

  on('POST', '/api/vvsh/manifest', async (request) => {
    const body = await request.json<{ nodeId?: string; manifest?: Record<string, unknown>; algorithms?: string[]; sign?: boolean; thumbnail?: string; sources?: string[] }>();
    return core.commitVvshStream(nodes.require(String(body.nodeId ?? '')), body.manifest as never, {
      algorithms: body.algorithms,
      sign: body.sign,
      thumbnail: body.thumbnail,
      sources: body.sources,
    });
  });

  // Settings, identity, cache
  on('PATCH', '/api/settings', async (request) => core.updateSettings(await request.json<Partial<Settings>>()));
  // Profiles (each keeps its own nodes, settings, history and client id)
  on('GET', '/api/profiles', () => ({ profiles: core.profileSummaries(), active: core.store.data.data.activeProfile }));
  on('POST', '/api/profiles', async (request) => ({ profiles: await core.createProfile(await request.json()) }));
  // Import before the parameter routes so `/api/profiles/import` is never read as an id.
  on('POST', '/api/profiles/import', async (request) => {
    const body = await request.json<{ envelope?: unknown }>();
    return core.importProfile(body.envelope);
  });
  // Opens a hidden profile: the only way to one is its username and password.
  on('POST', '/api/profiles/unlock', async (request) => core.unlockHidden(await request.json()));
  on('PATCH', '/api/profiles/:id', async (request) => ({ profiles: await core.updateProfile({ ...(await request.json()), id: request.params.id }) }));
  on('DELETE', '/api/profiles/:id', async (request) => ({ profiles: await core.deleteProfile(request.params.id, await request.json()) }));
  on('POST', '/api/profiles/:id/switch', async (request) => core.switchProfile({ ...(await request.json()), id: request.params.id }));
  on('POST', '/api/profiles/:id/export', async (request) => {
    const body = await request.json<{ fields?: ProfileExportField[]; username?: string; password?: string }>();
    return { envelope: await core.exportProfile(request.params.id, body) };
  });
  on('GET', '/api/identity/export', () => ({
    seed: formatSeed(core.store.identity.seed, core.store.identity.algorithm),
    id: core.store.identity.id,
    algorithm: core.store.identity.algorithm,
  }));
  on('POST', '/api/identity/import', async (request) => {
    const body = await request.json<{ seed?: string }>();
    try {
      const { seed, algorithm } = parseSeedInfo(String(body.seed ?? ''));
      return core.restoreIdentity(seed, algorithm);
    } catch (error) {
      throw badRequest((error as Error).message);
    }
  });
  on('GET', '/api/cache', () => ({ ...core.cache.usage(), limit: core.settings.cacheMiB * MiB }));
  on('DELETE', '/api/cache', async () => {
    await core.cache.clear();
    return core.cache.usage();
  });
  // One content's cached chunks ("delete locally"): its manifest lists them.
  on('DELETE', '/api/cache/:id', (request) => core.dropCachedContent(request.params.id));

  return routes;
}

/** One route of the client API as plain data: its method and its literal path. */
export interface RoutePath {
  method: ApiRoute['method'];
  path: string;
}

/**
 * The whole route table as data ({method, path}), for tooling and drift tests that must
 * not build a ClientCore. Routes touch the core only inside their handlers, so a stub
 * stands in while the table is built — a route that ever wires to the core eagerly
 * throws here, loudly, instead of silently listing the wrong thing.
 */
export function clientRoutePaths(): RoutePath[] {
  const stub: unknown = new Proxy(() => undefined, { get: () => stub, apply: () => stub });
  return clientRoutes(stub as ClientCore).map(({ method, path }) => ({ method, path }));
}
