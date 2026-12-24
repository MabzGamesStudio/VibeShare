// Signed auto-upload delegations: the user authorizes an algorithm node to submit
// subscriber content to one provider account. The payload must be canonical so a
// browser signature verifies in the Node provider/algorithm nodes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { identityFromSeed, signData, type Identity } from '../../src/shared/crypto.js';
import {
  autoUploadDelegationPayload,
  decodeAutoUploadDelegation,
  encodeAutoUploadDelegation,
  verifyAutoUploadDelegation,
} from '../../src/shared/delegation.js';
import { base64url, fromBase64url } from '../../src/shared/encoding.js';
import type { AutoUploadDelegation, AutoUploadDelegationUnsigned } from '../../src/shared/protocol/automation.js';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const HOUR = 3_600_000;
const SEED = new Uint8Array(32).fill(7);
const identity = identityFromSeed(SEED); // ML-DSA-87, the default identity
const legacy = identityFromSeed(SEED, 'ed25519');

function unsigned(account: string, overrides: Partial<AutoUploadDelegationUnsigned> = {}): AutoUploadDelegationUnsigned {
  return {
    v: 1,
    purpose: 'auto-upload',
    provider: 'provider-1',
    account,
    algorithm: 'algorithm-1',
    user: 'user-1',
    jobId: 'job-1',
    issuedAt: NOW,
    expiresAt: NOW + HOUR,
    ...overrides,
  };
}

function signed(key: Identity, overrides: Partial<AutoUploadDelegationUnsigned> = {}): AutoUploadDelegation {
  const base = unsigned(key.id, overrides);
  return { ...base, sig: signData(key, autoUploadDelegationPayload(base)) };
}

/** A base64url JSON value, for decoding malformed or oddly-ordered delegations. */
function encodeRaw(value: unknown): string {
  return base64url(new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)));
}

describe('auto-upload delegation payload', () => {
  it('is canonical: the same fields always give the same signed string', () => {
    const base = unsigned('acct-1');
    assert.equal(
      autoUploadDelegationPayload(base),
      'vibeshare-auto-upload-delegation\n' +
        '{"account":"acct-1","algorithm":"algorithm-1","expiresAt":' +
        (NOW + HOUR) +
        ',"issuedAt":' +
        NOW +
        ',"jobId":"job-1","provider":"provider-1","purpose":"auto-upload","user":"user-1","v":1}'
    );
    // The object's own key order does not matter.
    const reordered: AutoUploadDelegationUnsigned = {
      user: 'user-1',
      algorithm: 'algorithm-1',
      issuedAt: NOW,
      jobId: 'job-1',
      purpose: 'auto-upload',
      account: 'acct-1',
      expiresAt: NOW + HOUR,
      v: 1,
      provider: 'provider-1',
    };
    assert.equal(autoUploadDelegationPayload(reordered), autoUploadDelegationPayload(base));
    // The signature itself is not part of what is signed.
    assert.equal(autoUploadDelegationPayload({ ...base, sig: 'any signature' }), autoUploadDelegationPayload(base));
    assert.equal(autoUploadDelegationPayload(base), autoUploadDelegationPayload(base), 'repeated calls agree');
  });
});

