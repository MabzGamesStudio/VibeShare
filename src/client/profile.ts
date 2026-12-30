// Profiles, settings and identity: several users of one client, each with their own
// nodes, settings, history and client id (key). Public profiles open for anyone; others
// need their username and password, and a hidden one is encrypted at rest — its sealed
// blob is kept current on every change while it is open. One collaborator of
// ClientCore; browser-safe.
import type { ClientState, ProfileSummary, Settings } from '../shared/clientapi.js';
import type { IdentityAlgorithm } from '../shared/crypto.js';
import {
  PROFILE_EXPORT_FIELDS,
  isProfileExportEnvelope,
  isProfileExportField,
  type ProfileExportData,
  type ProfileExportEnvelope,
  type ProfileExportField,
} from '../shared/profile-export.js';
import { applySettingsPatch, defaultSettings, normalizeSettings } from '../shared/clientdefaults.js';
import { badRequest, notFound } from '../shared/errors.js';
import { log } from '../shared/node/log.js';
import {
  decodeProfileSeed,
  encodeProfileSeed,
  hashProfilePassword,
  newProfileSeed,
  profileSealKey,
  randomProfileSalt,
  sealProfile,
  unsealProfile,
  verifyProfilePassword,
  type ProfileAccess,
  type SealKey,
} from '../shared/profiles.js';
import { emptySavedState, parseSeedInfo, type BloomData, type ProfilePayload, type ProfileRecord } from './model.js';
import { errorText } from './nodes.js';
import type { ClientCore } from './core.js';

/** Profiles, settings and identity, for one client. */
export class Profiles {
  constructor(private readonly core: ClientCore) {}

  updateSettings(patch: Partial<Settings>): Settings {
    const current = this.core.settings;
    let next: Settings;
    try {
      next = applySettingsPatch(current, patch);
    } catch (error) {
      throw badRequest((error as Error).message);
    }
    this.core.store.data.data.settings = next;
    this.core.nodes.refreshEncryption();
    this.core.store.changed();
    this.core.options.onSettings?.(current, next);
    this.core.scheduleBloomJob();
    return next;
  }
  // -------------------------------------------------------------------------
  // Profiles: several users of one client, each with their own nodes, settings,
  // history and client id (key). Public profiles open for anyone; others need
  // their username and password.

  /** Makes sure the current data has a profile record (the implicit single profile). */
  private ensureProfiles(): void {
    const data = this.core.store.data.data;
    data.profiles ??= [];
    data.activeProfile ??= 'main';
    if (data.profiles.length) return;
    data.profiles.push({
      id: data.activeProfile || 'main',
      name: this.core.settings.profile.name || 'Main',
      access: { mode: 'public' },
      identitySeed: encodeProfileSeed(this.core.store.identity.seed),
      identityAlgorithm: this.core.store.identity.algorithm,
      nodes: data.nodes,
      settings: data.settings,
      subscriptions: data.subscriptions,
      library: data.library,
      history: data.history,
      saved: data.saved ?? emptySavedState(),
      searchHistory: data.searchHistory ?? [],
      toasts: data.toasts ?? [],
      jobs: data.jobs ?? [],
      blooms: data.blooms ?? {},
    });
  }

