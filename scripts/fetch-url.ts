#!/usr/bin/env tsx
// Fetch a URL into a provider the supported way: through NodeClient's node handshake
// (encryption + an authenticated session), which is what a plain `curl` cannot do.
// It prints the exact JSON body sent to POST /v1/content/fetch and the node's answer.
//
//   npx tsx scripts/fetch-url.ts \
//     --provider http://127.0.0.1:7701 \
//     --url https://example.org/clip.webm
//
// Optional: --name clip.webm --title "My clip" --meta '{"rating":"all"}' \
//           --vvsh '{"config":{"chunkSeconds":3,"previewSplits":4}}' --auth pseudonym
//
// A video is converted to .vvsh inside this request, which can take minutes; the helper
// therefore allows 15 minutes by default (override with --timeout-seconds). The provider
// has no HTTP request timeout, but a shorter client timeout would abandon the response.
import { generateIdentity } from '../src/shared/crypto.js';
import { NodeClient, type AuthMode } from '../src/shared/nodeclient.js';
import { RemoteError } from '../src/shared/remote.js';

const HELP = `Usage: npx tsx scripts/fetch-url.ts --provider <url> --url <http(s) url> [options]

Options:
  --provider <url>   Content provider node URL (required)
  --url <url>        http(s) URL to download (required)
  --name <name>      Saved file name (default: last path part of the URL)
  --title <title>    Display title used when announcing the content
  --meta <json>      Manifest metadata object, e.g. '{"rating":"all","topics":["demo"]}'
  --vvsh <json>      .vvsh settings for videos, e.g. '{"config":{"chunkSeconds":3}}'
                     (the config members may also be given directly: '{"chunkSeconds":3}')
  --created-at <iso> Explicit manifest createdAt (also makes the id reproducible)
  --auth <mode>      pseudonym (default), identity or anonymous
  --timeout-seconds <n> How long to wait for the download + automatic .vvsh build (default 900)
  --help             Show this help

This endpoint is encrypted/authenticated like every /v1 route. A plain curl cannot send
that request; this command uses NodeClient's handshake and prints the request/response.`;

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function jsonFlag(args: string[], name: string): unknown {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`--${name} must be valid JSON`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || !args.length) {
    console.log(HELP);
    return;
  }
  const provider = flag(args, 'provider');
  const url = flag(args, 'url');
  if (!provider) throw new Error('--provider is required');
  if (!url) throw new Error('--url is required');
  const auth = (flag(args, 'auth') ?? 'pseudonym') as AuthMode;
  if (!['pseudonym', 'identity', 'anonymous'].includes(auth)) throw new Error('--auth must be pseudonym, identity or anonymous');

  const body: Record<string, unknown> = { url };
  for (const key of ['name', 'title']) {
    const value = flag(args, key);
    if (value !== undefined) body[key] = value;
  }
  const createdAt = flag(args, 'created-at');
  if (createdAt !== undefined) body.createdAt = createdAt;
  for (const key of ['meta', 'vvsh']) {
    const value = jsonFlag(args, key);
    if (value !== undefined) body[key] = value;
  }

  const timeoutSeconds = Number(flag(args, 'timeout-seconds') ?? 900);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) throw new Error('--timeout-seconds must be a positive number');
  const timeoutMs = Math.round(timeoutSeconds * 1000);
  const client = new NodeClient({ url: provider.replace(/\/$/, ''), auth, identity: generateIdentity(), timeoutMs });
  console.log(`POST ${client.url}/v1/content/fetch`);
  console.log('Content-Type: application/json');
  console.log(`X-VibeShare-* encryption headers and Authorization: provided by NodeClient (${auth})`);
  console.log('');
  console.log(JSON.stringify(body, null, 2));
  try {
    const result = await client.json<Record<string, unknown>>('/v1/content/fetch', { method: 'POST', body, timeoutMs });
    console.log('');
    console.log('Response:');
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (error instanceof RemoteError) {
      console.error('');
      console.error(`Response: HTTP ${error.status} ${error.code}: ${error.message}`);
      if (error.body !== undefined) console.error(JSON.stringify(error.body, null, 2));
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