describe('auto-upload delegation signing', () => {
  it('signs with a real identity and verifies for the expected provider and algorithm', () => {
    for (const [label, key] of [
      ['ML-DSA-87', identity],
      ['Ed25519', legacy],
    ] as const) {
      const delegation = signed(key);
      assert.equal(delegation.account, key.id, `${label}: the signing key is the account`);
      assert.equal(verifyAutoUploadDelegation(delegation, { provider: 'provider-1', algorithm: 'algorithm-1' }, NOW), null, label);
      assert.equal(verifyAutoUploadDelegation(delegation, {}, NOW), null, `${label}: no expectation means only signature/expiry/purpose are checked`);
      assert.equal(verifyAutoUploadDelegation(delegation, { provider: 'provider-1' }, NOW), null, `${label}: a provider-only check`);
      assert.equal(verifyAutoUploadDelegation(delegation, { algorithm: 'algorithm-1' }, NOW), null, `${label}: an algorithm-only check`);
    }
  });

  it('round-trips through base64url, and verifies regardless of JSON key order', () => {
    const delegation = signed(identity);
    const encoded = encodeAutoUploadDelegation(delegation);
    assert.equal(typeof encoded, 'string');
    assert.match(encoded, /^[A-Za-z0-9_-]+$/, 'the encoded value is base64url without padding');
    const decoded = decodeAutoUploadDelegation(encoded);
    assert.deepEqual(decoded, delegation);
    assert.equal(decoded?.sig, delegation.sig);
    assert.equal(verifyAutoUploadDelegation(decoded!, { provider: 'provider-1', algorithm: 'algorithm-1' }, NOW), null);

    // The same delegation serialized with its fields in a different order still verifies:
    // the signature covers the canonical payload, not the JSON text.
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64url(encoded))) as Record<string, unknown>;
    const reordered = {
      sig: parsed.sig,
      user: parsed.user,
      expiresAt: parsed.expiresAt,
      account: parsed.account,
      jobId: parsed.jobId,
      issuedAt: parsed.issuedAt,
      algorithm: parsed.algorithm,
      v: parsed.v,
      provider: parsed.provider,
      purpose: parsed.purpose,
    };
    const reencoded = encodeRaw(reordered);
    const redecoded = decodeAutoUploadDelegation(reencoded);
    assert.ok(redecoded);
    assert.equal(verifyAutoUploadDelegation(redecoded!, { provider: 'provider-1', algorithm: 'algorithm-1' }, NOW), null);

    // Whitespace around an encoded delegation value is tolerated.
    assert.deepEqual(decodeAutoUploadDelegation(`  ${encoded}\n`), delegation);
  });

  it('rejects a delegation meant for another provider or algorithm', () => {
    const delegation = signed(identity);
    const expected = { provider: 'provider-1', algorithm: 'algorithm-1' };
    assert.equal(verifyAutoUploadDelegation(delegation, { ...expected, provider: 'provider-2' }, NOW), 'delegation is for another provider');
    assert.equal(verifyAutoUploadDelegation(delegation, { ...expected, algorithm: 'algorithm-2' }, NOW), 'delegation is for another algorithm node');
    assert.equal(
      verifyAutoUploadDelegation(delegation, { ...expected, provider: 'provider-2', algorithm: 'algorithm-2' }, NOW),
      'delegation is for another provider',
      'a wrong provider is reported before a wrong algorithm'
    );
  });

  it('rejects an expired delegation, including exactly at its expiry time', () => {
    const delegation = signed(identity);
    const expected = { provider: 'provider-1', algorithm: 'algorithm-1' };
    assert.equal(verifyAutoUploadDelegation(delegation, expected, delegation.expiresAt - 1), null, 'one millisecond before expiry is valid');
    assert.equal(verifyAutoUploadDelegation(delegation, expected, delegation.expiresAt), 'delegation has expired');
    assert.equal(verifyAutoUploadDelegation(delegation, expected, delegation.expiresAt + 1), 'delegation has expired');
    assert.equal(verifyAutoUploadDelegation({ ...delegation, expiresAt: Number.NaN }, expected, NOW), 'delegation has expired');
  });

  it('rejects a delegation issued more than ten minutes ahead, but accepts one within the window', () => {
    const expected = { provider: 'provider-1', algorithm: 'algorithm-1' };
    const ahead = signed(identity, { issuedAt: NOW + 11 * 60_000, expiresAt: NOW + 2 * HOUR });
    assert.equal(verifyAutoUploadDelegation(ahead, expected, NOW), 'delegation is not valid yet');
    assert.equal(verifyAutoUploadDelegation(ahead, expected, NOW + 60_000), null, 'ten minutes ahead is inside the window');
    const exact = signed(identity, { issuedAt: NOW + 10 * 60_000, expiresAt: NOW + 2 * HOUR });
    assert.equal(verifyAutoUploadDelegation(exact, expected, NOW), null, 'exactly ten minutes ahead is allowed');
  });

  it('rejects a changed field, a changed signature and a signature from another key', () => {
    const delegation = signed(identity);
    const expected = { provider: 'provider-1', algorithm: 'algorithm-1' };
    assert.equal(verifyAutoUploadDelegation({ ...delegation, user: 'mallory' }, expected, NOW), 'delegation signature is invalid');
    assert.equal(verifyAutoUploadDelegation({ ...delegation, jobId: 'job-2' }, expected, NOW), 'delegation signature is invalid');
    const flipped = `${delegation.sig[0] === 'A' ? 'B' : 'A'}${delegation.sig.slice(1)}`;
    assert.equal(verifyAutoUploadDelegation({ ...delegation, sig: flipped }, expected, NOW), 'delegation signature is invalid');
    // A signature from a different key does not authenticate the listed account.
    const { sig: _sig, ...base } = delegation;
    const forged = { ...base, sig: signData(legacy, autoUploadDelegationPayload(base)) };
    assert.equal(verifyAutoUploadDelegation(forged, expected, NOW), 'delegation signature is invalid');
  });

  it('rejects a changed version or purpose before checking the signature', () => {
    const delegation = signed(identity);
    const expected = { provider: 'provider-1', algorithm: 'algorithm-1' };
    assert.equal(verifyAutoUploadDelegation({ ...delegation, v: 2 } as unknown as AutoUploadDelegation, expected, NOW), 'unsupported delegation');
    assert.equal(verifyAutoUploadDelegation({ ...delegation, purpose: 'other' } as unknown as AutoUploadDelegation, expected, NOW), 'unsupported delegation');
  });
});

