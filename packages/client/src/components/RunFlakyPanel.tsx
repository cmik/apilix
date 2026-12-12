import { useState } from 'react';
import type { FlakyAnalysis, FlakyItem } from '../utils/runHistory';
import type { RunHistoryMode } from '../types';

interface Props {
  analysis: FlakyAnalysis;
  mode: RunHistoryMode;
}

const STATUS: Record<string, { label: string; cls: string }> = {
  flaky: { label: 'flaky', cls: 'bg-amber-800/60 text-amber-300' },
  regressed: { label: 'regressed', cls: 'bg-red-800/60 text-red-300' },
  fixed: { label: 'fixed', cls: 'bg-green-800/60 text-green-300' },
  'stable-fail': { label: 'always fails', cls: 'bg-red-800/60 text-red-300' },
};

const pct = (rate: number) => `${Math.round(rate * 100)}%`;

function Row({ item }: { item: FlakyItem }) {
  const s = STATUS[item.status];
  return (
    <li className="py-1">
      <div className="flex items-center gap-2 text-xs">
        <span className={`px-1.5 py-0.5 rounded font-medium shrink-0 ${s.cls}`}>{s.label}</span>
        <span className="text-slate-400 shrink-0">{item.method}</span>
        <span className="text-slate-200 truncate flex-1">{item.name}</span>
        <span className="text-slate-500 shrink-0" title="Failures over the number of times the request was run">
          failed {item.failures}/{item.observations} ({pct(item.failRate)})
        </span>
        {item.retriedPasses > 0 && <span className="text-amber-400 shrink-0">passed after a retry {item.retriedPasses}×</span>}
      </div>
      {item.tests.length > 0 && (
        <ul className="ml-6 mt-0.5">
          {item.tests.map(t => (
            <li key={t.name} className="text-xs text-slate-500 truncate">
              {t.name}: failed {t.failures}/{t.observations} ({pct(t.failRate)})
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * Requests that do not give the same result from one run to the next, over the runs the Runner remembers.
 * Shown only when there is something to say; the list of stable requests is not shown.
 */
export default function RunFlakyPanel({ analysis, mode }: Props) {
  const [open, setOpen] = useState(false);
  const unstable = analysis.items.filter(i => i.status !== 'stable-pass' && i.status !== 'fixed');
  const fixed = analysis.items.filter(i => i.status === 'fixed');
  const { summary } = analysis;

  if (analysis.runs < analysis.minRuns) {
    return (
      <div className="bg-slate-800 border border-slate-700 rounded px-3 py-2 text-xs text-slate-500 shrink-0">
        Unstable requests: {analysis.runs} run{analysis.runs !== 1 ? 's' : ''} remembered, at least {analysis.minRuns} are needed
        {mode === 'simple' ? ' (Settings → Runner history → Complete keeps more)' : ''}.
      </div>
    );
  }

  const shown = [...unstable, ...(open ? fixed : [])];
  return (
    <div className="bg-slate-800 border border-slate-700 rounded px-3 py-2 shrink-0">
      <div className="flex items-center gap-2 text-xs">
        <span className="font-semibold text-slate-300">Unstable requests</span>
        <span className="text-slate-500">
          over {analysis.runs} run{analysis.runs !== 1 ? 's' : ''}
          {' · '}{summary.flaky} flaky, {summary.regressed} regressed, {summary.stableFail} always failing
        </span>
        <span className="flex-1" />
        {fixed.length > 0 && (
          <button onClick={() => setOpen(o => !o)} className="text-slate-500 hover:text-slate-300 transition-colors">
            {open ? 'Hide' : 'Show'} {fixed.length} fixed
          </button>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="text-xs text-green-400 mt-1">No unstable request.</p>
      ) : (
        <ul className="mt-1 divide-y divide-slate-700/60">{shown.map((i, n) => <Row key={`${n}:${i.requestId ?? i.name}`} item={i} />)}</ul>
      )}
    </div>
  );
}
