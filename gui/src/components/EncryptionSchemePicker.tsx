import { useEffect, useMemo, useState } from 'react';
import {
  ENCRYPTION_LEVELS,
  ENCRYPTION_SCHEMES,
  encryptionScheme,
  schemesAtLeast,
  schemesByFamily,
  type EncryptionConfig,
} from '../../../src/shared/encryption';

export type EncryptionPickerValue = EncryptionConfig;

/**
 * The scheme chooser shared by the client's Settings and both node consoles.
 * Every suite is listed with its security level; the level presets are a quick
 * way to allow a whole strength band at once.
 */
export function EncryptionSchemePicker({
  value,
  onSave,
  saving,
  title = 'Encryption schemes',
  intro,
}: {
  value: EncryptionPickerValue;
  onSave: (next: EncryptionPickerValue) => void | Promise<void>;
  saving?: boolean;
  title?: string;
  intro?: string;
}) {
  const [draft, setDraft] = useState<EncryptionPickerValue>(value);
  const [query, setQuery] = useState('');
  const serialized = JSON.stringify(value);
  useEffect(() => {
    setDraft(value);
    // The saved copy is replaced only when the parent's value really changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serialized]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(value);
  const allowed = new Set(draft.allowed);
  const groups = useMemo(() => schemesByFamily(), []);
  const filter = query.trim().toLowerCase();
  const matches = (text: string) => !filter || text.toLowerCase().includes(filter);

  const setAllowed = (next: Set<string>) => setDraft({ ...draft, allowed: [...next] });
  const toggle = (id: string) => {
    const next = new Set(allowed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setAllowed(next);
  };
  const hasPsk = Object.values(draft.preSharedKeys).some((secret) => secret.length > 0);
  const applyPreset = (minBits: number) => {
    // PSK suites need a shared key on both sides; presets only pick them once one exists.
    const ids = schemesAtLeast(minBits, { psk: hasPsk });
    setDraft({ ...draft, allowed: ids });
  };
  const preset = (id: string) => {
    if (id === 'recommended') {
      setDraft({ ...draft, allowed: schemesAtLeast(0, { recommendedOnly: true, psk: hasPsk }) });
      return;
    }
    switch (id) {
      case 'maximum':
        return applyPreset(256);
      case 'high':
        return applyPreset(192);
      case 'standard':
        return applyPreset(128);
      case 'any':
        return applyPreset(0);
      default:
        return undefined;
    }
  };
  const pskEntries = Object.entries(draft.preSharedKeys);

  return (
    <div className="form-stack">
      <div>
        <h3 style={{ marginBottom: 4 }}>{title}</h3>
        <p className="small muted" style={{ marginTop: 0 }}>
          {intro ??
            'A node and a client only communicate when they allow a scheme in common. The strongest shared scheme is used; keys are exchanged per request and payloads are encrypted end to end.'}
        </p>
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        {ENCRYPTION_LEVELS.map((level) => (
          <button key={level.id} className="small" type="button" title={level.description} onClick={() => preset(level.id)}>
            {level.label}
          </button>
        ))}
        <button className="small" type="button" onClick={() => setDraft({ ...draft, allowed: [] })}>
          Clear
        </button>
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        Plaintext is not offered: nodes only communicate when they share one of these encrypted schemes.
      </p>
      <label className="field">
        Find a scheme
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="AES, ChaCha, P-521, RSA…" />
      </label>
      <div className="tiny faint">
        {draft.allowed.length} of {ENCRYPTION_SCHEMES.length} schemes allowed
        {dirty ? ' · unsaved changes' : ''}
      </div>
      {groups.map((group) => {
        const visible = group.schemes.filter(
          (scheme) => matches(scheme.id) || matches(scheme.label) || matches(scheme.description)
        );
        if (!visible.length) return null;
        const on = visible.filter((scheme) => allowed.has(scheme.id)).length;
        return (
          <details key={group.id} open={Boolean(filter) || undefined}>
            <summary style={{ cursor: 'pointer' }}>
              <strong>{group.label}</strong> <span className="tiny faint">({on}/{visible.length} allowed)</span>
            </summary>
            <div className="form-stack" style={{ marginTop: 8 }}>
              <div className="row" style={{ gap: 6 }}>
                <button
                  className="small"
                  type="button"
                  onClick={() => setAllowed(new Set([...allowed, ...visible.map((scheme) => scheme.id)]))}
                >
                  Allow all in this group
                </button>
                <button
                  className="small"
                  type="button"
                  onClick={() => {
                    const next = new Set(allowed);
                    for (const scheme of visible) next.delete(scheme.id);
                    setAllowed(next);
                  }}
                >
                  Clear group
                </button>
              </div>
              {visible.map((scheme) => (
                <label key={scheme.id} className="row small" style={{ gap: 8, alignItems: 'flex-start' }}>
                  <input type="checkbox" checked={allowed.has(scheme.id)} onChange={() => toggle(scheme.id)} />
                  <span style={{ flex: 1 }}>
                    <span className="mono tiny">{scheme.id}</span>{' '}
                    <span className="badge">{scheme.level === 0 ? 'no encryption' : `${scheme.level}-bit`}</span>
                    <span className="badge">
                      {scheme.keyType === 'public-private' ? 'public/private key' : 'symmetric key'}
                    </span>
                    <span className="badge">{scheme.standard}</span>
                    {scheme.recommended && <span className="badge accent">recommended</span>}
                    {scheme.requiresPsk && <span className="badge">pre-shared key</span>}
                    <div className="tiny faint">
                      {encryptionScheme(scheme.id)?.label} · {scheme.kdf.toUpperCase()}
                    </div>
                  </span>
                </label>
              ))}
            </div>
          </details>
        );
      })}
      <div className="card form-stack">
        <h3>Pre-shared keys</h3>
        <p className="small muted" style={{ marginTop: 0 }}>
          For the <span className="mono">psk-…</span> suites. Both nodes must have the same key id and secret; only the id
          travels. Secrets never appear in node info.
        </p>
        {pskEntries.map(([id, secret], index) => (
          <div key={`${id}:${index}`} className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
            <label className="field" style={{ flex: 1, marginBottom: 0 }}>
              Key id
              <input
                value={id}
                onChange={(event) => {
                  const next = { ...draft.preSharedKeys };
                  delete next[id];
                  next[event.target.value] = secret;
                  setDraft({ ...draft, preSharedKeys: next });
                }}
              />
            </label>
            <label className="field" style={{ flex: 2, marginBottom: 0 }}>
              Secret
              <input
                type="password"
                value={secret}
                onChange={(event) => setDraft({ ...draft, preSharedKeys: { ...draft.preSharedKeys, [id]: event.target.value } })}
              />
            </label>
            <button
              className="small danger"
              type="button"
              onClick={() => {
                const next = { ...draft.preSharedKeys };
                delete next[id];
                setDraft({ ...draft, preSharedKeys: next });
              }}
            >
              Remove
            </button>
          </div>
        ))}
        <div>
          <button
            className="small"
            type="button"
            onClick={() => setDraft({ ...draft, preSharedKeys: { ...draft.preSharedKeys, [`key${pskEntries.length + 1}`]: '' } })}
          >
            Add pre-shared key
          </button>
        </div>
      </div>
      <div className="row" style={{ gap: 8 }}>
        <button className="primary" type="button" disabled={!dirty || saving} onClick={() => void onSave(draft)}>
          {saving ? 'Saving…' : 'Save encryption settings'}
        </button>
        <button type="button" disabled={!dirty || saving} onClick={() => setDraft(value)}>
          Reset
        </button>
      </div>
    </div>
  );
}