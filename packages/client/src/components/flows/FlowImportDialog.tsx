import { useMemo, useRef, useState } from 'react';
import type { FlowPackage } from '@apilix/core/flow-package';
import { useApp } from '../../store';
import { applyFlowImport, importProblem, MAX_FILE_BYTES, planFlowImport, readFlowFile } from '../../utils/flowFile';
import { countWaiting } from '../../utils/scriptQuarantine';
import { useToast } from '../Toast';
import FlowFileDialog from './FlowFileDialog';
import { buttonClass, primaryClass } from './flowUi';

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const quoted = (names: string[]) => names.map(n => `"${n}"`).join(', ');

/** Adds a flow from a file: what it brings is shown before anything is added. */
export default function FlowImportDialog({ onDone, onClose }: { onDone: (flowId: string) => void; onClose: () => void }) {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const picker = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  const [file, setFile] = useState<{ name: string; content: FlowPackage } | null>(null);
  const [reuse, setReuse] = useState(true);
  const [problem, setProblem] = useState('');
  const plans = useMemo(() => {
    if (!file) return null;
    try {
      const own = planFlowImport(file.content, state, true);
      return { plan: reuse || own.reused.length === 0 ? own : planFlowImport(file.content, state, false), reused: own.reused, error: '' };
    } catch (e) { return { plan: null, reused: [], error: e instanceof Error ? e.message : String(e) }; }
  }, [file, state, reuse]);
  const plan = plans?.plan ?? null;
  const blocked = problem || plans?.error || (plan ? importProblem(plan, state) : '');

  async function choose(chosen: File | undefined) {
    if (!chosen) return;
    const mine = ++latest.current;
    setProblem('');
    setFile(null);
    setReuse(true);
    try {
      if (chosen.size > MAX_FILE_BYTES) throw new Error(`This file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
      const content = readFlowFile(await chosen.text());
      if (mine === latest.current) setFile({ name: chosen.name, content });
    } catch (e) {
      if (mine === latest.current) setProblem(e instanceof Error ? e.message : String(e));
    }
  }
  function add() {
    if (!plan || blocked) return;
    applyFlowImport(plan, dispatch);
    toast.success(`Flow "${plan.flows[0].name}" imported.`);
    onDone(plan.flows[0].id);
  }
  return (
    <FlowFileDialog title="Import a flow" onClose={onClose} footer={<>
      <button type="button" className={buttonClass} onClick={onClose}>Cancel</button>
      <button type="button" className={primaryClass} disabled={!plan || !!blocked} onClick={add}>Import</button>
    </>}>
      <div className="flex items-center gap-2">
        <input ref={picker} type="file" accept=".json,application/json" className="hidden" data-testid="flow-file" onChange={e => { void choose(e.target.files?.[0]); e.target.value = ''; }} />
        {file && <span className="min-w-0 truncate text-xs text-slate-200" title={file.name}>{file.name}</span>}
        <button type="button" className={`${buttonClass} shrink-0`} onClick={() => picker.current?.click()}>{file ? 'Change' : 'Choose a file'}</button>
      </div>
      {!file && !blocked && <p className="text-[11px] text-slate-400">A flow exported from Apilix (.flow.json). It is added next to yours: nothing is replaced.</p>}
      {blocked && <p role="alert" className="break-words text-xs text-red-300">{blocked}</p>}
      {plan && (
        <div className="space-y-2 text-xs text-slate-300">
          <ul aria-label="Flows" className="space-y-1">
            {plan.flows.map((f, i) => <li key={f.id} className="break-words"><strong className="text-slate-100">{f.name}</strong> <span className="text-slate-400">{count(f.nodes.length, 'block')}{i > 0 ? ', run by the first one' : ''}</span></li>)}
          </ul>
          {plan.reused.length > 0 && <p>Uses the requests of your collection{plan.reused.length === 1 ? '' : 's'} {quoted(plan.reused)}.</p>}
          {plan.collections.length > 0 && <p>Adds the collection{plan.collections.length === 1 ? '' : 's'} {quoted(plan.collections.map(c => c.info.name))}.</p>}
          {file!.content.collections.length > 0 && plans!.reused.length > 0 && <label className="flex items-center gap-2"><input type="checkbox" className="accent-orange-500" checked={!reuse} onChange={e => setReuse(!e.target.checked)} />Add the requests of the file instead of using mine</label>}
          {(plan.notes.length > 0 || plan.waiting.length > 0 || (file!.content.masked > 0)) && (
            <ul aria-label="To do" className="list-disc space-y-1 rounded border border-slate-700 bg-slate-800 py-2 pl-7 pr-3 text-amber-300">
              {plan.waiting.length > 0 && <li>{countWaiting(plan.waiting)} disabled until you review {plan.waiting.length === 1 ? 'it' : 'them'}.</li>}
              {file!.content.masked > 0 && <li>{count(file!.content.masked, 'value')} masked by the export: replace each <code>&lt;redacted&gt;</code> before you run the flow.</li>}
              {plan.notes.map(n => <li key={n} className="break-words">{n}</li>)}
            </ul>
          )}
        </div>
      )}
    </FlowFileDialog>
  );
}
