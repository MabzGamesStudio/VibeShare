// Profile transfer: exporting one profile's selected data (with credentials when it is
// protected or hidden) and importing it as a NEW, never-active profile with its own id.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { ClientState, ProfileSummary } from '../../src/shared/clientapi.js';
import {
  PROFILE_EXPORT_FIELDS,
  type ProfileExportEnvelope,
  type ProfileExportField,
} from '../../src/shared/profile-export.js';
import { startClient, tempDir } from '../helpers.js';

type ExportResult = { envelope: ProfileExportEnvelope };
type ImportResult = { profiles: ProfileSummary[]; imported: { id: string; name: string } };

describe('profile export and import', async () => {
  const aDir = tempDir();
  const bDir = tempDir();
  const a = await startClient(aDir.dir);
  const b = await startClient(bDir.dir);
  after(async () => {
    await a.client.stop();
    await b.client.stop();
    aDir.cleanup();
    bDir.cleanup();
  });

  let mainId = '';
  let mainIdentity = '';
  let workId = '';
  let workIdentity = '';
  let hiddenId = '';
  let hiddenIdentity = '';
  let mainEnvelope: ProfileExportEnvelope;
  let mainHistoryEnvelope: ProfileExportEnvelope;
  let workEnvelope: ProfileExportEnvelope;
  let hiddenEnvelope: ProfileExportEnvelope;

  it('exports selected active-profile fields and all groups by default, without password leakage', async () => {
    const initial = await a.api<ClientState>('/api/state');
    mainId = initial.activeProfile;
    mainIdentity = initial.identity.id;
    await a.api('/api/settings', { method: 'PATCH', body: { theme: 'dark', watchHistory: true } });
    await a.api('/api/history', { body: { id: 'yt:active-latest', title: 'Latest active' } });
    await a.api('/api/subscriptions', { body: { id: 'yt:sub1', name: 'Sub One' } });
    await a.api('/api/saved', { body: { id: 'yt:active-latest', title: 'Saved active' } });

    // A public profile needs no credentials; a supplied password must not reach the envelope.
    const selected = await a.api<ExportResult>(`/api/profiles/${mainId}/export`, {
      body: { fields: ['history', 'settings', 'subscriptions', 'saved'], password: 'not-in-the-envelope' },
    });
    mainHistoryEnvelope = selected.envelope;
    assert.equal(mainHistoryEnvelope.format, 'vibeshare-profile');
    assert.equal(mainHistoryEnvelope.version, 1);
    assert.ok(!Number.isNaN(Date.parse(mainHistoryEnvelope.exportedAt)));
    assert.deepEqual(mainHistoryEnvelope.fields, ['history', 'settings', 'subscriptions', 'saved']);
    assert.equal(mainHistoryEnvelope.profile.id, mainId);
    assert.equal(mainHistoryEnvelope.profile.name, 'Main');
    assert.equal(mainHistoryEnvelope.profile.access.mode, 'public');
    assert.equal(mainHistoryEnvelope.data.identity, undefined, 'unselected groups are not exported');
    assert.equal(mainHistoryEnvelope.data.nodes, undefined);
    assert.equal(mainHistoryEnvelope.data.library, undefined);
    assert.ok(mainHistoryEnvelope.data.saved?.items.some((item) => item.id === 'yt:active-latest'), 'the saved group travels when selected');
    assert.equal(mainHistoryEnvelope.data.settings?.theme, 'dark');
    assert.deepEqual(mainHistoryEnvelope.data.history?.map((item) => item.id), ['yt:active-latest'], 'the active profile was snapshotted first');
    assert.ok(mainHistoryEnvelope.data.subscriptions?.some((item) => item.id === 'yt:sub1'));
    assert.ok(!JSON.stringify(mainHistoryEnvelope).includes('not-in-the-envelope'), 'the plaintext password is never exported');

    const all = await a.api<ExportResult>(`/api/profiles/${mainId}/export`, { method: 'POST', body: {} });
    mainEnvelope = all.envelope;
    assert.deepEqual(mainEnvelope.fields, [...PROFILE_EXPORT_FIELDS], 'no field selection means every group');
    for (const field of PROFILE_EXPORT_FIELDS) {
      assert.notEqual(mainEnvelope.data[field], undefined, `${field} is present in a full export`);
    }
    assert.ok(mainEnvelope.data.identity?.seed, 'the identity group carries the private seed');
    assert.ok(mainEnvelope.data.identity?.algorithm === 'ed25519' || mainEnvelope.data.identity?.algorithm === 'ml-dsa-87');
    assert.ok(!('cache' in mainEnvelope) && !('media' in mainEnvelope), 'no media bytes or caches travel in the envelope');
  });

  it('requires and verifies credentials for protected and hidden profiles, active or not', async () => {
    await a.api('/api/profiles', { body: { name: 'Work', username: 'ann', password: 's3cret' } });
    let listed = await a.api<{ profiles: ProfileSummary[] }>('/api/profiles');
    workId = listed.profiles.find((profile) => profile.name === 'Work')!.id;
    await a.api(`/api/profiles/${workId}/switch`, { method: 'POST', body: { username: 'ann', password: 's3cret' } });
    workIdentity = (await a.api<ClientState>('/api/state')).identity.id;
    await a.api('/api/settings', { method: 'PATCH', body: { theme: 'light', watchHistory: true } });
    await a.api('/api/history', { body: { id: 'yt:work', title: 'Work item' } });

    // Active protected profile: credentials are required even while it is open.
    await assert.rejects(a.api(`/api/profiles/${workId}/export`, { body: {} }), /username and password/);
    await assert.rejects(a.api(`/api/profiles/${workId}/export`, { body: { username: 'ann', password: 'wrong' } }), /Wrong username or password/);
    const workActive = await a.api<ExportResult>(`/api/profiles/${workId}/export`, {
      body: { username: 'ann', password: 's3cret', fields: ['identity', 'settings', 'history'] },
    });
    workEnvelope = workActive.envelope;
    assert.equal(workEnvelope.profile.access.mode, 'password');
    assert.equal(workEnvelope.profile.access.username, 'ann');
    assert.ok('salt' in workEnvelope.profile.access && 'hash' in workEnvelope.profile.access);
    assert.equal(workEnvelope.profile.hidden, undefined);
    assert.deepEqual(workEnvelope.data.history?.map((item) => item.id), ['yt:work']);
    assert.ok(!JSON.stringify(workEnvelope).includes('s3cret'), 'no plaintext password in a protected export');

    // Non-active protected profile: same checks after switching away.
    await a.api(`/api/profiles/${mainId}/switch`, { method: 'POST', body: {} });
    await assert.rejects(a.api(`/api/profiles/${workId}/export`, { body: { username: 'ann', password: 'wrong' } }), /Wrong username or password/);
    const workInactive = await a.api<ExportResult>(`/api/profiles/${workId}/export`, {
      body: { username: 'ann', password: 's3cret', fields: ['identity'] },
    });
    assert.equal(workInactive.envelope.data.identity?.seed, workEnvelope.data.identity?.seed);
    assert.equal(workInactive.envelope.profile.name, 'Work');

    // A hidden profile is unsealed with its password; it exports its real name, data and access.
    await a.api('/api/profiles', { body: { name: 'Secret', username: 'kim', password: 'pw123', hidden: true } });
    await assert.rejects(a.api('/api/profiles/unlock', { body: { username: 'kim', password: 'wrong' } }), /Wrong username or password/);
    const opened = await a.api<ClientState>('/api/profiles/unlock', { body: { username: 'kim', password: 'pw123' } });
    hiddenId = opened.profiles.find((profile) => profile.hidden)!.id;
    hiddenIdentity = opened.identity.id;
    await a.api('/api/settings', { method: 'PATCH', body: { theme: 'dark', watchHistory: true } });
    await a.api('/api/history', { body: { id: 'yt:secret', title: 'Secret item' } });

    await assert.rejects(a.api(`/api/profiles/${hiddenId}/export`, { body: {} }), /username and password/);
    await assert.rejects(a.api(`/api/profiles/${hiddenId}/export`, { body: { username: 'kim', password: 'wrong' } }), /Wrong username or password/);
    const hiddenActive = await a.api<ExportResult>(`/api/profiles/${hiddenId}/export`, {
      body: { username: 'kim', password: 'pw123', fields: ['identity', 'settings', 'history'] },
    });
    hiddenEnvelope = hiddenActive.envelope;
    assert.equal(hiddenEnvelope.profile.hidden, true);
    assert.equal(hiddenEnvelope.profile.name, 'Secret', 'the real hidden profile name is used after unsealing');
    assert.equal(hiddenEnvelope.profile.access.mode, 'password');
    assert.deepEqual(hiddenEnvelope.data.history?.map((item) => item.id), ['yt:secret']);
    assert.ok(!JSON.stringify(hiddenEnvelope).includes('pw123'), 'no plaintext password in a hidden export');

    // Hidden export works while non-active too (encrypted at rest, unsealed with the password).
    await a.api(`/api/profiles/${mainId}/switch`, { method: 'POST', body: {} });
    const hiddenInactive = await a.api<ExportResult>(`/api/profiles/${hiddenId}/export`, {
      body: { username: 'kim', password: 'pw123', fields: ['history'] },
    });
    assert.deepEqual(hiddenInactive.envelope.data.history?.map((item) => item.id), ['yt:secret']);
    assert.deepEqual(hiddenInactive.envelope.profile.access, hiddenEnvelope.profile.access);
  });

  it('imports as a new profile with selected data, fresh or preserved identity, and no automatic switch', async () => {
    const bInitial = await b.api<ClientState>('/api/state');
    const bMainId = bInitial.activeProfile;
    const bIdentity = bInitial.identity.id;

    // Only the field selected in `fields` applies, even if the envelope carries more data.
    const historyOnly: ProfileExportEnvelope = { ...mainHistoryEnvelope, fields: ['history'] as ProfileExportField[] };
    const first = await b.api<ImportResult>('/api/profiles/import', { body: { envelope: historyOnly } });
    assert.equal(first.imported.name, 'Main (imported)', 'a public name collision gets the imported suffix');
    let state = await b.api<ClientState>('/api/state');
    assert.equal(state.activeProfile, bMainId, 'importing never switches to the new profile');
    assert.ok(state.profiles.some((profile) => profile.id === first.imported.id && profile.name === 'Main (imported)' && profile.access === 'public' && !profile.hidden));

    const imported = await b.api<ClientState>(`/api/profiles/${first.imported.id}/switch`, { method: 'POST', body: {} });
    assert.notEqual(imported.identity.id, bIdentity, 'a fresh identity was generated when the identity field was not selected');
    assert.notEqual(imported.identity.id, mainIdentity);
    assert.equal(imported.settings.theme, 'system', 'omitted settings fall back to defaults');
    assert.equal(imported.settings.profile.name, 'Main (imported)', 'the imported profile name is set in defaults');
    const library = await b.api<{ history: { id: string }[] }>('/api/library');
    assert.deepEqual(library.history.map((item) => item.id), ['yt:active-latest'], 'the selected history came across, including the active profile’s latest data');
    assert.equal((await b.api<{ subscriptions: unknown[] }>('/api/subscriptions')).subscriptions.length, 0, 'unselected subscriptions were not applied');

    // A second import of the same name stays unique, and the active profile is still untouched.
    await b.api(`/api/profiles/${bMainId}/switch`, { method: 'POST', body: {} });
    const second = await b.api<ImportResult>('/api/profiles/import', { body: { envelope: historyOnly } });
    assert.equal(second.imported.name, 'Main (imported 2)');
    assert.equal((await b.api<ClientState>('/api/state')).activeProfile, bMainId);

    // Protected access and identity are preserved; the original password opens it.
    const work = await b.api<ImportResult>('/api/profiles/import', { body: { envelope: workEnvelope } });
    assert.equal(work.imported.name, 'Work', 'a non-colliding name is preserved exactly');
    assert.equal((await b.api<ClientState>('/api/state')).activeProfile, bMainId, 'still no automatic switch');
    const workSummary = work.profiles.find((profile) => profile.id === work.imported.id)!;
    assert.equal(workSummary.access, 'protected');
    assert.equal(workSummary.username, 'ann');
    assert.equal(workSummary.hidden, undefined);
    await assert.rejects(
      b.api(`/api/profiles/${work.imported.id}/switch`, { method: 'POST', body: { username: 'ann', password: 'wrong' } }),
      /Wrong username or password/
    );
    const workState = await b.api<ClientState>(`/api/profiles/${work.imported.id}/switch`, { method: 'POST', body: { username: 'ann', password: 's3cret' } });
    assert.equal(workState.identity.id, workIdentity, 'identity included in the envelope is restored');
    assert.equal(workState.settings.theme, 'light');
    assert.equal(workState.settings.profile.name, 'Work', 'an empty imported profile name falls back to the profile name');
    assert.deepEqual((await b.api<{ history: { id: string }[] }>('/api/library')).history.map((item) => item.id), ['yt:work']);

    // A hidden source becomes a normal, visible protected profile with the same password.
    await b.api(`/api/profiles/${bMainId}/switch`, { method: 'POST', body: {} });
    const hidden = await b.api<ImportResult>('/api/profiles/import', { body: { envelope: hiddenEnvelope } });
    assert.equal(hidden.imported.name, 'Secret');
    assert.equal((await b.api<ClientState>('/api/state')).activeProfile, bMainId);
    const hiddenSummary = hidden.profiles.find((profile) => profile.id === hidden.imported.id)!;
    assert.equal(hiddenSummary.access, 'protected');
    assert.equal(hiddenSummary.hidden, undefined, 'an imported hidden profile is an ordinary protected profile');
    assert.equal(hiddenSummary.name, 'Secret', 'its real name is visible after import');
    const hiddenState = await b.api<ClientState>(`/api/profiles/${hidden.imported.id}/switch`, {
      method: 'POST',
      body: { username: 'kim', password: 'pw123' },
    });
    assert.equal(hiddenState.identity.id, hiddenIdentity);
    assert.deepEqual((await b.api<{ history: { id: string }[] }>('/api/library')).history.map((item) => item.id), ['yt:secret']);
  });

  it('rejects invalid envelopes, malformed identities and bad access without changing existing profiles', async () => {
    const before = await b.api<{ profiles: ProfileSummary[] }>('/api/profiles');
    const invalid = async (envelope: unknown, pattern: RegExp) => {
      await assert.rejects(b.api('/api/profiles/import', { body: { envelope } }), pattern);
    };
    await invalid({}, /Not a valid/);
    await invalid({ format: 'vibeshare-profile', version: 1, profile: { id: 'x', name: 'Bad', access: { mode: 'public' } }, fields: ['not-a-field'], data: {} }, /Not a valid|Unknown/);
    await invalid(
      {
        format: 'vibeshare-profile',
        version: 1,
        exportedAt: new Date().toISOString(),
        profile: { id: 'x', name: 'Bad', access: { mode: 'public' } },
        fields: ['identity'],
        data: { identity: { seed: 'not-base32!', algorithm: 'ed25519' } },
      },
      /identity seed/
    );
    await invalid(
      {
        format: 'vibeshare-profile',
        version: 1,
        exportedAt: new Date().toISOString(),
        profile: { id: 'x', name: 'Bad', access: { mode: 'public' } },
        fields: ['identity'],
        data: {},
      },
      /missing its identity/
    );
    await invalid(
      {
        format: 'vibeshare-profile',
        version: 1,
        exportedAt: new Date().toISOString(),
        profile: { id: 'x', name: 'Bad', access: { mode: 'password', username: 'ann', salt: '', hash: '' } },
        fields: [],
        data: {},
      },
      /invalid protected profile access/
    );
    const after = await b.api<{ profiles: ProfileSummary[] }>('/api/profiles');
    assert.deepEqual(after.profiles.map((profile) => profile.id), before.profiles.map((profile) => profile.id), 'a rejected import adds or replaces nothing');
  });
});


