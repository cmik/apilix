import { useMemo, useState } from 'react';
import { generateFlowDocs } from '@apilix/core/docs';
import { useApp } from '../../store';
import type { ApilixFlow, DocsResult, DocsTheme } from '../../types';
import { docsFilename, previewHtml } from '../../utils/docsExport';
import { knownSecrets } from '../../utils/flowInputs';
import { saveResponseToFile } from '../../utils/responseFileSave';
import { maskSecrets } from '../../utils/secretMask';
import { useToast } from '../Toast';
import { buttonClass, primaryClass } from './flowUi';

const PREVIEW_LIMIT = 30000;

/** The documentation of a flow as a file: a web page, or Markdown with a Mermaid diagram. */
export default function FlowDocsExport({ flow, onClose }: { flow: ApilixFlow; onClose: () => void }) {
  const { state } = useApp();
  const toast = useToast();
  const [format, setFormat] = useState<'html' | 'markdown'>('html');
  const [theme, setTheme] = useState<DocsTheme>('dark');
  const [renderImages, setRenderImages] = useState(true);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [saving, setSaving] = useState(false);
  const { environments, globalVariables, globalVariableMeta, collections, collectionVariables, flows } = state;

  const { result, error } = useMemo<{ result: DocsResult | null; error: string }>(() => {
    try {
      const secretValues = knownSecrets({ environments, globalVariables, globalVariableMeta, collections, collectionVariables });
      return { result: generateFlowDocs(flow, { collections, environments, flows }, { format, theme, renderImages, includeCredentials, secretValues }), error: '' };
    } catch (e) { return { result: null, error: e instanceof Error ? e.message : String(e) }; }
  }, [flow, environments, globalVariables, globalVariableMeta, collections, collectionVariables, flows, format, theme, renderImages, includeCredentials]);

  async function save() {
    if (!result) return;
    setSaving(true);
    try {
      const saved = await saveResponseToFile(docsFilename(maskSecrets(flow.name, knownSecrets(state)), result), result.content, result.mimeType);
      if (!saved.ok) toast.error(`Export failed: ${saved.error}`);
      else if (!saved.canceled) { toast.success('Documentation exported.'); onClose(); }
    } finally { setSaving(false); }
  }

  const choice = <T extends string>(name: string, value: T, set: (v: T) => void, options: Array<[T, string]>) => (
    <div role="group" aria-label={name} className="flex overflow-hidden rounded border border-slate-600 text-xs">
      {options.map(([v, label]) => <button key={v} type="button" aria-pressed={value === v} className={`px-3 py-1 ${value === v ? 'bg-slate-600 text-slate-100' : 'bg-slate-700 text-slate-400 hover:text-slate-200'}`} onClick={() => set(v)}>{label}</button>)}
    </div>
  );
  const box = (label: string, checked: boolean, set: (v: boolean) => void) => <label className="flex items-center gap-1.5 text-xs text-slate-300"><input type="checkbox" className="accent-orange-500" checked={checked} onChange={e => set(e.target.checked)} />{label}</label>;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div ref={el => { if (el && !el.contains(document.activeElement)) el.focus(); }} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Export the documentation" className="flex h-[48rem] max-h-full w-full max-w-5xl flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl outline-none">
        <h2 className="truncate border-b border-slate-700 px-4 py-3 text-sm font-semibold text-slate-100">Export the documentation <span className="font-normal text-slate-500">{flow.name}</span></h2>
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-700 px-4 py-2">
          {choice('Format', format, setFormat, [['html', 'HTML'], ['markdown', 'Markdown']])}
          {format === 'html' && choice('Theme', theme, setTheme, [['dark', 'Dark'], ['light', 'Light'], ['auto', 'Auto']])}
          {format === 'html' && box('Load remote images', renderImages, setRenderImages)}
          {box('Include credentials', includeCredentials, setIncludeCredentials)}
        </div>
        {includeCredentials && <p role="alert" className="border-b border-amber-800 bg-amber-900/20 px-4 py-2 text-[11px] text-amber-300">The passwords and keys written in this flow or in the addresses of its requests will be in the file. The secret variables stay masked.</p>}
        <div className="flex min-h-0 flex-1 p-4">
          {error ? <p className="text-xs text-red-400">{error}</p>
            : result && format === 'html' ? <iframe title="Documentation preview" sandbox="" srcDoc={previewHtml(result.content)} className="w-full rounded border border-slate-700" />
              : result && <pre className="w-full overflow-auto whitespace-pre-wrap rounded border border-slate-700 bg-slate-950 p-3 text-xs text-slate-300">{result.content.length > PREVIEW_LIMIT ? `${result.content.slice(0, PREVIEW_LIMIT)}\n\n… the file goes on …` : result.content}</pre>}
        </div>
        {result && result.warnings.length > 0 && <ul aria-label="Warnings" className="max-h-20 list-disc overflow-y-auto px-8 pb-2 text-[11px] text-amber-400">{result.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
        <div className="flex items-center justify-end gap-2 border-t border-slate-700 px-4 py-3">
          <button type="button" className={buttonClass} onClick={onClose}>Close</button>
          <button type="button" className={primaryClass} disabled={!result || saving} onClick={() => void save()}>Save…</button>
        </div>
      </div>
    </div>
  );
}
