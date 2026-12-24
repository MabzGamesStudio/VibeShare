// End-to-end client-side Ethereum URL tracking: a node advertises an Ethereum address,
// the client reads a local mock JSON-RPC contract, caches the URL list, waits for the
// trust delay, then relocates the node while keeping its identity.
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { Interface } from 'ethers';
import type { ClientState, Settings } from '../../src/shared/clientapi.js';
import { URL_TRACKER_ABI } from '../../src/shared/ethereum.js';
import { startAlgorithm, startClient, tempDir } from '../helpers.js';
import type { AlgorithmNode } from '../../src/algorithm/node.js';

const ADDRESS = '0x000000000000000000000000000000000000dEaD';
const CONTRACT = '0x000000000000000000000000000000000000bEEF';
const CHAIN_ID = 11155111;
const iface = new Interface(URL_TRACKER_ABI);

interface MockRpc {
  url: string;
  calls: number;
  set(urls: string, updatedAt: number): void;
  close(): Promise<void>;
}

async function startMockRpc(initial: { urls: string; updatedAt: number }): Promise<MockRpc> {
  let current = { ...initial };
  let calls = 0;
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      calls++;
      const request = JSON.parse(body) as { id: number | string; method: string; params?: unknown[] };
      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
      };
      const fail = (message: string) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message } }));
      };
      switch (request.method) {
        case 'eth_chainId':
          return reply(`0x${CHAIN_ID.toString(16)}`);
        case 'eth_call':
          return reply(iface.encodeFunctionResult('getEntry', [current.urls, BigInt(current.updatedAt), false]));
        case 'eth_blockNumber':
          return reply('0x1');
        case 'eth_getBlockByNumber':
          // Force the helper's wall-clock fallback; trust-delay tests only need a base.
          return fail('blocks are not available in this mock');
        default:
          return fail(`unsupported ${request.method}`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get calls() {
      return calls;
    },
    set(urls, updatedAt) {
      current = { urls, updatedAt };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startProxy(targetUrl: string): Promise<{ url: string; close(): Promise<void> }> {
  const target = new URL(targetUrl);
  const server = createServer((req, res) => {
    const upstream = httpRequest(
      { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function clientAndNode() {
  const root = tempDir();
  const algorithm: AlgorithmNode = await startAlgorithm(
    {
      urlTracker: {
        enabled: true,
        ethereumAddress: ADDRESS,
        contractAddress: CONTRACT,
        rpcUrl: 'https://rpc.example.invalid',
        chainId: CHAIN_ID,
      },
    },
    `${root.dir}/algorithm`
  );
  const started = await startClient(`${root.dir}/client`);
  const added = await started.api<{ added: { id: string }[] }>('/api/nodes', {
    method: 'POST',
    body: { text: algorithm.reference() },
  });
  return { root, algorithm, ...started, nodeId: added.added[0].id };
}

describe('client Ethereum URL tracker', () => {
  it('does not check or call the RPC while disabled', async () => {
    const { root, algorithm, client, api, nodeId } = await clientAndNode();
    const rpc = await startMockRpc({ urls: 'https://new.example', updatedAt: Math.floor(Date.now() / 1000) });
    try {
      const report = await api<{ checked: number; updated: number; applied: number; pending: number; errors: number; skipped: number }>(
        '/api/url-tracker/check',
        { method: 'POST', body: { force: true } }
      );
      assert.deepEqual(report, { checked: 0, updated: 0, applied: 0, pending: 0, errors: 0, skipped: 0 });
      assert.equal(rpc.calls, 0, 'disabled tracking makes no Ethereum calls');
      const state = await api<ClientState>('/api/state');
      assert.equal(state.nodes.find((node) => node.id === nodeId)?.url, algorithm.url(), 'the node stays at its original URL');
    } finally {
      await rpc.close();
      await client.stop();
      await algorithm.stop();
      root.cleanup();
    }
  });

  it('caches the record, waits for the trust delay, then relocates the node', async () => {
    const { root, algorithm, client, api, nodeId } = await clientAndNode();
    const proxy = await startProxy(algorithm.url());
    const updatedAt = Math.floor(Date.now() / 1000);
    const rpc = await startMockRpc({ urls: proxy.url, updatedAt });
    try {
      await api<Settings>('/api/settings', {
        method: 'PATCH',
        body: {
          urlTracker: {
            enabled: true,
            contractAddress: CONTRACT,
            rpcUrl: rpc.url,
            chainId: CHAIN_ID,
            refreshHours: 24,
            trustDelayMinutes: 60,
          },
        },
      });

      // New record is fresh: it is cached but not trusted yet.
      const pending = await api<{ checked: number; applied: number; pending: number }>('/api/url-tracker/check', {
        method: 'POST',
        body: { force: true },
      });
      assert.equal(pending.checked, 1);
      assert.equal(pending.pending, 1);
      assert.equal(pending.applied, 0);
      let state = await api<ClientState>('/api/state');
      assert.equal(state.nodes.find((node) => node.id === nodeId)?.url, algorithm.url(), 'the fresh URL is not applied yet');
      assert.deepEqual(state.settings.urlTracker.cache[nodeId]?.urls, [proxy.url], 'URLs are cached locally');
      assert.equal(state.settings.urlTracker.cache[nodeId]?.updatedAt, updatedAt);

      // Once the delay is over (set to zero for the test) the pending record applies
      // without needing another contract read.
      await api('/api/settings', { method: 'PATCH', body: { urlTracker: { trustDelayMinutes: 0 } } });
      const applied = await api<{ checked: number; applied: number; pending: number }>('/api/url-tracker/check', {
        method: 'POST',
        body: { force: true },
      });
      assert.equal(applied.applied, 1);
      assert.equal(applied.pending, 0);
      state = await api<ClientState>('/api/state');
      const node = state.nodes.find((entry) => entry.id === nodeId);
      assert.equal(node?.url, proxy.url, 'the node moved to the first trusted URL');
      assert.equal(node?.id, nodeId, 'identity is unchanged');
      assert.equal(state.settings.urlTracker.cache[nodeId]?.appliedUrl, proxy.url);
      assert.equal(rpc.calls > 0, true);
    } finally {
      await rpc.close();
      await proxy.close();
      await client.stop();
      await algorithm.stop();
      root.cleanup();
    }
  });
});
