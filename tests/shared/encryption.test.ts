// The encryption scheme registry, negotiation and envelope encryption.
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  CIPHERS,
  commonEncryptionSchemes,
  createRequestCipher,
  createServerCipher,
  DEFAULT_ENCRYPTION_ALLOWED,
  ENCRYPTION_LEVELS,
  ENCRYPTION_SCHEMES,
  EncryptionError,
  encryptionScheme,
  KEY_EXCHANGES,
  normalizeEncryptionConfig,
  requestAad,
  responseAad,
  selectEncryptionScheme,
  validateEncryptionConfig,
} from '../../src/shared/encryption.js';
import { NodeEncryptionKeys } from '../../src/shared/node/encryption-keys.js';

describe('encryption scheme registry', () => {
  it('offers curated post-quantum, hybrid and symmetric schemes with no plaintext', () => {
    assert.equal(ENCRYPTION_SCHEMES.length, 34);
    assert.equal(new Set(ENCRYPTION_SCHEMES.map((scheme) => scheme.id)).size, 34);
    assert.equal(KEY_EXCHANGES.length, 12);
    assert.equal(CIPHERS.length, 7);
    for (const scheme of ENCRYPTION_SCHEMES) {
      assert.ok(scheme.level >= 128 && scheme.level <= 256, scheme.id);
      assert.ok(encryptionScheme(scheme.id), scheme.id);
      assert.notEqual(scheme.id, 'none');
      assert.ok(scheme.standard.includes('FIPS 203') || scheme.family === 'symmetric');
    }
    // NIST's default ML-KEM parameter set and the strongest suites.
    assert.ok(ENCRYPTION_SCHEMES.some((scheme) => scheme.id === 'ml-kem-768-aes-256-gcm'));
    assert.ok(ENCRYPTION_SCHEMES.some((scheme) => scheme.id === 'ml-kem-1024-xchacha20-poly1305'));
    // Hybrid ML-KEM + ECDH (NIST SP 800-56C composite).
    assert.ok(ENCRYPTION_SCHEMES.some((scheme) => scheme.id === 'ml-kem-768-p256-aes-256-gcm'));
    assert.ok(ENCRYPTION_SCHEMES.some((scheme) => scheme.id === 'ml-kem-1024-p384-aes-256-gcm'));
    // Symmetric pre-shared-key suites.
    assert.ok(ENCRYPTION_SCHEMES.some((scheme) => scheme.id === 'psk-aes-256-gcm'));
    // Removed as potentially problematic / deprecated by NIST IR 8547.
    assert.ok(!ENCRYPTION_SCHEMES.some((scheme) => scheme.id.startsWith('rsa-')));
    assert.ok(!ENCRYPTION_SCHEMES.some((scheme) => (scheme.kx as string) === 'x25519'));
    assert.ok(!ENCRYPTION_SCHEMES.some((scheme) => (scheme.kx as string) === 'x448'));
    assert.ok(!ENCRYPTION_SCHEMES.some((scheme) => (scheme.kx as string) === 'ecdh-p256'));
    assert.ok(!ENCRYPTION_SCHEMES.some((scheme) => scheme.id === 'none'));
    assert.ok(ENCRYPTION_LEVELS.some((level) => level.id === 'recommended'));
    // Defaults are the strongest suites, never plaintext, and never PSK (needs a key).
    assert.ok(DEFAULT_ENCRYPTION_ALLOWED.length > 0);
    assert.ok(!DEFAULT_ENCRYPTION_ALLOWED.includes('none'));
    assert.ok(!DEFAULT_ENCRYPTION_ALLOWED.some((id) => id.startsWith('ml-kem-512')));
    assert.ok(DEFAULT_ENCRYPTION_ALLOWED.some((id) => id.startsWith('psk-')), 'the symmetric option is available by default');
    assert.ok(DEFAULT_ENCRYPTION_ALLOWED.every((id) => encryptionScheme(id)?.recommended || encryptionScheme(id)?.requiresPsk));
  });

  it('normalizes and validates the allowed list', () => {
    const config = normalizeEncryptionConfig({ allowed: ['ml-kem-768-aes-256-gcm', 'nope'], require: false, preSharedKeys: { a: 'b' } });
    assert.deepEqual(config.allowed, ['ml-kem-768-aes-256-gcm']);
    assert.equal(config.require, true, 'encryption is always required');
    assert.deepEqual(config.preSharedKeys, { a: 'b' });
    assert.match(validateEncryptionConfig(normalizeEncryptionConfig({ allowed: [] })) ?? '', /at least one/);
    assert.match(
      validateEncryptionConfig({ allowed: ['psk-aes-256-gcm'], require: true, preSharedKeys: {} }) ?? '',
      /pre-shared key/
    );
    const emptyBase = { allowed: [], require: true, preSharedKeys: {} };
    assert.equal(
      normalizeEncryptionConfig({ allowed: ['psk-aes-256-gcm'], preSharedKeys: {} }, emptyBase).allowed.length,
      0,
      'a PSK suite without a key is dropped rather than left broken'
    );
    assert.ok(Object.keys(normalizeEncryptionConfig(undefined).preSharedKeys).length > 0, 'a default symmetric key exists');
    assert.equal(validateEncryptionConfig(normalizeEncryptionConfig(undefined)), null);
  });
});

