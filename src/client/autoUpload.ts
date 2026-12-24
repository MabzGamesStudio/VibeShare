// The client side of an auto-upload job: a provider account key signs the delegation
// that lets an algorithm node submit URLs to the provider on the user's behalf.
// Pure helpers so the signing contract can be tested without a running node.
import { randomId, signData, type Identity } from '../shared/crypto.js';
import { autoUploadDelegationPayload } from '../shared/delegation.js';
import type { AutoUploadDelegation, AutoUploadDelegationUnsigned, AutoUploadJobInput } from '../shared/protocol.js';

/** A delegation lasts a year; the user can stop the job or delete it at any time. */
export const AUTO_UPLOAD_DELEGATION_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

/** The only job fields an update may change; identity, provider and delegation are fixed. */
export const AUTO_UPLOAD_PATCH_FIELDS = [
  'creators',
  'platforms',
  'intervalHours',
  'count',
  'skipNativeCid',
  'transformer',
  'authorized',
  'enabled',
] as const;

/** The fields the user sets for a job, plus the node identities the delegation names. */
export interface AutoUploadJobDraft {
  /** Chosen before signing so the delegation can name it. Generated when omitted. */
  id?: string;
  providerId: string;
  providerRef: string;
  /** The key account on the provider node (the signer). */
  providerAccount: string;
  algorithmId: string;
  /** The user's account id on the algorithm node. */
  algorithmAccount: string;
  creators: string[];
  platforms?: string[];
  intervalHours?: number;
  count?: number;
  skipNativeCid?: boolean;
  transformer?: string;
  authorized: boolean;
  enabled?: boolean;
}

export function newAutoUploadJobId(): string {
  return randomId('job-', 8);
}

/**
 * The complete `AutoUploadJobInput` for the algorithm node: the job config plus the
 * signed delegation (`user` is the algorithm-node account that will be charged).
 */
export function signedAutoUploadJob(draft: AutoUploadJobDraft, key: Identity, now = Date.now()): AutoUploadJobInput {
  const id = draft.id ?? newAutoUploadJobId();
  const unsigned: AutoUploadDelegationUnsigned = {
    v: 1,
    purpose: 'auto-upload',
    provider: draft.providerId,
    account: draft.providerAccount,
    algorithm: draft.algorithmId,
    user: draft.algorithmAccount,
    jobId: id,
    issuedAt: now,
    expiresAt: now + AUTO_UPLOAD_DELEGATION_LIFETIME_MS,
  };
  const delegation: AutoUploadDelegation = { ...unsigned, sig: signData(key, autoUploadDelegationPayload(unsigned)) };
  return {
    id,
    providerRef: draft.providerRef,
    creators: [...draft.creators],
    authorized: draft.authorized,
    delegation,
    ...(draft.platforms !== undefined ? { platforms: [...draft.platforms] } : {}),
    ...(draft.intervalHours !== undefined ? { intervalHours: draft.intervalHours } : {}),
    ...(draft.count !== undefined ? { count: draft.count } : {}),
    ...(draft.skipNativeCid !== undefined ? { skipNativeCid: draft.skipNativeCid } : {}),
    ...(draft.transformer !== undefined ? { transformer: draft.transformer } : {}),
    ...(draft.enabled !== undefined ? { enabled: draft.enabled } : {}),
  };
}