describe('profile export after a hidden profile is locked', async () => {
  const dir = tempDir();
  let started = await startClient(dir.dir);
  after(async () => {
    await started.client.stop();
    dir.cleanup();
  });

  it('unseals a locked hidden profile with its password and keeps its real name and latest data', async () => {
    let { api } = started;
    await api('/api/profiles', { body: { name: 'Vault', username: 'kim', password: 'pw123', hidden: true } });
    await api('/api/profiles/unlock', { body: { username: 'kim', password: 'pw123' } });
    await api('/api/settings', { method: 'PATCH', body: { theme: 'dark', watchHistory: true } });
    await api('/api/history', { body: { id: 'yt:vault', title: 'Vault item' } });
    // Let the scheduled seal run, then restart: the hidden profile is locked again.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await started.client.stop();
    started = await startClient(dir.dir);
    api = started.api;

    const locked = await api<ClientState>('/api/state');
    assert.equal(locked.locked, true);
    const hidden = locked.profiles.find((profile) => profile.hidden)!;
    assert.ok(hidden.id);
    await assert.rejects(api(`/api/profiles/${hidden.id}/export`, { body: { username: 'kim', password: 'wrong' } }), /Wrong username or password/);
    const exported = await api<ExportResult>(`/api/profiles/${hidden.id}/export`, {
      body: { username: 'kim', password: 'pw123', fields: ['identity', 'settings', 'history'] },
    });
    assert.equal(exported.envelope.profile.hidden, true);
    assert.equal(exported.envelope.profile.name, 'Vault', 'the unsealed name survives the restart');
    assert.equal(exported.envelope.data.settings?.theme, 'dark');
    assert.deepEqual(exported.envelope.data.history?.map((item) => item.id), ['yt:vault']);
  });
});