describe('encryption negotiation', () => {
  const keys = { 'ml-kem-768': 'AA', 'ml-kem-1024': 'BB' };
  it('picks the strongest scheme both sides allow', () => {
    const choice = selectEncryptionScheme(
      { allowed: ['ml-kem-768-aes-256-gcm', 'ml-kem-1024-aes-256-gcm'] },
      { schemes: ['ml-kem-768-aes-256-gcm', 'ml-kem-1024-aes-256-gcm'], keys }
    );
    assert.equal(choice?.scheme.id, 'ml-kem-1024-aes-256-gcm');
  });

  it('never falls back to plaintext', () => {
    assert.equal(selectEncryptionScheme({ allowed: ['ml-kem-768-aes-256-gcm'] }, undefined), null);
    assert.equal(selectEncryptionScheme({ allowed: ['ml-kem-768-aes-256-gcm'] }, { schemes: [] }), null);
    assert.equal(selectEncryptionScheme({ allowed: ['ml-kem-768-aes-256-gcm'] }, { schemes: ['none'], keys: {} }), null);
  });

  it('needs a public key for every component of a suite', () => {
    assert.equal(selectEncryptionScheme({ allowed: ['ml-kem-768-aes-256-gcm'] }, { schemes: ['ml-kem-768-aes-256-gcm'] }), null);
    assert.equal(
      selectEncryptionScheme({ allowed: ['ml-kem-768-p256-aes-256-gcm'] }, { schemes: ['ml-kem-768-p256-aes-256-gcm'], keys: { 'ml-kem-768': 'AA' } }),
      null
    );
    const hybrid = selectEncryptionScheme(
      { allowed: ['ml-kem-768-p256-aes-256-gcm'] },
      { schemes: ['ml-kem-768-p256-aes-256-gcm'], keys: { 'ml-kem-768': 'AA', 'ecdh-p256': 'BB' } }
    );
    assert.equal(hybrid?.scheme.id, 'ml-kem-768-p256-aes-256-gcm');
  });

  it('needs a shared id for a PSK suite', () => {
    const psk = { allowed: ['psk-aes-256-gcm'], preSharedKeys: { k1: 'secret', k2: 'other' } };
    assert.equal(selectEncryptionScheme(psk, { schemes: ['psk-aes-256-gcm'], keyIds: ['k2'] })?.keyId, 'k2');
    assert.equal(selectEncryptionScheme(psk, { schemes: ['psk-aes-256-gcm'], keyIds: ['k9'] }), null);
    const common = commonEncryptionSchemes({ ...psk, allowed: ['psk-aes-256-gcm'] }, { schemes: ['psk-aes-256-gcm'], keyIds: ['k1'] });
    assert.deepEqual(common.map((choice) => [choice.scheme.id, choice.keyId]), [['psk-aes-256-gcm', 'k1']]);
  });
});

