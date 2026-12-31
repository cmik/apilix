import { useEffect, useState, useSyncExternalStore } from 'react';
import { liveAiBlock, subFlows } from '@apilix/core/flow-model';
import { aiFeatureReady } from '../utils/ai/nlContext';
import { isVarRefOnly } from '@apilix/core/redact';
import { useApp, generateId } from '../store';
import { runScheduleNow } from '../api';
import { MAX_PRESETS, presetsOf } from '../utils/runPresets';
import { addPreset, freePresetName, scheduleFromRun } from '../utils/scheduleFromRun';
import type { ScheduleDraft } from '../utils/scheduleFromRun';
import { scheduleFromFlow } from '../utils/scheduleFromFlow';
import type { FlowScheduleDraft } from '../utils/scheduleFromFlow';
import { droppedInputs, isSecretInput, lastInputs } from '../utils/flowInputs';
import { getLaunch } from '../utils/flowData';
import { flowRunKey } from '../utils/flowRun';
import { useIsMobile } from '../utils/useIsMobile';
import { removePresets } from '../utils/schedulePresetDraft';
import { buildMonitorBundleTar } from '../utils/monitorBundle';
import { pendingFlowScripts, pendingScripts } from '../utils/scriptQuarantine';
import PendingScriptsNotice from './PendingScriptsNotice';
import { saveResponseToFile } from '../utils/responseFileSave';
import { EVERY_CHOICES, MAX_SCHEDULES, MAX_WEBHOOKS, everyLabel, scheduleProblems, flowInputs, scheduledCollections, untilLabel } from '../utils/schedules';
import type { RunPreset } from '../types';
import type { Schedule, ScheduleStatus, WebhookFormat } from '../utils/schedules';
import { getScheduleSnapshot, setSchedules, subscribeSchedules } from '../utils/scheduleStore';
import ConfirmModal from './ConfirmModal';
import SchedulePresetCreator from './SchedulePresetCreator';
import { useResizableWidth } from '../utils/useResizableWidth';
import { useToast } from './Toast';

const btn = 'px-2 py-1 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed';
const btnPrimary = 'px-2 py-1 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed';
const input = 'w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-orange-500';
const label = 'block text-[11px] uppercase tracking-wide text-slate-500 mb-0.5';

const BADGE: Record<string, string> = {
  pass: 'bg-emerald-900/50 text-emerald-300 border-emerald-700',
  fail: 'bg-red-900/50 text-red-300 border-red-700',
  error: 'bg-amber-900/50 text-amber-300 border-amber-700',
  unknown: 'bg-slate-800 text-slate-400 border-slate-700',
};

const BADGE_HELP: Record<string, string> = {
  unknown: 'No run has finished since the server started (results are kept in memory), or the server has not received this schedule yet. It will show pass or fail after the next run.',
  pass: 'The last run passed.',
  fail: 'The last run had failing requests or assertions, or went over a performance budget.',
  error: 'The last run could not be carried out (an input or usage error), as opposed to a failing request.',
  running: 'Running now.',
};

