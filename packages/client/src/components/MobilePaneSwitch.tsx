export type MobilePane = 'request' | 'response';

interface Props {
  pane: MobilePane;
  onChange: (pane: MobilePane) => void;
  /** Status of the last response, shown next to "Response" (e.g. 200). */
  status?: number | null;
  loading?: boolean;
}

/**
 * Phone only: the request editor and the response do not fit on one screen, so
 * the user switches between them instead of sharing the height.
 */
export default function MobilePaneSwitch({ pane, onChange, status, loading }: Props) {
  const tab = (id: MobilePane, label: string, extra?: React.ReactNode) => (
    <button
      type="button"
      role="tab"
      aria-selected={pane === id}
      onClick={() => onChange(id)}
      className={`flex-1 flex items-center justify-center gap-2 py-2 text-sm font-medium border-b-2 transition-colors ${
        pane === id ? 'border-orange-500 text-white' : 'border-transparent text-slate-400'
      }`}
    >
      {label}
      {extra}
    </button>
  );
  const statusClass = status == null ? '' : status >= 200 && status < 400 ? 'text-green-400' : 'text-red-400';
  return (
    <div role="tablist" data-testid="mobile-pane-switch" className="flex shrink-0 bg-slate-900 border-b border-slate-700">
      {tab('request', 'Request')}
      {tab(
        'response',
        'Response',
        loading
          ? <span className="text-xs text-orange-400">…</span>
          : status != null ? <span className={`text-xs font-mono ${statusClass}`}>{status === 0 ? '!' : status}</span> : null,
      )}
    </div>
  );
}
