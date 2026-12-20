import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { contentIdOf, MiB, validateManifest, type Manifest } from '../../src/shared/content.js';
import { base64url } from '../../src/shared/encoding.js';
import { buildVvsh, type VvshBuildConfig } from '../../src/shared/vvsh-encode.js';
import { ADMIN, randomBytesOf, startProvider } from '../helpers.js';

const VVSH_CONFIG: VvshBuildConfig = {
  chunkSeconds: 1,
  previewSplits: 0,
  gop: 2,
  bitrates: [{ id: 'low', label: 'Low', kbps: 100 }],
};
const PREVIEW_CAP = 64 * 1024 * 1024;

describe('provider admin VVSH preview routes', async () => {
  const provider = await startProvider({ review: { enabled: false } });
  const url = provider.url();
  after(() => provider.stop());
  const source = randomBytesOf(3000, 31);
  const objects = new Map<string, Uint8Array>();
  const { file } = await buildVvsh(source, { totalSeconds: 2, config: VVSH_CONFIG }, (hash, data) => {
    objects.set(hash, data);
  });
  const manifest: Manifest = {
    v: 1,
    name: 'admin-preview.vvsh',
    mime: 'video/x-vvsh',
    size: 0,
    chunkSize: MiB,
    chunks: [],
    createdAt: new Date().toISOString(),
    vvsh: file,
  };
  validateManifest(manifest);
  for (const [hash, data] of objects) await provider.store.putChunk(hash, Buffer.from(data));
  const record = await provider.store.addContent(manifest, 'operator');
  assert.equal(contentIdOf(manifest), record.cid);

  const spec = base64url(
    new TextEncoder().encode(JSON.stringify({ r: file.root, c: file.meta.chunkCount, q: 'low', d: file.meta.bitrates[0].decodedBytes ?? source.length }))
  );
  const plain = (path: string, init: RequestInit = {}) => fetch(`${url}${path}`, init);
  const adminGet = (path: string, token = ADMIN) => plain(path, { headers: { 'x-admin-token': token } });

  it('keeps the public VVSH object and stream routes encryption-protected', async () => {
    for (const path of [`/v1/vvsh/objects/${file.root}`, `/v1/vvsh/stream/${spec}`]) {
      for (const headers of [{}, { 'x-admin-token': ADMIN }] as Record<string, string>[]) {
        const response = await plain(path, { headers });
        assert.equal(response.status, 403);
        const body = (await response.json()) as { error: { code: string } };
        assert.equal(body.error.code, 'encryption_required', 'an admin token does not open a public VVSH route to plaintext');
      }
    }
  });

  it('requires the admin token and returns exact object bytes', async () => {
    const object = Buffer.from(objects.get(file.root)!);
    const missingToken = await plain(`/v1/admin/vvsh/objects/${file.root}`);
    assert.equal(missingToken.status, 403);
    assert.match(JSON.stringify(await missingToken.json()), /Admin token required/);

    const wrongToken = await adminGet(`/v1/admin/vvsh/objects/${file.root}`, 'wrong-token');
    assert.equal(wrongToken.status, 403);

    const answer = await adminGet(`/v1/admin/vvsh/objects/${file.root}`);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('content-type'), 'application/octet-stream');
    assert.equal(answer.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), object, 'the exact stored object comes back');

    const missing = await adminGet('/v1/admin/vvsh/objects/vc1zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz');
    assert.equal(missing.status, 404);
  });

  it('serves admin stream ranges and complete capped preview bytes; the unauthenticated route is refused', async () => {
    const noToken = await plain(`/v1/admin/vvsh/stream/${spec}?preview=1`);
    assert.equal(noToken.status, 403);
    assert.match(JSON.stringify(await noToken.json()), /Admin token required/);

    const wrongToken = await adminGet(`/v1/admin/vvsh/stream/${spec}`, 'wrong-token');
    assert.equal(wrongToken.status, 403);

    const range = await plain(`/v1/admin/vvsh/stream/${spec}`, {
      headers: { 'x-admin-token': ADMIN, range: 'bytes=100-199' },
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 100-199/${source.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), source.subarray(100, 200), 'range bytes are the decoded stream');

    const preview = await adminGet(`/v1/admin/vvsh/stream/${spec}?preview=1`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-length'), String(source.length));
    assert.deepEqual(
      Buffer.from(await preview.arrayBuffer()),
      source,
      'a frames-mode preview reconstructs the original decoded stream'
    );

    const oversized = base64url(
      new TextEncoder().encode(
        JSON.stringify({
          r: file.root,
          c: file.meta.chunkCount,
          q: 'low',
          d: PREVIEW_CAP + 1,
        })
      )
    );
    const capped = await adminGet(`/v1/admin/vvsh/stream/${oversized}?preview=1`);
    assert.equal(capped.status, 413);
    const cappedBody = (await capped.json()) as { error: { code: string; message: string } };
    assert.equal(cappedBody.error.code, 'too_large');
    assert.match(cappedBody.error.message, /capped/);
  });

  it('targets admin-scoped routes from the admin modal and sends the token in a header', () => {
    const modal = readFileSync(new URL('../../gui/src/admin/ProviderTabs.tsx', import.meta.url), 'utf8');
    assert.match(modal, /\/v1\/admin\/vvsh\/objects\//, 'objects are read through the admin route');
    assert.match(modal, /\/v1\/admin\/vvsh\/stream\//, 'frames-mode previews are fetched through the admin route');
    assert.doesNotMatch(modal, /['"`]\/v1\/vvsh\//, 'the modal no longer targets the encryption-protected public routes');
    const api = readFileSync(new URL('../../gui/src/admin/api.ts', import.meta.url), 'utf8');
    assert.match(api, /x-admin-token/, 'adminBytes supplies the admin token by header');
    assert.doesNotMatch(api, /[?&](token|adminToken)=/, 'the admin token is never put in a URL');
  });
});
