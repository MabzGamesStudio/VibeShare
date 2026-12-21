// Moving a profile to another device: export it (optionally only some data groups) into
// a profile export envelope and show that envelope as cycling QR frames, or scan QR
// frames from another device, preview what they contain and import the profile. Only the
// profile's own account data crosses; video/image media and caches never do.
import { AlertTriangle, ArrowLeftRight, Check, Lock, QrCode, ShieldAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ProfileSummary } from '../../../src/shared/clientapi';
import {
  PROFILE_EXPORT_FIELDS,
  PROFILE_EXPORT_LABELS,
  isProfileExportEnvelope,
  type ProfileExportEnvelope,
  type ProfileExportField,
} from '../../../src/shared/profile-export';
import { api, errorMessage } from '../api';
import { parseProfileExportText } from '../profileExportPreview';
import { useApp } from '../state';
import { timeAgo } from '../util';
import { QrReceiver, QrSender } from './QrTransfer';
import { Spinner } from './ui';

type FieldChoice = Record<ProfileExportField, boolean>;

const allFields = (): FieldChoice => Object.fromEntries(PROFILE_EXPORT_FIELDS.map((field) => [field, true])) as FieldChoice;
const noFields = (): FieldChoice => Object.fromEntries(PROFILE_EXPORT_FIELDS.map((field) => [field, false])) as FieldChoice;

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/**
 * The profile transfer card shown in Settings → Profiles. Export and Import are two
 * tabs; the card only talks to the shared export/import endpoints and passes the payload
 * to the reusable QrSender/QrReceiver pair.
 */