function blank(collectionId: string, flowId?: string): Schedule {
  return { id: generateId().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'schedule', name: '', collectionId, ...(flowId === undefined ? {} : { flowId }), every: '15m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true };
}

/** "3 requests, 2 iterations, retries": what a preset made from a run holds. */
function runSummary(p: RunPreset): string {
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return [
    p.requestIds ? count(p.requestIds.length, 'request') : 'Every request',
    ...((p.iterations ?? 1) > 1 ? [count(p.iterations!, 'iteration')] : []),
    ...((p.delay ?? 0) > 0 ? [`${p.delay} ms between requests`] : []),
    ...((p.maxRetries ?? 0) > 0 ? ['with retries'] : []),
    ...(p.executeChildRequests ? ['with child requests'] : []),
    ...(p.conditionalExecution === false ? ['without conditional flow'] : []),
    ...(p.budgetMaxMs || p.budgetP95Ms ? ['time budget'] : []),
  ].join(', ');
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 172800) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** The value of the preset list for the one that comes from the run, not in the collection yet. */
const FROM_RUN = ':run';

function Editor({ initial, isNew, draft, flowDraft, onSave, onCancel }: { initial: Schedule; isNew: boolean; /** The run it is made from. */ draft?: ScheduleDraft; /** The flow it is made from. */ flowDraft?: FlowScheduleDraft; onSave: (s: Schedule) => void; onCancel: () => void }) {
  const { state, dispatch } = useApp();
  const [s, setS] = useState<Schedule>(initial);
  const [creatingPreset, setCreatingPreset] = useState(false);
  // presets made in this form: kept when the schedule is saved (the one it uses), removed again on Cancel
  const [made, setMade] = useState<Array<{ collectionId: string; id: string }>>([]);
  const [fromRun, setFromRun] = useState(!!draft?.newPreset);
  const [reveal, setReveal] = useState(false);
  const collection = state.collections.find(c => c._id === s.collectionId);
  const presets = collection ? presetsOf(collection) : [];
  const runPreset = draft?.collectionId === s.collectionId && s.flowId === undefined && presets.length < MAX_PRESETS ? draft.newPreset : undefined;
  const usesRun = fromRun && !!runPreset;
  const presetName = usesRun && collection ? freePresetName(collection, s.name) : '';
  const set = (patch: Partial<Schedule>) => setS(prev => ({ ...prev, ...patch }));
  const problems = scheduleProblems(s, state.collections, state.flows);
  const flow = state.flows.find(f => f.id === s.flowId);
  const inputs = flowInputs(flow);
  // an input the flow no longer has: shown, to be removed
  const callsAi = !!flow && liveAiBlock(flow, state.flows) !== null;
  const goneInputs = flow ? Object.keys(s.inputs ?? {}).filter(name => !inputs.some(i => i.name === name)) : [];
  function setInput(name: string, value: string | null) {
    const next = Object.fromEntries(Object.entries(s.inputs ?? {}).filter(([k]) => k !== name));
    if (value !== null) next[name] = value;
    set({ inputs: Object.keys(next).length > 0 ? next : undefined });
  }
  const hasProblems = Object.keys(problems).length > 0;
  // drop the presets made here that the schedule does not use (all of them when it is cancelled)
  function dropMade(keep?: string) {
    for (const col of state.collections) {
      const ids = new Set(made.filter(m => m.collectionId === col._id && m.id !== keep).map(m => m.id));
      if (ids.size === 0) continue;
      const next = removePresets(col, ids);
      if (next !== col) dispatch({ type: 'UPDATE_COLLECTION', payload: next });
    }
  }
  // What still holds of the differences with the run, once choices are changed
  const sameRequests = usesRun || (!fromRun && !draft?.newPreset && s.presetId === draft?.presetId);
  const notes = draft && s.flowId === undefined && s.collectionId === draft.collectionId
    ? draft.notes.filter(n => (n.about === 'requests' ? sameRequests : n.about === 'environment' ? s.environmentId === draft.environmentId : true))
    : flowDraft && s.flowId === flowDraft.flowId ? flowDraft.notes.filter(n => n.input === undefined || !s.inputs?.[n.input]) : [];

  function submit() {
    dropMade(s.presetId);
    // not kept for a flow that does not call it: it could some day, without anybody asked
    const done = { ...s, name: s.name.trim(), allowAi: callsAi ? s.allowAi : undefined };
    if (usesRun && collection) {
      // The presets made here were not kept: start from the collection without them
      const kept = removePresets(collection, new Set(made.filter(m => m.collectionId === collection._id).map(m => m.id)));
      dispatch({ type: 'UPDATE_COLLECTION', payload: addPreset(kept, { ...runPreset, name: presetName }) });
      done.presetId = runPreset.id;
    }
    onSave(done);
  }
  const err = (m?: string) => (m ? <p className="text-[11px] text-red-400 mt-0.5">{m}</p> : null);

  return (
    <div className="bg-slate-900 border border-slate-700 rounded-lg p-4 space-y-3 max-w-3xl" aria-label={isNew ? 'New schedule' : 'Edit schedule'}>
      {draft && <p className="text-xs text-slate-400">Filled in from the run: choose how often it repeats, and who to alert.</p>}
      {flowDraft && <p className="text-xs text-slate-400">Filled in from the flow: choose how often it runs, and who to alert.</p>}
      {notes.length > 0 && (
        <ul className="list-disc pl-5 pr-3 py-2 rounded border border-amber-800 bg-amber-950/30 text-xs text-amber-300 space-y-1" aria-label={draft ? 'Differences with the run' : 'To know before scheduling this flow'}>
          {notes.map(n => <li key={n.text}>{n.text}</li>)}
        </ul>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(15rem,1fr))] gap-3">
        <div>
          <label className={label} htmlFor="sch-name">Name</label>
          <input id="sch-name" className={input} value={s.name} maxLength={80} onChange={e => set({ name: e.target.value })} placeholder="Shop health check" />
          {err(problems.name)}
        </div>
        <div>
          <label className={label} htmlFor="sch-every">Every</label>
          <input id="sch-every" className={input} list="sch-every-choices" value={s.every} onChange={e => set({ every: e.target.value.trim() })} />
          <datalist id="sch-every-choices">{EVERY_CHOICES.map(c => <option key={c} value={c} />)}</datalist>
          {err(problems.every)}
        </div>
        <div>
          <label className={label} htmlFor="sch-kind">Run</label>
          <select id="sch-kind" className={input} value={s.flowId === undefined ? 'collection' : 'flow'} onChange={e => {
            setCreatingPreset(false);
            if (e.target.value === 'flow') set({ flowId: '', collectionId: '', presetId: undefined });
            else set({ flowId: undefined, inputs: undefined, allowAi: undefined, collectionId: state.collections[0]?._id ?? '' });
          }}>
            <option value="collection">A collection</option>
            <option value="flow">A flow</option>
          </select>
        </div>
        {s.flowId !== undefined && (
          <div>
            <label className={label} htmlFor="sch-flow">Flow</label>
            <select id="sch-flow" className={input} value={s.flowId} onChange={e => set({ flowId: e.target.value, inputs: undefined, allowAi: undefined })}>
              <option value="">{state.flows.length === 0 ? 'No flow in this workspace' : 'Select a flow…'}</option>
              {state.flows.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
            {err(problems.flowId)}
          </div>
        )}
        {s.flowId === undefined && <div>
          <label className={label} htmlFor="sch-collection">Collection</label>
          <select id="sch-collection" className={input} value={s.collectionId} onChange={e => { set({ collectionId: e.target.value, presetId: undefined }); setCreatingPreset(false); }}>
            <option value="">Select a collection…</option>
            {state.collections.map(c => <option key={c._id} value={c._id}>{c.info.name}</option>)}
          </select>
          {err(problems.collectionId)}
        </div>}
        {s.flowId === undefined && <div>
          <label className={label} htmlFor="sch-preset">Run preset</label>
          <select id="sch-preset" className={input} value={usesRun ? FROM_RUN : s.presetId ?? ''} onChange={e => { setFromRun(e.target.value === FROM_RUN); set({ presetId: e.target.value === FROM_RUN ? undefined : e.target.value || undefined }); }} disabled={presets.length === 0 && !runPreset}>
            {runPreset && <option value={FROM_RUN}>Same as the run (new preset)</option>}
            <option value="">{presets.length === 0 && !runPreset ? 'No preset (every request)' : 'Every request'}</option>
            {presets.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {usesRun && <p className="text-[11px] text-slate-500 mt-0.5">{runSummary(runPreset)}. Kept in the collection as the preset “{presetName}”.</p>}
          <button type="button" className="mt-1 text-[11px] text-orange-400 hover:text-orange-300 underline underline-offset-2 disabled:opacity-40 disabled:no-underline" disabled={!collection || presets.length >= MAX_PRESETS} title={presets.length >= MAX_PRESETS ? `A collection holds at most ${MAX_PRESETS} presets` : undefined} onClick={() => setCreatingPreset(true)}>
            or create a preset…
          </button>
        </div>}
        {creatingPreset && collection && (
          <SchedulePresetCreator
            key={collection._id}
            collection={collection}
            newId={generateId}
            onCreate={(updated, preset) => {
              dispatch({ type: 'UPDATE_COLLECTION', payload: updated });
              setMade(prev => [...prev, { collectionId: updated._id, id: preset.id }]);
              set({ presetId: preset.id });
              setFromRun(false);
              setCreatingPreset(false);
            }}
            onCancel={() => setCreatingPreset(false)}
          />
        )}
        <div>
          <label className={label} htmlFor="sch-env">Environment</label>
          <select id="sch-env" className={input} value={s.environmentId ?? ''} onChange={e => set({ environmentId: e.target.value || undefined })}>
            <option value="">{s.flowId === undefined ? 'No environment' : 'The one of the Start block'}</option>
            {state.environments.map(env => <option key={env._id} value={env._id}>{env.name}</option>)}
          </select>
        </div>
        <div className="flex items-end">
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={s.enabled} onChange={e => set({ enabled: e.target.checked })} /> Enabled
          </label>
        </div>
      </div>

      {(inputs.length > 0 || goneInputs.length > 0) && (
        <fieldset className="border border-slate-800 rounded p-3 space-y-2">
          <legend className="text-[11px] uppercase tracking-wide text-slate-500 px-1">Inputs of the flow</legend>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-3">
            {inputs.map((i, n) => (
              <div key={i.name}>
                <label className="block text-[11px] text-slate-400 mb-0.5 truncate" htmlFor={`sch-input-${n}`}>{i.name}</label>
                <input id={`sch-input-${n}`} type={isSecretInput(i.name) && !isVarRefOnly(s.inputs?.[i.name] ?? '') ? 'password' : 'text'} autoComplete="off" className={input} value={s.inputs?.[i.name] ?? ''} placeholder={isSecretInput(i.name) && i.value ? 'the default value' : i.value} onChange={e => setInput(i.name, e.target.value === '' ? null : e.target.value)} />
                {i.description && <p className="mt-0.5 break-words text-[11px] text-slate-500">{i.description}</p>}
              </div>
            ))}
          </div>
          {goneInputs.map(name => (
            <p key={name} className="flex items-center gap-2 text-[11px] text-red-400">The flow has no input “{name}” any more. <button type="button" className={btn} onClick={() => setInput(name, null)}>Remove</button></p>
          ))}
          <p className="text-[11px] text-slate-500">Left empty, an input keeps the value of the Start block.</p>
        </fieldset>
      )}

      {callsAi && (
        <fieldset className="border border-slate-800 rounded p-3 space-y-1">
          <legend className="text-[11px] uppercase tracking-wide text-slate-500 px-1">AI</legend>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={s.allowAi === true} onChange={e => set({ allowAi: e.target.checked || undefined })} /> Let the AI blocks of this flow call the AI
          </label>
          <p className="text-[11px] text-slate-500">Each run sends their messages to the provider of your AI settings, which may charge for them, without anybody there to read them.</p>
          {!s.allowAi && <p className="text-[11px] text-amber-400">Without it, this schedule does not run.</p>}
          {s.allowAi && !aiFeatureReady(state.ai.settings, 'flowAi') && <p className="text-[11px] text-amber-400">The AI blocks of flows are off in Settings → AI: turn them on, or each run fails.</p>}
        </fieldset>
      )}

      <fieldset className="border border-slate-800 rounded p-3 space-y-2">
        <legend className="text-[11px] uppercase tracking-wide text-slate-500 px-1">Alerts</legend>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-3">
          <div>
            <label className={label} htmlFor="sch-after">Alert after N failed runs</label>
            <input id="sch-after" type="number" min={1} max={100} className={input} value={s.alertAfter} onChange={e => set({ alertAfter: Number(e.target.value) })} />
            {err(problems.alertAfter)}
          </div>
          <div>
            <label className={label} htmlFor="sch-repeat">Remind every (optional)</label>
            <input id="sch-repeat" className={input} value={s.repeatEvery ?? ''} placeholder="6h" onChange={e => set({ repeatEvery: e.target.value.trim() || undefined })} />
            {err(problems.repeatEvery)}
          </div>
          <div className="flex items-end">
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={s.onRecovery} onChange={e => set({ onRecovery: e.target.checked })} /> Tell me when it recovers
            </label>
          </div>
        </div>
        {s.webhooks.map((h, i) => (
          <div key={i} className="flex gap-2 items-center">
            <select aria-label={`Webhook ${i + 1} format`} className={`${input} !w-28`} value={h.format} onChange={e => set({ webhooks: s.webhooks.map((x, k) => (k === i ? { ...x, format: e.target.value as WebhookFormat } : x)) })}>
              <option value="generic">Generic</option><option value="slack">Slack</option><option value="teams">Teams</option>
            </select>
            <input aria-label={`Webhook ${i + 1} URL`} type={reveal ? 'text' : 'password'} autoComplete="off" className={input} value={h.url} placeholder="https://hooks.example.com/…"
              onChange={e => set({ webhooks: s.webhooks.map((x, k) => (k === i ? { ...x, url: e.target.value.trim() } : x)) })} />
            <button type="button" className={btn} onClick={() => set({ webhooks: s.webhooks.filter((_, k) => k !== i) })} aria-label={`Remove webhook ${i + 1}`}>✕</button>
          </div>
        ))}
        {err(problems.webhooks)}
        <div className="flex items-center gap-3">
          <button type="button" className={btn} disabled={s.webhooks.length >= MAX_WEBHOOKS} onClick={() => set({ webhooks: [...s.webhooks, { url: '', format: 'generic' }] })}>+ Add a webhook</button>
          {s.webhooks.length > 0 && <label className="text-[11px] text-slate-400 flex items-center gap-1"><input type="checkbox" checked={reveal} onChange={e => setReveal(e.target.checked)} /> Show URLs</label>}
        </div>
        <p className="text-[11px] text-slate-500">A webhook URL is a secret: it stays on this computer, out of your collections and exports. Alerts carry the failed requests with credentials masked and query strings removed.</p>
      </fieldset>

      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={() => { dropMade(); onCancel(); }}>Cancel</button>
        <button type="button" className={btnPrimary} disabled={hasProblems || goneInputs.length > 0} onClick={submit}>{isNew ? 'Create' : 'Save'}</button>
      </div>
    </div>
  );
}

function History({ status, now }: { status: ScheduleStatus; now: number }) {
  if (status.history.length === 0) return <p className="text-xs text-slate-500 mt-2">No run yet.</p>;
  return (
    <ul className="mt-2 space-y-1">
      {status.history.map(h => (
        <li key={h.at} className="text-xs text-slate-300">
          <span className={`inline-block w-12 mr-2 px-1 rounded border text-center ${BADGE[h.status]}`}>{h.status}</span>
          {ago(h.at, now)} · {h.requests} request{h.requests === 1 ? '' : 's'}{h.failedRequests ? `, ${h.failedRequests} failed` : ''} · {Math.round(h.durationMs)} ms{h.manual ? ' · manual' : ''}{h.alert ? ` · alert: ${h.alert}` : ''}
          {h.message && <div className="text-slate-400 ml-14">{h.message}</div>}
          {h.failures?.map((f, i) => (
            <div key={i} className="text-slate-400 ml-14">{f.method} {f.url}{f.status ? ` → ${f.status}` : ''}{f.error ? ` · ${f.error}` : ''}{f.failedTests?.length ? ` · ${f.failedTests.join(', ')}` : ''}</div>
          ))}
        </li>
      ))}
    </ul>
  );
}

/** Schedules: collections and flows the local server runs on an interval while Apilix is open, with webhook alerts. */
export default function SchedulesPanel() {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const snap = useSyncExternalStore(subscribeSchedules, getScheduleSnapshot);
  const [editing, setEditing] = useState<{ schedule: Schedule; isNew: boolean; draft?: ScheduleDraft; flowDraft?: FlowScheduleDraft } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const list = useResizableWidth('apilix_schedules_list_width', 340, 220, 640);
  const [toDelete, setToDelete] = useState<Schedule | null>(null);
  const phone = useIsMobile();
  const now = Date.now();

  // "Schedule…" on a run of the Runner: open the form with what the run used
  const run = state.runToSchedule;
  useEffect(() => {
    if (!run) return;
    dispatch({ type: 'CLEAR_SCHEDULE_RUN' });
    const collection = state.collections.find(c => c._id === run.config.collectionId);
    if (!collection) { toast.warning('The collection of this run no longer exists.'); return; }
    if (snap.schedules.length >= MAX_SCHEDULES) { toast.warning(`A workspace holds at most ${MAX_SCHEDULES} schedules: delete one first.`); return; }
    const draft = scheduleFromRun(run, collection, state.environments, generateId, state.cookieJar);
    const { name, collectionId, presetId, environmentId } = draft;
    setEditing({ schedule: { ...blank(collectionId), name, ...(presetId ? { presetId } : {}), ...(environmentId ? { environmentId } : {}) }, isNew: true, draft });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);

  // "Schedule…" on a flow: the form filled in for it, or one of the schedules it has
  const asked = state.flowToSchedule;
  useEffect(() => {
    if (!asked) return;
    dispatch({ type: 'CLEAR_SCHEDULE_FLOW' });
    if (asked.scheduleId) { setSelectedId(asked.scheduleId); setEditing(null); return; }
    const flow = state.flows.find(f => f.id === asked.flowId);
    if (!flow) { toast.warning('This flow no longer exists.'); return; }
    if (snap.schedules.length >= MAX_SCHEDULES) { toast.warning(`A workspace holds at most ${MAX_SCHEDULES} schedules: delete one first.`); return; }
    const workspaceId = state.activeWorkspaceId;
    const flowDraft = scheduleFromFlow(flow, state, snap.schedules, lastInputs(workspaceId, flow.id), !!getLaunch(flowRunKey(workspaceId, flow.id)), droppedInputs(workspaceId, flow.id));
    const { name, environmentId, inputs } = flowDraft;
    setEditing({ schedule: { ...blank('', flow.id), name, ...(environmentId ? { environmentId } : {}), ...(inputs ? { inputs } : {}) }, isNew: true, flowDraft });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);

  const statusOf = (id: string) => snap.statuses.find(s => s.id === id);
  const nameOf = (s: Schedule) => (s.flowId === undefined ? state.collections.find(c => c._id === s.collectionId)?.info.name : state.flows.find(f => f.id === s.flowId)?.name);
  const targetOf = (s: Schedule) => (nameOf(s) ?? (s.flowId === undefined ? 'Missing collection' : 'Missing flow')) + (s.flowId === undefined ? '' : ' (flow)');
  const uses = (s: Schedule, id: string) => scheduledCollections(s, state).some(c => c._id === id);

  /** The scheduled flows and those they run: a script that waits keeps them from running. */
  const chosen = state.flows.filter(f => snap.schedules.some(s => s.flowId === f.id));
  const scheduledFlows = [...new Set(chosen.flatMap(f => [f, ...subFlows(f, state.flows).flows]))];

  function save(next: Schedule) {
    const exists = snap.schedules.some(s => s.id === next.id);
    setSchedules(exists ? snap.schedules.map(s => (s.id === next.id ? next : s)) : [...snap.schedules, next]);
    setSelectedId(next.id);
    setEditing(null);
  }

  // The schedules as a folder `apilix monitor` runs on a server; the webhook URLs stay here (see monitorBundle.ts).
  async function exportForServer() {
    // the server has no review step: a script that waits here would run there
    const waiting = state.collections.filter(c => snap.schedules.some(s => s.enabled && uses(s, c._id)) && pendingScripts(c, '').length > 0);
    if (waiting.length > 0) { toast.warning(`Review the disabled scripts of ${waiting.map(c => `"${c.info.name}"`).join(', ')} before exporting.`); return; }
    const { tar, bundle } = buildMonitorBundleTar(snap.schedules, {
      ai: state.ai.settings,
      flows: state.flows,
      collections: state.collections,
      environments: state.environments,
      globals: state.globalVariables,
      collectionVariables: state.collectionVariables,
      databases: state.databases,
      schemas: state.responseSchemas ?? [],
      schemaMode: state.schemaRunMode,
      settings: state.settings,
      globalVariableMeta: state.globalVariableMeta,
    });
    if (bundle.exported === 0) { toast.warning('Nothing to export: every schedule is paused or cannot run.'); return; }
    const saved = await saveResponseToFile('apilix-monitor.tar', tar, 'application/x-tar');
    if (!saved.ok) { toast.error('The bundle could not be saved.'); return; }
    if (saved.canceled) return;
    const left = Object.keys(bundle.skipped).length;
    toast.success(`${bundle.exported} schedule(s) exported${left > 0 ? `, ${left} left out` : ''}. Unpack it on the server and read README.txt.`);
  }

  async function runNow(s: Schedule) {
    try {
      await runScheduleNow(s.id);
      toast.success(`"${s.name}" is running.`);
    } catch (e) {
      const status = (e as { response?: { status?: number } }).response?.status;
      toast.warning(status === 403 ? 'This schedule calls the AI: only the computer that runs the Apilix server can start it.' : status === 409 ? 'This schedule is already running.' : status === 429 ? 'Too many runs at once, try again in a few seconds.' : status === 404 ? 'The server does not know this schedule yet, give it a moment.' : 'The server could not be reached.');
    }
  }

  const selected = snap.schedules.find(s => s.id === selectedId) ?? snap.schedules[0] ?? null;

  function badgeOf(id: string, enabled: boolean) {
    const st = statusOf(id);
    const badge = st?.running ? 'running' : (st?.alertState.status ?? 'unknown');
    const cls = badge === 'running' ? 'bg-sky-900/50 text-sky-300 border-sky-700' : (BADGE[badge] ?? BADGE.unknown);
    const help = badge === 'unknown' && !enabled ? 'Paused: this schedule does not run until it is resumed.' : BADGE_HELP[badge];
    return { badge, cls, help, text: badge === 'unknown' ? 'no result yet' : badge };
  }

  function renderDetail(s: Schedule) {
    const st = statusOf(s.id);
    const last = st?.history[0];
    const { cls, help, text } = badgeOf(s.id, s.enabled);
    const skipped = snap.skipped[s.id];
    const missing = !nameOf(s);
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-lg p-4 max-w-3xl" data-testid="schedule-detail">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`px-1.5 py-0.5 rounded border text-[11px] ${cls}`} title={help} aria-label={`Status: ${text}`}>{text}</span>
          <h2 className="text-sm font-medium text-slate-100">{s.name}</h2>
          {!s.enabled && <span className="text-[11px] text-slate-500">paused</span>}
          <div className="ml-auto flex gap-2">
            <button type="button" className={btn} disabled={!!skipped || missing || !st} onClick={() => runNow(s)}>Run now</button>
            <button type="button" className={btnPrimary} onClick={() => setEditing({ schedule: s, isNew: false })}>Edit</button>
            <button type="button" className={btn} onClick={() => setSchedules(snap.schedules.map(x => (x.id === s.id ? { ...x, enabled: !x.enabled } : x)))}>{s.enabled ? 'Pause' : 'Resume'}</button>
            <button type="button" className={btn} onClick={() => setToDelete(s)}>Delete</button>
          </div>
        </div>
        <div className="text-xs text-slate-400 mt-2">
          {targetOf(s)} · every {st ? everyLabel(st.everyMs) : s.every}
          {s.enabled && st ? ` · next run ${untilLabel(st.nextRunAt, now)}` : ''}
          {last ? ` · last run ${ago(last.at, now)}` : ''}
          {st && st.webhooks.length > 0 ? ` · alerts to ${st.webhooks.map(w => w.host).join(', ')}` : ' · no webhook'}
        </div>
        {skipped && <p className="text-xs text-amber-400 mt-1">Not running: {skipped}.</p>}
        {st?.alertState.undelivered && <p className="text-xs text-amber-400 mt-1">An alert could not be delivered to every webhook; it will be tried again at the next run.</p>}
        {st?.alertState.alerting && <p className="text-xs text-red-400 mt-1">Failing since {ago(st.alertState.since ?? now, now)} ({st.alertState.consecutive} run{st.alertState.consecutive === 1 ? '' : 's'}).</p>}
        <h3 className="text-xs font-semibold text-slate-300 mt-4">History</h3>
        {st ? <History status={st} now={now} /> : <p className="text-xs text-slate-500 mt-2">Waiting for the server…</p>}
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden" data-testid="schedules-panel">
      {/* a scheduled run skips the scripts that wait: without this it could stay green while checking nothing */}
      {state.collections.filter(c => snap.schedules.some(s => uses(s, c._id))).map(c => (
        <PendingScriptsNotice key={c._id} name={c.info.name} scripts={pendingScripts(c, c.info.name)} onEnable={() => dispatch({ type: 'APPROVE_SCRIPTS', payload: { collectionId: c._id } })} />
      ))}
      {scheduledFlows.length > 0 && <PendingScriptsNotice name="Flows" scripts={pendingFlowScripts(scheduledFlows)} onEnable={() => dispatch({ type: 'APPROVE_FLOW_SCRIPTS', payload: scheduledFlows.map(f => f.id) })} />}
      <div className="px-6 pt-5 pb-3 shrink-0 max-h-[40%] overflow-y-auto">
        <div className="flex items-center justify-between mb-1">
          <h1 className="text-lg font-semibold text-slate-100">Schedules</h1>
          <div className="flex gap-2">
            <button type="button" className={btn} disabled={snap.schedules.length === 0} onClick={() => void exportForServer()}
              title="Download the schedules as a folder that apilix monitor runs on a server. Webhook URLs are not included; environments are, with their secrets.">Export for a server</button>
            <button type="button" className={btnPrimary} disabled={snap.schedules.length >= MAX_SCHEDULES || state.collections.length + state.flows.length === 0 || !!editing}
              onClick={() => setEditing({ schedule: blank(state.collections[0]?._id ?? '', state.collections.length === 0 ? '' : undefined), isNew: true })}>+ New schedule</button>
          </div>
        </div>
        <p className="text-xs text-slate-500">Runs a collection or a flow on an interval and sends an alert when it starts failing, and when it recovers. Schedules run while Apilix is open, and only those of the active workspace: switching workspace stops the others, and they start over (history and alert state are lost) when you come back. For around-the-clock monitoring use <code className="text-slate-400">apilix monitor</code>.</p>
        {snap.error && <div role="alert" className="mt-3 px-3 py-2 rounded border border-red-800 bg-red-950/40 text-xs text-red-300">The schedules could not be sent to the local server: {snap.error}</div>}
      </div>

      <div className="flex flex-1 min-h-0 border-t border-slate-800">
        {/* on a phone the form takes the whole width */}
        <div style={{ width: list.width, maxWidth: 'calc(100% - 320px)' }} className={`shrink-0 overflow-y-auto ${phone && editing ? 'hidden' : ''}`} data-testid="schedule-list">
          {snap.schedules.length === 0 && (
            <p className="p-4 text-xs text-slate-500">{state.collections.length + state.flows.length === 0 ? 'Import or create a collection first.' : 'No schedule yet.'}</p>
          )}
          {snap.schedules.map(s => {
            const st = statusOf(s.id);
            const { cls, help, text } = badgeOf(s.id, s.enabled);
            const active = !editing && selected?.id === s.id;
            return (
              <button
                key={s.id}
                type="button"
                data-testid="schedule-row"
                aria-current={active ? 'true' : undefined}
                disabled={!!editing}
                title={editing ? 'Save or cancel the schedule you are editing first' : undefined}
                onClick={() => setSelectedId(s.id)}
                className={`w-full text-left px-3 py-2 border-b border-slate-800 transition-colors disabled:cursor-not-allowed ${active ? 'bg-slate-800' : 'hover:bg-slate-900 disabled:hover:bg-transparent'}`}
              >
                <span className="flex items-center gap-2">
                  <span className={`px-1.5 rounded border text-[10px] shrink-0 ${cls}`} title={help} aria-label={`Status: ${text}`}>{text}</span>
                  <span className="text-xs text-slate-200 font-medium truncate">{s.name}</span>
                  {!s.enabled && <span className="ml-auto text-[10px] text-slate-500">paused</span>}
                </span>
                <span className="block text-[11px] text-slate-500 truncate mt-0.5">
                  {targetOf(s)} · every {st ? everyLabel(st.everyMs) : s.every}
                  {s.enabled && st ? ` · next ${untilLabel(st.nextRunAt, now)}` : ''}
                </span>
              </button>
            );
          })}
        </div>

        <div
          {...list.handleProps}
          aria-label="Resize the list of schedules"
          title="Drag to resize (double click to reset)"
          className="w-1 shrink-0 cursor-col-resize bg-slate-800 hover:bg-orange-500 focus:bg-orange-500 focus:outline-none transition-colors"
        />

        <div className="flex-1 min-w-0 overflow-y-auto p-4">
          {editing
            ? <Editor key={editing.schedule.id} initial={editing.schedule} isNew={editing.isNew} draft={editing.draft} flowDraft={editing.flowDraft} onSave={save} onCancel={() => setEditing(null)} />
            : selected
              ? renderDetail(selected)
              : <p className="text-xs text-slate-500">Select a schedule to see its state and history, or create one.</p>}
        </div>
      </div>

      {toDelete && (
        <ConfirmModal title="Delete this schedule?" message={<>"{toDelete.name}" will stop running and its history is lost.</>} confirmLabel="Delete"
          onConfirm={() => {
            const i = snap.schedules.findIndex(x => x.id === toDelete.id);
            const rest = snap.schedules.filter(x => x.id !== toDelete.id);
            // the one shown goes: show its neighbour (the next one, else the previous one)
            if (selected?.id === toDelete.id) setSelectedId(rest[Math.min(i, rest.length - 1)]?.id ?? null);
            setSchedules(rest);
            setToDelete(null);
          }} onCancel={() => setToDelete(null)} />
      )}
    </div>
  );
}
