// Shared subscription-expansion and recent-content helpers. Both the subscriptions
// feed (`/v1/creators/latest`) and the auto-upload scheduler read a set of subscribed
// ids as creators, groups (their members' content) and topics (their filed content).
import type { AlgorithmNode } from './node.js';
import type { Entry } from './registry.js';
import type { Preferences } from '../shared/protocol.js';

/** How long a request waits for the background subscriptions job to find new items. */
export const SUBSCRIPTIONS_WAIT_MS = 1500;

export interface SubscriptionTargets {
  /** Creator ids plus the members of any subscribed groups (and the subscribed ids). */
  creators: Set<string>;
  /** Topic ids (`tp1…`) among the subscriptions. */
  topicIds: Set<string>;
  /** The expanded creator ids handed to the crawler's subscriptions job. */
  requestIds: string[];
}

export function subscriptionTargets(node: AlgorithmNode, ids: string[]): SubscriptionTargets {
  const creators = new Set<string>();
  const topicIds = new Set<string>();
  for (const id of ids) {
    if (id.startsWith('tp1')) topicIds.add(id);
    for (const member of node.registry.members(id)) creators.add(member);
    creators.add(id);
  }
  return { creators, topicIds, requestIds: [...creators] };
}

/** Asks the crawler to refresh the subscriptions (bounded), waiting a short while. */
export async function refreshSubscriptions(
  node: AlgorithmNode,
  targets: SubscriptionTargets,
  waitMs = SUBSCRIPTIONS_WAIT_MS
): Promise<void> {
  await node.crawler.requestSubscriptionsJob(targets.requestIds).wait(waitMs);
}

/**
 * Newest visible content for the subscriptions: creator matches, group members, and
 * entries filed under a subscribed topic. Sorted newest first.
 */
export function subscriptionEntries(node: AlgorithmNode, targets: SubscriptionTargets, preferences: Preferences): Entry[] {
  return node.registry
    .visible(preferences, node.config.policy.maxRating)
    .filter(
      (entry) =>
        (entry.creatorId !== undefined && targets.creators.has(entry.creatorId)) ||
        (entry.topicIds ?? []).some((topic) => targets.topicIds.has(topic))
    )
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}
