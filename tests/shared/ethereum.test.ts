// Ethereum URL tracking: address normalization, tracker URL lists, settings and the
// read-only contract helpers against a local JSON-RPC mock (no real network).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { Interface, Wallet, getAddress, type Provider } from 'ethers';
import { defaultSettings, normalizeSettings } from '../../src/shared/clientdefaults.js';
import {
  DEFAULT_URL_TRACKER_SETTINGS,
  URL_TRACKER_ABI,
  formatTrackerUrls,
  isEthereumAddress,
  normalizeEthereumAddress,
  normalizeUrlTrackerSettings,
  parseTrackerUrls,
  readUrlTrackerEntry,
  urlTrackerChainTime,
  urlTrackerContract,
  urlTrackerProvider,
  type UrlTrackerCacheEntry,
  type UrlTrackerClientSettings,
  type UrlTrackerEntry,
} from '../../src/shared/ethereum.js';

// A public test key, generated for these tests only — never a real wallet secret.
const TEST_PRIVATE_KEY = `0x${'11'.repeat(32)}`;
const wallet = new Wallet(TEST_PRIVATE_KEY);
const ADDRESS = wallet.address;
/** One of the EIP-55 examples, independent of the generated test wallet. */
const EIP55_ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const CONTRACT = getAddress(`0x${'22'.repeat(20)}`);
const BLOCK_TIME = 1_700_000_000;
const iface = new Interface(URL_TRACKER_ABI);

interface RpcServer {
  url: string;
  methods: string[];
  close: () => Promise<void>;
}

/** A tiny JSON-RPC server on an ephemeral loopback port. */
async function startRpc(handler: (method: string, params: unknown[]) => unknown | Promise<unknown>): Promise<RpcServer> {
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as
      | { id: unknown; method: string; params?: unknown[] }
      | { id: unknown; method: string; params?: unknown[] }[];
    const requests = Array.isArray(parsed) ? parsed : [parsed];
    const answers = await Promise.all(
      requests.map(async (entry) => {
        methods.push(entry.method);
        try {
          const result = await handler(entry.method, entry.params ?? []);
          return { jsonrpc: '2.0', id: entry.id, result };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id: entry.id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          };
        }
      })
    );
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    methods,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const MOCK_BLOCK = {
  number: '0x10',
  hash: `0x${'ab'.repeat(32)}`,
  parentHash: `0x${'cd'.repeat(32)}`,
  nonce: '0x0000000000000000',
  sha3Uncles: `0x${'00'.repeat(32)}`,
  logsBloom: `0x${'00'.repeat(256)}`,
  transactionsRoot: `0x${'00'.repeat(32)}`,
  stateRoot: `0x${'00'.repeat(32)}`,
  receiptsRoot: `0x${'00'.repeat(32)}`,
  miner: `0x${'00'.repeat(20)}`,
  difficulty: '0x0',
  extraData: '0x',
  gasLimit: '0x1c9c380',
  gasUsed: '0x0',
  timestamp: `0x${BLOCK_TIME.toString(16)}`,
  baseFeePerGas: '0x3b9aca00',
  transactions: [],
};

/** Answers `eth_call` for `getEntry(account)` with the given record. */
function entryHandler(account: string, entry: UrlTrackerEntry, failCall = false) {
  return async (method: string, params: unknown[]): Promise<unknown> => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_call') {
      if (failCall) throw new Error('execution reverted');
      const call = params[0] as { to?: string; data?: string };
      assert.equal(String(call.to ?? '').toLowerCase(), CONTRACT.toLowerCase(), 'the call names the tracker contract');
      const parsed = iface.parseTransaction({ data: call.data ?? '' });
      assert.equal(parsed?.name, 'getEntry');
      assert.equal(String(parsed?.args[0] ?? '').toLowerCase(), account.toLowerCase(), 'the call names the expected account');
      return iface.encodeFunctionResult('getEntry', [entry.urls, entry.updatedAt, entry.locked]);
    }
    if (method === 'eth_getBlockByNumber') return MOCK_BLOCK;
    throw new Error(`unexpected RPC method: ${method}`);
  };
}

