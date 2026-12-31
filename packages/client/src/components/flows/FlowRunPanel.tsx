import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useApp } from '../../store';
import { rowSecrets } from '../../utils/flowData';
import FlowRows from './FlowRows';
import { buildAllSecretValues, maskSecrets } from '../../utils/secretMask';
import { blockOf, branchOf, isActive, isInner, orderSteps, shownFlowRun, withAi, type FlowRun, type FlowStep, type PausedAt, type StepVariable } from '../../utils/flowRun';
import { allDescendants } from '../../utils/childRequests';
import BlockedDomainsNotice from '../BlockedDomainsNotice';
import UntrustedCertificateNotice from '../UntrustedCertificateNotice';
import { BlockIcon, BLOCKS, buttonClass, ICON, OUTPUT_LABEL, Svg } from './flowUi';

const MAX_BODY_SHOWN = 100_000;

const TONE: Record<FlowRun['status'], string> = { running: 'text-orange-400', paused: 'text-amber-300', passed: 'text-emerald-400', failed: 'text-red-400', stopped: 'text-slate-400' };

export function pretty(body: string): { text: string; cut: boolean } {
  if (body.length > MAX_BODY_SHOWN * 5) return { text: body.slice(0, MAX_BODY_SHOWN), cut: true };
  let text = body;
  // numbers too long for JavaScript would be rounded: such a body is shown as it came
  if (!/\d{16}/.test(body)) { try { text = JSON.stringify(JSON.parse(body), null, 2); } catch { /* not JSON */ } }
  return { text: text.slice(0, MAX_BODY_SHOWN), cut: text.length > MAX_BODY_SHOWN };
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="space-y-1"><h4 className="text-[11px] font-medium text-slate-400">{title}</h4>{children}</section>;
}

const SCOPE: Record<StepVariable['scope'], string> = { flow: '', loop: 'loop', environment: 'environment', globals: 'globals', collection: 'collection' };

/** What the step changed, then the other variables of the flow. */
function StepVariables({ step, mask }: { step: Pick<FlowStep, 'variables' | 'variablesCut'>; mask: (text: string) => string }) {
  const all = step.variables ?? [];
  const changed = all.filter(v => v.change);
  const others = all.filter(v => !v.change);
  const value = (text: string) => <span className="whitespace-pre-wrap break-all">{mask(text) || <em className="text-slate-500">empty</em>}</span>;
  const row = (v: StepVariable, i: number) => (
    <li key={i} className="space-y-0.5 rounded bg-slate-950 px-2 py-1">
      <div className="flex items-baseline gap-2"><span className="min-w-0 break-all font-semibold text-slate-200">{v.name}</span>{SCOPE[v.scope] && <span className="shrink-0 text-[10px] text-slate-500">{SCOPE[v.scope]}</span>}{v.change && <span className={`ml-auto shrink-0 text-[10px] ${v.change === 'removed' ? 'text-red-400' : v.change === 'added' ? 'text-emerald-400' : 'text-amber-300'}`}>{v.change}</span>}</div>
      {v.was !== undefined && <div className="text-slate-500"><span aria-hidden="true">− </span><span className="sr-only">Before: </span>{value(v.was)}</div>}
      {v.text !== undefined && <div className="text-slate-300">{v.change && <><span aria-hidden="true">+ </span><span className="sr-only">After: </span></>}{value(v.text)}</div>}
    </li>
  );
  return (
    <div className="space-y-3">
      {changed.length > 0 && <Section title="Changed by this step"><ul className="space-y-1 font-mono text-[11px]">{changed.map(row)}</ul></Section>}
      {others.length > 0 && <Section title={changed.length > 0 ? 'The other variables of the flow' : 'Variables of the flow'}><ul className="space-y-1 font-mono text-[11px]">{others.map(row)}</ul></Section>}
      {all.length === 0 && !step.variablesCut && <p className="text-slate-500">The flow has no variable at this step.</p>}
      {step.variablesCut && <p className="text-[11px] text-slate-500">{all.length > 0 ? 'Only a part is shown: there are too many variables.' : 'Not kept: this run has too many variables and steps.'}</p>}
    </div>
  );
}

