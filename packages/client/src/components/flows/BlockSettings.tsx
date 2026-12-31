import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CASE_OPS, MAX_AI_MS, MAX_ANSWER_TOKENS, MAX_BRANCHES, MAX_CASE_NAME, MAX_CASES, MAX_FIELDS, MAX_INPUTS, MAX_LOOP, MAX_NAME, MAX_NOTE, MAX_RETRIES, MAX_RULES, MAX_TOGETHER, MAX_VALUE, MAX_VALUE_NOTE, MAX_UNTIL_MS, MAX_WAIT_MS, MIN_AI_MS, MIN_INTERVAL, nodeLabel } from '@apilix/core/flow-model';
import type { ApilixFlow, AppCollection, AppEnvironment, FlowNode } from '../../types';
import { OPS, type AssertionType } from '../../utils/itemAssertions';
import { CLASSES, FORMATS, JSON_TYPES, NEW_ROW, OP_LABELS, TYPE_LABELS, VALUELESS } from '../../utils/assertionLabels';
import type { VariableSuggestion } from '../../utils/variableAutocomplete';
import { drawable } from '../../utils/flowEdit';
import { outputDescriptions } from '../../utils/flowDocs';
import { flowOutputs } from '../../utils/flowOutputs';
import { flowInputs } from '../../utils/schedules';
import { flattenRequestNames } from '../../utils/treeHelpers';
import { jsonPaths } from '../../utils/jsonPaths';
import { OPEN_AI_SETTINGS_EVENT, OPEN_LOCAL_AGENT_EVENT } from '../NeedsAgent';
import VarInput from '../VarInput';
import { BLOCKS, BlockIcon, buttonClass, fieldClass, ICON, Svg } from './flowUi';
import ScriptTab from '../ScriptTab';
import RequestPicker from './RequestPicker';

type Data = Record<string, unknown>;
export interface BlockSettingsProps {
  node: FlowNode;
  /** The request blocks of the flow, whose response can be read. */
  requestBlocks: FlowNode[];
  collections: AppCollection[];
  environments: AppEnvironment[];
  /** The other flows of the workspace, those a Flow block can run. */
  flows: ApilixFlow[];
  suggestions: VariableSuggestion[];
  problems: string[];
  readOnly?: boolean;
  /** Body of the last response of a request block (empty id: the last one of all), to offer its fields. */
  bodyOf: (nodeId: string) => string | undefined;
  onPatch: (patch: Data, key: string) => void;
  onLabel: (label: string) => void;
  onNote: (note: string) => void;
  onOpenRequest: (collectionId: string, requestId: string) => void;
  onOpenFlow: (id: string) => void;
  /** Of an AI block: why the AI cannot be called now, its answer in the last run, and what would be sent. */
  ai: { state: 'ready' | 'off' | 'web'; answer?: string; answerHidden?: boolean; onPreview: () => void };
  /** true: the runs pause before this block; false: the breakpoint is kept but disabled. */
  breakpoint?: boolean;
  onBreakpoint: (on: boolean | null) => void;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const list = (v: unknown): Data[] => (Array.isArray(v) ? v.map(x => (x && typeof x === 'object' && !Array.isArray(x) ? x as Data : {})) : []);

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label className="block space-y-1">
        <span className="block text-[11px] font-medium text-slate-400">{label}</span>
        {children}
      </label>
      {hint && <p className="text-[11px] text-slate-500">{hint}</p>}
    </div>
  );
}

/** A whole number. What is typed is kept as it is until it is one, so that the field can be emptied. */
function NumberField({ label, value, min, max, hint, onChange }: { label: string; value: unknown; min: number; max: number; hint?: string; onChange: (n: number) => void }) {
  const [text, setText] = useState(str(value));
  useEffect(() => { setText(t => (Number(t) === Number(value) && t !== '' ? t : str(value))); }, [value]);
  const fine = (t: string) => t.trim() !== '' && Number.isInteger(Number(t)) && Number(t) >= min && Number(t) <= max;
  return (
    <Field label={label} hint={fine(text) ? hint : <span className="text-amber-400">A whole number from {min} to {max}</span>}>
      <input inputMode="numeric" className={fieldClass} value={text} onChange={e => { setText(e.target.value); if (fine(e.target.value)) onChange(Number(e.target.value)); }} onBlur={() => { if (!fine(text)) setText(str(value)); }} />
    </Field>
  );
}

