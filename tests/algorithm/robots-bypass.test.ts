// Per-adapter robots.txt bypass: only an operator-acknowledged adapter may skip
// robots.txt, the bypass never becomes global, and the low-level fetcher still keeps
// its private-address guard, host spacing and redirect bound. No real network is used.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import type { AlgorithmConfig } from '../../src/algorithm/node.js';
import { PoliteFetcher, RobotsDisallowed } from '../../src/algorithm/crawler/fetcher.js';
import type { DeepPartial } from '../../src/node/node.js';
import { ADMIN, startAlgorithm } from '../helpers.js';

interface Site {
  origin: string;
  hits: Map<string, number>;
  close: () => Promise<void>;
}

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <title>Bypass channel</title>
 <entry>
  <id>yt:video:bypassVid01</id>
  <yt:videoId>bypassVid01</yt:videoId>
  <yt:channelId>UC1</yt:channelId>
  <title>Bypass video</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=bypassVid01"/>
  <published>2026-01-02T03:04:05Z</published>
  <author><name>Bypass Channel</name></author>
 </entry>
</feed>`;

async function startSite(): Promise<Site> {
  const hits = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nDisallow: /private\n');
      return;
    }
    if (path === '/private/secret') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Secret</title></head><body>ok</body></html>');
      return;
    }
    if (path === '/private/target') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('target');
      return;
    }
    if (path === '/redirect') {
      res.writeHead(302, { location: '/private/target' });
      res.end();
      return;
    }
    if (path === '/loop') {
      res.writeHead(302, { location: '/loop' });
      res.end();
      return;
    }
    if (path === '/private/site/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Private site</title></head><body>ok</body></html>');
      return;
    }
    if (path === '/private/youtube/feeds/videos.xml') {
      res.writeHead(200, { 'content-type': 'application/atom+xml' });
      res.end(FEED_XML);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

type AdapterFlags = { ignoreRobots?: boolean; robotsAcknowledged?: boolean };

function crawlerConfig(origin: string, flags: { web?: AdapterFlags; youtube?: AdapterFlags } = {}): DeepPartial<AlgorithmConfig> {
  return {
    crawler: {
      allowPrivateAddresses: true,
      hostDelayMs: 0,
      pauseMs: 0,
      queries: [],
      adapters: {
        youtube: {
          enabled: true,
          channels: ['UC1'],
          siteUrl: `${origin}/private/youtube`,
          apiKey: '',
          ...flags.youtube,
        },
        web: {
          enabled: true,
          seeds: [`${origin}/private/site/`],
          maxDepth: 0,
          sameSite: true,
          ...flags.web,
        },
      },
    },
  };
}

async function putAdminConfig(url: string, body: unknown): Promise<Response> {
  return fetch(url + '/v1/admin/config', {
    method: 'PUT',
    headers: { 'x-admin-token': ADMIN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('PoliteFetcher robots option', () => {
  it('skips robots checks and fetching when robots:false, while keeping redirects bounded and private addresses guarded', async () => {
    const site = await startSite();
    try {
      const polite = new PoliteFetcher({
        userAgent: 'VibeShareBot/0.1',
        defaultDelayMs: () => 0,
        timeoutMs: () => 5000,
        allowPrivate: () => true,
      });
      const bypassed = await polite.get(`${site.origin}/private/secret`, { robots: false });
      assert.equal(bypassed.status, 200);
      assert.equal(site.hits.get('/private/secret'), 1);
      assert.equal(site.hits.get('/robots.txt') ?? 0, 0, 'a bypassed fetch must not fetch robots.txt');

      const redirected = await polite.get(`${site.origin}/redirect`, { robots: false });
      assert.equal(redirected.text(), 'target');
      assert.equal(site.hits.get('/private/target'), 1);
      assert.equal(site.hits.get('/robots.txt') ?? 0, 0, 'redirect hops stay in the same robots bypass');

      await assert.rejects(polite.get(`${site.origin}/loop`, { robots: false }), /Too many redirects/);

      // The default remains the normal, robots-respecting path.
      await assert.rejects(polite.get(`${site.origin}/private/secret`), RobotsDisallowed);
      assert.equal(site.hits.get('/private/secret'), 1, 'the normal path refuses before requesting the URL');
      assert.equal(site.hits.get('/robots.txt'), 1, 'the normal path still fetches robots.txt');

      // A bypassed request is not exempt from the private-address guard.
      const guarded = new PoliteFetcher({
        userAgent: 'VibeShareBot/0.1',
        defaultDelayMs: () => 0,
        timeoutMs: () => 5000,
        allowPrivate: () => false,
      });
      await assert.rejects(guarded.get(`${site.origin}/private/secret`, { robots: false }), /private address/i);
    } finally {
      await site.close();
    }
  });

  it('keeps per-host spacing while bypassing robots checks', async () => {
    const site = await startSite();
    try {
      const polite = new PoliteFetcher({
        userAgent: 'VibeShareBot/0.1',
        defaultDelayMs: () => 50,
        timeoutMs: () => 5000,
        allowPrivate: () => true,
      });
      const started = Date.now();
      await polite.get(`${site.origin}/private/secret`, { robots: false });
      await polite.get(`${site.origin}/private/target`, { robots: false });
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 40, `expected the per-host delay to apply, got ${elapsed}ms`);
      assert.equal(site.hits.get('/robots.txt') ?? 0, 0);
    } finally {
      await site.close();
    }
  });
});

describe('crawler adapter robots bypass', () => {
  it('still honors robots.txt by default', async () => {
    const site = await startSite();
    const node = await startAlgorithm(crawlerConfig(site.origin));
    try {
      await assert.rejects(node.crawler.runOnce('web', `${site.origin}/private/site/`), RobotsDisallowed);
      assert.equal(site.hits.get('/private/site/') ?? 0, 0);
      assert.equal(site.hits.get('/robots.txt'), 1);
    } finally {
      await node.stop();
      await site.close();
    }
  });

  it('bypasses only when both ignoreRobots and robotsAcknowledged are true', async () => {
    const site = await startSite();
    const node = await startAlgorithm(crawlerConfig(site.origin, { web: { ignoreRobots: true, robotsAcknowledged: true } }));
    try {
      const result = await node.crawler.runOnce('web', `${site.origin}/private/site/`);
      assert.equal(result.adapter, 'web');
      assert.equal(site.hits.get('/private/site/'), 1);
      assert.equal(site.hits.get('/robots.txt') ?? 0, 0, 'the bypass does not fetch robots.txt merely to ignore it');
    } finally {
      await node.stop();
      await site.close();
    }
  });

  it('does not bypass with acknowledgement alone or with ignoreRobots false', async () => {
    for (const web of [{ robotsAcknowledged: true }, { ignoreRobots: false, robotsAcknowledged: true }]) {
      const site = await startSite();
      const node = await startAlgorithm(crawlerConfig(site.origin, { web }));
      try {
        await assert.rejects(node.crawler.runOnce('web', `${site.origin}/private/site/`), RobotsDisallowed, JSON.stringify(web));
        assert.equal(site.hits.get('/private/site/') ?? 0, 0, JSON.stringify(web));
        assert.equal(site.hits.get('/robots.txt'), 1, JSON.stringify(web));
      } finally {
        await node.stop();
        await site.close();
      }
    }
  });

  it('never bypasses ignoreRobots:true without acknowledgement, even if such a config is loaded directly', async () => {
    const site = await startSite();
    const node = await startAlgorithm(crawlerConfig(site.origin, { web: { ignoreRobots: true } }));
    try {
      await assert.rejects(node.crawler.runOnce('web', `${site.origin}/private/site/`), RobotsDisallowed);
      assert.equal(site.hits.get('/private/site/') ?? 0, 0, 'the backend must fail closed without the acknowledgement');
      assert.equal(site.hits.get('/robots.txt'), 1);
    } finally {
      await node.stop();
      await site.close();
    }
  });

  it('keeps the bypass per adapter: a bypassed YouTube key does not bypass the web adapter', async () => {
    const site = await startSite();
    const node = await startAlgorithm(
      crawlerConfig(site.origin, { youtube: { ignoreRobots: true, robotsAcknowledged: true } })
    );
    try {
      const youtube = await node.crawler.runOnce('youtube');
      assert.equal(youtube.adapter, 'youtube');
      assert.ok(node.registry.get('yt:bypassVid01'), 'the YouTube feed under /private was fetched and ingested');
      assert.equal(site.hits.get('/private/youtube/feeds/videos.xml'), 1);
      assert.equal(site.hits.get('/robots.txt') ?? 0, 0, 'the bypassed YouTube feed did not need robots.txt');

      await assert.rejects(node.crawler.runOnce('web', `${site.origin}/private/site/`), RobotsDisallowed);
      assert.equal(site.hits.get('/private/site/') ?? 0, 0, 'the web adapter still obeys robots.txt');
      assert.equal(site.hits.get('/robots.txt'), 1, 'the normal web fetch fetched robots.txt');
    } finally {
      await node.stop();
      await site.close();
    }
  });
});

describe('crawler robots bypass config validation', () => {
  it('rejects missing acknowledgement and non-boolean flags; accepts acknowledgement alone and both true', async () => {
    const node = await startAlgorithm({});
    try {
      const missingAck = await putAdminConfig(node.url(), { crawler: { adapters: { web: { ignoreRobots: true } } } });
      assert.equal(missingAck.status, 400);
      const missingText = await missingAck.text();
      assert.match(missingText, /crawler\.adapters\.web/);
      assert.match(missingText, /robotsAcknowledged/);
      assert.equal(node.config.crawler.adapters.web.ignoreRobots, undefined, 'a rejected update is not saved');

      for (const [id, adapter] of [
        ['youtube', { ignoreRobots: true, robotsAcknowledged: false }],
        ['web', { ignoreRobots: 'true' }],
        ['web', { robotsAcknowledged: 1 }],
      ] as [string, Record<string, unknown>][]) {
        const response = await putAdminConfig(node.url(), { crawler: { adapters: { [id]: adapter } } });
        assert.equal(response.status, 400, `${id} ${JSON.stringify(adapter)}`);
        const text = await response.text();
        assert.match(text, /ignoreRobots|robotsAcknowledged/);
      }

      // Acknowledgement without ignoreRobots is allowed and does not insert the default flag.
      const ackOnly = await putAdminConfig(node.url(), { crawler: { adapters: { web: { robotsAcknowledged: true } } } });
      assert.equal(ackOnly.status, 200);
      assert.equal(node.config.crawler.adapters.web.robotsAcknowledged, true);
      assert.equal(node.config.crawler.adapters.web.ignoreRobots, undefined);

      // An existing acknowledgement allows enabling ignoreRobots.
      const both = await putAdminConfig(node.url(), { crawler: { adapters: { web: { ignoreRobots: true } } } });
      assert.equal(both.status, 200);
      assert.equal(node.config.crawler.adapters.web.ignoreRobots, true);
      assert.equal(node.config.crawler.adapters.web.robotsAcknowledged, true);
    } finally {
      await node.stop();
    }
  });
});
