import { useMemo, useState } from 'react';
import { useApp } from '../../store';
import type { ApilixFlow } from '../../types';
import { exportFlow, flowFilename } from '../../utils/flowFile';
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
  const [saving, setSaving] = useState(false);
  const { result, error } = useMemo(() => {
    try { return { result: exportFlow(flow, state, { includeRequests, includeCredentials }), error: '' }; } catch (e) { return { result: null, error: e instanceof Error ? e.message : String(e) }; }
  }, [flow, state, includeRequests, includeCredentials]);

  async function save() {
    if (!result) return;
    setSaving(true);
    try {
      const saved = await saveResponseToFile(flowFilename(flow.name), result.content, 'application/json');
      if (!saved.ok) toast.error(`Export failed: ${saved.error}`);
      else if (!saved.canceled) { toast.success('Flow exported.'); onClose(); }
    } finally { setSaving(false); }
  }
  const box = (label: string, help: string, checked: boolean, set: (v: boolean) => void) => (
    <label className="flex items-start gap-2 text-xs text-slate-200"><input type="checkbox" className="mt-0.5 accent-orange-500" checked={checked} onChange={e => set(e.target.checked)} /><span>{label}<span className="mt-0.5 block text-[11px] text-slate-400">{help}</span></span></label>
  );
  return (
    <FlowFileDialog title="Export the flow" name={flow.name} onClose={onClose} footer={<>
      <button type="button" className={buttonClass} onClick={onClose}>Close</button>
      <button type="button" className={primaryClass} disabled={!result || saving} onClick={() => void save()}>Save…</button>
    </>}>
      {box('Include the requests', 'With the authentication, scripts and variables they inherit. Without them, the flow only works where the same collections are.', includeRequests, setIncludeRequests)}
      {box('Include credentials', 'The passwords and keys written in the flow and in its requests. Secret variables are never in the file.', includeCredentials, setIncludeCredentials)}
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {result && (
        <div className="space-y-1 rounded border border-slate-700 bg-slate-800 p-3 text-xs text-slate-300">
          <p>{[includeRequests && count(result.requests, 'request'), result.masked > 0 && `${count(result.masked, 'value')} masked`].filter(Boolean).join(', ') || 'Nothing is masked'}. The values of the environment and the saved examples are not in the file.</p>
          {result.warnings.map(w => <p key={w} className="text-amber-300">{w}.</p>)}
        </div>
      )}
      <p className={`text-[11px] ${includeCredentials ? 'text-amber-300' : 'text-slate-400'}`} role={includeCredentials ? 'alert' : undefined}>{includeCredentials ? 'Anyone with this file can read these credentials.' : 'A password written in a script or in the middle of a text cannot always be recognised: read the file before you publish it.'}</p>
    </FlowFileDialog>
  );
}