export default function BlockSettings(props: BlockSettingsProps) {
  const { node, problems, readOnly, onPatch, onLabel, onNote, breakpoint, onBreakpoint } = props;
  const kind = BLOCKS[node.type];
  return (
    <fieldset disabled={readOnly} className="min-w-0 space-y-3 p-3" aria-label="Block settings">
      <div className="flex items-center gap-2">
        <span className={kind?.text}><BlockIcon type={node.type} className="w-4 h-4" /></span>
        <h3 className="text-xs font-semibold text-slate-200">{kind?.label ?? 'Unknown block'}</h3>
      </div>
      <p className="text-[11px] text-slate-500">{kind?.help ?? 'This block was made with a newer version of Apilix.'}</p>
      <div className="flex min-h-6 items-center gap-2 text-[11px] text-slate-300">
        <label className="flex min-w-0 flex-1 items-center gap-2" title="Only on this device: not exported nor synced. Schedules and the command line do not pause."><input type="checkbox" className="accent-red-500" checked={breakpoint !== undefined} onChange={e => onBreakpoint(e.target.checked ? true : null)} />Pause before this block</label>
        {breakpoint !== undefined && <button type="button" className="shrink-0 text-slate-400 underline hover:text-slate-200" onClick={() => onBreakpoint(!breakpoint)}>{breakpoint ? 'Disable' : 'Enable'}</button>}
      </div>
      {problems.length > 0 && <ul className="space-y-1 rounded border border-amber-800 bg-amber-900/20 px-2 py-1.5 text-[11px] text-amber-300">{problems.map(p => <li key={p}>{p}</li>)}</ul>}
      {kind && node.type !== 'start' && (
        <Field label="Name"><input className={fieldClass} maxLength={MAX_NAME} value={str(node.label)} placeholder={nodeLabel({ ...node, label: undefined })} onChange={e => onLabel(e.target.value)} /></Field>
      )}
      {node.type === 'start' && <StartFields {...props} />}
      {node.type === 'request' && <RequestFields {...props} />}
      {node.type === 'wait' && (
        <>
          <RequestField {...props} />
          <ConditionFields {...props} />
          <NumberField label="Send again every (milliseconds)" value={node.data.interval ?? 2000} min={MIN_INTERVAL} max={MAX_WAIT_MS} onChange={interval => onPatch({ interval }, 'interval')} />
          <NumberField label="For at most (seconds)" value={Math.round(Number(node.data.timeout ?? 60000) / 1000)} min={1} max={MAX_UNTIL_MS / 1000} hint="Then “timeout”. The time of a pause does not count." onChange={s => onPatch({ timeout: s * 1000 }, 'timeout')} />
          <p className="text-[11px] text-slate-500">An error status or a failed test does not stop it: only the rules count. “failure” is for a request that cannot be sent, or that still got no answer at the end. Without a link, “timeout” and “failure” stop the flow.</p>
        </>
      )}
      {node.type === 'condition' && <ConditionFields {...props} />}
      {node.type === 'switch' && <SwitchFields {...props} />}
      {node.type === 'loop' && <LoopFields {...props} />}
      {node.type === 'parallel' && (
        <>
          <NumberField label="Branches" value={node.data.branches ?? 2} min={2} max={MAX_BRANCHES} hint="A branch ends at the end of its path. The links of a branch that is removed go with it." onChange={branches => onPatch({ branches }, 'branches')} />
          <Field label="When a branch fails"><select className={fieldClass} value={node.data.onFailure === 'wait' ? 'wait' : 'stop'} onChange={e => onPatch({ onFailure: e.target.value }, 'onFailure')}><option value="stop">stop the others</option><option value="wait">let the others finish</option></select></Field>
          <p className="text-[11px] text-slate-500">Each branch starts with the same variables and does not see what the others change. When all are done, their changes are kept; if several change the same variable, the last branch in order wins and the step says so.</p>
        </>
      )}
      {node.type === 'flow' && <FlowFields {...props} />}
      {node.type === 'script' && <ScriptFields {...props} />}
      {node.type === 'ai' && <AiFields {...props} />}
      {node.type === 'variable' && <VariableFields {...props} />}
      {node.type === 'delay' && <NumberField label="Wait (milliseconds)" value={node.data.ms ?? 1000} min={0} max={MAX_WAIT_MS} onChange={ms => onPatch({ ms }, 'ms')} />}
      {node.type === 'end' && (
        <>
          <Field label="The flow ends as"><select className={fieldClass} value={node.data.status === 'failure' ? 'failure' : 'success'} onChange={e => onPatch({ status: e.target.value }, 'status')}><option value="success">a success</option><option value="failure">a failure</option></select></Field>
          <Field label="Message"><VarInput className={fieldClass} value={str(node.data.message)} variableSuggestions={props.suggestions} maxLength={500} placeholder="Optional, may hold {{variables}}" onChange={message => onPatch({ message }, 'message')} /></Field>
          <ValueRows title="Outputs" help="What a flow that runs this one gets back: the only values it sees." what="output" valueLabel="Value given back" rows={list(node.data.values)} suggestions={props.suggestions} onChange={(values, key) => onPatch({ values }, key)} />
        </>
      )}
      {node.type === 'cleanup' && (
        <>
          <p className="text-[11px] text-slate-500">Link to it what must always run: after a success, a failure, an End block, a limit or a Stop. A block that fails here does not keep the next ones from running, but a flow that had succeeded then fails.</p>
          <p className="text-[11px] text-slate-500">It knows the variables of the flow at its end, and <code>{'{{flowStatus}}'}</code>: passed, failed or stopped. It has 2 minutes and 100 steps of its own. A second Stop cuts it.</p>
        </>
      )}
      <Field label="Note"><textarea className={`${fieldClass} resize-y`} rows={str(node.note) ? 4 : 2} maxLength={MAX_NOTE} value={str(node.note)} placeholder="What to know about this block" onChange={e => onNote(e.target.value)} /></Field>
    </fieldset>
  );
}

