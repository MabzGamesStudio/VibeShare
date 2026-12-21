import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProfileExportEnvelope } from '../../src/shared/profile-export.js';
import {
  UNEXPECTED_FORMAT,
  parseProfileExportText,
  previewProfileExport,
} from '../../gui/src/profileExportPreview.js';

const base = (patch: Partial<ProfileExportEnvelope> = {}): ProfileExportEnvelope => ({
  format: 'vibeshare-profile',
  version: 1,
  exportedAt: '2026-01-02T03:04:05.000Z',
  profile: { id: 'p1', name: 'Work', access: { mode: 'public' } },
  fields: ['identity', 'nodes', 'settings', 'subscriptions', 'library', 'history', 'saved', 'searchHistory', 'toasts', 'blooms'],
  data: {
    identity: { seed: 'SECRET-SEED', algorithm: 'ed25519' },
    nodes: [{ id: 'n1', name: 'One' } as never, { id: 'n2', name: 'Two' } as never],
    settings: {} as never,
    subscriptions: [{ id: 's1', name: 'Creator', addedAt: '2026-01-01T00:00:00.000Z' }],
    library: [],
    history: [{ id: 'h1', title: 'Watched', at: '2026-01-01T00:00:00.000Z' }],
    saved: { items: [], collections: [{ id: 'c1', name: 'Later', addedAt: '2026-01-01T00:00:00.000Z' }] },
    searchHistory: [
      { query: 'cats', at: '2026-01-01T00:00:00.000Z' },
      { query: 'dogs', at: '2026-01-01T00:00:00.000Z' },
    ],
    toasts: [],
    blooms: { selected: {} as never },
  },
  ...patch,
});

