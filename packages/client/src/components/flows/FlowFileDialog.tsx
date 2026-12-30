import type { ReactNode } from 'react';

/** The window of the export and of the import of a flow. */
export default function FlowFileDialog({ title, name, footer, onClose, children }: { title: string; name?: string; footer: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div ref={el => { if (el && !el.contains(document.activeElement)) el.focus(); }} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="flex max-h-full w-full max-w-lg flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl outline-none">
        <h2 className="truncate border-b border-slate-700 px-4 py-3 text-sm font-semibold text-slate-100">{title}{name && <span className="font-normal text-slate-400"> {name}</span>}</h2>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">{children}</div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-700 px-4 py-3">{footer}</div>
      </div>
    </div>
  );
}