describe('Ethereum address normalization', () => {
  it('checksums valid addresses, accepts unprefixed lowercase forms and derives addresses from public keys', () => {
    assert.equal(normalizeEthereumAddress(ADDRESS), ADDRESS);
    assert.equal(normalizeEthereumAddress(ADDRESS.toLowerCase()), ADDRESS);
    assert.equal(normalizeEthereumAddress(EIP55_ADDRESS), EIP55_ADDRESS);
    assert.equal(normalizeEthereumAddress(EIP55_ADDRESS.toLowerCase()), EIP55_ADDRESS);
    assert.equal(normalizeEthereumAddress(EIP55_ADDRESS.slice(2)), EIP55_ADDRESS);
    assert.equal(normalizeEthereumAddress(ADDRESS.slice(2)), ADDRESS, 'no 0x prefix is accepted');
    assert.equal(normalizeEthereumAddress(ADDRESS.slice(2).toLowerCase()), ADDRESS);
    assert.equal(isEthereumAddress(ADDRESS), true);
    assert.equal(isEthereumAddress(ADDRESS.toLowerCase()), true);
    assert.equal(isEthereumAddress('not an address'), false);

    assert.equal(normalizeEthereumAddress(wallet.signingKey.publicKey), ADDRESS, 'uncompressed public key');
    assert.equal(normalizeEthereumAddress(wallet.signingKey.compressedPublicKey), ADDRESS, 'compressed public key');

    // A wrong mixed-case checksum is rejected, not silently re-checksummed.
    const index = ADDRESS.slice(2).search(/[a-fA-F]/) + 2;
    const flipped = ADDRESS[index] === ADDRESS[index].toLowerCase() ? ADDRESS[index].toUpperCase() : ADDRESS[index].toLowerCase();
    const badChecksum = `${ADDRESS.slice(0, index)}${flipped}${ADDRESS.slice(index + 1)}`;
    assert.notEqual(badChecksum, ADDRESS);
    assert.equal(normalizeEthereumAddress(badChecksum), undefined);
  });

  it('rejects private keys, malformed values and empty input', () => {
    for (const value of [
      wallet.privateKey, // 32-byte private key (0x + 64 hex)
      wallet.privateKey.slice(2), // the same key without 0x
      '',
      '   ',
      undefined,
      null,
      'not an address',
      '0x',
      '0x1234',
      `0x${'g'.repeat(40)}`,
      `0x${'1'.repeat(39)}`,
      `0x${'1'.repeat(41)}`,
      `0x02${'00'.repeat(32)}`, // 33 bytes, but not a point on the curve
    ]) {
      assert.equal(normalizeEthereumAddress(value), undefined, `should reject ${JSON.stringify(value)}`);
    }
  });
});

describe('tracker URL lists', () => {
  it('splits on commas and newlines, trims, dedupes in order and reports invalid entries', () => {
    const input =
      ' https://a.example/one , https://b.example/two\nhttps://a.example/one\r\nftp://bad.example/x, not-a-url, https://c.example/three ';
    assert.deepEqual(parseTrackerUrls(input), {
      urls: ['https://a.example/one', 'https://b.example/two', 'https://c.example/three'],
      invalid: ['ftp://bad.example/x', 'not-a-url'],
    });
    assert.deepEqual(parseTrackerUrls(''), { urls: [], invalid: [] });
    assert.deepEqual(parseTrackerUrls(undefined), { urls: [], invalid: [] });
    assert.deepEqual(parseTrackerUrls('https://a.example/one,,,\n\nhttps://a.example/one'), {
      urls: ['https://a.example/one'],
      invalid: [],
    });
    assert.deepEqual(parseTrackerUrls('javascript:alert(1), data:text/plain, mailto:a@b.example'), {
      urls: [],
      invalid: ['javascript:alert(1)', 'data:text/plain', 'mailto:a@b.example'],
    });
  });

  it('formats a list so parsing it gives the same URLs back', () => {
    const urls = ['https://a.example/one?x=1&y=2', 'https://b.example/two'];
    assert.equal(formatTrackerUrls(urls), 'https://a.example/one?x=1&y=2, https://b.example/two');
    assert.deepEqual(parseTrackerUrls(formatTrackerUrls(urls)), { urls, invalid: [] });
    assert.equal(formatTrackerUrls([]), '');
    assert.deepEqual(parseTrackerUrls(formatTrackerUrls([])), { urls: [], invalid: [] });
  });
});

