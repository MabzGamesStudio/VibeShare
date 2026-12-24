// The auto-upload URL transformer is untrusted user code. Its compiler/checker and
// sandbox must reject broken/missing functions, keep Node globals out, bound execution
// with a timeout, and only ever hand an http(s) URL to a provider.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyAutoUploadTransformer,
  compileAutoUploadTransformer,
  httpUrl,
  TRANSFORMER_MAX_CODE_LENGTH,
  validateAutoUploadTransformer,
} from '../../src/algorithm/autoUploadTransform.js';

describe('auto-upload transformer compilation', () => {
  it('treats missing or blank code as pass-through', () => {
    for (const code of [undefined, '', '   \n\t ']) {
      assert.deepEqual(validateAutoUploadTransformer({ code }), { ok: true });
      const result = validateAutoUploadTransformer({ code, input: { url: 'https://videos.example.test/watch?v=1' } });
      assert.equal(result.ok, true);
      assert.equal(result.output, 'https://videos.example.test/watch?v=1');
    }
  });

  it('compiles the documented function with comments and passes every input field', () => {
    const code = `// turn a watch page into a direct URL
function transform(input) {
  if (!input.url.startsWith('https://videos.example.test/')) return input.url;
  return 'https://downloads.example.test/' + input.platform + '/' + encodeURIComponent(input.contentKey ?? '') +
    '?creator=' + encodeURIComponent(input.creatorName ?? '') + '&title=' + encodeURIComponent(input.title ?? '');
}`;
    const result = validateAutoUploadTransformer({
      code,
      input: {
        url: 'https://videos.example.test/watch?v=abc',
        platform: 'youtube',
        creatorId: 'yt:UC1',
        creatorName: 'A Creator',
        title: 'A "quoted" title',
        contentId: 'vs1' + 'a'.repeat(52),
        contentKey: 'yt:abc',
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(
      result.output,
      'https://downloads.example.test/youtube/yt%3Aabc?creator=A%20Creator&title=A%20%22quoted%22%20title'
    );
  });

  it('reports syntax errors and a missing transform function', () => {
    const syntax = validateAutoUploadTransformer({ code: 'function transform(input) {' });
    assert.equal(syntax.ok, false);
    assert.equal(syntax.output, undefined);
    assert.match(syntax.error ?? '', /Unexpected|Unexpected end|Unexpected token/i);

    const missing = validateAutoUploadTransformer({ code: 'const transform = 3;' });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? '', /must define function transform/);
  });

  it('rejects non-string and oversized transformer source', () => {
    const nonString = validateAutoUploadTransformer({ code: 42 as unknown as string });
    assert.equal(nonString.ok, false);
    assert.match(nonString.error ?? '', /JavaScript source text/i);

    const tooLong = validateAutoUploadTransformer({ code: `function transform() { return input.url; }\n` + ' '.repeat(TRANSFORMER_MAX_CODE_LENGTH + 1) });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.error ?? '', /too long/i);
  });

  it('does not execute the transform body unless a test input is supplied', () => {
    const code = `function transform(input) { throw new Error('called'); }`;
    assert.deepEqual(validateAutoUploadTransformer({ code }), { ok: true });
    const called = validateAutoUploadTransformer({ code, input: { url: 'https://videos.example.test/a' } });
    assert.equal(called.ok, false);
    assert.match(called.error ?? '', /called/);
  });

  it('requires a URL when testing and an object test input', () => {
    const noUrl = validateAutoUploadTransformer({ code: '', input: {} });
    assert.equal(noUrl.ok, false);
    assert.match(noUrl.error ?? '', /URL is required/i);

    const badInput = validateAutoUploadTransformer({ code: '', input: 'x' as unknown as { url: string } });
    assert.equal(badInput.ok, false);
    assert.match(badInput.error ?? '', /test input must be an object/i);
  });
});

describe('auto-upload transformer execution', () => {
  it('accepts only string http(s) outputs', () => {
    const withInput = (output: string) =>
      validateAutoUploadTransformer({
        code: `function transform(input) { return ${JSON.stringify(output)}; }`,
        input: { url: 'https://videos.example.test/a' },
      });
    for (const output of ['https://downloads.example.test/a', 'HTTP://downloads.example.test/a']) {
      const result = withInput(output);
      assert.equal(result.ok, true, output);
      assert.equal(typeof result.output, 'string');
    }
    for (const output of ['ftp://downloads.example.test/a', 'javascript:alert(1)', '/relative', 'not a url', 'data:text/plain,hi']) {
      const result = withInput(output);
      assert.equal(result.ok, false, output);
      assert.match(result.error ?? '', /http\(s\) URL/i);
    }

    const nonString = validateAutoUploadTransformer({
      code: `function transform(input) { return { url: input.url }; }`,
      input: { url: 'https://videos.example.test/a' },
    });
    assert.equal(nonString.ok, false);
    assert.match(nonString.error ?? '', /http\(s\) URL/i);

    const missing = validateAutoUploadTransformer({
      code: `function transform(input) { return undefined; }`,
      input: { url: 'https://videos.example.test/a' },
    });
    assert.equal(missing.ok, false);
  });

  it('reports thrown transform errors without crashing', () => {
    const result = validateAutoUploadTransformer({
      code: `function transform(input) { throw new Error('video unavailable'); }`,
      input: { url: 'https://videos.example.test/a' },
    });
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /video unavailable/);
  });

  it('times out a transformer that never returns', () => {
    const started = Date.now();
    const result = validateAutoUploadTransformer({
      code: `function transform(input) { while (true) {} }`,
      input: { url: 'https://videos.example.test/a' },
    });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /timed out/i);
    assert.ok(elapsed < 2_000, `timed out after ${elapsed}ms`);
  });

  it('has no Node globals and disables string code generation', () => {
    const compiled = compileAutoUploadTransformer(`
      function transform(input) {
        return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof Buffer, typeof module, typeof globalThis.process].join(',');
      }
    `);
    assert.equal(compiled.ok, true);
    assert.ok(compiled.ok && compiled.transformer);
    const raw = compiled.transformer.apply({ url: 'https://videos.example.test/a' });
    assert.equal(raw, 'undefined,undefined,undefined,undefined,undefined,undefined,undefined');

    for (const body of [
      `return process.env.HOME;`,
      `return require('node:fs');`,
      `return eval('1 + 1');`,
      `return new Function('return 1')();`,
      `return this.constructor.constructor('return process')();`,
      `return input.constructor.constructor('return process')();`,
    ]) {
      const result = validateAutoUploadTransformer({
        code: `function transform(input) { ${body} }`,
        input: { url: 'https://videos.example.test/a' },
      });
      assert.equal(result.ok, false, body);
      assert.equal(result.output, undefined, body);
    }
  });

  it('does not let test input strings inject code into the sandbox call', () => {
    const title = `'); throw new Error('injected'); //`;
    const result = validateAutoUploadTransformer({
      code: `function transform(input) { return 'https://downloads.example.test/' + encodeURIComponent(input.title); }`,
      input: { url: 'https://videos.example.test/a', title },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.output, `https://downloads.example.test/${encodeURIComponent(title)}`);
  });

  it('validates and trims http URLs with a length bound', () => {
    assert.equal(httpUrl(' https://downloads.example.test/a '), 'https://downloads.example.test/a');
    assert.equal(httpUrl('http://downloads.example.test/a'), 'http://downloads.example.test/a');
    assert.equal(httpUrl('ftp://downloads.example.test/a'), undefined);
    assert.equal(httpUrl('https://downloads.example.test/' + 'a'.repeat(5000)), undefined);
    assert.equal(httpUrl('not a url'), undefined);
    assert.equal(httpUrl(123), undefined);
  });

  it('applies a compiled transformer or pass-through consistently', () => {
    const compiled = compileAutoUploadTransformer(`function transform(input) { return input.url + '?direct=1'; }`);
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    assert.deepEqual(applyAutoUploadTransformer(compiled.transformer, { url: 'https://videos.example.test/a' }), {
      ok: true,
      output: 'https://videos.example.test/a?direct=1',
    });
    assert.deepEqual(applyAutoUploadTransformer(undefined, { url: 'https://videos.example.test/a' }), {
      ok: true,
      output: 'https://videos.example.test/a',
    });
    assert.equal(applyAutoUploadTransformer(undefined, { url: 'ftp://videos.example.test/a' }).ok, false);
  });
});
