import { lazy, Suspense, useMemo, useState, useSyncExternalStore } from 'react';
import { MAX_FLOWS } from '@apilix/core/flow-model';
import { useApp } from '../store';
import type { ApilixFlow } from '../types';
import { forgetBreakpoints } from '../utils/breakpoints';
import { firstWords } from '../utils/flowDocs';
import { forgetInputs } from '../utils/flowInputs';
import { duplicateFlow, freeName, newFlow } from '../utils/flowEdit';
import { flowRunKey, getFlowRun, isActive, stopFlowRun, subscribeFlowRuns } from '../utils/flowRun';
import { forgetRunsOf } from '../utils/flowRunHistory';
import { listRequests } from '../utils/flowRequests';
import { flowsUsing, getAskedRequest, searchFlows, showFlowsUsing, subscribeAskedRequest, withCallers } from '../utils/flowUse';
import { getScheduleSnapshot } from '../utils/scheduleStore';
import ConfirmModal from './ConfirmModal';
import FlowScheduleButton from './flows/FlowScheduleButton';
import { buttonClass, ICON, primaryClass, Svg } from './flows/flowUi';

const FlowEditor = lazy(() => import('./flows/FlowEditor'));
const FlowExportDialog = lazy(() => import('./flows/FlowExportDialog'));
const FlowImportDialog = lazy(() => import('./flows/FlowImportDialog'));

/** The flow each workspace has open, kept while the user looks at another page. */
const opened = new Map<string, string>();

function RunState({ runKey }: { runKey: string }) {
  const status = useSyncExternalStore(subscribeFlowRuns, () => { const run = getFlowRun(runKey); return run?.past ? run.live?.status : run?.status; });
  if (!status) return null;
  return <span className={`shrink-0 text-[11px] font-medium ${status === 'passed' ? 'text-emerald-400' : status === 'failed' ? 'text-red-400' : status === 'stopped' ? 'text-slate-400' : 'text-orange-400'}`}>{status}</span>;
}

