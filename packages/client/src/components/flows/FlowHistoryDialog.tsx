import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { forgetRun, forgetRunsOf, getPastRuns, keepsSteps, loadPastRuns, noRuns, RUNS_PER_FLOW, subscribePastRuns, type PastRun } from '../../utils/flowRunHistory';
import { useToast } from '../Toast';
import { buttonClass, ICON, Svg } from './flowUi';

const TONE: Record<PastRun['status'], string> = { passed: 'text-emerald-400', failed: 'text-red-400', stopped: 'text-slate-400' };
const lasted = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/** The last runs of a flow: one of them can be opened again. */
export default function FlowHistoryDialog({ workspaceId, flowId, name, on, busy, shown, mask, onOpen, onClose }: {
  workspaceId: string;
  flowId: string;
  name: string;
  /** Is the history kept? A setting turns it off. */
  on: boolean;
  /** The flow is running: the run on the screen cannot be replaced. */
  busy: boolean;
  /** The past run on the screen. */
  shown?: string;
  mask: (text: string) => string;
  onOpen: (run: PastRun) => void;
  onClose: () => void;
}) {
  const all = useSyncExternalStore(subscribePastRuns, () => getPastRuns(workspaceId));
  const toast = useToast();
  const [unread, setUnread] = useState(false);
  useEffect(() => { loadPastRuns(workspaceId).then(() => setUnread(false), () => setUnread(true)); }, [workspaceId]);
  const remove = (done: Promise<void>) => { done.catch(() => toast.error('The history could not be changed: some runs are still there.')); box.current?.focus(); };
  const [sure, setSure] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  const runs = (all ?? noRuns).filter(r => r.flowId === flowId);
  const steps = keepsSteps();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Past runs" className="flex max-h-full w-full max-w-xl flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl outline-none">
        <h2 className="truncate border-b border-slate-700 px-4 py-3 text-sm font-semibold text-slate-100">Past runs of {name}</h2>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {unread && <p role="alert" className="p-4 text-center text-xs text-red-300">The past runs could not be read. Close this window and try again.</p>}
          {!unread && all && runs.length === 0 && <p className="p-4 text-center text-xs text-slate-500">{on ? 'No run yet.' : 'The runs are not kept: see Flows in the settings.'}</p>}
          <ul className="space-y-1">
            {runs.map(r => {
              const about = (
                <>
                  <span className="flex flex-wrap items-baseline gap-x-2"><span className={`font-semibold capitalize ${TONE[r.status]}`}>{r.status}</span><span className="text-slate-200">{new Date(r.startedAt).toLocaleString()}</span><span className="text-slate-500">{r.rows ? `${r.rows.total} row${r.rows.total === 1 ? '' : 's'}${r.rows.failed > 0 ? `, ${r.rows.failed} failed` : ''} · ` : ''}{r.steps} step{r.steps === 1 ? '' : 's'} · {lasted(r.durationMs)}</span></span>
                  {r.message && <span className="mt-0.5 line-clamp-2 block break-words text-[11px] text-slate-400">{mask(r.message)}</span>}
                </>
              );
              return (
                <li key={r.id} className={`flex items-center gap-1 rounded text-xs ${r.id === shown ? 'bg-slate-800' : ''}`}>
                  {steps
                    ? <button type="button" disabled={busy} aria-current={r.id === shown || undefined} className="min-w-0 flex-1 rounded px-2 py-2 text-left hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50" onClick={() => onOpen(r)}>{about}</button>
                    : <div className="min-w-0 flex-1 px-2 py-2">{about}</div>}
                  <button type="button" aria-label={`Delete the run of ${new Date(r.startedAt).toLocaleString()}`} title="Delete" className="shrink-0 p-2 text-slate-400 hover:text-red-400" onClick={() => remove(forgetRun(workspaceId, r.id))}><Svg d={ICON.trash} className="h-3.5 w-3.5" /></button>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-700 px-4 py-3">
          <p className="mr-auto text-[11px] text-slate-500">{busy ? 'The flow is running: a past run can be opened once it has ended.' : `The last ${RUNS_PER_FLOW} runs, on this device only${steps ? '' : '. The desktop app also keeps their steps'}.`}</p>
          {runs.length > 0 && <button type="button" className={`${buttonClass} shrink-0 ${sure ? '!border-red-700 !text-red-300' : ''}`} onClick={() => { if (!sure) { setSure(true); return; } setSure(false); remove(forgetRunsOf(workspaceId, flowId)); }}>{sure ? 'Delete them all?' : 'Delete all'}</button>}
          <button type="button" className={buttonClass} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
