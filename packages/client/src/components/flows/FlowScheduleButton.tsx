import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useApp } from '../../store';
import type { ApilixFlow } from '../../types';
import { flowScheduleReason } from '../../utils/scheduleFromFlow';
import { getScheduleSnapshot, subscribeSchedules } from '../../utils/scheduleStore';
import { useWebOnly } from '../../light/useWebOnly';
import { IconSchedule } from '../Icons';
import { buttonClass, ICON, primaryClass, Svg } from './flowUi';

/** Opens the form of the Schedules page filled in for a flow; when it already has schedules, shows them first. */
export default function FlowScheduleButton({ flow, compact }: { flow: ApilixFlow; /** Only the icon. */ compact?: boolean }) {
  const { state, dispatch } = useApp();
  const { schedules: all } = useSyncExternalStore(subscribeSchedules, getScheduleSnapshot);
  const webOnly = useWebOnly();
  const [choosing, setChoosing] = useState(false);
  const own = all.filter(s => s.flowId === flow.id);
  const running = own.filter(s => s.enabled);
  const { collections, environments, flows } = state;
  // the editor renders at each move of a block: the flow is not checked again for that
  const reason = useMemo(() => flowScheduleReason(flow, { collections, environments, flows }, all), [flow, collections, environments, flows, all]);
  const blocked = webOnly ? 'Schedules need the local agent or the desktop app' : own.length === 0 ? reason : null;
  const title = blocked ?? (running.length > 0 ? `Scheduled every ${running.map(s => s.every).join(', ')}` : own.length > 0 ? 'Scheduled, paused' : 'Run this flow on an interval');
  const go = (scheduleId?: string) => dispatch({ type: 'SCHEDULE_FLOW', payload: { flowId: flow.id, ...(scheduleId ? { scheduleId } : {}) } });
  return (
    <>
      <button type="button" className={`${buttonClass} ${running.length > 0 ? '!text-orange-400' : ''}`} disabled={!!blocked} title={title} aria-label={`Schedule ${flow.name}`} onClick={() => (own.length > 0 ? setChoosing(true) : go())}>
        <IconSchedule className="h-3.5 w-3.5" />{!compact && 'Schedule…'}
      </button>
      {choosing && own.length > 0 && !webOnly && (
        <Chooser onClose={() => setChoosing(false)}>
          <h2 className="truncate border-b border-slate-700 px-4 py-3 text-sm font-semibold text-slate-100">Schedules of {flow.name}</h2>
          <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {own.map(s => (
              <li key={s.id}>
                <button type="button" className="flex w-full items-baseline gap-2 rounded px-2 py-2 text-left text-xs hover:bg-slate-800" onClick={() => go(s.id)}>
                  <span className="min-w-0 truncate font-medium text-slate-100">{s.name}</span>
                  <span className="ml-auto shrink-0 text-[11px] text-slate-400">{s.enabled ? `every ${s.every}` : 'paused'}</span>
                </button>
              </li>
            ))}
          </ul>
          {reason && <p className="px-4 pb-2 text-[11px] text-amber-300">{reason}</p>}
          <div className="flex justify-end gap-2 border-t border-slate-700 px-4 py-3">
            <button type="button" className={buttonClass} onClick={() => setChoosing(false)}>Cancel</button>
            <button type="button" className={primaryClass} disabled={!!reason} onClick={() => go()}><Svg d={ICON.plus} className="h-3.5 w-3.5" />New schedule</button>
          </div>
        </Chooser>
      )}
    </>
  );
}

function Chooser({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Schedules of the flow" className="flex max-h-full w-full max-w-md flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl outline-none">{children}</div>
    </div>
  );
}