describe('URL tracker settings', () => {
  it('are off by default with a daily refresh and a one-hour trust delay', () => {
    const settings = defaultSettings();
    assert.deepEqual(settings.urlTracker, DEFAULT_URL_TRACKER_SETTINGS);
    assert.equal(settings.urlTracker.enabled, false);
    assert.equal(settings.urlTracker.contractAddress, '');
    assert.equal(settings.urlTracker.rpcUrl, '');
    assert.equal(settings.urlTracker.chainId, 1);
    assert.equal(settings.urlTracker.refreshHours, 24);
    assert.equal(settings.urlTracker.trustDelayMinutes, 60);
    assert.deepEqual(settings.urlTracker.cache, {});
    assert.deepEqual(normalizeUrlTrackerSettings(undefined), DEFAULT_URL_TRACKER_SETTINGS);
    assert.deepEqual(normalizeUrlTrackerSettings({}), DEFAULT_URL_TRACKER_SETTINGS);
  });

  it('clamps the numeric fields and keeps enabled strictly boolean', () => {
    const cases: [Partial<UrlTrackerClientSettings>, Partial<UrlTrackerClientSettings>][] = [
      [{ chainId: 0 }, { chainId: 1 }],
      [{ chainId: -5 }, { chainId: 1 }],
      [{ chainId: 31337.9 }, { chainId: 31337 }],
      [{ refreshHours: 0 }, { refreshHours: 24 }],
      [{ refreshHours: -5 }, { refreshHours: 24 }],
      [{ refreshHours: Number.NaN }, { refreshHours: 24 }],
      [{ refreshHours: 0.5 }, { refreshHours: 1 }],
      [{ refreshHours: 20_000 }, { refreshHours: 8760 }],
      [{ trustDelayMinutes: 0 }, { trustDelayMinutes: 0 }],
      [{ trustDelayMinutes: -1 }, { trustDelayMinutes: 60 }],
      [{ trustDelayMinutes: 60.9 }, { trustDelayMinutes: 60 }],
      [{ trustDelayMinutes: 600_000 }, { trustDelayMinutes: 525_600 }],
      [{ enabled: 'yes' as unknown as boolean }, { enabled: false }],
    ];
    for (const [input, expected] of cases) {
      const normalized = normalizeUrlTrackerSettings(input) as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(normalized[key], value, `${JSON.stringify(input)} → ${key}`);
      }
    }
  });

  it('trims the address fields and cleans cached records', () => {
    const raw: Partial<UrlTrackerClientSettings> = {
      enabled: true,
      contractAddress: '  0x1111111111111111111111111111111111111111  ',
      rpcUrl: ' https://rpc.example/eth ',
      chainId: 31337,
      refreshHours: 6,
      trustDelayMinutes: 15,
      cache: {
        good: {
          ethereumAddress: ADDRESS,
          contractAddress: CONTRACT,
          urls: ['https://a.example/one', 'ftp://bad.example', 'data:text/plain', 7 as unknown as string],
          updatedAt: 1_700_000_000,
          checkedAt: '2026-01-01T00:00:00.000Z',
          appliedUrl: 'https://a.example/one',
          error: 'RPC down',
        },
        weird: { urls: 'not-a-list', updatedAt: 'not-a-number' },
        dropNull: null,
        dropArray: [],
        dropString: 'nope',
      } as unknown as Record<string, UrlTrackerCacheEntry>,
    };
    const normalized = normalizeUrlTrackerSettings(raw);
    assert.equal(normalized.enabled, true);
    assert.equal(normalized.contractAddress, '0x1111111111111111111111111111111111111111');
    assert.equal(normalized.rpcUrl, 'https://rpc.example/eth');
    assert.equal(normalized.chainId, 31337);
    assert.equal(normalized.refreshHours, 6);
    assert.equal(normalized.trustDelayMinutes, 15);
    assert.deepEqual(normalized.cache.good, {
      ethereumAddress: ADDRESS,
      contractAddress: CONTRACT,
      urls: ['https://a.example/one'],
      updatedAt: 1_700_000_000,
      checkedAt: '2026-01-01T00:00:00.000Z',
      appliedUrl: 'https://a.example/one',
      error: 'RPC down',
    });
    assert.deepEqual(Object.keys(normalized.cache).sort(), ['good', 'weird']);
    assert.deepEqual(normalized.cache.weird.urls, []);
    assert.equal(normalized.cache.weird.updatedAt, undefined);
    assert.equal(normalized.cache.weird.ethereumAddress, undefined);
  });

  it('normalizes inside the client settings, keeping the defaults when fields are invalid', () => {
    const base = defaultSettings();
    const loaded = normalizeSettings({
      ...base,
      urlTracker: {
        ...base.urlTracker,
        enabled: true,
        chainId: 0,
        refreshHours: 0,
        trustDelayMinutes: -5,
        cache: { node: { urls: ['https://a.example/one', 'ftp://bad.example'], updatedAt: 1_700_000_000 } },
      },
    });
    assert.equal(loaded.urlTracker.enabled, true);
    assert.equal(loaded.urlTracker.chainId, 1);
    assert.equal(loaded.urlTracker.refreshHours, 24);
    assert.equal(loaded.urlTracker.trustDelayMinutes, 60);
    assert.deepEqual(loaded.urlTracker.cache.node.urls, ['https://a.example/one']);
    assert.equal(loaded.urlTracker.cache.node.updatedAt, 1_700_000_000);
  });
});

