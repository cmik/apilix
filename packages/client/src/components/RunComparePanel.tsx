import { useMemo, useState } from 'react';
import { compareRuns, isNotable } from '../utils/runCompare';
import type { RunChange, RunDiffEntry } from '../utils/runCompare';
import type { RunnerIteration, SavedRunnerRun } from '../types';

const BADGE: Record<RunChange, { label: string; cls: string }> = {
  regression: { label: 'Regression', cls: 'bg-red-500/15 text-red-400' },
  fixed: { label: 'Fixed', cls: 'bg-green-500/15 text-green-400' },
  'still-failing': { label: 'Still failing', cls: 'bg-yellow-500/15 text-yellow-400' },
  changed: { label: 'Changed', cls: 'bg-sky-500/15 text-sky-400' },
  unchanged: { label: 'Unchanged', cls: 'bg-slate-700 text-slate-400' },
  added: { label: 'Added', cls: 'bg-sky-500/15 text-sky-400' },
  removed: { label: 'Removed', cls: 'bg-slate-600/40 text-slate-400' },
};

function ms(n: number | undefined): string {
  return n === undefined ? '-' : `${Math.round(n)} ms`;
}

function timeText(e: RunDiffEntry): string {
  if (!e.base || !e.head) return '';
  const delta = e.timeDeltaMs;
  if (delta === undefined) return '';
  const sign = delta > 0 ? '+' : '';
  const pct = e.timeDeltaPct === undefined ? '' : ` (${sign}${Math.round(e.timeDeltaPct)}%)`;
  return `${ms(e.base.responseTime)} → ${ms(e.head.responseTime)}  ${sign}${Math.round(delta)} ms${pct}`;
}

interface Props {
  /** The reference run. */
  base: SavedRunnerRun;
  /** The run on screen. */
  head: RunnerIteration[];
  onClose: () => void;
}

export default function RunComparePanel({ base, head, onClose }: Props) {
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const diff = useMemo(() => compareRuns(base.iterations, head), [base, head]);
  const s = diff.summary;
  const shown = onlyDifferences ? diff.entries.filter(isNotable) : diff.entries;

  const chips: Array<{ label: string; value: number; cls: string }> = [
    { label: 'Regressions', value: s.regressions, cls: s.regressions > 0 ? 'text-red-400' : 'text-slate-400' },
    { label: 'Fixed', value: s.fixed, cls: s.fixed > 0 ? 'text-green-400' : 'text-slate-400' },
    { label: 'Still failing', value: s.stillFailing, cls: s.stillFailing > 0 ? 'text-yellow-400' : 'text-slate-400' },
    { label: 'Slower', value: s.slower, cls: s.slower > 0 ? 'text-orange-400' : 'text-slate-400' },
    { label: 'Faster', value: s.faster, cls: 'text-slate-300' },
  ];

  return (
    <div className="bg-slate-800 border border-slate-700 rounded-lg shrink-0" data-testid="run-compare">
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-700">
        <span className="text-sm font-semibold text-slate-100">Comparison</span>
        <span className="text-xs text-slate-400 truncate flex-1">with “{base.name}”</span>
        <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer select-none">
          <input type="checkbox" checked={onlyDifferences} onChange={e => setOnlyDifferences(e.target.checked)} />
          Only differences
        </label>
        <button onClick={onClose} className="text-slate-500 hover:text-slate-200 text-base leading-none px-1" aria-label="Close comparison">×</button>
      </div>

      <div className="grid grid-cols-5 gap-2 p-3">
        {chips.map(c => (
          <div key={c.label} className="bg-slate-900/50 border border-slate-700 rounded p-2 text-center">
            <div className={`text-xl font-bold ${c.cls}`}>{c.value}</div>
            <div className="text-[11px] text-slate-500">{c.label}</div>
          </div>
        ))}
      </div>
      <p className="px-4 pb-2 text-xs text-slate-500">
        {s.total} requests compared, {s.added} added, {s.removed} removed. Average response time {ms(s.baseAverageMs)} → {ms(s.headAverageMs)}.
        {diff.matchedBy === 'name' && ' Requests were matched by name, method and URL (a run has no request ids).'}
      </p>

      {shown.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-slate-500">No difference between the two runs.</p>
      ) : (
        <ul className="divide-y divide-slate-700/60 border-t border-slate-700 max-h-80 overflow-y-auto">
          {shown.map((e, i) => {
            const badge = BADGE[e.change];
            const slowFast = e.timeChange === 'slower' ? 'text-orange-400' : 'text-green-400';
            return (
              <li key={`${e.iteration}-${e.requestId ?? e.name}-${i}`} className="px-4 py-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${badge.cls}`}>{badge.label}</span>
                  <span className="text-slate-500">#{e.iteration}</span>
                  <span className="font-mono text-slate-400">{e.method}</span>
                  <span className="text-slate-200 truncate">{e.name}</span>
                  {e.base && e.head && e.statusChanged && (
                    <span className="text-slate-400 ml-auto shrink-0">status {e.base.status ?? '-'} → {e.head.status ?? '-'}</span>
                  )}
                </div>
                {e.timeChange && (
                  <div className={`mt-0.5 pl-1 ${slowFast}`}>{e.timeChange === 'slower' ? 'Slower' : 'Faster'}: {timeText(e)}</div>
                )}
                {e.head?.error && e.head.error !== e.base?.error && (
                  <div className="mt-0.5 pl-1 text-red-400 truncate">Error: {e.head.error}</div>
                )}
                {e.tests && (
                  <div className="mt-0.5 pl-1 text-slate-400">
                    {e.tests.newlyFailing.map(n => <div key={`f${n}`} className="text-red-400">Test now failing: {n}</div>)}
                    {e.tests.newlyPassing.map(n => <div key={`p${n}`} className="text-green-400">Test now passing: {n}</div>)}
                    {e.tests.added.map(n => <div key={`a${n}`}>Test added: {n}</div>)}
                    {e.tests.removed.map(n => <div key={`r${n}`}>Test removed: {n}</div>)}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
