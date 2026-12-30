import { useEffect, useRef, useState } from 'react';
import { MAX_DESCRIPTION } from '@apilix/core/flow-model';
import { EMPTY_PREVIEW_HTML, renderMarkdown } from '../../utils/markdown';
import { buttonClass, primaryClass } from './flowUi';

/** What the user writes about a flow, in Markdown. */
export default function FlowDocsDialog({ name, text, onSave, onExport, onClose }: { name: string; text: string; onSave: (text: string) => void; onExport: () => void; onClose: () => void }) {
  /** The text the draft started from: a sync or an agent can change the one of the flow meanwhile. */
  const [base, setBase] = useState(text);
  const [draft, setDraft] = useState(text);
  if (text !== base && (draft === base || draft === text)) { setBase(text); setDraft(text); }
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!box.current?.contains(document.activeElement)) box.current?.focus(); }, []);
  const [mode, setMode] = useState<'write' | 'read'>(text ? 'read' : 'write');
  const changed = draft !== base;
  const tab = (value: 'write' | 'read', label: string) => <button type="button" role="tab" aria-selected={mode === value} className={`px-3 py-1 ${mode === value ? 'bg-slate-600 text-slate-100' : 'bg-slate-700 text-slate-400 hover:text-slate-200'}`} onClick={() => setMode(value)}>{label}</button>;
  return (
    // a press outside, or Escape, closes it only when there is nothing to lose
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget && !changed) onClose(); }} onKeyDown={e => { if (e.key === 'Escape' && !changed) onClose(); }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Documentation of the flow" className="flex h-[36rem] max-h-full w-full max-w-2xl flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl outline-none">
        <div className="flex items-center gap-3 border-b border-slate-700 px-4 py-3">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">{name}</h2>
          <div role="tablist" className="flex shrink-0 overflow-hidden rounded border border-slate-600 text-xs">{tab('read', 'Read')}{tab('write', 'Write')}</div>
        </div>
        {text !== base && <p role="alert" className="flex items-center gap-3 border-b border-amber-800 bg-amber-900/20 px-4 py-2 text-[11px] text-amber-300"><span className="min-w-0 flex-1">This text was changed elsewhere since you opened it. Saving replaces that change.</span><button type="button" className={buttonClass} onClick={() => { setBase(text); setDraft(text); }}>Take that text</button></p>}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {mode === 'write'
            ? <textarea autoFocus aria-label="Documentation" className="h-full w-full resize-none rounded border border-slate-600 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 focus:border-orange-500 focus:outline-none" maxLength={Math.max(MAX_DESCRIPTION, text.length)} value={draft} onChange={e => setDraft(e.target.value)} placeholder={'What the flow is for, what it needs, what it gives back.\n\nMarkdown works: # title, **bold**, - list, [link](https://…)'} />
            : <div className="markdown-preview text-sm text-slate-200" dangerouslySetInnerHTML={{ __html: draft.trim() ? renderMarkdown(draft) : EMPTY_PREVIEW_HTML }} />}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-700 px-4 py-3">
          <p className="mr-auto text-[11px] text-slate-500">Part of the flow: synced and exported with it.</p>
          <button type="button" className={buttonClass} onClick={onClose}>{changed ? 'Cancel' : 'Close'}</button>
          {!changed && <button type="button" className={primaryClass} title="A page with the diagram, the steps in sentences and what the flow uses" onClick={onExport}>Export…</button>}
          {changed && <button type="button" className={primaryClass} onClick={() => onSave(draft.trim() ? draft : '')}>Save</button>}
        </div>
      </div>
    </div>
  );
}