/** What an AI block used and sent. */
function AiDetail({ ai, mask }: { ai: NonNullable<FlowStep['ai']>; mask: (text: string) => string }) {
  const [open, setOpen] = useState(false);
  const text = 'max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-200';
  if (ai.saved) return <p className="text-slate-400">Its saved answer: the AI was not called.</p>;
  return (
    <>
      <p className="text-slate-400">{ai.model && <><span className="text-fuchsia-300">{ai.model}</span> · </>}{tokensOf(ai)}{ai.calls > 1 && ` · ${ai.calls} calls`}</p>
      {ai.sent && (
        <div>
          <button type="button" className="text-[11px] font-medium text-slate-400 hover:text-slate-200" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? '▾' : '▸'} What was sent</button>
          {open && <div className="mt-1 space-y-2">{ai.sent.system && <Section title="Instructions"><pre className={text}>{mask(ai.sent.system)}</pre></Section>}<Section title="Message"><pre className={text}>{mask(ai.sent.prompt)}</pre></Section></div>}
        </div>
      )}
    </>
  );
}
const tokensOf = (ai: { inputTokens: number; outputTokens: number }) => `${ai.inputTokens.toLocaleString()} tokens sent, ${ai.outputTokens.toLocaleString()} received`;

/** Of the whole run, the flows it runs and all its rows included. */
function aiTotal(run: FlowRun): string {
  // the history keeps the steps, not the total
  const used = run.ai ?? (run.data ? run.data.rows.flatMap(r => r.steps) : run.steps).reduce(withAi, undefined);
  return used ? ` · AI: ${used.calls} call${used.calls === 1 ? '' : 's'}, ${tokensOf(used)}` : '';
}

const placeOf = (path: FlowStep['path']) => path.map(l => (l.flow !== undefined ? `in ${l.flow}` : l.cleanup ? 'cleanup' : l.branch ? `branch ${l.branch}` : `turn ${l.turn} of ${l.of}`)).join(', ');

/** Where the run is paused, with the variables of that moment. */
function PauseDetail({ at, mask }: { at: PausedAt; mask: (text: string) => string }) {
  return (
    <div className="space-y-3 p-3 text-xs" data-testid="flow-pause-detail">
      <div className="flex flex-wrap items-center gap-2">
        <span className={BLOCKS[at.type]?.text}><BlockIcon type={at.type} /></span>
        <h3 className="font-semibold text-amber-300">Paused before {at.label}</h3>
        {at.path.length > 0 && <span className="text-[11px] text-slate-500">{placeOf(at.path)}</span>}
      </div>
      <StepVariables step={at} mask={mask} />
    </div>
  );
}

