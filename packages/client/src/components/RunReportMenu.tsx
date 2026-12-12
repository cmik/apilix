import { useEffect, useRef, useState } from 'react';
import { REPORT_FORMATS, type ReportFormat } from '../utils/runReportExport';

interface Props {
  /** Disabled when there is no finished run to export. */
  disabled?: boolean;
  onExport: (format: ReportFormat, includeCredentials: boolean) => void;
}

/** "Export report" button: choose the format, and whether credentials stay in the file (masked by default). */
export default function RunReportMenu({ disabled, onExport }: Props) {
  const [open, setOpen] = useState(false);
  const [mask, setMask] = useState(true);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        disabled={disabled}
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={disabled ? 'No finished run to export' : 'Export the results as an HTML, JSON or JUnit report'}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:hover:bg-slate-700 border border-slate-600 text-slate-300 hover:text-slate-100 disabled:text-slate-500 text-xs rounded font-medium transition-colors disabled:cursor-not-allowed"
      >
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
        Export report
      </button>
      {open && (
        <div role="menu" className="absolute right-0 mt-1 w-72 bg-slate-800 border border-slate-600 rounded shadow-lg z-20 p-1">
          {REPORT_FORMATS.map(f => (
            <button
              key={f.format}
              role="menuitem"
              onClick={() => { onExport(f.format, !mask); setOpen(false); }}
              className="w-full text-left px-2 py-1.5 rounded hover:bg-slate-700 focus:bg-slate-700 focus:outline-none"
            >
              <span className="block text-xs text-slate-100">{f.label}</span>
              <span className="block text-[11px] text-slate-500">{f.hint}</span>
            </button>
          ))}
          <label className="flex items-start gap-2 px-2 py-1.5 mt-1 border-t border-slate-700 text-xs text-slate-300 cursor-pointer">
            <input type="checkbox" checked={mask} onChange={e => setMask(e.target.checked)} className="mt-0.5 accent-orange-500" />
            <span>
              Mask credentials
              <span className="block text-[11px] text-slate-500">Headers, URL parameters, bodies, logs and data rows (HTML and JSON). The JUnit file has no bodies.</span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}
