import { evaluateBudgets } from '@apilix/core/budgets';
import type { RunnerIteration } from '../types';

interface Budgets {
  maxMs?: number;
  p95Ms?: number;
}

interface Evaluation {
  maxMs?: number;
  p95Ms?: number;
  p95ValueMs?: number;
  maxBreaches: Array<{ iteration: number; name: string; method: string; responseTime?: number }>;
  p95Breached: boolean;
}

interface Props {
  results: RunnerIteration[];
  /** 0 or undefined = no limit. */
  maxMs?: number;
  p95Ms?: number;
}

function limits(maxMs?: number, p95Ms?: number): Budgets {
  return { ...(maxMs && maxMs > 0 ? { maxMs } : {}), ...(p95Ms && p95Ms > 0 ? { p95Ms } : {}) };
}

/** Result of the performance budgets of a finished run: slow requests and the p95. */
export default function RunBudgetPanel({ results, maxMs, p95Ms }: Props) {
  const budgets = limits(maxMs, p95Ms);
  if (budgets.maxMs === undefined && budgets.p95Ms === undefined) return null;
  const ev = evaluateBudgets(results, budgets) as Evaluation;
  const ok = ev.maxBreaches.length === 0 && !ev.p95Breached;

  return (
    <div
      className={`border rounded-lg px-4 py-3 text-xs shrink-0 ${ok ? 'bg-green-900/10 border-green-700/40' : 'bg-orange-900/10 border-orange-700/50'}`}
      data-testid="run-budgets"
    >
      <div className={`font-semibold text-sm ${ok ? 'text-green-400' : 'text-orange-400'}`}>
        {ok ? 'Performance budgets met' : 'Performance budget exceeded'}
      </div>
      <ul className="mt-1.5 space-y-1 text-slate-300">
        {ev.maxMs !== undefined && (
          <li>
            {ev.maxBreaches.length === 0
              ? `Every request answered within ${ev.maxMs} ms.`
              : `${ev.maxBreaches.length} request${ev.maxBreaches.length === 1 ? '' : 's'} slower than ${ev.maxMs} ms:`}
            {ev.maxBreaches.length > 0 && (
              <ul className="mt-0.5 ml-3 max-h-32 overflow-y-auto text-slate-400">
                {ev.maxBreaches.map((b, i) => (
                  <li key={`${b.iteration}-${b.name}-${i}`}>
                    #{b.iteration} <span className="font-mono">{b.method}</span> {b.name}: {Math.round(b.responseTime ?? 0)} ms
                  </li>
                ))}
              </ul>
            )}
          </li>
        )}
        {ev.p95Ms !== undefined && (
          <li>
            p95 {ev.p95ValueMs === undefined ? 'not available (no response)' : `${Math.round(ev.p95ValueMs)} ms`}, budget {ev.p95Ms} ms
            {ev.p95Breached ? ' — exceeded.' : '.'}
          </li>
        )}
      </ul>
    </div>
  );
}
