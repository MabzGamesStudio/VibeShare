// Credits: the reports and claims a user's activity earns from the nodes — content ids
// played from outside the network, platform popularity numbers — and the log of what
// the user contributed (suggestions, submissions) the nodes pay for. One collaborator
// of ClientCore; browser-safe.
import type { NodeEntry } from '../shared/clientapi.js';
import type { ClaimResponse, CreditTransferResult } from '../shared/protocol.js';
import { RemoteError } from '../shared/remote.js';
import { errorText } from './nodes.js';
import type { ClientCore } from './core.js';

/** Reports and claims the client's activity to the nodes, for one client. */
export class Credits {
  constructor(private readonly core: ClientCore) {}

  /**
   * Reports a content id or link the client played from outside the network. Algorithm
   * nodes answer first: when one already knows the content (including one that just
   * recommended it), it is not new information, so providers are not asked to reward an
   * echo of that result. Genuinely new outside discoveries still go to every node.
   */
  async report(id: string): Promise<{ nodes: { node: string; name: string; known?: boolean; credited?: number; error?: string }[] }> {
    const reportOne = async (entry: NodeEntry) => {
      const client = this.core.nodes.client(entry);
      const started = Date.now();
      try {
        const result = await client.json<{ known: boolean; credited: number }>('/v1/reports', { body: { id } });
        this.core.traces.trace('dependency', 'core', 'POST /v1/reports', {
          message: entry.name,
          data: this.core.traces.summarize({ node: entry.id, url: `${client.url}/v1/reports`, method: 'POST', ms: Date.now() - started, credited: result.credited }),
        });
        return { node: entry.id, name: entry.name, ...result };
      } catch (error) {
        this.core.traces.trace('dependency', 'core', 'POST /v1/reports', {
          message: entry.name,
          data: this.core.traces.summarize({ node: entry.id, url: `${client.url}/v1/reports`, method: 'POST', ms: Date.now() - started, status: error instanceof RemoteError ? error.status : undefined }),
          error: errorText(error),
        });
        return { node: entry.id, name: entry.name, error: errorText(error) };
      }
    };
    const algorithms = await Promise.all(this.core.nodes.active('algorithm').map(reportOne));
    const alreadyKnown = algorithms.some((result) => 'known' in result && result.known);
    const providers = await Promise.all(
      this.core.nodes.active('provider').map(async (entry) =>
        alreadyKnown ? { node: entry.id, name: entry.name, known: true, credited: 0 } : reportOne(entry)
      )
    );
    return { nodes: [...algorithms, ...providers] };
  }

  /**
   * Reports platform popularity numbers (views, likes, comments, subscribers…) the
   * client saw for the content to every algorithm node; each pays for the numbers it
   * did not already have, times its per-source credit multipliers.
   */
  async claim(
    id: string,
    metrics: Record<string, number>,
    source?: string,
    publishedAt?: string
  ): Promise<{ nodes: { node: string; name: string; newInfo?: boolean; credited?: number; multiplier?: number; updated?: string[]; error?: string }[] }> {
    const results = await Promise.all(
      this.core.nodes.active('algorithm').map(async (entry) => {
        const client = this.core.nodes.client(entry);
        const started = Date.now();
        try {
          const result = await client.json<ClaimResponse>('/v1/claims', { body: { id, metrics, source, publishedAt } });
          this.core.traces.trace('dependency', 'core', 'POST /v1/claims', {
            message: entry.name,
            data: this.core.traces.summarize({ node: entry.id, url: `${client.url}/v1/claims`, method: 'POST', ms: Date.now() - started, credited: result.credited, multiplier: result.multiplier }),
          });
          return { node: entry.id, name: entry.name, ...result };
        } catch (error) {
          this.core.traces.trace('dependency', 'core', 'POST /v1/claims', {
            message: entry.name,
            data: this.core.traces.summarize({ node: entry.id, url: `${client.url}/v1/claims`, method: 'POST', ms: Date.now() - started, status: error instanceof RemoteError ? error.status : undefined }),
            error: errorText(error),
          });
          return { node: entry.id, name: entry.name, error: errorText(error) };
        }
      })
    );
    return { nodes: results };
  }
  /**
   * Sends credits to another account of one node. `to` is the recipient as the user pasted
   * it (a vk1… key, a creator id like yt:…, or a link to one); the node resolves creator
   * ids through its catalog and rejects the transfer when nothing matches.
   */
  async transfer(request: { nodeId: string; to: string; amount: number }): Promise<CreditTransferResult> {
    const entry = this.core.nodes.require(request.nodeId);
    const started = Date.now();
    try {
      const answer = await this.core.nodes.client(entry).json<{ transfer: CreditTransferResult }>('/v1/credits/transfer', {
        body: { to: request.to, amount: request.amount },
      });
      this.core.traces.trace('basic', 'core', 'credits sent', {
        message: entry.name,
        data: this.core.traces.summarize({ node: entry.id, to: answer.transfer.to.slice(0, 16), amount: answer.transfer.amount, ms: Date.now() - started }),
      });
      return answer.transfer;
    } catch (error) {
      this.core.traces.trace('error', 'core', 'credits transfer failed', {
        message: entry.name,
        data: this.core.traces.summarize({ node: entry.id, ms: Date.now() - started }),
        error: errorText(error),
      });
      throw error;
    }
  }

  async contributions() {
    const results = await Promise.all(
      this.core.nodes.list('algorithm').map(async (entry) => {
        try {
          const client = this.core.nodes.client(entry);
          const [suggestions, submissions] = await Promise.all([
            client.json<{ suggestions: unknown[] }>('/v1/suggestions/mine'),
            client.json<{ submissions: unknown[] }>('/v1/submissions/mine'),
          ]);
          return { node: entry.id, name: entry.name, ...suggestions, ...submissions };
        } catch (error) {
          return { node: entry.id, name: entry.name, suggestions: [], submissions: [], error: errorText(error) };
        }
      })
    );
    return { nodes: results };
  }
}