  /** Saves the live data and client id into the active profile's slot. */
  private async snapshotProfile(): Promise<void> {
    const data = this.core.store.data.data;
    this.ensureProfiles();
    const record = data.profiles.find((profile) => profile.id === data.activeProfile);
    if (!record) return;
    const payload: ProfilePayload = {
      name: record.name,
      identitySeed: encodeProfileSeed(this.core.store.identity.seed),
      identityAlgorithm: this.core.store.identity.algorithm,
      nodes: data.nodes,
      settings: data.settings,
      subscriptions: data.subscriptions,
      library: data.library,
      history: data.history,
      saved: data.saved ?? emptySavedState(),
      searchHistory: data.searchHistory ?? [],
      toasts: data.toasts ?? [],
      jobs: data.jobs ?? [],
      blooms: data.blooms ?? {},
    };
    if (record.hidden) {
      // A hidden profile is only ever stored sealed; the plaintext fields are emptied.
      // Its name stays in memory while this session holds the key: sealActive() and an
      // export need it, and prepareClientSave() already keeps it out of the saved file.
      const key = this.sealKeys.get(record.id);
      if (key) record.sealed = await sealProfile(payload, key);
      record.identitySeed = '';
      record.nodes = [];
      record.settings = defaultSettings();
      record.subscriptions = [];
      record.library = [];
      record.history = [];
      record.saved = emptySavedState();
      record.searchHistory = [];
      record.toasts = [];
      record.jobs = [];
      record.blooms = {};
      void this.core.store.hideIdentity?.();
    } else {
      record.identitySeed = payload.identitySeed;
      record.nodes = payload.nodes;
      record.settings = payload.settings;
      record.subscriptions = payload.subscriptions;
      record.library = payload.library;
      record.history = payload.history;
      record.saved = payload.saved;
      record.searchHistory = payload.searchHistory;
      record.toasts = payload.toasts ?? [];
      record.jobs = payload.jobs ?? [];
      record.blooms = payload.blooms;
    }
  }

  /** The payload of a profile: from its fields, or from its sealed blob when hidden. */
  private payloadOf(record: ProfileRecord): ProfilePayload {
    return {
      name: record.name,
      identitySeed: record.identitySeed,
      identityAlgorithm: record.identityAlgorithm,
      nodes: record.nodes,
      settings: record.settings,
      subscriptions: record.subscriptions,
      library: record.library,
      history: record.history,
      saved: record.saved ?? emptySavedState(),
      searchHistory: record.searchHistory ?? [],
      toasts: record.toasts ?? [],
      jobs: record.jobs ?? [],
      blooms: record.blooms ?? {},
    };
  }

  /** Loads a profile's payload into the live fields and takes its client id. */
  private loadProfile(record: ProfileRecord, payload: ProfilePayload, previousSettings: Settings): void {
    const data = this.core.store.data.data;
    record.name = payload.name;
    record.identitySeed = payload.identitySeed;
    record.identityAlgorithm = payload.identityAlgorithm ?? 'ed25519';
    record.nodes = payload.nodes;
    record.settings = payload.settings;
    record.subscriptions = payload.subscriptions;
    record.library = payload.library;
    record.history = payload.history;
    record.saved = payload.saved ?? emptySavedState();
    record.searchHistory = payload.searchHistory ?? [];
    record.toasts = payload.toasts ?? [];
    record.jobs = payload.jobs ?? [];
    record.blooms = payload.blooms ?? {};
    data.nodes = payload.nodes;
    data.settings = normalizeSettings(payload.settings);
    data.subscriptions = payload.subscriptions;
    data.library = payload.library;
    data.history = payload.history;
    data.saved = payload.saved ?? emptySavedState();
    data.searchHistory = payload.searchHistory ?? [];
    data.toasts = payload.toasts ?? [];
    data.jobs = payload.jobs ?? [];
    data.blooms = payload.blooms ?? {};
    data.activeProfile = record.id;
    this.core.publisher.normalizeActiveJobs();
    this.core.nodes.refreshEncryption();
    this.core.blooms.reloaded();
    this.core.store.replaceIdentity(decodeProfileSeed(payload.identitySeed), record.identityAlgorithm);
    this.core.nodes.resetSessions();
    this.core.store.changed();
    this.core.options.onSettings?.(previousSettings, data.settings);
    void Promise.all(this.core.nodes.list().map((entry) => this.core.nodes.refreshBalance(entry)));
  }

  /** Keys of hidden profiles opened in this session (kept in memory only). */
  private sealKeys = new Map<string, SealKey>();
  private sealTimer: ReturnType<typeof setTimeout> | null = null;
  /** The seal write currently in flight, so a stop can wait for the latest snapshot. */
  private sealing: Promise<void> | null = null;

