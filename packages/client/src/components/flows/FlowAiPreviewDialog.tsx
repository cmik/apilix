import { useEffect, useRef, useState } from 'react';
import { previewFlowAi, type FlowAiPreview } from '../../api';
import { buttonClass } from './flowUi';

/** What an AI block would send, as the server would mask it. Nothing is sent to the AI. */
export default function FlowAiPreviewDialog({ name, payload, hints, onClose }: { name: string; payload: Record<string, unknown>; hints: string[]; onClose: () => void }) {
  const [shown, setShown] = useState<FlowAiPreview | null>(null);
  const [error, setError] = useState('');
  const [asked] = useState(payload); // as it was when the window was opened
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let closed = false;
    box.current?.focus();
    previewFlowAi(asked).then(p => { if (!closed) setShown(p); }, e => { if (!closed) setError((e as Error).message); });
    return () => { closed = true; };
  }, [asked]);
  const part = (title: string, text: string) => (
    <section className="space-y-1">
      <h3 className="text-[11px] font-medium text-slate-400">{title}</h3>
      <pre className="whitespace-pre-wrap break-words rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-200">{text}</pre>
    </section>
  );
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="What this block would send" className="flex max-h-full w-full max-w-2xl flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl outline-none">
        <div className="border-b border-slate-700 px-4 py-3">
          <h2 className="truncate text-sm font-semibold text-slate-100">What “{name}” would send</h2>
          <p className="mt-1 text-[11px] text-slate-400">Nothing was sent to the AI. After a run, its results show the exact text of each call.</p>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs text-slate-300">
          {hints.map(h => <p key={h} className="text-slate-400">{h}</p>)}
          {!shown && !error && <p className="text-slate-400">Preparing…</p>}
          {error && <p role="alert" className="break-words text-red-300">{error}</p>}
          {shown && (
            <>
              {shown.notes.map(n => <p key={n} className="text-amber-300">{n}</p>)}
              {part('Message', shown.prompt)}
              {shown.system && part('Instructions', shown.system)}
              {shown.schema && part('Form of the answer', shown.schema)}
              {part('Added by Apilix to the instructions', shown.rules)}
            </>
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-slate-700 px-4 py-3">
          {shown && <span className="text-[11px] text-slate-500">About {shown.estimatedTokens.toLocaleString()} tokens</span>}
          <button type="button" className={`${buttonClass} ml-auto`} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
