import { useEffect, useState } from 'react';
import { normalizeEncryptionConfig } from '../../../src/shared/encryption';
import type { NodeInfo } from '../../../src/shared/protocol';
import { EncryptionSchemePicker, type EncryptionPickerValue } from '../components/EncryptionSchemePicker';
import { admin } from './api';

/** The Encryption settings group of the provider / algorithm console. */
export function EncryptionSettings({
  config,
  save,
}: {
  config: Record<string, unknown>;
  save: (patch: Record<string, unknown>) => Promise<void>;
}) {
  const value = normalizeEncryptionConfig(config.encryption as Partial<EncryptionPickerValue> | undefined);
  const [info, setInfo] = useState<NodeInfo | null>(null);
  useEffect(() => {
    admin<{ info: NodeInfo }>('/v1/admin/status')
      .then((status) => setInfo(status.info))
      .catch(() => undefined);
  }, [config]);
  const publicKeys = Object.entries(info?.encryption?.keys ?? {});
  return (
    <div className="card form-stack">
      <EncryptionSchemePicker
        value={value}
        title="Node encryption"
        intro="Choose the encryption schemes this node allows for clients and other nodes. Defaults are post-quantum ML-KEM-768/1024 and NIST-allowed ML-KEM hybrids with 256-bit ciphers; RSA, pure ECC and plaintext are not offered. The node publishes its allowed schemes and public keys in its signed /v1/info; a peer only connects when it shares one."
        onSave={async (next) => {
          await save({ encryption: next });
        }}
      />
      <details>
        <summary style={{ cursor: 'pointer' }}>Public encryption keys</summary>
        <p className="small muted">
          These public keys are published in the signed node info; peers encrypt to them. The matching private keys
          never leave this node — they are generated and kept in <span className="mono">encryption-keys.json</span> in
          the data directory. The node's signing identity is <span className="mono">{info?.id ?? '…'}</span>.
        </p>
        {publicKeys.length === 0 ? (
          <p className="small muted">No public-key scheme is allowed right now.</p>
        ) : (
          publicKeys.map(([kx, spki]) => (
            <label key={kx} className="field">
              {kx} (SPKI, base64url)
              <textarea className="mono tiny" readOnly rows={3} value={spki} />
            </label>
          ))
        )}
      </details>
    </div>
  );
}