// Automatic subscriber-content uploader: a job owned by an algorithm search node that
// finds recent subscriber content, transforms its URLs, and sends them to a provider on
// behalf of the user who created the job. The user signs a delegation the provider checks.
import type { ManifestMeta } from '../content.js';

/**
 * A user-signed authorization for the algorithm node to submit URLs to one provider
 * account. The signature is over `autoUploadDelegationPayload` (without `sig`) with the
 * key behind `account`; `sig` is a base64url Ed25519/ML-DSA signature.
 */
export interface AutoUploadDelegation {
  v: 1;
  purpose: 'auto-upload';
  /** Provider node id and account id that may be charged. */
  provider: string;
  account: string;
  /** Algorithm search node id acting for the user. */
  algorithm: string;
  /** The user's account id on the algorithm node. */
  user: string;
  /** Job id this delegation belongs to. */
  jobId: string;
  issuedAt: number;
  expiresAt: number;
  sig: string;
}

export type AutoUploadDelegationUnsigned = Omit<AutoUploadDelegation, 'sig'>;

export interface AutoUploadJobInput {
  /** Chosen by the client so the delegation can name it before the node stores it. */
  id: string;
  providerRef: string;
  /** Subscription ids (creators, groups or topic ids) whose newest content is uploaded. */
  creators: string[];
  /** Source platforms to take content from; empty/omitted = all platforms. */
  platforms?: string[];
  /** How often the service runs, in hours. Defaults to 1. */
  intervalHours?: number;
  /** How many of the newest eligible pieces of content to upload per run. */
  count?: number;
  /** Skip content that already has a VibeShare-native content id. Defaults to true. */
  skipNativeCid?: boolean;
  /** Optional JavaScript function transforming a content page URL to a download URL. */
  transformer?: string;
  /** The user acknowledges they may download this subscriber's content. Must be true. */
  authorized: boolean;
  enabled?: boolean;
  delegation: AutoUploadDelegation;
}

/** A job as the algorithm node exposes it (the signed delegation itself stays private). */
export interface AutoUploadJob {
  id: string;
  account: string;
  providerId: string;
  providerRef: string;
  providerAccount: string;
  algorithm: string;
  user: string;
  creators: string[];
  platforms: string[];
  intervalHours: number;
  count: number;
  skipNativeCid: boolean;
  transformer?: string;
  authorized: boolean;
  enabled: boolean;
  createdAt: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastError?: string;
  lastSubmitted?: number;
  lastUrls?: string[];
  runs?: number;
  running?: boolean;
}

export interface AutoUploadJobPatch {
  creators?: string[];
  platforms?: string[];
  intervalHours?: number;
  count?: number;
  skipNativeCid?: boolean;
  transformer?: string;
  authorized?: boolean;
  enabled?: boolean;
}

export interface AutoUploadCreateResponse {
  job: AutoUploadJob;
  charged: number;
}

export interface AutoUploadJobResponse {
  job: AutoUploadJob;
}

export interface AutoUploadJobsResponse {
  jobs: AutoUploadJob[];
}

export interface AutoUploadDeleteResponse {
  ok: true;
}

/** What the transformer receives as its single argument. */
export interface AutoUploadTransformInput {
  /** The page URL of one piece of subscriber content. */
  url: string;
  platform?: string;
  creatorId?: string;
  creatorName?: string;
  title?: string;
  contentId?: string;
  contentKey?: string;
}

export interface AutoUploadTransformRequest {
  /** JavaScript function source; it must define `function transform(input) { ... }`. */
  code?: string;
  /** When given, the function is run for this input and its output is returned. */
  input?: Partial<AutoUploadTransformInput>;
}

export interface AutoUploadTransformResult {
  ok: boolean;
  /** The returned URL from the test input (only when input was given and the call worked). */
  output?: string;
  error?: string;
}