export function ProfileTransferCard() {
  const { state, refresh, toast } = useApp();
  const [tab, setTab] = useState<'export' | 'import'>('export');
  const profiles = state?.profiles ?? [];

  // ---------------------------------------------------------------- export
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [fields, setFields] = useState<FieldChoice>(allFields);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [envelope, setEnvelope] = useState<ProfileExportEnvelope | null>(null);

  // Hidden profiles appear only while active. Like every protected profile they are
  // exported with their own username and password; the client verifies them, so an
  // active hidden profile can be exported even while it is still sealed/locked.
  const choices = profiles.filter((profile) => !profile.hidden || profile.active);
  const defaultChoice = choices.find((profile) => profile.active) ?? choices[0];
  const selected = choices.find((profile) => profile.id === selectedProfileId) ?? defaultChoice;
  const selectedId = selected?.id ?? '';
  const protectedProfile = selected?.access === 'protected';
  const selectedFieldNames = PROFILE_EXPORT_FIELDS.filter((field) => fields[field]);
  const identityIncluded = fields.identity;

  const clearGenerated = () => {
    setEnvelope(null);
    setExportError(null);
  };

  // A different profile gets its own username (when it has one) and starts unacknowledged.
  useEffect(() => {
    const profile = profiles.find((entry) => entry.id === selectedId);
    setUsername(profile?.access === 'protected' ? (profile.username ?? '') : '');
    setPassword('');
    setAcknowledged(false);
    setEnvelope(null);
    setExportError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const toggleField = (field: ProfileExportField) => {
    setFields((current) => ({ ...current, [field]: !current[field] }));
    clearGenerated();
  };

  const credentialsReady = !protectedProfile || (username.trim() !== '' && password !== '');
  const canGenerate =
    Boolean(selected) && selectedFieldNames.length > 0 && credentialsReady && acknowledged && !exporting;

  const generateExport = async () => {
    if (!selected || !canGenerate) return;
    setExporting(true);
    setExportError(null);
    try {
      const body: { fields: ProfileExportField[]; username?: string; password?: string } = { fields: selectedFieldNames };
      if (protectedProfile) {
        body.username = username.trim();
        body.password = password;
      }
      const answer = await api<{ envelope: ProfileExportEnvelope }>(
        `/api/profiles/${encodeURIComponent(selected.id)}/export`,
        { body }
      );
      if (!isProfileExportEnvelope(answer.envelope)) throw new Error('The client returned an export in an unexpected format.');
      setEnvelope(answer.envelope);
    } catch (error) {
      setEnvelope(null);
      setExportError(errorMessage(error));
    } finally {
      setExporting(false);
    }
  };

  // ---------------------------------------------------------------- import
  const [decoded, setDecoded] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [imported, setImported] = useState<{ id: string; name: string } | null>(null);

  // The scanned text is untrusted; parseProfileExportText validates the shallow envelope
  // and builds a guarded preview (bad access/data shapes become "Unexpected format"),
  // while the raw envelope stays the only value ever sent to the import endpoint.
  const parsed = useMemo(
    () => (decoded ? parseProfileExportText(decoded) : { envelope: null, preview: null, error: null }),
    [decoded]
  );

  useEffect(() => {
    setImported(null);
    setImportError(null);
  }, [decoded]);

  useEffect(() => {
    if (tab === 'import') return;
    setDecoded(null);
    setImported(null);
    setImportError(null);
  }, [tab]);

  const importEnvelope = parsed.envelope;
  const preview = parsed.preview;
  const parsedError = parsed.error;
  const passwordProtected = preview?.passwordProtected ?? false;
  const importReady = Boolean(importEnvelope) && !importing && !imported;

  const importProfile = async () => {
    if (!importEnvelope || !importReady) return;
    setImporting(true);
    setImportError(null);
    try {
      const answer = await api<{ profiles: ProfileSummary[]; imported: { id: string; name: string } }>('/api/profiles/import', {
        body: { envelope: importEnvelope },
      });
      setImported(answer.imported);
      toast(`Imported profile “${answer.imported.name}”`, 'success');
      await refresh();
    } catch (error) {
      setImportError(errorMessage(error));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="card form-stack profile-transfer-card" id="profile-transfer">
      <div className="row">
        <ArrowLeftRight size={20} />
        <h2>Move a profile</h2>
      </div>
      <p className="small muted">
        Send a profile to another device as a sequence of QR codes, or scan one from another device. Only profile data is transferred —
        never video, image media or caches.
      </p>
      <div className="tabs" role="tablist" aria-label="Profile transfer">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'export'}
          className={`tab ${tab === 'export' ? 'on' : ''}`}
          onClick={() => setTab('export')}
        >
          Export profile
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'import'}
          className={`tab ${tab === 'import' ? 'on' : ''}`}
          onClick={() => setTab('import')}
        >
          Import profile
        </button>
      </div>

      {tab === 'export' && (
        <div className="form-stack">
          {choices.length === 0 ? (
            <div className="banner warn small">
              <AlertTriangle size={16} /> No profiles are available to export yet.
            </div>
          ) : (
            <>
              <label className="field">
                Profile
                <select
                  value={selectedId}
                  onChange={(e) => {
                    setSelectedProfileId(e.target.value);
                    setEnvelope(null);
                    setExportError(null);
                  }}
                >
                  {choices.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.hidden ? 'Hidden profile' : profile.name}
                      {profile.active ? ' — active' : ''}
                    </option>
                  ))}
                </select>
                {selected?.hidden && (
                  <span className="hint">
                    This is the active hidden profile. Enter its username and password to export it — hidden profiles can only be exported
                    while active.
                  </span>
                )}
              </label>

              {protectedProfile && (
                <div className="form-grid">
                  <label className="field">
                    {selected?.hidden ? 'Hidden profile username' : 'Username'}
                    <input
                      type="text"
                      value={username}
                      autoComplete="username"
                      onChange={(e) => {
                        setUsername(e.target.value);
                        clearGenerated();
                      }}
                    />
                  </label>
                  <label className="field">
                    Password
                    <input
                      type="password"
                      value={password}
                      autoComplete="current-password"
                      onChange={(e) => {
                        setPassword(e.target.value);
                        clearGenerated();
                      }}
                    />
                    <span className="hint">This profile is password protected; its username and password are required to export it.</span>
                  </label>
                </div>
              )}

              <div className={`banner ${identityIncluded ? 'danger' : 'warn'} small`}>
                <ShieldAlert size={18} />
                <div>
                  <strong>
                    {identityIncluded
                      ? 'This export includes the profile’s identity and private key.'
                      : 'This export contains private profile data.'}
                  </strong>
                  <div>
                    QR frames are plaintext: anyone who sees or photographs them can read everything you export
                    {identityIncluded ? ', including the private key, and can take over the identity' : ''}. Only show the QR frames to a device
                    and person you trust.
                  </div>
                </div>
              </div>

              <div className="row between" style={{ alignItems: 'flex-end', gap: 10 }}>
                <div>
                  <strong>Data to include</strong>
                  <div className="hint">All related profile data groups are selected by default. Media files and caches are never part of a profile export.</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="small"
                    onClick={() => {
                      setFields(allFields());
                      clearGenerated();
                    }}
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    className="small"
                    onClick={() => {
                      setFields(noFields());
                      clearGenerated();
                    }}
                  >
                    Clear
                  </button>
                </div>
              </div>
              <div className="profile-transfer-fields">
                {PROFILE_EXPORT_FIELDS.map((field) => (
                  <label key={field} className="profile-transfer-field">
                    <input type="checkbox" checked={fields[field]} onChange={() => toggleField(field)} />
                    <span>{PROFILE_EXPORT_LABELS[field]}</span>
                    {field === 'identity' && <span className="hint">Includes the private key</span>}
                  </label>
                ))}
              </div>
              {selectedFieldNames.length === 0 && <span className="hint">Choose at least one data group to export.</span>}

              <label className="profile-transfer-ack">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(e) => {
                    setAcknowledged(e.target.checked);
                    clearGenerated();
                  }}
                />
                <span>
                  I understand this export {identityIncluded ? 'contains the private key and ' : ''}is plaintext in QR form, and that anyone who
                  sees the QR frames can read it.
                </span>
              </label>

              <div className="row">
                <button type="button" className="primary" disabled={!canGenerate} onClick={() => void generateExport()}>
                  {exporting ? <Spinner /> : <QrCode size={16} />} {exporting ? 'Preparing export…' : envelope ? 'Generate a new QR' : 'Generate QR'}
                </button>
                {!credentialsReady && <span className="hint">Enter the profile’s username and password to continue.</span>}
                {!acknowledged && <span className="hint">Tick the acknowledgement to continue.</span>}
              </div>
              {exportError && (
                <div className="banner danger small">
                  <AlertTriangle size={16} /> {exportError}
                </div>
              )}

              {envelope && (
                <div className="profile-transfer-generated form-stack">
                  <div className="row between" style={{ gap: 10, alignItems: 'flex-start' }}>
                    <div>
                      <h3>Export ready</h3>
                      <span className="small faint">
                        {envelope.profile.name || 'Profile'} · {plural(envelope.fields.length, 'data group')} ·{' '}
                        {envelope.fields.filter((field) => envelope.data[field] !== undefined).length} with data
                      </span>
                    </div>
                  </div>
                  <QrSender
                    payload={JSON.stringify(envelope)}
                    title={`Scan these frames to import ${envelope.profile.name || 'this profile'}`}
                  />
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'import' && (
        <div className="form-stack">
          <p className="small muted">
            Start the camera on this device and hold the other device’s QR frames in view. Frames may arrive in any order and are collected
            until the whole export is rebuilt; the raw decoded data is shown below, followed by a summary you can import.
          </p>
          <QrReceiver onDecoded={setDecoded} title="Read QR frames" />
          {parsedError && (
            <div className="banner warn small">
              <AlertTriangle size={16} /> {parsedError} The raw decoded data is shown above.
            </div>
          )}
          {importEnvelope && preview && (
            <section className="profile-transfer-preview">
              <div className="row between" style={{ gap: 10, alignItems: 'flex-start' }}>
                <div>
                  <h3>Profile ready to import</h3>
                  <p className="small muted">
                    {preview.name} ·{' '}
                    {preview.access === 'password' ? 'Password protected' : preview.access === 'public' ? 'Public' : 'Access: unexpected format'}
                    {preview.hidden ? ' · Hidden profile' : ''}
                    {preview.exportedAt ? ` · Exported ${timeAgo(preview.exportedAt) || preview.exportedAt}` : ''}
                  </p>
                </div>
              </div>
              {preview.unexpected && (
                <div className="banner warn small">
                  <AlertTriangle size={16} />
                  <div>
                    Some of this export’s data has an unexpected shape. You can still try importing it; the client will validate the envelope
                    and report any error.
                  </div>
                </div>
              )}
              {preview.groups.length > 0 && (
                <div className="profile-transfer-groups">
                  {preview.groups.map((group) => (
                    <span key={group.field} className="profile-transfer-chip">
                      {group.label}
                    </span>
                  ))}
                </div>
              )}
              {preview.rows.length > 0 && (
                <ul className="profile-transfer-stats">
                  {preview.rows.map((entry) => (
                    <li key={entry.field}>
                      <span>{entry.label}</span>
                      <strong className={entry.unexpected ? 'unexpected' : undefined}>{entry.value}</strong>
                    </li>
                  ))}
                </ul>
              )}
              {preview.identityIncluded && (
                <div className="banner danger small">
                  <ShieldAlert size={16} />
                  <div>
                    <strong>This export contains the profile’s identity and private key.</strong> Importing it gives the new profile that
                    identity. Only import an export you trust.
                  </div>
                </div>
              )}
              {passwordProtected && (
                <div className="banner warn small">
                  <Lock size={16} />
                  <div>
                    This profile is password protected. After importing, switching to it will ask for the profile’s original username and
                    password.
                  </div>
                </div>
              )}
              {imported ? (
                <div className="banner info small">
                  <Check size={16} />
                  <div>
                    Imported “{imported.name}”. It is now in the Profiles list above — use <strong>Switch</strong> there to open it.
                    {passwordProtected ? ' Switching will ask for its original password.' : ''}
                  </div>
                </div>
              ) : null}
              <div className="row">
                <button type="button" className="primary" disabled={!importReady} onClick={() => void importProfile()}>
                  {importing ? <Spinner /> : <Check size={16} />} {importing ? 'Importing…' : 'Import profile'}
                </button>
              </div>
              {importError && (
                <div className="banner danger small">
                  <AlertTriangle size={16} /> {importError}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