describe('profile export preview', () => {
  it('summarises a valid export without exposing the private seed', () => {
    const preview = previewProfileExport(base());
    assert.equal(preview.name, 'Work');
    assert.equal(preview.access, 'public');
    assert.equal(preview.passwordProtected, false);
    assert.equal(preview.hidden, false);
    assert.equal(preview.unexpected, false);
    assert.equal(preview.identityIncluded, true);
    assert.equal(preview.exportedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(preview.groups.length, 10);
    const row = (field: string) => preview.rows.find((entry) => entry.field === field)!;
    assert.match(row('identity').value, /private key travels/);
    assert.equal(row('nodes').value, '2 nodes');
    assert.equal(row('subscriptions').value, '1 subscription');
    assert.equal(row('library').value, '0 items');
    assert.equal(row('history').value, '1 watched item');
    assert.equal(row('saved').value, '0 saved items, 1 collection');
    assert.equal(row('searchHistory').value, '2 searches');
    assert.equal(row('toasts').value, '0 messages');
    assert.equal(row('settings').value, 'Included');
    assert.ok(!JSON.stringify(preview).includes('SECRET-SEED'), 'the preview never renders the private key');
  });

  it('reads access safely: password-protected and unknown shapes never throw', () => {
    const password = previewProfileExport(base({ profile: { id: 'p1', name: 'Locked', access: { mode: 'password', username: 'u', salt: 's', hash: 'h' } } }));
    assert.equal(password.access, 'password');
    assert.equal(password.passwordProtected, true);

    const noAccess = base();
    (noAccess.profile as { access?: unknown }).access = undefined;
    const missing = previewProfileExport(noAccess);
    assert.equal(missing.access, 'unknown');
    assert.equal(missing.passwordProtected, false);
    assert.equal(missing.unexpected, true);

    const brokenAccess = base();
    (brokenAccess.profile as { access?: unknown }).access = 'password';
    const broken = previewProfileExport(brokenAccess);
    assert.equal(broken.access, 'unknown');
    assert.equal(broken.unexpected, true);
    assert.doesNotThrow(() => previewProfileExport(brokenAccess));
  });

  it('uses array and object guards in the data summary instead of throwing', () => {
    const envelope = base();
    const data = envelope.data as unknown as Record<string, unknown>;
    data.nodes = 'not an array';
    data.subscriptions = { length: 3 };
    data.saved = { items: null, collections: 'lots' };
    data.settings = 42;
    data.blooms = [];
    data.identity = 'not an identity';
    const preview = previewProfileExport(envelope);
    const row = (field: string) => preview.rows.find((entry) => entry.field === field)!;
    assert.equal(row('nodes').value, UNEXPECTED_FORMAT);
    assert.equal(row('subscriptions').value, UNEXPECTED_FORMAT);
    assert.equal(row('saved').value, UNEXPECTED_FORMAT);
    assert.equal(row('settings').value, UNEXPECTED_FORMAT);
    assert.equal(row('blooms').value, UNEXPECTED_FORMAT);
    assert.equal(row('identity').value, UNEXPECTED_FORMAT);
    assert.equal(preview.unexpected, true);
    assert.equal(preview.identityIncluded, false);
    assert.doesNotThrow(() => previewProfileExport(envelope));
  });

  it('survives a data value that is not an object, missing dates and duplicate or odd fields', () => {
    const envelope = base();
    (envelope as unknown as { data: unknown }).data = ['not', 'a', 'record'];
    const preview = previewProfileExport(envelope);
    assert.equal(preview.unexpected, true);
    assert.ok(preview.rows.every((entry) => entry.value === UNEXPECTED_FORMAT));
    assert.equal(preview.identityIncluded, false);

    const duplicate = base({ fields: ['nodes', 'nodes', 'history'] });
    const deduped = previewProfileExport(duplicate);
    assert.deepEqual(deduped.groups.map((entry) => entry.field), ['nodes', 'history']);
    assert.equal(deduped.rows.length, 2);

    const noDate = base({ exportedAt: 'not a date' });
    assert.equal(previewProfileExport(noDate).exportedAt, null);

    const hidden = base({ profile: { id: 'p1', name: '   ', access: { mode: 'public' }, hidden: true } });
    const hiddenPreview = previewProfileExport(hidden);
    assert.equal(hiddenPreview.name, 'Hidden profile');
    assert.equal(hiddenPreview.hidden, true);
  });
});

describe('parsing decoded export text', () => {
  it('returns the raw structurally valid envelope for the import request and a safe preview', () => {
    const envelope = base();
    const parsed = parseProfileExportText(JSON.stringify(envelope));
    assert.equal(parsed.error, null);
    assert.deepEqual(parsed.envelope, envelope, 'the decoded envelope is what import sends');
    assert.ok(parsed.preview);
    assert.equal(parsed.preview?.name, 'Work');
  });

  it('reports bad JSON and non-envelope payloads without throwing', () => {
    const badJson = parseProfileExportText('{nope');
    assert.equal(badJson.envelope, null);
    assert.equal(badJson.preview, null);
    assert.match(badJson.error ?? '', /valid JSON/);

    const other = parseProfileExportText('{"hello":"world"}');
    assert.equal(other.envelope, null);
    assert.equal(other.preview, null);
    assert.match(other.error ?? '', /not a VibeShare profile export/);

    const empty = parseProfileExportText('');
    assert.deepEqual(empty, { envelope: null, preview: null, error: null });
  });

  it('keeps a shallow-valid but malformed envelope importable with an unexpected-format preview', () => {
    const envelope = base();
    (envelope.profile as { access?: unknown }).access = null;
    const data = envelope.data as unknown as Record<string, unknown>;
    data.history = 'not an array';
    const parsed = parseProfileExportText(JSON.stringify(envelope));
    assert.equal(parsed.error, null);
    assert.ok(parsed.envelope);
    assert.equal(parsed.preview?.unexpected, true);
    assert.equal(parsed.preview?.access, 'unknown');
    assert.equal(parsed.preview?.rows.find((entry) => entry.field === 'history')?.value, UNEXPECTED_FORMAT);
  });
});
