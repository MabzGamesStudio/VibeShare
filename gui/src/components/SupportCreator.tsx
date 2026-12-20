import {
  BadgeCheck,
  Bitcoin,
  ExternalLink,
  Globe,
  HandCoins,
  Wallet,
  Zap,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { SupportOption } from '../../../src/shared/protocol';
import { viewPath } from '../util';
import { Modal, CopyButton } from './ui';

const TYPE_META: Record<string, { icon: React.ReactNode; label: string; hint: string; hrefPrefix?: string }> = {
  bitcoin: { icon: <Bitcoin size={16} />, label: 'Bitcoin', hint: 'BTC address', hrefPrefix: 'bitcoin:' },
  lightning: { icon: <Zap size={16} />, label: 'Lightning', hint: 'Lightning address', hrefPrefix: 'lightning:' },
  eth: { icon: <Wallet size={16} />, label: 'Ethereum', hint: 'ETH address', hrefPrefix: 'ethereum:' },
  monero: { icon: <BadgeCheck size={16} />, label: 'Monero', hint: 'XMR address', hrefPrefix: 'monero:' },
  url: { icon: <Globe size={16} />, label: 'Link', hint: 'External link' },
};

/** Parses a support option value that may be in `type:value` format. */
function parseSupport(option: SupportOption): SupportOption {
  const raw = option.value ?? '';
  // Already separated: type is on the option, value is the address/url.
  if (option.type && option.type !== 'url') return option;
  // Try to parse `bitcoin:addr`, `lightning:addr`, `eth:addr`, `monero:addr`, `url:https://…`
  const match = raw.match(/^(bitcoin|lightning|eth|monero|url):(.+)$/i);
  if (match) {
    return { type: match[1].toLowerCase() as SupportOption['type'], value: match[2].trim(), label: option.label };
  }
  // Bare URL
  if (/^https?:\/\//i.test(raw)) return { type: 'url', value: raw, label: option.label };
  return option;
}

function SupportRow({ option }: { option: SupportOption }) {
  const parsed = parseSupport(option);
  const meta = TYPE_META[parsed.type] ?? { icon: <Globe size={16} />, label: parsed.type, hint: '' };
  const isUrl = parsed.type === 'url';
  const href = isUrl
    ? parsed.value
    : meta.hrefPrefix
      ? `${meta.hrefPrefix}${parsed.value}`
      : undefined;
  return (
    <div className="row" style={{ gap: 10, padding: '10px 0', borderBottom: '1px solid var(--border)', alignItems: 'center' }}>
      <span style={{ color: 'var(--accent)', flexShrink: 0 }}>{meta.icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="row" style={{ gap: 6, alignItems: 'center' }}>
          <strong>{parsed.label ?? meta.label}</strong>
          {meta.hint && <span className="tiny faint">{meta.hint}</span>}
        </div>
        <div className="mono tiny" style={{ wordBreak: 'break-all', marginTop: 2 }}>{parsed.value}</div>
      </div>
      <div className="row" style={{ gap: 6, flexShrink: 0 }}>
        {isUrl ? (
          <a className="small" href={parsed.value} target="_blank" rel="noreferrer">
            <ExternalLink size={14} /> Visit
          </a>
        ) : href ? (
          <a className="small" href={href} target="_blank" rel="noreferrer" title={`Open in ${meta.label} wallet`}>
            <Wallet size={14} /> Open
          </a>
        ) : null}
        <CopyButton text={parsed.value} label="Copy" small />
      </div>
    </div>
  );
}

export function SupportCreatorModal({
  creatorId,
  creatorName,
  supports,
  canReceiveCredits,
  onClose,
}: {
  creatorId: string;
  creatorName: string;
  supports?: SupportOption[];
  canReceiveCredits: boolean;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const list = (supports ?? []).map(parseSupport);
  return (
    <Modal title={`Support ${creatorName}`} onClose={onClose}>
      <div className="form-stack">
        {canReceiveCredits && (
          <button
            className="primary"
            style={{ width: '100%', padding: '12px 16px', fontSize: 15 }}
            onClick={() => {
              onClose();
              navigate(viewPath('wallet', { tab: 'send', to: creatorId }));
            }}
          >
            <HandCoins size={18} /> Send credits to this creator
          </button>
        )}
        {list.length > 0 && (
          <div>
            <h3 style={{ margin: '8px 0 4px' }}>Other ways to support</h3>
            {list.map((option, i) => (
              <SupportRow key={`${option.type}:${option.value}:${i}`} option={option} />
            ))}
          </div>
        )}
        {!canReceiveCredits && list.length === 0 && (
          <p className="muted small">No support options are listed for this creator yet.</p>
        )}
      </div>
    </Modal>
  );
}
