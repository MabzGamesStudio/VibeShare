import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { CopyButton } from './ui';

/**
 * A collapsible display for long ids (account ids, node references, public keys).
 * Shows a short preview with a copy button by default; expanding reveals the full id.
 */
export function FoldableId({
  id,
  label,
  previewLength = 16,
  className = '',
}: {
  id: string;
  label?: string;
  previewLength?: number;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!id) return null;
  const short = id.length > previewLength + 4 ? `${id.slice(0, previewLength)}…` : id;
  return (
    <div className={className} style={{ display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'flex-start' }}>
      <div className="row" style={{ gap: 4, alignItems: 'center' }}>
        <button
          type="button"
          onClick={() => setOpen(!open)}
          style={{
            background: 'none',
            border: 'none',
            padding: '2px 4px 2px 0',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            color: 'inherit',
            font: 'inherit',
            textAlign: 'left',
          }}
          title={open ? 'Hide full id' : 'Show full id'}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {label && <span className="tiny faint">{label}</span>}
          <span className="mono tiny faint">{short}</span>
        </button>
        <CopyButton text={id} label="" small />
      </div>
      {open && (
        <div style={{ paddingLeft: 16, width: '100%' }}>
          <span className="mono tiny" style={{ wordBreak: 'break-all', display: 'block' }}>{id}</span>
        </div>
      )}
    </div>
  );
}