describe('decoding auto-upload delegations', () => {
  it('returns null for missing, unreadable or wrongly-shaped values', () => {
    const valid = signed(identity);
    const cases: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      'not base64 !!!',
      encodeRaw('not json'),
      encodeRaw('null'),
      encodeRaw('[]'),
      encodeRaw('42'),
      encodeRaw('"a string"'),
      encodeRaw({ ...valid, v: 2 }),
      encodeRaw({ ...valid, v: '1' }),
      encodeRaw({ ...valid, purpose: 'other' }),
      encodeRaw({ ...valid, provider: undefined }),
      encodeRaw({ ...valid, provider: 1 }),
      encodeRaw({ ...valid, account: undefined }),
      encodeRaw({ ...valid, account: 7 }),
      encodeRaw({ ...valid, algorithm: undefined }),
      encodeRaw({ ...valid, user: undefined }),
      encodeRaw({ ...valid, jobId: undefined }),
      encodeRaw({ ...valid, issuedAt: undefined }),
      encodeRaw({ ...valid, issuedAt: 'today' }),
      encodeRaw({ ...valid, expiresAt: undefined }),
      encodeRaw({ ...valid, expiresAt: 'tomorrow' }),
      encodeRaw({ ...valid, sig: undefined }),
      encodeRaw({ ...valid, sig: 42 }),
    ];
    for (const value of cases) {
      assert.equal(decodeAutoUploadDelegation(value as string | null | undefined), null, JSON.stringify(value));
    }
  });

  it('accepts a well-formed encoded delegation but leaves signature and expiry checks to verification', () => {
    const expired = signed(identity, { expiresAt: NOW - HOUR });
    const decoded = decodeAutoUploadDelegation(encodeAutoUploadDelegation(expired));
    assert.deepEqual(decoded, expired, 'structural decoding does not judge expiry');
    assert.equal(verifyAutoUploadDelegation(decoded!, { provider: 'provider-1', algorithm: 'algorithm-1' }, NOW), 'delegation has expired');
    const changed = decodeAutoUploadDelegation(encodeAutoUploadDelegation({ ...signed(identity), user: 'mallory' }));
    assert.ok(changed, 'structure is still intact after changing a signed field');
    assert.equal(verifyAutoUploadDelegation(changed!, { provider: 'provider-1', algorithm: 'algorithm-1' }, NOW), 'delegation signature is invalid');
  });
});