/** Names and their values. The value has its own line: the panel is too narrow for both. */
function ValueRows({ title, help, what, valueLabel, rows, suggestions, onChange }: { title: string; help: ReactNode; what: string; valueLabel: string; rows: Data[]; suggestions: VariableSuggestion[]; onChange: (rows: Data[], key: string) => void }) {
  const set = (i: number, patch: Data, key: string) => onChange(rows.map((x, n) => (n === i ? { ...x, ...patch } : x)), `${what} ${i} ${key}`);
  const label = what[0].toUpperCase() + what.slice(1);
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] font-medium text-slate-400">{title}</p>
      <p className="text-[11px] text-slate-500">{help}</p>
      {rows.map((row, i) => (
        <div key={i} className="space-y-1.5 rounded border border-slate-700 bg-slate-900/40 p-2" role="group" aria-label={`${label} ${i + 1}`}>
          <div className="flex items-end gap-1.5">
            <div className="min-w-0 flex-1"><Field label="Name"><input aria-label={`${label} name`} className={`${fieldClass} font-mono`} value={str(row.name)} onChange={e => set(i, { name: e.target.value }, 'name')} /></Field></div>
            <button type="button" aria-label={`Remove ${what}`} title={`Remove ${what}`} className="shrink-0 p-1.5 text-slate-400 hover:text-red-400" onClick={() => onChange(rows.filter((_, n) => n !== i), '')}><Svg d={ICON.close} className="w-3.5 h-3.5" /></button>
          </div>
          <Field label={valueLabel}><VarInput aria-label={`${label} value`} className={fieldClass} placeholder="Text or {{variable}}" value={str(row.value)} variableSuggestions={suggestions} onChange={value => set(i, { value }, 'value')} /></Field>
          <Field label="Description"><input aria-label={`${label} description`} className={fieldClass} maxLength={MAX_VALUE_NOTE} placeholder="Optional" value={str(row.description)} onChange={e => { const { description: _old, ...rest } = row; onChange(rows.map((x, n) => (n === i ? (e.target.value ? { ...rest, description: e.target.value } : rest) : x)), `${what} ${i} description`); }} /></Field>
        </div>
      ))}
      <button type="button" className={buttonClass} disabled={rows.length >= MAX_INPUTS} onClick={() => onChange([...rows, { name: '', value: '' }], '')}>Add an {what}</button>
    </div>
  );
}