describe('URL tracker contract reads', () => {
  it('reads getEntry from a local JSON-RPC endpoint and uses the latest block time', async () => {
    const entry: UrlTrackerEntry = {
      urls: 'https://a.example/one, https://b.example/two',
      updatedAt: BLOCK_TIME,
      locked: true,
    };
    const rpc = await startRpc(entryHandler(ADDRESS, entry));
    try {
      const provider = urlTrackerProvider(rpc.url, 1);
      assert.deepEqual(await readUrlTrackerEntry(provider, CONTRACT, ADDRESS), entry);
      assert.deepEqual(await readUrlTrackerEntry(provider, CONTRACT, ADDRESS.toLowerCase()), entry);
      assert.deepEqual(await readUrlTrackerEntry(provider, CONTRACT, wallet.signingKey.compressedPublicKey), entry);
      assert.equal(await urlTrackerChainTime(provider), BLOCK_TIME);
      assert.ok(rpc.methods.includes('eth_call'), 'the entry was read with eth_call');
      assert.ok(rpc.methods.includes('eth_getBlockByNumber'), 'the chain time came from the latest block');
    } finally {
      await rpc.close();
    }
  });

  it('rejects an invalid account, an invalid contract and an RPC failure', async () => {
    const entry: UrlTrackerEntry = { urls: '', updatedAt: 0, locked: false };
    const rpc = await startRpc(entryHandler(ADDRESS, entry));
    try {
      const provider = urlTrackerProvider(rpc.url, 1);
      await assert.rejects(readUrlTrackerEntry(provider, CONTRACT, 'not-an-address'), /Invalid Ethereum address/);
      await assert.rejects(readUrlTrackerEntry(provider, 'not-a-contract', ADDRESS), /invalid address/i);
      assert.throws(() => urlTrackerContract('not-a-contract', provider), /invalid address/i);
    } finally {
      await rpc.close();
    }

    const failing = await startRpc(entryHandler(ADDRESS, entry, true));
    try {
      await assert.rejects(readUrlTrackerEntry(urlTrackerProvider(failing.url, 1), CONTRACT, ADDRESS), /missing revert data|execution reverted|CALL_EXCEPTION/i);
    } finally {
      await failing.close();
    }
  });

  it('falls back to wall-clock time when the latest block cannot be read', async () => {
    const before = Math.floor(Date.now() / 1000);
    const down = await urlTrackerChainTime({
      getBlock: async () => {
        throw new Error('RPC unavailable');
      },
    } as unknown as Provider);
    const noTimestamp = await urlTrackerChainTime({
      getBlock: async () => ({ timestamp: Number.NaN }),
    } as unknown as Provider);
    const after = Math.floor(Date.now() / 1000);
    assert.ok(down >= before && down <= after, `${down} should be the current wall-clock time`);
    assert.ok(noTimestamp >= before && noTimestamp <= after, `${noTimestamp} should be the current wall-clock time`);
  });
});
