// Encryption negotiation and enforcement on real provider/algorithm nodes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateIdentity } from '../../src/shared/crypto.js';
import { EncryptionMismatchError, NodeClient } from '../../src/shared/nodeclient.js';
import { RemoteError } from '../../src/shared/remote.js';
import { startAlgorithm, startProvider } from '../helpers.js';

describe('node encryption', () => {
  it('publishes the allowed schemes and public keys in signed node info', async () => {
    const provider = await startProvider();
    try {
      const info = provider.info();
      assert.ok(info.encryption);
      assert.ok(info.encryption!.schemes.length > 10);
      assert.ok(!info.encryption!.schemes.includes('none'));
      assert.ok(info.encryption!.schemes.includes('ml-kem-768-aes-256-gcm'));
      assert.ok(info.encryption!.schemes.includes('ml-kem-1024-aes-256-gcm'));
      assert.ok(info.encryption!.keys?.['ml-kem-768']);
      assert.ok(info.encryption!.keys?.['ml-kem-1024']);
      assert.ok(info.encryption!.keys?.x25519, 'the classical half of the hybrid suites');
      assert.equal(info.encryption!.required, true);
      assert.equal(info.encryption!.keyIds?.length, 1, 'the node has a default symmetric key');

      const client = new NodeClient({ url: provider.url(), auth: 'anonymous', identity: generateIdentity() });
      await client.fetchInfo();
      assert.ok(client.encryptionScheme && client.encryptionScheme !== 'none');
      const account = await client.json<{ account: { id: string } }>('/v1/account');
      assert.ok(account.account.id.startsWith('anon-'));
    } finally {
      await provider.stop();
    }
  });

  it('refuses a client with no scheme in common', async () => {
    const provider = await startProvider({ encryption: { allowed: ['ml-kem-1024-aes-256-gcm'], require: true, preSharedKeys: {} } });
    try {
      const client = new NodeClient({
        url: provider.url(),
        auth: 'anonymous',
        identity: generateIdentity(),
        encryption: () => ({ allowed: ['ml-kem-768-aes-256-gcm'], require: true }),
      });
      await assert.rejects(() => client.fetchInfo(), EncryptionMismatchError);
    } finally {
      await provider.stop();
    }
  });

  it('refuses plaintext when it is not one of the allowed schemes', async () => {
    const provider = await startProvider({ encryption: { allowed: ['ml-kem-768-aes-256-gcm'], require: false, preSharedKeys: {} } });
    try {
      const plain = await fetch(`${provider.url()}/v1/account`);
      assert.equal(plain.status, 403);
      const body = (await plain.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'encryption_required');
    } finally {
      await provider.stop();
    }
  });

  it('requires encryption when the node says so', async () => {
    const provider = await startProvider({ encryption: { allowed: ['ml-kem-768-aes-256-gcm'], require: true, preSharedKeys: {} } });
    try {
      const plain = await fetch(`${provider.url()}/v1/account`);
      assert.equal(plain.status, 403);
      const body = (await plain.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'encryption_required');

      const client = new NodeClient({
        url: provider.url(),
        auth: 'anonymous',
        identity: generateIdentity(),
        encryption: () => ({ allowed: ['ml-kem-768-aes-256-gcm'], require: true }),
      });
      await client.fetchInfo();
      const account = await client.json<{ account: { id: string } }>('/v1/account');
      assert.ok(account.account.id.startsWith('anon-'));
    } finally {
      await provider.stop();
    }
  });

  it('uses a pre-shared key suite, and rejects a wrong secret', async () => {
    const provider = await startProvider({
      encryption: { allowed: ['psk-aes-256-gcm'], require: true, preSharedKeys: { k1: 'shared secret' } },
    });
    try {
      const info = provider.info();
      assert.ok(info.encryption?.keyIds?.includes('k1'));
      assert.ok(info.encryption?.schemes.includes('psk-aes-256-gcm'));

      const good = new NodeClient({
        url: provider.url(),
        auth: 'anonymous',
        identity: generateIdentity(),
        encryption: () => ({ allowed: ['psk-aes-256-gcm'], require: true, preSharedKeys: { k1: 'shared secret' } }),
      });
      await good.fetchInfo();
      assert.equal(good.encryptionScheme, 'psk-aes-256-gcm');
      await good.json('/v1/account');

      const bad = new NodeClient({
        url: provider.url(),
        auth: 'anonymous',
        identity: generateIdentity(),
        encryption: () => ({ allowed: ['psk-aes-256-gcm'], require: true, preSharedKeys: { k1: 'wrong' } }),
      });
      await bad.fetchInfo();
      await assert.rejects(
        () => bad.json('/v1/account'),
        (error: unknown) => error instanceof RemoteError && error.status === 403 && error.code === 'encryption_error'
      );
    } finally {
      await provider.stop();
    }
  });

  it('advertises encryption on algorithm nodes too', async () => {
    const algorithm = await startAlgorithm();
    try {
      const info = algorithm.info();
      assert.ok(info.encryption?.schemes.includes('ml-kem-768-aes-256-gcm'));
      assert.ok(info.encryption?.keys?.['ml-kem-768']);
      const client = new NodeClient({ url: algorithm.url(), auth: 'anonymous', identity: generateIdentity() });
      await client.fetchInfo();
      assert.ok(client.encryptionScheme && client.encryptionScheme !== 'none');
      await client.json('/v1/account');
    } finally {
      await algorithm.stop();
    }
  });
});