function FlowFields({ node, flows, suggestions, onPatch, onOpenFlow }: BlockSettingsProps) {
  const flowId = str(node.data.flowId);
  const chosen = flows.find(f => f.id === flowId);
  const given = list(node.data.inputs);
  const inputs = flowInputs(chosen);
  const lost = given.filter(g => str(g.name) && !inputs.some(i => i.name === g.name));
  const outputs = flowOutputs(chosen);
  const described = outputDescriptions(chosen);
  const set = (name: string, value: string) => onPatch({ inputs: value === '' ? given.filter(g => g.name !== name) : given.some(g => g.name === name) ? given.map(g => (g.name === name ? { ...g, value } : g)) : [...given, { name, value }] }, `input ${name}`);
  return (
    <>
      <Field label="Flow to run">
        <select className={fieldClass} value={flowId} onChange={e => { const f = flows.find(x => x.id === e.target.value); onPatch({ flowId: e.target.value, name: f?.name ?? '', inputs: given.filter(g => flowInputs(f).some(i => i.name === g.name)) }, ''); }}>
          <option value="">Choose…</option>
          {flowId && !chosen && <option value={flowId}>(no longer exists)</option>}
          {flows.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
      </Field>
      {flows.length === 0 && <p className="text-[11px] text-slate-500">There is no other flow in this workspace yet.</p>}
      {chosen && <button type="button" className={buttonClass} onClick={() => onOpenFlow(chosen.id)}>Open this flow</button>}
      {(inputs.length > 0 || lost.length > 0) && (
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-slate-400">Inputs</p>
          {inputs.map(i => <Field key={i.name} label={i.name} hint={i.description}><VarInput aria-label={`Input ${i.name}`} className={fieldClass} value={str(given.find(g => g.name === i.name)?.value)} variableSuggestions={suggestions} placeholder={i.value || 'as in its Start block'} onChange={value => set(i.name, value)} /></Field>)}
          {lost.map(g => <p key={str(g.name)} className="flex items-center gap-2 text-[11px] text-amber-300"><span className="min-w-0 flex-1 truncate">{str(g.name)}: no longer an input</span><button type="button" className={buttonClass} onClick={() => onPatch({ inputs: given.filter(x => x !== g) }, '')}>Remove</button></p>)}
        </div>
      )}
      {chosen && <p className="text-[11px] text-slate-500">{outputs.length > 0 ? <>Gives back {outputs.map((o, i) => <span key={o}>{i > 0 && ', '}<code>{`{{${o}}}`}</code>{described.has(o) && ` (${described.get(o)})`}</span>)}.</> : 'Gives nothing back: add outputs to its End block.'} It sees its inputs, not the variables of this flow.</p>}
      {chosen && str(drawable(chosen.nodes).find(n => n.type === 'start')?.data.environmentId) && <p className="text-[11px] text-slate-500">The environment of its Start block is not used here: it runs with the one of this flow.</p>}
    </>
  );
}

const EXAMPLE = `// variables of the flow
const total = Number(apx.flow.get('total') || 0) + 1;
apx.flow.set('total', total);

// response of a request block
const user = apx.flow.response('Get user')?.json();`;

function ScriptFields({ node, collections, requestBlocks, readOnly, onPatch }: BlockSettingsProps) {
  const collectionId = str(node.data.collectionId);
  const collection = collections.find(c => c._id === collectionId);
  const waits = !!str(node.data.apilixPendingScript).trim() || !!str(node.data.apilixPendingImport).trim();
  return (
    <>
      <Field label="Collection" hint={collection ? 'It uses the variables, the allowed domains and the protected secrets of this collection, and can run its requests.' : 'Without a collection: no network, no database, no secret variable.'}>
        <select className={fieldClass} value={collectionId} onChange={e => onPatch({ collectionId: e.target.value }, '')}>
          <option value="">None</option>
          {collectionId && !collection && <option value={collectionId}>(no longer exists)</option>}
          {collections.map(c => <option key={c._id} value={c._id}>{c.info.name}</option>)}
        </select>
      </Field>
      {waits || readOnly
        ? <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-700 bg-slate-950 p-2 text-[11px] text-slate-300">{str(node.data.script) || str(node.data.apilixPendingScript) || str(node.data.apilixPendingImport)}</pre>
        : <ScriptTab target="test" label="JavaScript" rows={18} value={str(node.data.script)} placeholder={EXAMPLE} onChange={script => onPatch({ script }, 'script')}
            requestNames={collection ? flattenRequestNames(collection.item) : []} flowBlocks={requestBlocks.map(nodeLabel)} />}
      <p className="text-[11px] text-slate-500"><code>apx.flow.get / set</code> read and write the variables of the flow, <code>apx.flow.response('block')</code> gives the response of a request block, and the rest of <code>apx</code> works as in a test script. An error or a failed <code>apx.test</code> follows “failure”.</p>
    </>
  );
}

function StartFields({ node, environments, suggestions, onPatch }: BlockSettingsProps) {
  const inputs = list(node.data.inputs);
  const environmentId = str(node.data.environmentId);
  return (
    <>
      <Field label="Environment">
        <select className={fieldClass} value={environmentId} onChange={e => onPatch({ environmentId: e.target.value }, 'env')}>
          <option value="">The active environment</option>
          {environmentId && !environments.some(e => e._id === environmentId) && <option value={environmentId}>(no longer exists)</option>}
          {environments.map(e => <option key={e._id} value={e._id}>{e.name}</option>)}
        </select>
      </Field>
      <ValueRows title="Inputs" help={<>Values every block can use as {'{{name}}'}. In a terminal: <code>--var name=value</code>.</>} what="input" valueLabel="Default value" rows={inputs} suggestions={suggestions} onChange={(rows, key) => onPatch({ inputs: rows }, key)} />
    </>
  );
}

function RequestField({ node, collections, onPatch, onOpenRequest }: BlockSettingsProps) {
  const [choosing, setChoosing] = useState(false);
  const d = node.data;
  const collection = collections.find(c => c._id === d.collectionId);
  return (
      <div className="space-y-1.5">
        <p className="text-[11px] font-medium text-slate-400">Request</p>
        <p className="break-words text-xs text-slate-200">{str(d.name) || 'None yet'}{collection && <span className="text-slate-500"> in {collection.info.name}</span>}</p>
        <div className="flex gap-1.5">
          <button type="button" className={buttonClass} aria-expanded={choosing} onClick={() => setChoosing(c => !c)}>{d.requestId ? 'Change…' : 'Choose…'}</button>
          {collection && <button type="button" className={buttonClass} onClick={() => onOpenRequest(str(d.collectionId), str(d.requestId))}>Open</button>}
        </div>
        {choosing && <RequestPicker collections={collections} onPick={r => { onPatch({ collectionId: r.collectionId, requestId: r.requestId, name: r.name }, ''); setChoosing(false); }} />}
      </div>
  );
}

function RequestFields(props: BlockSettingsProps) {
  const { node: { data: d }, onPatch } = props;
  return (
    <>
      <RequestField {...props} />
      <p className="text-[11px] text-slate-500">It succeeds when its tests pass; without tests, when the status is under 400. A failure with no link stops the flow.</p>
      <NumberField label="Try again on failure" value={d.retries ?? 0} min={0} max={MAX_RETRIES} hint="Number of further attempts" onChange={retries => onPatch({ retries }, 'retries')} />
      {Number(d.retries) > 0 && <NumberField label="Wait between attempts (milliseconds)" value={d.retryDelay ?? 1000} min={0} max={MAX_WAIT_MS} onChange={retryDelay => onPatch({ retryDelay }, 'retryDelay')} />}
    </>
  );
}

function SourceField({ value, requestBlocks, onChange }: { value: unknown; requestBlocks: FlowNode[]; onChange: (from: string) => void }) {
  const from = str(value);
  return (
    <Field label="Response of">
      <select className={fieldClass} value={from} onChange={e => onChange(e.target.value)}>
        <option value="">the last request sent</option>
        {from && !requestBlocks.some(n => n.id === from) && <option value={from}>(no longer there)</option>}
        {requestBlocks.map(n => <option key={n.id} value={n.id}>{nodeLabel(n)}</option>)}
      </select>
    </Field>
  );
}

/** A path in a JSON response, with the fields of the last one received. */
function PathField({ label, value, from, bodyOf, listsOnly, onChange }: { label: string; value: unknown; from: unknown; bodyOf: BlockSettingsProps['bodyOf']; listsOnly?: boolean; onChange: (path: string) => void }) {
  const body = bodyOf(str(from));
  const paths = useMemo(() => jsonPaths(body, listsOnly), [body, listsOnly]);
  const id = `flow-paths-${listsOnly ? 'lists' : 'all'}`;
  return (
    <Field label={label} hint={paths.length > 0 ? 'The fields of the last response are suggested.' : 'Run the flow once to get suggestions.'}>
      <input className={`${fieldClass} font-mono`} list={id} value={str(value)} placeholder={listsOnly ? 'data.items' : 'data.items[0].id'} onChange={e => onChange(e.target.value)} />
      <datalist id={id}>{paths.map(p => <option key={p} value={p} />)}</datalist>
    </Field>
  );
}

/** What to read, and in which response. */
function ReadFields({ node: { data: d }, requestBlocks, bodyOf, onPatch }: Pick<BlockSettingsProps, 'node' | 'requestBlocks' | 'bodyOf' | 'onPatch'>) {
  const pick = str(d.pick) || 'json';
  return (
    <>
      <SourceField value={d.from} requestBlocks={requestBlocks} onChange={from => onPatch({ from }, 'from')} />
      <Field label="Take"><select className={fieldClass} value={pick} onChange={e => onPatch({ pick: e.target.value }, 'pick')}><option value="json">a field of the body</option><option value="header">a header</option><option value="status">the status</option><option value="body">the whole body</option></select></Field>
      {pick === 'json' && <PathField label="Field" value={d.path} from={d.from} bodyOf={bodyOf} onChange={path => onPatch({ path }, 'path')} />}
      {pick === 'header' && <Field label="Header"><input className={fieldClass} value={str(d.header)} placeholder="location" onChange={e => onPatch({ header: e.target.value }, 'header')} /></Field>}
    </>
  );
}

const CASE_WORDS: Record<string, string> = { equals: 'is equal to', 'not-equals': 'is not equal to', contains: 'contains', gt: 'is greater than', gte: 'is at least', lt: 'is less than', lte: 'is at most' };

/** A case keeps its id, which is its output, wherever it goes in the list: its link goes with it. */
function SwitchFields({ node, requestBlocks, suggestions, bodyOf, onPatch }: BlockSettingsProps) {
  const d = node.data;
  const cases = list(d.cases);
  const put = (next: Data[], key = '') => onPatch({ cases: next }, key);
  const patch = (i: number, change: Data, key: string) => put(cases.map((c, n) => (n === i ? { ...c, ...change } : c)), key && `case ${i} ${key}`);
  const move = (i: number, to: number) => { const next = [...cases]; next.splice(to, 0, ...next.splice(i, 1)); put(next); };
  const free = Array.from({ length: MAX_CASES }, (_, i) => `c${i + 1}`).find(id => !cases.some(c => c.id === id));
  const small = 'shrink-0 rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-slate-100 disabled:opacity-30';
  return (
    <div className="space-y-2">
      <Field label="Compare"><select className={fieldClass} value={d.mode === 'response' ? 'response' : 'value'} onChange={e => onPatch({ mode: e.target.value }, 'mode')}><option value="value">a variable or a text</option><option value="response">a part of a response</option></select></Field>
      {d.mode === 'response' ? <ReadFields node={node} requestBlocks={requestBlocks} bodyOf={bodyOf} onPatch={onPatch} />
        : <Field label="Value"><VarInput className={fieldClass} value={str(d.value)} variableSuggestions={suggestions} placeholder="{{status}}" onChange={value => onPatch({ value }, 'value')} /></Field>}
      {cases.map((c, i) => (
        <div key={str(c.id) || i} className="space-y-1.5 rounded border border-slate-700 bg-slate-900/40 p-2" role="group" aria-label={`Case ${i + 1}`}>
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 text-[11px] font-medium text-slate-300">Case {i + 1}</span>
            <button type="button" aria-label={`Move case ${i + 1} up`} title="Move up" className={small} disabled={i === 0} onClick={() => move(i, i - 1)}><Svg d="M6 15l6-6 6 6" className="h-3.5 w-3.5" /></button>
            <button type="button" aria-label={`Move case ${i + 1} down`} title="Move down" className={small} disabled={i === cases.length - 1} onClick={() => move(i, i + 1)}><Svg d="M6 9l6 6 6-6" className="h-3.5 w-3.5" /></button>
            <button type="button" aria-label={`Remove case ${i + 1}`} title="Remove" className={`${small} hover:text-red-400`} onClick={() => put(cases.filter((_, n) => n !== i))}><Svg d={ICON.trash} className="h-3.5 w-3.5" /></button>
          </div>
          <select aria-label="Comparison" className={fieldClass} value={str(c.op)} onChange={e => patch(i, { op: e.target.value }, '')}>
            {!CASE_OPS.includes(str(c.op)) && <option value={str(c.op)}>Choose…</option>}
            {CASE_OPS.map(op => <option key={op} value={op}>{CASE_WORDS[op] ?? op}</option>)}
          </select>
          <VarInput aria-label="Value of the case" className={fieldClass} placeholder="value or {{variable}}" value={str(c.value)} variableSuggestions={suggestions} onChange={value => patch(i, { value }, 'value')} />
          <input aria-label="Name of the case" className={fieldClass} placeholder="Name on the output (optional)" maxLength={MAX_CASE_NAME} value={str(c.name)} onChange={e => patch(i, { name: e.target.value }, 'name')} />
        </div>
      ))}
      <button type="button" className={buttonClass} disabled={!free || cases.length >= MAX_CASES} onClick={() => put([...cases, { id: free, op: 'equals', value: '' }])}>Add a case</button>
      <p className="text-[11px] text-slate-500">The first case that is true wins. When none is, or when there is no value, the flow goes on by “other”; without a link there, this path ends. A link follows its case when it is moved.</p>
    </div>
  );
}

const FIELD_KINDS: Array<[string, string]> = [['text', 'a text'], ['number', 'a number'], ['boolean', 'true or false'], ['list', 'a list of texts']];

function AiFields({ node, requestBlocks, suggestions, bodyOf, onPatch, readOnly, ai }: BlockSettingsProps) {
  const d = node.data;
  const live = d.mode !== 'saved';
  const json = d.output === 'json';
  const fields = list(d.fields);
  const waits = !!str(d.apilixPendingScript).trim() || !!str(d.apilixPendingImport).trim();
  const name = str(d.name).trim() || 'answer';
  const setFields = (next: Data[], key = '') => onPatch({ fields: next }, key);
  const setField = (i: number, change: Data, key: string) => setFields(fields.map((f, n) => (n === i ? { ...f, ...change } : f)), key && `field ${i} ${key}`);
  const link = 'underline hover:text-amber-100';
  return (
    <fieldset disabled={readOnly || waits} className="min-w-0 space-y-3">
      {waits && <p className="text-[11px] text-amber-300">It came from a file or a sync: press Review above the canvas before you change it or run it.</p>}
      {!waits && live && ai.state !== 'ready' && (
        <p role="note" className="rounded border border-amber-800 bg-amber-900/20 px-2 py-1.5 text-[11px] text-amber-300">
          {ai.state === 'web'
            ? <>The web version does not call the AI by itself: use a saved answer, or <button type="button" className={link} onClick={() => window.dispatchEvent(new Event(OPEN_LOCAL_AGENT_EVENT))}>set up the local agent</button>.</>
            : <>The AI blocks of flows are not turned on: this flow will not run. <button type="button" className={link} onClick={() => window.dispatchEvent(new Event(OPEN_AI_SETTINGS_EVENT))}>Open the AI settings</button></>}
        </p>
      )}
      <Field label="Answer"><select className={fieldClass} value={live ? 'live' : 'saved'} onChange={e => onPatch({ mode: e.target.value }, '')}><option value="live">asked to the AI at each run</option><option value="saved">a saved answer, without calling the AI</option></select></Field>
      {live && (
        <>
          <Field label="Message"><VarInput rows={7} className={`${fieldClass} resize-y`} value={str(d.prompt)} variableSuggestions={suggestions} placeholder={'Sort this ticket: bug, question or idea?\n{{ticket}}'} onChange={prompt => onPatch({ prompt }, 'prompt')} /></Field>
          <label className="flex items-center gap-2 text-[11px] text-slate-300"><input type="checkbox" className="accent-orange-500" checked={d.attach === true} onChange={e => onPatch({ attach: e.target.checked }, '')} />Add a response to the message</label>
          {d.attach === true && <div className="space-y-3 border-l border-slate-700 pl-3"><ReadFields node={node} requestBlocks={requestBlocks} bodyOf={bodyOf} onPatch={onPatch} /></div>}
          <Field label="Instructions"><VarInput rows={3} className={`${fieldClass} resize-y`} value={str(d.system)} variableSuggestions={suggestions} placeholder="Optional: its role, the rules to follow, the language…" onChange={system => onPatch({ system }, 'system')} /></Field>
          <div><button type="button" className={buttonClass} disabled={ai.state === 'web' || !str(d.prompt).trim()} title={ai.state === 'web' ? 'Needs the local agent' : 'The text as it would leave, secrets masked. Nothing is sent.'} onClick={ai.onPreview}>See what is sent…</button></div>
        </>
      )}
      <Field label="Form of the answer"><select className={fieldClass} value={json ? 'json' : 'text'} onChange={e => onPatch({ output: e.target.value, ...(e.target.value === 'json' && fields.length === 0 ? { fields: [{ name: '', type: 'text' }] } : {}) }, '')}><option value="text">a text</option><option value="json">fields (JSON)</option></select></Field>
      {json && (
        <div className="space-y-1.5">
          {fields.map((f, i) => (
            <div key={i} className="space-y-1.5 rounded border border-slate-700 bg-slate-900/40 p-2" role="group" aria-label={`Field ${i + 1}`}>
              <div className="flex items-end gap-1.5">
                <div className="min-w-0 flex-1"><Field label="Name"><input aria-label="Field name" className={`${fieldClass} font-mono`} value={str(f.name)} placeholder="category" onChange={e => setField(i, { name: e.target.value }, 'name')} /></Field></div>
                <div className="w-32 shrink-0"><Field label="Kind"><select aria-label="Field kind" className={fieldClass} value={str(f.type) || 'text'} onChange={e => setField(i, { type: e.target.value }, '')}>{!FIELD_KINDS.some(([k]) => k === (str(f.type) || 'text')) && <option value={str(f.type)}>Choose…</option>}{FIELD_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field></div>
                <button type="button" aria-label="Remove field" title="Remove field" className="shrink-0 p-1.5 text-slate-400 hover:text-red-400" onClick={() => setFields(fields.filter((_, n) => n !== i))}><Svg d={ICON.close} className="h-3.5 w-3.5" /></button>
              </div>
              <Field label="What to put in it"><input aria-label="Field description" className={fieldClass} maxLength={MAX_VALUE_NOTE} value={str(f.description)} placeholder="Optional: bug, question or idea" onChange={e => setField(i, { description: e.target.value || undefined }, 'description')} /></Field>
            </div>
          ))}
          <button type="button" className={buttonClass} disabled={fields.length >= MAX_FIELDS} onClick={() => setFields([...fields, { name: '', type: 'text' }])}>Add a field</button>
        </div>
      )}
      {!live && <Field label="Saved answer" hint={json ? 'A JSON object with the fields above' : undefined}><textarea className={`${fieldClass} resize-y font-mono`} rows={7} value={str(d.saved)} placeholder={json ? '{ "category": "bug" }' : 'What the AI would say'} onChange={e => onPatch({ saved: e.target.value }, 'saved')} /></Field>}
      {ai.answer !== undefined && ai.answer.length > MAX_VALUE && <p className="text-[11px] text-slate-500">The answer of the last run is too long to be saved in the block ({MAX_VALUE.toLocaleString()} characters at most).</p>}
      {ai.answer !== undefined && ai.answer.length <= MAX_VALUE && (live || ai.answer !== d.saved) && <div className="space-y-1"><button type="button" className={buttonClass} title={ai.answer.slice(0, 500)} onClick={() => onPatch({ mode: 'saved', saved: ai.answer }, '')}>Use the answer of the last run</button>{live && <p className="text-[11px] text-slate-500">It is saved in the block, which then no longer calls the AI: handy while you build the rest.</p>}</div>}
      {ai.answerHidden && <p className="text-[11px] text-slate-500">The answer of the last run holds a secret: it cannot be saved in the block.</p>}
      <Field label="Keep the answer in" hint={<>Used in the next blocks as <code>{`{{${name}}}`}</code>{json && fields.filter(f => str(f.name).trim()).slice(0, 5).map(f => <span key={str(f.name)}>, <code>{`{{${name}.${str(f.name).trim()}}}`}</code></span>)}</>}><input className={`${fieldClass} font-mono`} value={str(d.name)} placeholder="answer" onChange={e => onPatch({ name: e.target.value }, 'name')} /></Field>
      {live && (
        <>
          <NumberField label="Length of the answer, at most (tokens)" value={d.maxTokens ?? 1024} min={16} max={MAX_ANSWER_TOKENS} hint="About 4 characters each" onChange={maxTokens => onPatch({ maxTokens }, 'maxTokens')} />
          <NumberField label="Wait for it at most (seconds)" value={Math.round(Number(d.timeout ?? 60000) / 1000)} min={MIN_AI_MS / 1000} max={MAX_AI_MS / 1000} hint="Then “failure”" onChange={s => onPatch({ timeout: s * 1000 }, 'timeout')} />
          <p className="text-[11px] text-slate-500">It uses the provider and the model of the AI settings, 20 calls per run at most. Secrets are masked before they leave, but a password with an ordinary look in the middle of a text can be missed: mark its variable as secret.</p>
        </>
      )}
    </fieldset>
  );
}

function VariableFields({ node, requestBlocks, suggestions, bodyOf, onPatch }: BlockSettingsProps) {
  const d = node.data;
  return (
    <>
      <Field label="Variable name" hint="Used in the next blocks as {{name}}"><input className={`${fieldClass} font-mono`} value={str(d.name)} placeholder="token" onChange={e => onPatch({ name: e.target.value }, 'name')} /></Field>
      <Field label="Value"><select className={fieldClass} value={d.mode === 'response' ? 'response' : 'value'} onChange={e => onPatch({ mode: e.target.value }, 'mode')}><option value="response">Read in a response</option><option value="value">A text</option></select></Field>
      {d.mode === 'response' ? <ReadFields node={node} requestBlocks={requestBlocks} bodyOf={bodyOf} onPatch={onPatch} />
        : <Field label="Text"><VarInput className={fieldClass} value={str(d.value)} variableSuggestions={suggestions} placeholder="May hold {{variables}}" onChange={value => onPatch({ value }, 'value')} /></Field>}
    </>
  );
}

function LoopFields({ node, requestBlocks, suggestions, bodyOf, onPatch }: BlockSettingsProps) {
  const d = node.data;
  const mode = str(d.mode) || 'list';
  return (
    <>
      <Field label="Repeat for"><select className={fieldClass} value={mode} onChange={e => onPatch({ mode: e.target.value }, 'mode')}><option value="list">each item of a list in a response</option><option value="variable">each item of a list in a variable</option><option value="count">a number of times</option></select></Field>
      {mode === 'list' && <><SourceField value={d.from} requestBlocks={requestBlocks} onChange={from => onPatch({ from }, 'from')} /><PathField label="List" listsOnly value={d.path} from={d.from} bodyOf={bodyOf} onChange={path => onPatch({ path }, 'path')} /></>}
      {mode === 'variable' && <Field label="Variable" hint="Its value is a JSON list"><input className={`${fieldClass} font-mono`} value={str(d.variable)} placeholder="ids" onChange={e => onPatch({ variable: e.target.value }, 'variable')} /></Field>}
      {mode === 'count' && <Field label="Times"><VarInput className={fieldClass} value={str(d.count)} variableSuggestions={suggestions} placeholder="3 or {{count}}" onChange={count => onPatch({ count }, 'count')} /></Field>}
      <NumberField label="At most" value={d.max ?? 100} min={1} max={MAX_LOOP} hint="Turns, whatever the length of the list" onChange={max => onPatch({ max }, 'max')} />
      <NumberField label="Turns at the same time" value={d.together ?? 1} min={1} max={MAX_TOGETHER} hint={Number(d.together) > 1 ? 'Each turn starts with the same variables and does not see what the others change' : '1: one after the other'} onChange={together => onPatch({ together }, 'together')} />
      <div className="grid grid-cols-2 gap-2">
        <Field label="Item"><input className={`${fieldClass} font-mono`} value={str(d.itemVar)} placeholder="item" onChange={e => onPatch({ itemVar: e.target.value }, 'itemVar')} /></Field>
        <Field label="Position"><input className={`${fieldClass} font-mono`} value={str(d.indexVar)} placeholder="index" onChange={e => onPatch({ indexVar: e.target.value }, 'indexVar')} /></Field>
      </div>
      <p className="text-[11px] text-slate-500">In the loop: <code>{`{{${str(d.itemVar) || 'item'}}}`}</code>, <code>{`{{${str(d.itemVar) || 'item'}.field}}`}</code>, <code>{`{{${str(d.indexVar) || 'index'}}}`}</code> (from 0). The last block of the loop goes back to it by itself.</p>
    </>
  );
}

function ConditionFields({ node, requestBlocks, suggestions, onPatch }: BlockSettingsProps) {
  const rules = list(node.data.rules);
  const put = (next: Data[], key = '') => onPatch({ rules: next }, key);
  const patch = (i: number, change: Data, key: string) => put(rules.map((r, n) => (n === i ? { ...r, ...change } : r)), key && `rule ${i} ${key}`);
  return (
    <div className="space-y-2">
      <Field label={node.type === 'wait' ? 'Go to “ready” when' : 'Go to “true” when'}><select className={fieldClass} value={node.data.match === 'any' ? 'any' : 'all'} onChange={e => onPatch({ match: e.target.value }, 'match')}><option value="all">every rule is true</option><option value="any">one of the rules is true</option></select></Field>
      {rules.map((rule, i) => (
        <div key={i} className="space-y-1.5 rounded border border-slate-700 bg-slate-900/40 p-2" role="group" aria-label={`Rule ${i + 1}`}>
          <div className="flex items-center gap-1.5">
            <select aria-label="Check" className={fieldClass} value={rule.on === 'variable' ? 'variable' : str((rule.assertion as Data | undefined)?.type) || 'status'} onChange={e => {
              const type = e.target.value;
              put(rules.map((r, n) => (n !== i ? r : type === 'variable' ? { on: 'variable', name: '', op: 'equals', value: '' } : { on: 'response', from: str(r.from), assertion: { ...NEW_ROW[type] } })));
            }}>
              <option value="variable">Variable</option>
              {(Object.keys(TYPE_LABELS) as AssertionType[]).map(t => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
            </select>
            <button type="button" aria-label="Remove rule" className="shrink-0 p-1 text-slate-500 hover:text-red-400" onClick={() => put(rules.filter((_, n) => n !== i))}><Svg d={ICON.close} className="w-3 h-3" /></button>
          </div>
          {rule.on === 'variable' ? (
            <>
              <input aria-label="Variable name" className={`${fieldClass} font-mono`} placeholder="variable" value={str(rule.name)} onChange={e => patch(i, { name: e.target.value }, 'name')} />
              <Comparison type="json" op={str(rule.op)} value={rule.value} suggestions={suggestions} onChange={(c, k) => patch(i, c, k)} />
            </>
          ) : (
            <AssertionFields rule={rule} suggestions={suggestions} requestBlocks={node.type === 'wait' ? null : requestBlocks} onChange={(c, k) => patch(i, c, k)} />
          )}
        </div>
      ))}
      <button type="button" className={buttonClass} disabled={rules.length >= MAX_RULES} onClick={() => put([...rules, { on: 'response', from: '', assertion: { ...NEW_ROW.status } }])}>Add a rule</button>
    </div>
  );
}

function AssertionFields({ rule, suggestions, requestBlocks, onChange }: { rule: Data; suggestions: VariableSuggestion[]; /** null: the response is the one of the block itself. */ requestBlocks: FlowNode[] | null; onChange: (c: Data, key: string) => void }) {
  const a = (rule.assertion && typeof rule.assertion === 'object' ? rule.assertion : { ...NEW_ROW.status }) as Data;
  const type = (str(a.type) || 'status') as AssertionType;
  const set = (change: Data, key: string) => onChange({ assertion: { ...a, ...change } }, key);
  return (
    <>
      {type === 'header' && <input aria-label="Header name" className={fieldClass} placeholder="content-type" value={str(a.name)} onChange={e => set({ name: e.target.value }, 'name')} />}
      {type === 'json' && <input aria-label="JSON path" className={`${fieldClass} font-mono`} placeholder="data.items[0].id" value={str(a.path)} onChange={e => set({ path: e.target.value }, 'path')} />}
      <Comparison type={type} op={str(a.op)} value={Array.isArray(a.value) ? a.value.join(', ') : a.value} suggestions={suggestions} onChange={set} />
      {requestBlocks && <SourceField value={rule.from} requestBlocks={requestBlocks} onChange={from => onChange({ from }, 'from')} />}
    </>
  );
}

const CHOICES: Record<string, string[]> = { type: JSON_TYPES, format: FORMATS, class: CLASSES };

function Comparison({ type, op, value, suggestions, onChange }: { type: AssertionType; op: string; value: unknown; suggestions: VariableSuggestion[]; onChange: (c: Data, key: string) => void }) {
  const ops = (OPS as Record<string, string[]>)[type] ?? [];
  const choices = CHOICES[op];
  return (
    <>
      <select aria-label="Comparison" className={fieldClass} value={op} onChange={e => {
        const next = e.target.value;
        onChange({ op: next, value: CHOICES[next] ? CHOICES[next][next === 'class' ? 1 : 0] : VALUELESS.has(next) ? undefined : CHOICES[op] ? '' : str(value) }, '');
      }}>
        {!ops.includes(op) && <option value={op}>Choose…</option>}
        {ops.map(o => <option key={o} value={o}>{OP_LABELS[o] ?? o}</option>)}
      </select>
      {VALUELESS.has(op) ? null : choices ? (
        <select aria-label="Value" className={fieldClass} value={str(value)} onChange={e => onChange({ value: e.target.value }, '')}>
          {!choices.includes(str(value)) && <option value={str(value)}>Choose…</option>}
          {choices.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      ) : type === 'status' && op === 'in' ? <input aria-label="Value" className={fieldClass} placeholder="200, 201" value={str(value)} onChange={e => onChange({ value: e.target.value }, 'value')} />
        : <VarInput aria-label="Value" className={fieldClass} placeholder={type === 'time' ? 'milliseconds' : 'value or {{variable}}'} value={str(value)} variableSuggestions={suggestions} onChange={v => onChange({ value: v }, 'value')} />}
    </>
  );
}
