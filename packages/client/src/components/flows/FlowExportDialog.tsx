import { useMemo, useState } from 'react';
import { useApp } from '../../store';
import type { ApilixFlow } from '../../types';
import { exportFlow, exportFlowToN8n, flowFilename } from '../../utils/flowFile';
import { saveResponseToFile } from '../../utils/responseFileSave';
import { useToast } from '../Toast';
import FlowFileDialog from './FlowFileDialog';
import { buttonClass, primaryClass } from './flowUi';

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A flow as a JSON file, to keep it or to give it to someone else. */
export default function FlowExportDialog({ flow, onClose }: { flow: ApilixFlow; onClose: () => void }) {
  const { state } = useApp();
  const toast = useToast();
  const [includeRequests, setIncludeRequests] = useState(true);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [format, setFormat] = useState<'apilix' | 'n8n'>('apilix');
  const [saving, setSaving] = useState(false);
  const n8n = format === 'n8n';
  const { result, notes, error } = useMemo(() => {
    try {
      if (n8n) { const made = exportFlowToN8n(flow, state, includeCredentials); return { result: { ...made, requests: 0 }, notes: made.notes, error: '' }; }
      return { result: exportFlow(flow, state, { includeRequests, includeCredentials }), notes: [], error: '' };
    } catch (e) { return { result: null, notes: [], error: e instanceof Error ? e.message : String(e) }; }
  }, [flow, state, n8n, includeRequests, includeCredentials]);

  async function save() {
    if (!result) return;
    setSaving(true);
    try {
      const saved = await saveResponseToFile(flowFilename(flow.name, n8n ? 'n8n' : 'flow'), result.content, 'application/json');
      if (!saved.ok) toast.error(`Export failed: ${saved.error}`);
      else if (!saved.canceled) { toast.success('Flow exported.'); onClose(); }
    } finally { setSaving(false); }
  }
  const box = (label: string, help: string, checked: boolean, set: (v: boolean) => void) => (
    <label className="flex items-start gap-2 text-xs text-slate-200"><input type="checkbox" className="mt-0.5 accent-orange-500" checked={checked} onChange={e => set(e.target.checked)} /><span>{label}<span className="mt-0.5 block text-[11px] text-slate-400">{help}</span></span></label>
  );
  const told = (kind: 'todo' | 'check', title: string) => {
    const some = notes.filter(n => n.kind === kind);
    return some.length > 0 && (
      <section>
        <h3 className="mb-1 font-medium text-slate-200">{title}</h3>
        <ul className="list-disc space-y-1 pl-4">{some.map(n => <li key={`${n.block} ${n.text}`} className="break-words">{n.block && <span className="text-slate-100">{n.block}: </span>}{n.text}</li>)}</ul>
      </section>
    );
  };
  return (
    <FlowFileDialog title="Export the flow" name={flow.name} onClose={onClose} footer={<>
      <button type="button" className={buttonClass} onClick={onClose}>Close</button>
      <button type="button" className={primaryClass} disabled={!result || saving} onClick={() => void save()}>Save…</button>
    </>}>
      <label className="flex items-center gap-2 text-xs text-slate-200">Format
        <select aria-label="Format" className="flex-1 rounded border border-slate-600 bg-slate-800 px-2 py-1.5 text-xs text-slate-100" value={format} onChange={e => setFormat(e.target.value as 'apilix' | 'n8n')}>
          <option value="apilix">Apilix: a file that Flows → Import reads</option>
          <option value="n8n">n8n: a workflow to import in n8n</option>
        </select>
      </label>
      {!n8n && box('Include the requests', 'With the authentication, scripts and variables they inherit. Without them, the flow only works where the same collections are.', includeRequests, setIncludeRequests)}
      {box('Include credentials', 'The passwords and keys written in the flow and in its requests. Secret variables are always emptied.', includeCredentials, setIncludeCredentials)}
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {result && (
        <div className="space-y-1 rounded border border-slate-700 bg-slate-800 p-3 text-xs text-slate-300">
          {!n8n && <p>{[includeRequests && count(result.requests, 'request'), result.masked > 0 && `${count(result.masked, 'value')} masked`].filter(Boolean).join(', ') || 'Nothing is masked'}. The values of the environment and the saved examples are not in the file.</p>}
          {n8n && <p>{result.masked > 0 ? `${count(result.masked, 'value')} masked. ` : ''}n8n works in another way: this is what remains to be done there. The list is also in a note of the workflow.</p>}
          {result.warnings.map(w => <p key={w} className="text-amber-300">{w}.</p>)}
          {n8n && <div className="space-y-2 pt-1" data-testid="n8n-notes">{told('todo', 'To do in n8n')}{told('check', 'Not quite the same')}{notes.length === 0 && 'Everything is converted.'}</div>}
        </div>
      )}
      <p className={`text-[11px] ${includeCredentials ? 'text-amber-300' : 'text-slate-400'}`} role={includeCredentials ? 'alert' : undefined}>{includeCredentials ? 'Anyone with this file can read these credentials.' : 'A password written in a script or in the middle of a text cannot always be recognised: read the file before you publish it.'}</p>
    </FlowFileDialog>
  );
}
