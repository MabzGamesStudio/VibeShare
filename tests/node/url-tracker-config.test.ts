// The Ethereum URL tracker settings on both node kinds: disabled by default, validation
// of the address/contract/RPC fields, and the public facts advertised in signed info.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SignedInfo } from '../../src/shared/protocol.js';
import { admin, clientFor, startAlgorithm, startProvider, tempDir } from '../helpers.js';

const ADDRESS = '0x000000000000000000000000000000000000dEaD';
const CONTRACT = '0x000000000000000000000000000000000000bEEF';
const RPC = 'https://rpc.example.invalid';

describe('node Ethereum URL tracker config', () => {
  it('is off and empty by default on an algorithm node', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      const config = await admin<{ urlTracker: Record<string, unknown> }>(node.url(), '/v1/admin/config');
      assert.deepEqual(config.urlTracker, {
        enabled: false,
        ethereumAddress: '',
        contractAddress: '',
        rpcUrl: '',
        chainId: 1,
      });
    } finally {
      await node.stop();
      cleanup();
    }
  });

  it('accepts a complete tracker, normalizes the address and advertises it in signed info', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      const saved = await admin<{ urlTracker: { enabled: boolean; ethereumAddress: string; contractAddress: string; rpcUrl: string; chainId: number } }>(
        node.url(),
        '/v1/admin/config',
        {
          method: 'PUT',
          body: {
            urlTracker: {
              enabled: true,
              ethereumAddress: ADDRESS.toLowerCase(),
              contractAddress: CONTRACT.toLowerCase(),
              rpcUrl: RPC,
              chainId: 11155111,
            },
          },
        }
      );
      assert.equal(saved.urlTracker.enabled, true);
      assert.equal(saved.urlTracker.ethereumAddress, ADDRESS);
      assert.equal(saved.urlTracker.contractAddress, CONTRACT);
      assert.equal(saved.urlTracker.chainId, 11155111);

      const { info } = await clientFor(node.url()).json<SignedInfo>('/v1/info', { auth: false });
      assert.deepEqual(info.urlTracker, {
        enabled: true,
        ethereumAddress: ADDRESS,
        contractAddress: CONTRACT,
        rpcUrl: RPC,
        chainId: 11155111,
      });
    } finally {
      await node.stop();
      cleanup();
    }
  });

  it('refuses to enable tracking without address, contract and RPC', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startAlgorithm({}, dir);
    try {
      for (const body of [
        { enabled: true, ethereumAddress: '', contractAddress: CONTRACT, rpcUrl: RPC },
        { enabled: true, ethereumAddress: ADDRESS, contractAddress: '', rpcUrl: RPC },
        { enabled: true, ethereumAddress: ADDRESS, contractAddress: CONTRACT, rpcUrl: '' },
      ]) {
        await assert.rejects(
          admin(node.url(), '/v1/admin/config', { method: 'PUT', body: { urlTracker: body } }),
          /urlTracker\.(ethereumAddress|contractAddress|rpcUrl) is required/
        );
      }
      for (const body of [
        { enabled: true, ethereumAddress: 'not-an-address', contractAddress: CONTRACT, rpcUrl: RPC },
        { enabled: true, ethereumAddress: ADDRESS, contractAddress: '0x1234', rpcUrl: RPC },
        { enabled: true, ethereumAddress: ADDRESS, contractAddress: CONTRACT, rpcUrl: 'ftp://rpc.example' },
      ]) {
        await assert.rejects(admin(node.url(), '/v1/admin/config', { method: 'PUT', body: { urlTracker: body } }));
      }
    } finally {
      await node.stop();
      cleanup();
    }
  });

  it('applies the same rules on a provider node', async () => {
    const { dir, cleanup } = tempDir();
    const node = await startProvider({}, dir);
    try {
      await assert.rejects(
        admin(node.url(), '/v1/admin/config', { method: 'PUT', body: { urlTracker: { enabled: true } } }),
        /urlTracker\.ethereumAddress is required/
      );
      await admin(node.url(), '/v1/admin/config', {
        method: 'PUT',
        body: { urlTracker: { enabled: true, ethereumAddress: ADDRESS, contractAddress: CONTRACT, rpcUrl: RPC, chainId: 1 } },
      });
      const { info } = await clientFor(node.url()).json<SignedInfo>('/v1/info', { auth: false });
      assert.equal(info.urlTracker?.enabled, true);
      assert.equal(info.urlTracker?.ethereumAddress, ADDRESS);
      assert.equal(info.urlTracker?.contractAddress, CONTRACT);
    } finally {
      await node.stop();
      cleanup();
    }
  });
});