function StepDetail({ step, mask, tab, onTab, onOpenRequest }: { step: FlowStep; mask: (text: string) => string; tab: 'result' | 'variables'; onTab: (tab: 'result' | 'variables') => void; onOpenRequest?: () => void }) {
  const r = step.result;
  const told = step.variables !== undefined || step.variablesCut === true;
  const changes = step.variables?.filter(v => v.change).length ?? 0;
  const [headers, setHeaders] = useState(false);
  const { text, cut } = useMemo(() => pretty(mask(r?.body ?? '')), [r?.body, mask]);
  return (
    <div className="space-y-3 p-3 text-xs" data-testid="flow-step-detail">
      <div className="flex flex-wrap items-center gap-2">
        <span className={BLOCKS[step.type]?.text}><BlockIcon type={step.type} /></span>
        <h3 className="font-semibold text-slate-200">{step.label}</h3>
        {step.path.length > 0 && <span className="text-[11px] text-slate-500">{placeOf(step.path)}</span>}
        {onOpenRequest && <button type="button" className={`${buttonClass} ml-auto`} onClick={onOpenRequest}>Open in the request builder</button>}
      </div>
      {told && (
        <div role="tablist" aria-label="What to show of the step" className="flex gap-3 border-b border-slate-700">
          {(['result', 'variables'] as const).map(t => <button key={t} type="button" role="tab" aria-selected={tab === t} className={`-mb-px border-b-2 pb-1 text-[11px] font-medium ${tab === t ? 'border-orange-500 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'}`} onClick={() => onTab(t)}>{t === 'result' ? 'Result' : `Variables${changes > 0 ? ` (${changes} changed)` : ''}`}</button>)}
        </div>
      )}
      {told && tab === 'variables' ? <StepVariables step={step} mask={mask} /> : <>
      {step.message && <p className={step.ok ? 'text-slate-300' : 'text-red-400'}>{mask(step.message)}</p>}
      {step.value && <Section title={`{{${step.value.name}}}`}><pre className={`max-h-80 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-2 font-mono text-slate-200 ${step.ai ? 'break-words' : 'break-all'}`}>{mask(step.ai?.answer ?? step.value.text) || '(empty)'}</pre></Section>}
      {step.returned && <Section title="Given back"><dl className="space-y-0.5 font-mono text-[11px]">{step.returned.map(v => <div key={v.name} className="break-all"><dt className="inline text-slate-400">{v.name}: </dt><dd className="inline text-slate-200">{mask(v.text) || '(empty)'}</dd></div>)}</dl></Section>}
      {step.rules && <Section title={`Rules: ${step.out}`}><ul className="space-y-0.5">{step.rules.map((rule, i) => <li key={i} className={rule.passed ? 'text-emerald-400' : 'text-red-400'}>{rule.passed ? '✓' : '✗'} {mask(rule.name)}{rule.error && <span className="text-slate-400"> — {mask(rule.error)}</span>}</li>)}</ul></Section>}
      {step.ai && <AiDetail ai={step.ai} mask={mask} />}
      {step.notes?.map(n => <p key={n} className="text-amber-300">{n}</p>)}
      {r && (
        <>
          {step.type !== 'script' && <p className="break-all text-slate-400"><span className="font-bold text-orange-400">{r.method}</span> {mask(r.resolvedUrl || r.url)}</p>}
          {step.type !== 'script' && !r.error && <p className="text-slate-300">{r.status} {r.statusText} · {r.responseTime} ms</p>}
          {r.warnings?.map(w => <p key={w} className="text-amber-300">{w}</p>)}
          {(r.testResults ?? []).length > 0 && <Section title="Tests"><ul className="space-y-0.5">{r.testResults.map((t, i) => <li key={i} className={t.passed ? 'text-emerald-400' : t.passed === false ? 'text-red-400' : 'text-slate-400'}>{t.passed ? '✓' : t.passed === false ? '✗' : '–'} {mask(t.name)}{t.error && <span className="text-slate-400"> — {mask(t.error)}</span>}</li>)}</ul></Section>}
          {step.type === 'script' && allDescendants(r).length > 0 && <Section title="Requests sent"><ul className="space-y-0.5 text-slate-300">{allDescendants(r).map((c, i) => <li key={i}>{c.method} {mask(c.name)} · {c.result.error ? mask(c.result.error) : c.result.status}</li>)}</ul></Section>}
          {step.type === 'script' && (r.scriptLogs ?? []).length > 0 && <Section title="Console"><pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-200">{r.scriptLogs!.slice(0, 500).map(l => mask(l.args.join(' '))).join('\n')}</pre></Section>}
          {Object.keys(r.headers ?? {}).length > 0 && (
            <div>
              <button type="button" className="text-[11px] font-medium text-slate-400 hover:text-slate-200" aria-expanded={headers} onClick={() => setHeaders(h => !h)}>{headers ? '▾' : '▸'} Response headers</button>
              {headers && <dl className="mt-1 space-y-0.5 font-mono text-[11px]">{Object.entries(r.headers ?? {}).map(([k, v]) => <div key={k} className="break-all"><dt className="inline text-slate-400">{k}: </dt><dd className="inline text-slate-200">{mask(String(v))}</dd></div>)}</dl>}
            </div>
          )}
          {step.bodyDropped ? <p className="text-slate-500">The body is not kept: this run received too much data.</p> : text && (
            <Section title="Body"><pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-all rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-200">{text}</pre>{(cut || step.bodyCut) && <p className="text-[11px] text-slate-500">{step.bodyCut ? 'Cut: the history only keeps the beginning.' : 'Cut: open the request to see it all.'}</p>}</Section>
          )}
        </>
      )}
      </>}
    </div>
  );
}

/** The steps of the last run and, on the right, what happened in the chosen one. */
export default function FlowRunPanel({ run: whole, focusNode, height, phone = false, onRow, onRerun, onStep, onOpenRequest, onClose }: {
  run: FlowRun;
  /** With a data file: look at a row that ended, or at the one that runs. */
  onRow?: (row: number | undefined) => void;
  /** Run these rows again; none when the file is no longer there. */
  onRerun?: (rows: number[]) => void;
  /** A block chosen on the canvas: its last step is shown. */
  focusNode: string | null;
  height: number | string;
  /** The steps above what happened in the chosen one, instead of next to it. */
  phone?: boolean;
  onStep: (nodeId: string) => void;
  onOpenRequest: (collectionId: string, requestId: string, step: FlowStep) => void;
  onClose: () => void;
}) {
  const run = shownFlowRun(whole);
  const { state } = useApp();
  const { environments, globalVariables, globalVariableMeta } = state;
  const masked = state.settings?.maskSecrets !== false;
  const values = run.row === undefined ? undefined : run.data?.source?.[run.row - 1];
  const columns = run.data?.columns;
  const mask = useMemo(() => {
    const secrets = masked ? buildAllSecretValues(environments, globalVariables, globalVariableMeta) : new Set<string>();
    if (masked) for (const value of run.secrets ?? []) secrets.add(value);
    if (masked && values && columns) for (const value of rowSecrets(columns, values)) secrets.add(value);
    return (text: string) => maskSecrets(text, secrets);
  }, [masked, run.secrets, values, columns, environments, globalVariables, globalVariableMeta]);
  const [tab, setTab] = useState<'result' | 'variables'>('result');
  const [chosen, setChosen] = useState<number | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const active = isActive(run);
  const { at } = run;
  // a new pause is what the user waits for
  useEffect(() => { if (at) setChosen(null); }, [at]);
  useEffect(() => { setChosen(null); setFolded(new Set()); }, [run.startedAt, run.past, run.row]);
  // the block the run is paused before shows the pause, not its last turn
  useEffect(() => { if (at && blockOf(at) === focusNode) { setChosen(was => { const open = run.steps.find(s => s.step === was); return open && blockOf(open) === focusNode ? was : null; }); return; } if (focusNode && (at => !at || blockOf(at) !== focusNode)(run.steps.find(s => s.step === chosen))) { const last = [...run.steps].reverse().find(s => blockOf(s) === focusNode && !isInner(s)); if (last) setChosen(last.step); } /* only when another block is chosen */ }, [focusNode]); // eslint-disable-line react-hooks/exhaustive-deps
  // follow the run, unless the user looks at a step
  useEffect(() => { if (active && chosen === null && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [run.steps.length, at, active, chosen]);
  const failed = !active ? run.steps.find(s => s.step === run.failedStep) : undefined;
  const step = run.steps.find(s => s.step === chosen) ?? failed ?? run.steps[run.steps.length - 1];
  const waitingShown = !!at && !run.steps.some(s => s.step === chosen);
  // the steps of a flow it runs can be folded under the block that runs it
  const [folded, setFolded] = useState<ReadonlySet<number>>(new Set());
  const all = useMemo(() => orderSteps(run.steps), [run.steps]);
  const ordered = useMemo(() => (folded.size === 0 ? all : all.filter(s => !s.path.some(p => p.flow !== undefined && p.step !== undefined && folded.has(p.step)))), [all, folded]);
  // the request that was sent: the block may send another one since
  const sent = step?.result?.requestId && step.result.collectionId ? { collectionId: step.result.collectionId, requestId: step.result.requestId } : null;
  const byCollection = useMemo(() => {
    const blocked = new Map<string, Set<string>>();
    for (const s of run.steps) {
      const collectionId = s.result?.collectionId;
      if (collectionId) for (const h of s.result?.blockedHosts ?? []) blocked.set(collectionId, (blocked.get(collectionId) ?? new Set()).add(h));
    }
    return [...blocked];
  }, [run.steps]);

  return (
    <div className="flex shrink-0 flex-col overflow-hidden border-t border-slate-700 bg-slate-900" style={{ height }} data-testid="flow-run">
      <div className="flex items-center gap-2 border-b border-slate-700 px-3 py-1.5 text-xs">
        <span role="status" className={`font-semibold capitalize ${TONE[whole.status]}`} data-testid="flow-status">{whole.stoppedAt && whole.status === 'running' && !whole.cleaning ? 'stopping' : whole.cleaning && whole.status === 'running' ? 'cleaning up' : whole.status}</span>
        {run.past && <span className="shrink-0 text-slate-300" data-testid="flow-past">Run of {new Date(run.startedAt).toLocaleString()}</span>}
        <span className="min-w-0 truncate text-slate-400" title={mask(whole.message)}>{whole.data ? `${whole.data.rows.length} of ${whole.data.total} row${whole.data.total === 1 ? '' : 's'} · ${whole.data.file}` : `${whole.steps.length} step${whole.steps.length === 1 ? '' : 's'}`} · {whole.durationMs} ms{aiTotal(whole)}{whole.message ? ` · ${mask(whole.message)}` : ''}</span>
        <button type="button" aria-label="Close the results" disabled={isActive(whole)} className="ml-auto p-1 text-slate-500 hover:text-slate-200 disabled:opacity-30" onClick={onClose}><Svg d={ICON.close} className="h-3.5 w-3.5" /></button>
      </div>
      {byCollection.map(([collectionId, hosts]) => <BlockedDomainsNotice key={collectionId} hosts={[...hosts]} collectionId={collectionId} />)}
      <UntrustedCertificateNotice hosts={run.steps.flatMap(s => s.result?.untrustedHosts ?? [])} />
      <div className={`flex min-h-0 flex-1 ${phone ? 'flex-col' : ''}`}>
        {whole.data && <FlowRows key={`${whole.startedAt} ${whole.past ?? ''}`} run={whole} shown={run.row} phone={phone} mask={masked ? mask : undefined} onRow={onRow} onRerun={onRerun} />}
        <ol ref={listRef} className={`overflow-y-auto border-slate-700 py-1 ${phone ? 'max-h-[40%] shrink-0 border-b' : whole.data ? 'w-1/4 shrink-0 border-r' : 'w-2/5 max-w-md border-r'}`} aria-label="Steps">
          {ordered.map((s, i) => (
            <Fragment key={s.step}>
            {branchOf(s) && (i === 0 || branchOf(ordered[i - 1]) !== branchOf(s)) && <li className="px-3 pt-1 text-[10px] font-medium text-slate-400" style={{ paddingLeft: 12 + Math.min(s.path.length - 1, 5) * 12 }}>Branch {branchOf(s)}</li>}
            <li className="flex items-center">
              {s.type === 'flow' && <button type="button" aria-label={`Steps of ${s.label}`} aria-expanded={!folded.has(s.step)} className="shrink-0 pl-2 text-[10px] text-slate-400 hover:text-slate-100" style={{ marginLeft: Math.min(s.path.length, 5) * 12 }} onClick={() => setFolded(was => { const next = new Set(was); if (!next.delete(s.step)) next.add(s.step); return next; })}>{folded.has(s.step) ? '▸' : '▾'}</button>}
              <button type="button" aria-current={s === step && !waitingShown} className={`flex min-w-0 flex-1 items-center gap-2 ${phone ? 'py-2' : 'py-0.5'} pr-3 ${s.type === 'flow' ? 'pl-1' : 'pl-3'} text-left text-xs hover:bg-slate-800 ${s === step && !waitingShown ? 'bg-slate-800' : ''}`} onClick={() => { setChosen(s.step); onStep(blockOf(s)); }}>
                <span className={s.ok ? 'text-emerald-400' : 'text-red-400'} style={s.type === 'flow' ? undefined : { marginLeft: Math.min(s.path.length, 5) * 12 }}>{s.ok ? '✓' : '✗'}</span>
                <span className={`shrink-0 ${BLOCKS[s.type]?.text ?? ''}`}><BlockIcon type={s.type} className="h-3 w-3" /></span>
                <span className="min-w-0 flex-1 truncate text-slate-200">{s.label}{s.type === 'condition' && <span className="text-slate-400"> → {OUTPUT_LABEL[s.out ?? '']}</span>}{(s.type === 'loop' || s.type === 'parallel' || s.type === 'switch') && <span className="text-slate-400"> · {mask(s.message ?? '')}</span>}{s.path.some(l => l.turn) && <span className="text-slate-500"> ({s.path.filter(l => l.turn).map(l => l.turn).join('.')})</span>}</span>
                <span className="shrink-0 tabular-nums text-[10px] text-slate-500">{typeof s.result?.status === 'number' && s.result.status > 0 ? `${s.result.status} · ` : ''}{s.durationMs} ms</span>
              </button>
            </li>
            </Fragment>
          ))}
          {at && <li><button type="button" aria-current={!waitingShown ? undefined : true} className={`flex w-full items-center gap-2 px-3 ${phone ? 'py-2' : 'py-0.5'} text-left text-xs text-amber-300 hover:bg-slate-800 ${waitingShown ? 'bg-slate-800' : ''}`} onClick={() => { setChosen(null); onStep(blockOf(at)); }}><Svg d={ICON.pause} className="h-3 w-3 shrink-0" /><span className="min-w-0 flex-1 truncate">{at.label}</span></button></li>}
        </ol>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">{whole.data && run.status !== 'running' && run.message && whole.message !== run.message && <p className="break-words px-3 pt-2 text-xs text-slate-300" data-testid="flow-row-message">Row {run.row}: {mask(run.message)}</p>}{whole.data?.rows.find(r => r.row === run.row)?.cut && run.steps.length === 0 && <p className="p-3 text-xs text-slate-500">The steps of this row are not kept: this run has too much data.</p>}{waitingShown ? <PauseDetail at={at!} mask={mask} /> : step && <StepDetail key={step.step} step={step} mask={mask} tab={tab} onTab={setTab} onOpenRequest={sent ? () => onOpenRequest(sent.collectionId, sent.requestId, step) : undefined} />}</div>
      </div>
    </div>
  );
}