describe('envelope encryption', () => {
  const psk = { 'shared-1': 'correct horse battery staple' };

  it('round-trips every scheme and rejects tampering', async () => {
    const keys = new NodeEncryptionKeys(null);
    await keys.ensure(ENCRYPTION_SCHEMES.map((scheme) => scheme.id));
    const publicKeys = keys.publicKeys();
    const reqAad = requestAad('POST', '/v1/test');
    const resAad = responseAad('POST', '/v1/test');
    const payload = new TextEncoder().encode(JSON.stringify({ hello: 'world' }));
    for (const scheme of ENCRYPTION_SCHEMES) {
      const client = await createRequestCipher({
        schemeId: scheme.id,
        publicKeys,
        preSharedKeys: psk,
        remoteKeyIds: Object.keys(psk),
      });
      const server = await createServerCipher({
        schemeId: scheme.id,
        getHeader: (name) => client.headers[name],
        privateKey: async (component) => keys.privateKey(component),
        preSharedKeys: psk,
      });
      const opened = await server.openRequestBody(await client.sealBody(payload, reqAad), reqAad);
      assert.deepEqual(opened, payload, scheme.id);
      const response = await server.sealResponseBody(payload, resAad);
      assert.deepEqual(await client.openBody(response, resAad), payload, scheme.id);
      const sealed = await client.sealBody(payload, reqAad);
      sealed[sealed.length - 1] ^= 1;
      await assert.rejects(() => server.openRequestBody(sealed, reqAad), EncryptionError, scheme.id);
    }
  });

  it('matches the platform ChaCha20-Poly1305 (RFC 8439 construction)', async () => {
    const secret = 'correct horse battery staple';
    const schemeId = 'psk-chacha20-poly1305';
    const client = await createRequestCipher({ schemeId, preSharedKeys: { k1: secret }, remoteKeyIds: ['k1'] });
    const plaintext = new TextEncoder().encode('Ladies and Gentlemen of the class of 99: sunscreen.');
    const aadBase = requestAad('POST', '/v1/test');
    const framed = await client.sealBody(plaintext, aadBase);
    const length = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(0);
    const iv = framed.subarray(4, 16);
    const sealed = framed.subarray(16, 4 + length);
    const ciphertext = sealed.subarray(0, sealed.length - 16);
    const tag = sealed.subarray(sealed.length - 16);
    const salt = Buffer.from(client.headers['x-vs-encryption-salt'].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const { hkdfSync } = await import('node:crypto');
    const key = Buffer.from(
      hkdfSync('sha256', Buffer.from(secret), salt, Buffer.from(`vibeshare-encryption-v2\n${schemeId}\nrequest`), 32)
    );
    const decipher = createDecipheriv('chacha20-poly1305', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(`${aadBase}\nframe:0`), { plaintextLength: plaintext.length });
    decipher.setAuthTag(tag);
    const opened = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    assert.equal(opened.toString(), Buffer.from(plaintext).toString());
  });

  it('streams multiple frames in order', async () => {
    const keys = new NodeEncryptionKeys(null);
    await keys.ensure(['ml-kem-768-aes-256-gcm']);
    const client = await createRequestCipher({ schemeId: 'ml-kem-768-aes-256-gcm', publicKeys: keys.publicKeys() });
    const server = await createServerCipher({
      schemeId: 'ml-kem-768-aes-256-gcm',
      getHeader: (name) => client.headers[name],
      privateKey: async (component) => keys.privateKey(component),
    });
    const aad = responseAad('GET', '/v1/stream');
    const encode = server.responseEncoder(aad);
    const frames = [await encode(new TextEncoder().encode('a')), await encode(new TextEncoder().encode('b')), await encode(new TextEncoder().encode('c'))];
    const joined = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0));
    let at = 0;
    for (const frame of frames) {
      joined.set(frame, at);
      at += frame.length;
    }
    assert.equal(new TextDecoder().decode(await client.openBody(joined, aad)), 'abc');
  });
});