  /** Keeps the sealed blob of an active hidden profile current on every change. */
  scheduleSeal(): void {
    const data = this.core.store.data.data;
    const record = data.profiles?.find((profile) => profile.id === data.activeProfile && profile.hidden);
    if (!record || !this.sealKeys.has(record.id) || this.sealTimer) return;
    this.sealTimer = setTimeout(() => {
      this.sealTimer = null;
      this.sealing = this.sealActive(record)
        .catch((error) => log.debug(`Could not seal the hidden profile: ${errorText(error)}`))
        .finally(() => {
          this.sealing = null;
        });
    }, 25);
  }

  /**
   * Writes the active hidden profile's current snapshot now (used before a stop/flush).
   * A pending seal timer is cancelled first; an in-flight seal is awaited, then a fresh
   * seal captures any change that happened after it started.
   */
  async flushSeals(): Promise<void> {
    if (this.sealTimer) {
      clearTimeout(this.sealTimer);
      this.sealTimer = null;
    }
    if (this.sealing) await this.sealing;
    const data = this.core.store.data.data;
    const record = data.profiles?.find((profile) => profile.id === data.activeProfile && profile.hidden);
    if (record && this.sealKeys.has(record.id)) {
      this.sealing = this.sealActive(record)
        .catch((error) => log.debug(`Could not seal the hidden profile: ${errorText(error)}`))
        .finally(() => {
          this.sealing = null;
        });
      await this.sealing;
    }
  }

  private async sealActive(record: ProfileRecord): Promise<void> {
    const key = this.sealKeys.get(record.id);
    if (!key) return;
    const data = this.core.store.data.data;
    // A queued seal timer must never write one profile's live data into the sealed blob
    // of a hidden profile that is no longer the active one (e.g. right after a switch).
    if (!record.hidden || data.activeProfile !== record.id) return;
    record.sealed = await sealProfile(
      {
        name: record.name,
        identitySeed: encodeProfileSeed(this.core.store.identity.seed),
        identityAlgorithm: this.core.store.identity.algorithm,
        nodes: data.nodes,
        settings: data.settings,
        subscriptions: data.subscriptions,
        library: data.library,
        history: data.history,
        saved: data.saved ?? emptySavedState(),
        searchHistory: data.searchHistory ?? [],
        toasts: data.toasts ?? [],
        jobs: data.jobs ?? [],
        blooms: data.blooms ?? {},
      },
      key
    );
    void this.core.store.hideIdentity?.();
  }

  /** True while a hidden profile is active but still sealed (locked). */
  isLocked(): boolean {
    const data = this.core.store.data.data;
    const record = (data.profiles ?? []).find((profile) => profile.id === data.activeProfile && profile.hidden);
    return Boolean(record && (record.sealed || record.hidden) && !this.sealKeys.has(record.id));
  }

