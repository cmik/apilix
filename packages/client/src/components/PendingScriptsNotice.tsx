import { useState } from 'react';
import type { PendingScript } from '../utils/scriptQuarantine';

/** Says that imported scripts are switched off, and lets the user read all of them before enabling them. */
export default function PendingScriptsNotice({ scripts, onEnable, compact }: { scripts: PendingScript[]; onEnable: () => void; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  if (scripts.length === 0) return null;
  const count = `${scripts.length} imported script${scripts.length === 1 ? '' : 's'}`;
  return (
    <>
      {compact ? (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setOpen(true); }}
          title={`${count} disabled: review`}
          className="shrink-0 rounded border border-amber-700 bg-amber-900/30 px-1 text-[10px] text-amber-300 hover:bg-amber-900/60"
        >scripts off</button>
      ) : (
        <div className="flex items-center gap-3 border-b border-amber-800 bg-amber-900/20 px-3 py-1.5 text-xs text-amber-200 shrink-0">
          <span className="flex-1">{count} disabled: they do not run until you review them.</span>
          <button type="button" onClick={() => setOpen(true)} className="rounded bg-amber-700 px-2 py-0.5 text-white hover:bg-amber-600">Review</button>
        </div>
      )}
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={(e) => e.stopPropagation()}>
          <div role="dialog" aria-label="Imported scripts" className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-lg border border-slate-700 bg-slate-900 text-slate-200 shadow-xl">
            <div className="border-b border-slate-700 px-4 py-3">
              <h3 className="text-sm font-semibold">Imported scripts</h3>
              <p className="mt-1 text-xs text-slate-400">A script is a program that runs on this computer with your rights. Enable them only if you trust where this came from.</p>
            </div>
            <div className="flex-1 min-h-0 space-y-3 overflow-auto p-4">
              {scripts.map((s, i) => (
                <div key={i}>
                  <div className="mb-1 text-xs text-slate-400 break-all">{s.where} · {s.kind}</div>
                  <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-700 bg-slate-950 p-2 text-[11px]">{s.code}</pre>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-700 px-4 py-3">
              <button type="button" onClick={() => setOpen(false)} className="rounded bg-slate-700 px-3 py-1.5 text-xs hover:bg-slate-600">Keep disabled</button>
              <button type="button" onClick={() => { setOpen(false); onEnable(); }} className="rounded bg-orange-600 px-3 py-1.5 text-xs text-white hover:bg-orange-500">Enable {scripts.length === 1 ? 'this script' : `these ${scripts.length} scripts`}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
