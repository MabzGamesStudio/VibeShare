// Signed auto-upload delegations. Browser-safe: the client signs, while the provider and
// the algorithm node verify. The delegation normally travels in the JSON body of the
// provider's queue request (a post-quantum signature is ~14 KB, too large for a header);
// it lets the algorithm node charge the user's own provider account.
import { verifySignature } from './crypto.js';
import { canonicalJson, fromBase64url, base64url } from './encoding.js';
import type { AutoUploadDelegation, AutoUploadDelegationUnsigned } from './protocol.js';
export type { AutoUploadDelegation, AutoUploadDelegationUnsigned } from './protocol.js';

/** The header carrying an encoded delegation on a provider request. */
export const AUTO_UPLOAD_DELEGATION_HEADER = 'x-vs-delegation';

/** What the user signs (everything except the signature, in canonical order). */
export function autoUploadDelegationPayload(delegation: AutoUploadDelegationUnsigned | AutoUploadDelegation): string {
  const { sig: _sig, ...unsigned } = delegation as AutoUploadDelegation;
  return 'vibeshare-auto-upload-delegation\n' + canonicalJson(unsigned);
}

export function encodeAutoUploadDelegation(delegation: AutoUploadDelegation): string {
  return base64url(new TextEncoder().encode(JSON.stringify(delegation)));
}

/** Decodes and structurally checks an encoded delegation; a malformed value is null. */
export function decodeAutoUploadDelegation(value: string | null | undefined): AutoUploadDelegation | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64url(value.trim()))) as Partial<AutoUploadDelegation>;
    if (
      parsed?.v !== 1 ||
      parsed.purpose !== 'auto-upload' ||
      typeof parsed.provider !== 'string' ||
      typeof parsed.account !== 'string' ||
      typeof parsed.algorithm !== 'string' ||
      typeof parsed.user !== 'string' ||
      typeof parsed.jobId !== 'string' ||
      typeof parsed.issuedAt !== 'number' ||
      typeof parsed.expiresAt !== 'number' ||
      typeof parsed.sig !== 'string'
    ) {
      return null;
    }
    return parsed as AutoUploadDelegation;
  } catch {
    return null;
  }
}

/** Whether the signature, purpose and expiry are valid for this provider right now. */
export function verifyAutoUploadDelegation(
  delegation: AutoUploadDelegation,
  expected: { provider?: string; algorithm?: string },
  now = Date.now()
): string | null {
  if (delegation.purpose !== 'auto-upload' || delegation.v !== 1) return 'unsupported delegation';
  if (expected.provider && delegation.provider !== expected.provider) return 'delegation is for another provider';
  if (expected.algorithm && delegation.algorithm !== expected.algorithm) return 'delegation is for another algorithm node';
  if (!Number.isFinite(delegation.expiresAt) || delegation.expiresAt <= now) return 'delegation has expired';
  if (!Number.isFinite(delegation.issuedAt) || delegation.issuedAt > now + 10 * 60_000) return 'delegation is not valid yet';
  if (!verifySignature(delegation.account, autoUploadDelegationPayload(delegation), delegation.sig)) return 'delegation signature is invalid';
  return null;
}