export default function FlowsPanel() {
  const { state, dispatch } = useApp();
  const workspaceId = state.activeWorkspaceId;
  const [, refresh] = useState(0);
  const [deleting, setDeleting] = useState<ApilixFlow | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [exporting, setExporting] = useState<ApilixFlow | null>(null);
  const [importing, setImporting] = useState(false);
  const [query, setQuery] = useState('');
  const request = useSyncExternalStore(subscribeAskedRequest, getAskedRequest);
  const asked = request?.workspaceId === workspaceId ? request : null;
  const names = useMemo(() => new Map(listRequests(state.collections).map(r => [`${r.collectionId} ${r.requestId}`, r.name])), [state.collections]);
  const open = (id: string | null) => { showFlowsUsing(null); if (id) opened.set(workspaceId, id); else opened.delete(workspaceId); refresh(n => n + 1); };
  const flow = asked ? undefined : state.flows.find(f => f.id === opened.get(workspaceId));
  const searchable = !asked && state.flows.length > 1; // a search that cannot be seen must not hide anything
  const shown = asked ? flowsUsing(state.flows, asked) : searchFlows(state.flows, searchable ? query : '', (c, r) => names.get(`${c} ${r}`));

  if (flow) return <Suspense fallback={<p className="p-4 text-xs text-slate-500">Loading the editor…</p>}><FlowEditor key={`${workspaceId} ${flow.id}`} flow={flow} onBack={() => open(null)} onOpenFlow={open} /></Suspense>;

  const callers = deleting ? withCallers(state.flows, [deleting]).filter(f => f.id !== deleting.id) : [];
  const scheduled = deleting ? getScheduleSnapshot().schedules.filter(s => s.flowId === deleting.id || callers.some(f => f.id === s.flowId)) : [];
  const full = state.flows.length >= MAX_FLOWS;
  function create() {
    const made = newFlow(freeName('New flow', state.flows));
    dispatch({ type: 'FLOW_ADD', payload: made });
    open(made.id);
  }
  function rename() {
    const name = renaming?.name.trim();
    if (renaming && name && state.flows.find(f => f.id === renaming.id)?.name !== name) dispatch({ type: 'FLOW_UPDATE', payload: { id: renaming.id, patch: { name, updatedAt: new Date().toISOString() } } });
    setRenaming(null);
  }
  return (
    <div className="flex-1 overflow-y-auto p-4">
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-slate-100">Flows</h2>
            <p className="mt-1 text-xs text-slate-400">Chain requests on a canvas: use a value of one response in the next, choose a path with a condition, repeat for each item of a list.</p>
          </div>
          <button type="button" className={buttonClass} disabled={full} title={full ? `A workspace holds ${MAX_FLOWS} flows at most` : 'Add a flow from a file'} onClick={() => setImporting(true)}><Svg d={ICON.import} className="h-3.5 w-3.5" />Import</button>
          <button type="button" className={primaryClass} disabled={full} title={full ? `A workspace holds ${MAX_FLOWS} flows at most` : undefined} onClick={create}><Svg d={ICON.plus} className="h-3.5 w-3.5" />New flow</button>
        </div>
        {state.flows.length === 0 && <p className="rounded border border-dashed border-slate-700 p-6 text-center text-xs text-slate-500">No flow in this workspace yet.</p>}
        {searchable && <input type="search" aria-label="Search flows" placeholder="Search by name, or by a request they send" className="w-full rounded border border-slate-600 bg-slate-800 px-2 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:border-orange-500 focus:outline-none" value={query} onChange={e => setQuery(e.target.value)} />}
        {asked && <p className="flex items-center gap-2 text-xs text-slate-300"><span className="min-w-0 truncate">Flows that use <strong className="text-slate-100">{asked.name}</strong></span><button type="button" className={buttonClass} onClick={() => { setQuery(''); open(null); }}>Show all</button></p>}
        {state.flows.length > 0 && shown.length === 0 && <p className="text-xs text-slate-500">No flow found.</p>}
        <ul className="space-y-1.5">
          {shown.map(f => (
            <li key={f.id} className="flex items-center gap-2 rounded border border-slate-700 bg-slate-800 px-3 py-2">
              {renaming?.id === f.id ? (
                <input autoFocus aria-label="New name" maxLength={200} className="min-w-0 flex-1 rounded border border-orange-500 bg-slate-700 px-2 py-1 text-xs text-slate-100 focus:outline-none" value={renaming.name} onChange={e => setRenaming({ id: f.id, name: e.target.value })} onBlur={rename} onKeyDown={e => { if (e.key === 'Enter') rename(); if (e.key === 'Escape') setRenaming(null); }} />
              ) : (
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => open(f.id)}>
                  <span className="block truncate text-xs font-medium text-slate-100">{f.name}</span>
                  <span className="block text-[11px] text-slate-500">{f.nodes.length} block{f.nodes.length === 1 ? '' : 's'}</span>
                  {firstWords(f.description) && <span className="mt-0.5 line-clamp-2 block text-[11px] text-slate-400">{firstWords(f.description)}</span>}
                </button>
              )}
              <RunState runKey={flowRunKey(workspaceId, f.id)} />
              <FlowScheduleButton flow={f} compact />
              <button type="button" className={buttonClass} title="Rename" aria-label={`Rename ${f.name}`} onClick={() => setRenaming({ id: f.id, name: f.name })}><Svg d={ICON.pencil} className="h-3.5 w-3.5" /></button>
              <button type="button" className={buttonClass} title="Duplicate" aria-label={`Duplicate ${f.name}`} disabled={full} onClick={() => dispatch({ type: 'FLOW_ADD', payload: duplicateFlow(f, state.flows) })}><Svg d={ICON.copy} className="h-3.5 w-3.5" /></button>
              <button type="button" className={buttonClass} title="Export" aria-label={`Export ${f.name}`} onClick={() => setExporting(f)}><Svg d={ICON.export} className="h-3.5 w-3.5" /></button>
              <button type="button" className={`${buttonClass} hover:!text-red-400`} title="Delete" aria-label={`Delete ${f.name}`} onClick={() => setDeleting(f)}><Svg d={ICON.trash} className="h-3.5 w-3.5" /></button>
            </li>
          ))}
        </ul>
      </div>
      {exporting && <Suspense fallback={null}><FlowExportDialog flow={exporting} onClose={() => setExporting(null)} /></Suspense>}
      {importing && <Suspense fallback={null}><FlowImportDialog onDone={id => { setImporting(false); open(id); }} onClose={() => setImporting(false)} /></Suspense>}
      {deleting && (
        <ConfirmModal title="Delete the flow" message={`Delete "${deleting.name}"? Its requests stay in their collections.${isActive(getFlowRun(flowRunKey(workspaceId, deleting.id))) ? ' Its run is stopped.' : ''}${callers.length > 0 ? ` ${callers.length === 1 ? 'A flow runs it and will not start any more' : `${callers.length} flows run it and will not start any more`}: ${callers.slice(0, 5).map(f => `"${f.name}"`).join(', ')}${callers.length > 5 ? '…' : ''}.` : ''}${scheduled.length > 0 ? ` No longer run by the schedule${scheduled.length === 1 ? '' : 's'} ${scheduled.map(s => `"${s.name}"`).join(', ')}.` : ''}`} confirmLabel="Delete"
          onConfirm={() => { void stopFlowRun(flowRunKey(workspaceId, deleting.id)); forgetInputs(workspaceId, deleting.id); forgetBreakpoints(workspaceId, deleting.id); forgetRunsOf(workspaceId, deleting.id, true).catch(() => { /* not readable */ }); dispatch({ type: 'FLOW_DELETE', payload: deleting.id }); setDeleting(null); }} onCancel={() => setDeleting(null)} />
      )}
    </div>
  );
}
