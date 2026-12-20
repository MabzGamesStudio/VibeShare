// The node-reference registries: node kinds and key algorithms are open — the parser
// reads them, so a fork registers its own (`storage`, another key format) without
// touching parseNodeRef. The built-ins must stay byte-identical.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatNodeRef,
  keyAlgorithms,
  keyAlgorithmOf,
  nodeTypes,
  normalizeNodeUrl,
  parseNodeRef,
  parseNodeRefs,
  registerKeyAlgorithm,
  registerNodeType,
} from '../../src/shared/noderef.js';

const KEY = `vk1${'a'.repeat(52)}`;

describe('node references', () => {
  it('parses and formats the references it always has, byte for byte', () => {
    for (const type of ['provider', 'algorithm'] as const) {
      const ref = `vs:${type}:${KEY}@https://cdn.example.org`;
      const parsed = parseNodeRef(ref);
      assert.ok(parsed);
      assert.equal(parsed.type, type);
      assert.equal(parsed.id, KEY);
      assert.equal(parsed.url, 'https://cdn.example.org');
      assert.equal(formatNodeRef({ type: parsed.type!, id: parsed.id!, url: parsed.url }), ref);
    }
    // Keys and types are case-insensitive on the wire, and lower-cased on the way in.
    const mixed = parseNodeRef(`VS:PROVIDER:${KEY.toUpperCase()}@https://cdn.example.org`);
    assert.equal(mixed?.type, 'provider');
    assert.equal(mixed?.id, KEY);
    // A bare URL works and carries no type or key.
    assert.deepEqual(parseNodeRef('https://cdn.example.org/'), { url: 'https://cdn.example.org' });
    // …and so does the vibeshare:// prefix.
    assert.equal(parseNodeRef(`vibeshare://vs:algorithm:${KEY}@http://203.0.113.7:7702`)?.url, 'http://203.0.113.7:7702');
  });

  it('defaults a missing scheme to https for bare hosts', () => {
    assert.deepEqual(parseNodeRef('cdn.example.org'), { url: 'https://cdn.example.org' });
    assert.deepEqual(parseNodeRef('feed.example.org:7702/path/'), { url: 'https://feed.example.org:7702/path' });
    assert.deepEqual(parseNodeRef('CDN.Example.ORG'), { url: 'https://cdn.example.org' });
    assert.deepEqual(parseNodeRef('localhost:7702'), { url: 'https://localhost:7702' });
    assert.deepEqual(parseNodeRef('127.0.0.1:7702'), { url: 'https://127.0.0.1:7702' });
    assert.deepEqual(parseNodeRef('[::1]:7702'), { url: 'https://[::1]:7702' });
    assert.equal(normalizeNodeUrl('  cdn.example.org/  '), 'https://cdn.example.org');
    // Explicit schemes, ports and paths keep their existing meaning.
    assert.equal(normalizeNodeUrl('http://10.0.0.5:7702/'), 'http://10.0.0.5:7702');
    assert.equal(normalizeNodeUrl('https://cdn.example.org/path/'), 'https://cdn.example.org/path');
    assert.equal(normalizeNodeUrl('ftp://cdn.example.org'), null);
    assert.equal(normalizeNodeUrl('user:pass@cdn.example.org'), null);
    // The URL after the `@` of a vs: reference takes the same path.
    assert.deepEqual(parseNodeRef(`vs:provider:${KEY}@cdn.example.org`), {
      type: 'provider',
      id: KEY,
      url: 'https://cdn.example.org',
    });
    assert.equal(parseNodeRef(`vs:algorithm:${KEY}@feed.example.org:7702`)?.url, 'https://feed.example.org:7702');
  });

  it('keeps ambiguous or invalid scheme-less input invalid', () => {
    const invalid = [
      'garbage',
      'not-a-url',
      'cdn.example.org:bad',
      'cdn.example.org:99999',
      'http://',
      'ftp://x',
      'https://user:pass@example.org',
      'user@example.org',
    ];
    for (const text of invalid) assert.equal(parseNodeRef(text), null, text);
  });

  it('mixes bare hosts with full references when parsing pasted text', () => {
    const { refs, invalid } = parseNodeRefs(
      [
        'cdn.example.org',
        `  vs:provider:${KEY}@feed.example.org`,
        'http://10.0.0.5:7702/',
        'https://another-node.example.net',
        'garbage',
      ].join('\n')
    );
    assert.deepEqual(refs, [
      { url: 'https://cdn.example.org' },
      { type: 'provider', id: KEY, url: 'https://feed.example.org' },
      { url: 'http://10.0.0.5:7702' },
      { url: 'https://another-node.example.net' },
    ]);
    assert.deepEqual(invalid, ['garbage']);
  });

  it('rejects references of unregistered kinds and malformed keys', () => {
    assert.equal(parseNodeRef(`vs:storage:${KEY}@https://cdn.example.org`), null);
    assert.equal(parseNodeRef(`vs:provider:vk1tooshort@https://cdn.example.org`), null);
    assert.equal(parseNodeRef(`vs:provider:${KEY}@not a url`), null);
    const { refs, invalid } = parseNodeRefs(`vs:provider:${KEY}@https://a.example\nhttps://b.example\ngarbage`);
    assert.equal(refs.length, 2);
    assert.deepEqual(invalid, ['garbage']);
  });

  it('parses a reference of a kind and a key format a fork registered', () => {
    registerNodeType({ id: 'storage', label: 'Storage node', description: 'Holds replicas.' });
    assert.ok(nodeTypes().some((type) => type.id === 'storage'));

    const storageRef = `vs:storage:${KEY}@https://cdn.example.org`;
    assert.equal(parseNodeRef(storageRef)?.type, 'storage');
    assert.equal(formatNodeRef({ type: 'storage', id: KEY, url: 'https://cdn.example.org' }), storageRef);

    registerKeyAlgorithm({
      prefix: 'kt1',
      label: 'Test keys',
      bytes: 8,
      validate: (id) => /^kt1[a-z2-7]{13}$/.test(id),
      generate: () => `kt1${'b'.repeat(13)}`,
    });
    assert.ok(keyAlgorithms().some((algorithm) => algorithm.prefix === 'kt1'));
    assert.equal(keyAlgorithmOf('kt1bbbbbbbbbbbbb')?.prefix, 'kt1');
    assert.equal(parseNodeRef(`vs:algorithm:kt1bbbbbbbbbbbbb@https://cdn.example.org`)?.id, 'kt1bbbbbbbbbbbbb');
  });

  it('keeps vk1 (Ed25519) as the built-in key format', () => {
    const ed = keyAlgorithmOf(KEY);
    assert.equal(ed?.prefix, 'vk1');
    assert.equal(ed?.label, 'Ed25519');
    assert.equal(ed?.bytes, 32);
    assert.ok(ed?.validate(KEY));
    assert.ok(!ed?.validate('vk1nope'));
    const fresh = ed!.generate();
    assert.ok(ed?.validate(fresh), 'a generated id validates as its own algorithm');
  });
});