  profileSummaries(): ProfileSummary[] {
    const data = this.core.store.data.data;
    const profiles = data.profiles ?? [];
    if (!profiles.length) {
      return [{ id: data.activeProfile || 'main', name: this.core.settings.profile.name || 'Main', access: 'public', active: true }];
    }
    const out: ProfileSummary[] = [];
    for (const profile of profiles) {
      const active = profile.id === data.activeProfile;
      if (profile.hidden) {
        // Hidden profiles do not appear in the list at all. When one is active the
        // client shows only that it is inside one, never its name.
        if (active) out.push({ id: profile.id, name: 'Hidden profile', access: 'protected', hidden: true, active: true });
        continue;
      }
      out.push({
        id: profile.id,
        name: profile.name,
        access: profile.access.mode === 'password' ? 'protected' : 'public',
        username: profile.access.mode === 'password' ? profile.access.username : undefined,
        active,
      });
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Profile transfer: export one profile's selected data into the portable
  // envelope, or import an envelope as a new (never active) profile.

  /** Validates a requested field list; no list means every group. */
  private exportFields(raw: unknown): ProfileExportField[] {
    if (raw === undefined) return [...PROFILE_EXPORT_FIELDS];
    if (!Array.isArray(raw)) throw badRequest('fields must be a list of profile export fields');
    const fields: ProfileExportField[] = [];
    for (const value of raw) {
      if (!isProfileExportField(value)) throw badRequest(`Unknown profile export field: ${String(value).slice(0, 40)}`);
      if (!fields.includes(value)) fields.push(value);
    }
    return fields;
  }

  /** Deep copy of the JSON data going into (or out of) an envelope. */
  private cloneExport<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  /** A visitor name that does not clash with an existing public profile name. */
  private uniqueImportedName(name: string): string {
    const profiles = this.core.store.data.data.profiles ?? [];
    const taken = new Set(profiles.filter((profile) => !profile.hidden).map((profile) => profile.name.trim().toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? ' (imported)' : ` (imported ${n})`;
      const candidate = `${name.slice(0, Math.max(1, 60 - suffix.length))}${suffix}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  private newProfileId(): string {
    const existing = new Set((this.core.store.data.data.profiles ?? []).map((profile) => profile.id));
    let id: string;
    do id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    while (existing.has(id));
    return id;
  }

  /** Keeps protected access (the salted hash, never a password) on an imported profile. */
  private importedAccess(envelope: ProfileExportEnvelope): ProfileAccess {
    const raw = envelope.profile.access as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { mode: 'public' };
    const mode = (raw as { mode?: unknown }).mode;
    if (mode === 'public') return { mode: 'public' };
    if (mode !== 'password') throw badRequest('The export has an unknown profile access mode');
    const access = raw as Record<string, unknown>;
    const username = String(access.username ?? '').trim().slice(0, 60);
    const salt = String(access.salt ?? '');
    const hash = String(access.hash ?? '');
    if (!username || !salt || !hash) throw badRequest('The export has an invalid protected profile access');
    const keySalt = typeof access.keySalt === 'string' && access.keySalt ? access.keySalt : undefined;
    return { mode: 'password', username, salt, hash, ...(keySalt ? { keySalt } : {}) };
  }

  /** Decodes an exported identity, or makes a fresh one when that field was not selected. */
  private importedIdentity(envelope: ProfileExportEnvelope, fields: Set<ProfileExportField>): { seed: Uint8Array; algorithm: IdentityAlgorithm } {
    if (!fields.has('identity')) return { seed: newProfileSeed(), algorithm: this.core.store.identity.algorithm };
    const raw = envelope.data.identity as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('The export is missing its identity');
    const identity = raw as { seed?: unknown; algorithm?: unknown };
    const text = typeof identity.seed === 'string' ? identity.seed.trim() : '';
    if (!text) throw badRequest('The export identity seed is missing');
    let seed: Uint8Array;
    let fromPrefix: IdentityAlgorithm | undefined;
    try {
      if (text.startsWith('vibeshare-seed-')) {
        const parsed = parseSeedInfo(text);
        seed = parsed.seed;
        fromPrefix = parsed.algorithm;
      } else {
        seed = decodeProfileSeed(text);
      }
    } catch {
      throw badRequest('The export identity seed is invalid');
    }
    if (seed.length !== 32) throw badRequest('The export identity seed is invalid');
    const algorithm = identity.algorithm;
    if (algorithm !== 'ed25519' && algorithm !== 'ml-dsa-87') throw badRequest('The export identity algorithm is not supported');
    if (fromPrefix && fromPrefix !== algorithm) throw badRequest('The export identity seed does not match its algorithm');
    return { seed, algorithm };
  }

  /** One selected group's list data, cloned; unselected groups default to an empty list. */
  private importedList(value: unknown, field: ProfileExportField, fields: Set<ProfileExportField>): unknown[] {
    if (!fields.has(field) || value === undefined) return [];
    if (!Array.isArray(value)) throw badRequest(`The export's ${field} data is not a list`);
    return this.cloneExport(value);
  }

  /**
   * Exports one profile, by default all data groups. The selected profile is checked for
   * its username/password when it has password access (hidden profiles included); the
   * active profile is snapshotted first so its latest live data is what leaves. The
   * envelope carries access metadata (the salted hash) and selected data only — never
   * the plaintext password, stored media or caches.
   */
  async exportProfile(
    id: string,
    body: { fields?: unknown; username?: unknown; password?: unknown } = {}
  ): Promise<ProfileExportEnvelope> {
    const data = this.core.store.data.data;
    this.ensureProfiles();
    const target = data.profiles.find((profile) => profile.id === String(id));
    if (!target) throw notFound('No such profile');
    const fields = this.exportFields(body.fields);
    const username = String(body.username ?? '');
    const password = String(body.password ?? '');
    const active = target.id === data.activeProfile;

    // Protected and hidden profiles always need their own credentials, even when open.
    if (target.hidden || target.access.mode === 'password') {
      if (target.hidden && target.access.mode !== 'password') throw badRequest('This hidden profile cannot be exported');
      if (!username || !password) throw badRequest('This profile is password-protected; enter its username and password');
      if (!(await verifyProfilePassword(target.access, username, password))) throw badRequest('Wrong username or password for this profile');
    }

    if (active) {
      await this.snapshotProfile();
      this.core.store.changed();
    }

    let payload: ProfilePayload;
    if (target.hidden) {
      if (target.access.mode !== 'password' || !target.sealed) throw badRequest('This hidden profile cannot be exported');
      try {
        const key = await profileSealKey(password, target.access.keySalt ?? target.access.salt);
        payload = await unsealProfile<ProfilePayload>(target.sealed, key);
      } catch {
        throw badRequest('Wrong username or password for this profile');
      }
    } else {
      payload = this.payloadOf(target);
    }

    const exported: ProfileExportData = {};
    for (const field of fields) {
      switch (field) {
        case 'identity':
          if (!payload.identitySeed) throw badRequest('This profile has no identity seed to export');
          exported.identity = { seed: payload.identitySeed, algorithm: payload.identityAlgorithm ?? 'ed25519' };
          break;
        case 'nodes':
          exported.nodes = payload.nodes;
          break;
        case 'settings':
          exported.settings = payload.settings;
          break;
        case 'subscriptions':
          exported.subscriptions = payload.subscriptions;
          break;
        case 'library':
          exported.library = payload.library;
          break;
        case 'history':
          exported.history = payload.history;
          break;
        case 'saved':
          exported.saved = payload.saved ?? emptySavedState();
          break;
        case 'searchHistory':
          exported.searchHistory = payload.searchHistory ?? [];
          break;
        case 'toasts':
          exported.toasts = payload.toasts ?? [];
          break;
        case 'blooms':
          exported.blooms = payload.blooms ?? {};
          break;
      }
    }

    const name = String(payload.name || target.name || 'Profile').trim().slice(0, 60) || 'Profile';
    const envelope: ProfileExportEnvelope = {
      format: 'vibeshare-profile',
      version: 1,
      exportedAt: new Date().toISOString(),
      profile: {
        id: target.id,
        name,
        access: this.cloneExport(target.access),
        ...(target.hidden ? { hidden: true } : {}),
      },
      fields,
      data: exported,
    };
    // A deep copy, not live arrays: the caller's envelope is a snapshot, and importing it
    // back (or changing the source afterwards) must not share data with this profile.
    return this.cloneExport(envelope);
  }

  /**
   * Imports an envelope as a brand-new non-hidden profile, leaving the active profile and
   * all existing profiles untouched. Identity is reused when the group was selected and
   * valid, otherwise a fresh one is generated. Protected access is preserved (with its
   * salted hash), so an imported protected/hidden source asks for the original password;
   * a hidden source becomes an ordinary protected profile. Only selected groups are
   * applied; the rest get defaults, and the imported profile name is made unique.
   */
  async importProfile(raw: unknown): Promise<{ profiles: ProfileSummary[]; imported: { id: string; name: string } }> {
    if (!isProfileExportEnvelope(raw)) throw badRequest('Not a valid VibeShare profile export');
    const envelope = raw;
    if (!envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) throw badRequest('Not a valid VibeShare profile export');
    const fields = new Set(envelope.fields);
    const requestedName = String(envelope.profile.name ?? '').trim().slice(0, 60) || 'Imported profile';
    const access = this.importedAccess(envelope);
    const identity = this.importedIdentity(envelope, fields);

    this.ensureProfiles();
    const name = this.uniqueImportedName(requestedName);

    let settings: Settings;
    if (fields.has('settings') && envelope.data.settings !== undefined) {
      const rawSettings = envelope.data.settings as unknown;
      if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) throw badRequest("The export's settings data is not valid");
      settings = this.cloneExport(normalizeSettings(rawSettings as Partial<Settings>));
    } else {
      settings = defaultSettings();
    }
    if (!settings.profile.name) settings.profile.name = name;

    let saved = emptySavedState();
    if (fields.has('saved') && envelope.data.saved !== undefined) {
      const rawSaved = envelope.data.saved as unknown;
      if (!rawSaved || typeof rawSaved !== 'object' || Array.isArray(rawSaved)) throw badRequest("The export's saved data is not valid");
      const savedData = rawSaved as { collections?: unknown; items?: unknown };
      saved = {
        collections: Array.isArray(savedData.collections) ? this.cloneExport(savedData.collections) : [],
        items: Array.isArray(savedData.items) ? this.cloneExport(savedData.items) : [],
      } as typeof saved;
    }

    let blooms: BloomData = {};
    if (fields.has('blooms') && envelope.data.blooms !== undefined) {
      const rawBlooms = envelope.data.blooms as unknown;
      if (!rawBlooms || typeof rawBlooms !== 'object' || Array.isArray(rawBlooms)) throw badRequest("The export's blooms data is not valid");
      blooms = this.cloneExport(rawBlooms) as BloomData;
    }

    const nodes = this.importedList(envelope.data.nodes, 'nodes', fields) as ProfileRecord['nodes'];
    const subscriptions = this.importedList(envelope.data.subscriptions, 'subscriptions', fields) as ProfileRecord['subscriptions'];
    const library = this.importedList(envelope.data.library, 'library', fields) as ProfileRecord['library'];
    const history = this.importedList(envelope.data.history, 'history', fields) as ProfileRecord['history'];
    const searchHistory = this.importedList(envelope.data.searchHistory, 'searchHistory', fields) as ProfileRecord['searchHistory'];
    const toasts = this.importedList(envelope.data.toasts, 'toasts', fields) as ProfileRecord['toasts'];

    // Keep the active profile's snapshot current before adding a sibling; never switch.
    await this.snapshotProfile();
    const record: ProfileRecord = {
      id: this.newProfileId(),
      name,
      access,
      identitySeed: encodeProfileSeed(identity.seed),
      identityAlgorithm: identity.algorithm,
      nodes,
      settings,
      subscriptions,
      library,
      history,
      saved,
      searchHistory,
      toasts,
      jobs: [],
      blooms,
    };
    this.core.store.data.data.profiles.push(record);
    this.core.store.changed();
    return { profiles: this.profileSummaries(), imported: { id: record.id, name } };
  }

  /** Creates a fresh profile (default settings, no nodes, its own client id). */
  async createProfile(body: { name?: string; username?: string; password?: string; hidden?: boolean }): Promise<ProfileSummary[]> {
    const data = this.core.store.data.data;
    await this.snapshotProfile();
    const name = String(body.name ?? '').trim().slice(0, 60);
    if (!name) throw badRequest('A profile name is required');
    const hidden = Boolean(body.hidden);
    const username = String(body.username ?? '').trim().slice(0, 60);
    const password = String(body.password ?? '');
    if (hidden && (!username || !password)) throw badRequest('A hidden profile needs a username and a password');
    if (!hidden && data.profiles.some((profile) => !profile.hidden && profile.name.toLowerCase() === name.toLowerCase())) {
      throw badRequest('There is already a profile with that name');
    }
    let access: ProfileAccess = { mode: 'public' };
    if (password) {
      if (!username) throw badRequest('A username is needed with a password');
      const salt = randomProfileSalt();
      access = { mode: 'password', username, salt, hash: await hashProfilePassword(password, salt, username) };
    }
    const id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const payload: ProfilePayload = {
      name,
      identitySeed: encodeProfileSeed(newProfileSeed()),
      identityAlgorithm: this.core.store.identity.algorithm,
      nodes: [],
      settings: defaultSettings(),
      subscriptions: [],
      library: [],
      history: [],
      saved: emptySavedState(),
      searchHistory: [],
      toasts: [],
      jobs: [],
      blooms: {},
    };
    if (hidden) {
      // A hidden profile is created sealed: its name, client id and data are encrypted
      // with a key derived from the password, and it never appears in the profile list.
      const keySalt = randomProfileSalt();
      const key = await profileSealKey(password, keySalt);
      (access as { keySalt?: string }).keySalt = keySalt;
      data.profiles.push({
        id,
        name: '',
        access,
        hidden: true,
        sealed: await sealProfile(payload, key),
        identitySeed: '',
        identityAlgorithm: payload.identityAlgorithm,
        nodes: [],
        settings: defaultSettings(),
        subscriptions: [],
        library: [],
        history: [],
        saved: emptySavedState(),
        searchHistory: [],
        toasts: [],
        jobs: [],
        blooms: {},
      });
    } else {
      data.profiles.push({ ...payload, id, name, access });
    }
    this.core.store.changed();
    return this.profileSummaries();
  }

  /** Switches to another profile: its data, its client id, its node accounts. */
  async switchProfile(body: { id?: string; username?: string; password?: string }): Promise<ClientState> {
    const data = this.core.store.data.data;
    this.ensureProfiles();
    const target = data.profiles.find((profile) => profile.id === String(body.id ?? ''));
    if (!target) throw notFound('No such profile');
    // A hidden profile that is active but still sealed is opened in place.
    if (target.id !== data.activeProfile || (target.hidden && !this.sealKeys.has(target.id))) {
      const password = String(body.password ?? '');
      if (target.access.mode === 'password') {
        const ok = await verifyProfilePassword(target.access, String(body.username ?? ''), password);
        if (!ok) throw badRequest('Wrong username or password for this profile');
      }
      let payload: ProfilePayload;
      if (target.hidden) {
        // A hidden profile opens only with its username and password: the key derived
        // from the password decrypts its data (nothing else can read it).
        if (target.access.mode !== 'password' || !target.sealed) throw badRequest('This hidden profile cannot be opened');
        const key = await profileSealKey(password, target.access.keySalt ?? target.access.salt);
        try {
          payload = await unsealProfile<ProfilePayload>(target.sealed, key);
        } catch {
          throw badRequest('Wrong username or password for this profile');
        }
        await this.snapshotProfile();
        this.sealKeys.set(target.id, key);
      } else {
        await this.snapshotProfile();
        payload = this.payloadOf(target);
      }
      for (const id of [...this.sealKeys.keys()]) if (id !== target.id) this.sealKeys.delete(id);
      this.loadProfile(target, payload, data.settings);
    }
    return this.core.state();
  }

  /** Opens a hidden profile: the only way in is its username and password. */
  async unlockHidden(body: { username?: string; password?: string }): Promise<ClientState> {
    const data = this.core.store.data.data;
    const username = String(body.username ?? '');
    const target = (data.profiles ?? []).find(
      (profile) => profile.hidden && profile.access.mode === 'password' && profile.access.username === username
    );
    if (!target) throw badRequest('Wrong username or password for a hidden profile');
    return this.switchProfile({ id: target.id, username, password: String(body.password ?? '') });
  }

  /** Renames a profile and changes or clears its username/password protection. */
  async updateProfile(body: { id?: string; name?: string; username?: string; password?: string; makePublic?: boolean }): Promise<ProfileSummary[]> {
    const data = this.core.store.data.data;
    this.ensureProfiles();
    const target = data.profiles.find((profile) => profile.id === String(body.id ?? ''));
    if (!target) throw notFound('No such profile');
    if (target.hidden) throw badRequest('A hidden profile is managed only through its unlock dialog');
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 60);
      if (!name) throw badRequest('A profile name is required');
      target.name = name;
    }
    if (body.makePublic) target.access = { mode: 'public' };
    if (body.password) {
      const username = String(body.username ?? (target.access.mode === 'password' ? target.access.username : '')).trim().slice(0, 60);
      if (!username) throw badRequest('A username is needed with a password');
      const salt = randomProfileSalt();
      target.access = { mode: 'password', username, salt, hash: await hashProfilePassword(String(body.password), salt, username) };
    }
    this.core.store.changed();
    return this.profileSummaries();
  }

  /** Deletes a profile, but only with its username and password (typed confirmation for a public profile). */
  async deleteProfile(id: string, credentials: { username?: string; password?: string }): Promise<ProfileSummary[]> {
    const data = this.core.store.data.data;
    this.ensureProfiles();
    const target = data.profiles.find((profile) => profile.id === id);
    if (!target) throw notFound('No such profile');
    const username = String(credentials.username ?? '');
    const password = String(credentials.password ?? '');
    if (!username || !password) throw badRequest('Enter the profile username and password to delete it');
    if (target.access.mode === 'password') {
      // A protected (or hidden) profile is deleted only with its own username and password.
      const ok = await verifyProfilePassword(target.access, username, password);
      if (!ok) throw badRequest('Wrong username or password for this profile');
    } else if (username !== target.name) {
      // A public profile has no password of its own: its name is typed as the username
      // and the password field confirms the intent to delete.
      throw badRequest('Type the profile name as the username to confirm deletion');
    }
    if (id === data.activeProfile) {
      // Deleting the active profile (an anonymous account is deleted this way): switch to
      // another one first. When it is the only profile, wipe it and start clean instead of
      // leaving the client with none.
      const other = data.profiles.find((profile) => profile.id !== id && !profile.hidden);
      if (other) {
        this.loadProfile(other, this.payloadOf(other), data.settings);
      } else {
        const previousSettings = data.settings;
        const freshSettings = defaultSettings();
        const fresh: ProfilePayload = {
          name: freshSettings.profile.name || 'Main',
          identitySeed: encodeProfileSeed(newProfileSeed()),
          identityAlgorithm: this.core.store.identity.algorithm,
          nodes: [],
          settings: freshSettings,
          subscriptions: [],
          library: [],
          history: [],
          saved: emptySavedState(),
          searchHistory: [],
          toasts: [],
          jobs: [],
          blooms: {},
        };
        // The fresh start is an ordinary public profile (drop any hidden/locked state).
        target.hidden = undefined;
        target.access = { mode: 'public' };
        target.sealed = undefined;
        this.sealKeys.delete(target.id);
        this.loadProfile(target, fresh, previousSettings);
        return this.profileSummaries();
      }
    }
    const before = data.profiles.length;
    data.profiles = data.profiles.filter((profile) => profile.id !== id);
    if (data.profiles.length === before) throw notFound('No such profile');
    this.sealKeys.delete(id);
    this.core.store.changed();
    return this.profileSummaries();
  }
  /** Replaces the identity (restoring a backup); sessions are re-opened with the new keys. */
  restoreIdentity(seed: Uint8Array, algorithm?: 'ed25519' | 'ml-dsa-87'): { id: string } {
    this.core.store.replaceIdentity(seed, algorithm);
    this.core.nodes.resetSessions();
    void Promise.all(this.core.nodes.list().map((entry) => this.core.nodes.refreshBalance(entry)));
    return { id: this.core.store.identity.id };
  }
}
