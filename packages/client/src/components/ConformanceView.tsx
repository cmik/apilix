import { useEffect, useRef, useState } from 'react';
import { useApp } from '../store';
import type { AppCollection, SavedRunnerRun } from '../types';
import type { ConformanceResponse } from '../api';
import { conformanceOfRun } from '../utils/openApiConformance';
import { findItemInTree } from '../utils/treeHelpers';

interface Props {
  collection: AppCollection;
  specText: string;
  run: SavedRunnerRun | undefined;
  /** Closes the window once a request is opened. */
  onClose: () => void;
}

type State =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'done'; result: ConformanceResponse & { left: number; tooLarge: number } };

function messageOf(e: unknown): string {
  const data = (e as { response?: { data?: { error?: unknown } } })?.response?.data;
  if (data && typeof data.error === 'string') return data.error;
  return e instanceof Error ? e.message : String(e);
}

/** Do the response bodies of the last run match the schemas of the specification? The check runs on the local server. */
export default function ConformanceView({ collection, specText, run, onClose }: Props) {
  const { dispatch } = useApp();
  const [state, setState] = useState<State>({ phase: 'idle' });

  // Counts the checks started and the inputs changed: an answer is shown only if nothing happened since it was asked for.
  const turn = useRef(0);

  // Another specification or another run: the previous answer no longer applies, and one still on its way is dropped.
  useEffect(() => {
    turn.current++;
    setState({ phase: 'idle' });
    return () => { turn.current++; };
  }, [specText, run?.id]);

  async function check() {
    if (!run) return;
    const mine = ++turn.current;
    setState({ phase: 'loading' });
    try {
      const result = await conformanceOfRun(specText, run);
      if (turn.current === mine) setState({ phase: 'done', result });
    } catch (e) {
      if (turn.current === mine) setState({ phase: 'error', message: messageOf(e) });
    }
  }

  function open(requestId: string) {
    const item = findItemInTree(collection.item, requestId);
    if (!item) return;
    dispatch({ type: 'OPEN_TAB', payload: { collectionId: collection._id, item } });
    onClose();
  }

  if (!specText.trim()) return <p className="text-xs text-slate-500">Load a specification above to check the responses of a run against it.</p>;
  if (!run) return <p className="text-xs text-slate-500">This collection has no run yet. Run it in the Runner, then come back: its response bodies are checked against the schemas of the specification.</p>;

  const result = state.phase === 'done' ? state.result : null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => void check()}
          disabled={state.phase === 'loading'}
          className="px-3 py-1.5 rounded bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-xs text-white"
        >
          {state.phase === 'loading' ? 'Checking…' : 'Check the last run'}
        </button>
        <span className="text-xs text-slate-500">{run.name}</span>
      </div>

      {state.phase === 'error' && <p role="alert" className="text-xs text-red-400">{state.message}</p>}

      {result && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-xs">
            <span className={`text-2xl font-semibold ${result.summary.violating ? 'text-red-400' : 'text-green-400'}`}>
              {result.summary.conforming}/{result.summary.checked}
            </span>
            <span className="text-slate-300">checked responses match their schema</span>
            {result.summary.skipped > 0 && <span className="text-slate-500">{result.summary.skipped} not checked</span>}
          </div>
          {result.left > 0 && <p className="text-xs text-amber-400">Only the first {result.summary.results} responses were sent: {result.left} more were left out.</p>}
          {result.tooLarge > 0 && <p className="text-xs text-amber-400">{result.tooLarge} response(s) over 1 MB were not sent.</p>}

          {result.violations.length === 0 && result.summary.checked > 0 && <p className="text-xs text-green-400">Every checked response matches the specification.</p>}
          {result.summary.checked === 0 && <p className="text-xs text-slate-500">No response could be checked (see below).</p>}

          {result.violations.length > 0 && (
            <ul className="divide-y divide-slate-800">
              {result.violations.map((v, i) => (
                <li key={`${v.requestId ?? v.name}-${i}`} className="py-2 text-xs space-y-1">
                  <div className="flex items-start gap-2">
                    <span className="px-1.5 py-0.5 rounded bg-red-800/60 text-red-300 font-medium shrink-0">invalid</span>
                    <span className="text-slate-400 shrink-0">{v.method}</span>
                    <span className="text-slate-200 flex-1 min-w-0 break-all">{v.path} <span className="text-slate-500">→ {v.status}</span> <span className="text-slate-500">({v.name})</span></span>
                    {v.requestId && findItemInTree(collection.item, v.requestId) && (
                      <button
                        onClick={() => open(v.requestId as string)}
                        className="shrink-0 px-2 py-0.5 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700"
                        aria-label={`Open the request ${v.name}`}
                      >
                        Open the request
                      </button>
                    )}
                  </div>
                  <ul className="ml-6 text-slate-400">
                    {(v.errors ?? []).map((e, j) => <li key={j}><code className="text-slate-300">{e.path || '(body)'}</code>: {e.message}</li>)}
                    {v.moreErrors && <li>…</li>}
                  </ul>
                </li>
              ))}
            </ul>
          )}

          {Object.keys(result.summary.skippedReasons).length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-slate-400">Not checked ({result.summary.skipped})</summary>
              <ul className="mt-1 ml-4 text-slate-500">
                {Object.entries(result.summary.skippedReasons).map(([reason, n]) => <li key={reason}>{reason} ({n})</li>)}
              </ul>
            </details>
          )}
        </section>
      )}
    </div>
  );
}
