import { useMemo, useState } from 'react';
import { useApp } from '../store';
import type { AppCollection, SavedRunnerRun } from '../types';
import {
  analyzeCollectionCoverage,
  canCreateRequest,
  requestForOperation,
  withAddedRequest,
  type CoverageOperation,
} from '../utils/openApiCoverage';
import { useToast } from './Toast';

type Filter = 'all' | 'uncovered' | 'covered';

const pctColor = (p: number) => (p >= 80 ? 'text-green-400' : p >= 50 ? 'text-amber-400' : 'text-red-400');

interface Props {
  collection: AppCollection;
  specText: string;
  run: SavedRunnerRun | undefined;
}

/** Which operations of the specification the requests of the collection exercise, and which documented responses are tested. */
export default function CoverageView({ collection, specText, run }: Props) {
  const { dispatch } = useApp();
  const toast = useToast();
  const [ignoreDeprecated, setIgnoreDeprecated] = useState(false);
  const [useRun, setUseRun] = useState(true);
  const [filter, setFilter] = useState<Filter>('uncovered');

  const { result, error } = useMemo(() => {
    if (!specText.trim()) return { result: null, error: null };
    try {
      return {
        result: analyzeCollectionCoverage(specText, collection, {
          run: useRun ? run : undefined,
          ignoreDeprecated,
          appVersion: __APP_VERSION__,
        }),
        error: null,
      };
    } catch (e) {
      return { result: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [specText, collection, run, useRun, ignoreDeprecated]);

  function createRequest(op: CoverageOperation) {
    try {
      const item = requestForOperation(specText, op.method, op.path);
      if (!item) {
        toast.error(`No request could be built for ${op.method} ${op.path}.`);
        return;
      }
      dispatch({ type: 'UPDATE_COLLECTION', payload: withAddedRequest(collection, item) });
      toast.success(`Request added at the root of "${collection.info.name}".`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  const shown = (result?.operations ?? []).filter(o => {
    if (ignoreDeprecated && o.deprecated) return false;
    return filter === 'all' || (filter === 'covered' ? o.covered : !o.covered);
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={ignoreDeprecated} onChange={e => setIgnoreDeprecated(e.target.checked)} />
          Leave deprecated operations out of the numbers
        </label>
        <label className={`flex items-center gap-1.5 ${run ? '' : 'opacity-50'}`}>
          <input type="checkbox" checked={useRun && !!run} disabled={!run} onChange={e => setUseRun(e.target.checked)} />
          {run ? `Use the statuses returned by the last run (${run.name})` : 'No run of this collection to read statuses from'}
        </label>
      </div>

      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      {result && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <span className={`text-2xl font-semibold ${pctColor(result.summary.coveragePct)}`}>{result.summary.coveragePct}%</span>
            <span className="text-xs text-slate-300">
              {result.summary.covered}/{result.summary.operations} operations covered
            </span>
            <span className="text-xs text-slate-300">
              {result.summary.responsesTested}/{result.summary.responsesDocumented} documented responses tested
            </span>
            {result.summary.unmatchedRequests > 0 && (
              <span className="text-xs text-amber-400">{result.summary.unmatchedRequests} request(s) match no operation</span>
            )}
            {result.summary.undocumentedResponses > 0 && (
              <span className="text-xs text-amber-400">{result.summary.undocumentedResponses} undocumented response(s) seen</span>
            )}
          </div>

          <div className="flex gap-1" role="group" aria-label="Filter">
            {(['uncovered', 'covered', 'all'] as Filter[]).map(f => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                aria-pressed={filter === f}
                className={`px-2 py-0.5 rounded text-xs ${filter === f ? 'bg-orange-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
              >
                {f === 'uncovered' ? 'Not covered' : f === 'covered' ? 'Covered' : 'All'}
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <p className="text-xs text-slate-500">{filter === 'uncovered' ? 'Every operation is covered.' : 'Nothing to show.'}</p>
          ) : (
            <ul className="divide-y divide-slate-800">
              {shown.map(op => (
                <li key={`${op.method} ${op.path}`} className="py-1.5 flex items-start gap-2 text-xs">
                  <span className={`px-1.5 py-0.5 rounded font-medium shrink-0 ${op.covered ? 'bg-green-800/60 text-green-300' : 'bg-red-800/60 text-red-300'}`}>
                    {op.covered ? 'covered' : 'missing'}
                  </span>
                  <span className="text-slate-400 shrink-0 w-14">{op.method}</span>
                  <span className="text-slate-200 flex-1 min-w-0">
                    <span className="break-all">{op.path}</span>
                    {op.deprecated && <span className="ml-2 text-slate-500">deprecated</span>}
                    {op.untestedStatuses.length > 0 && (
                      <span className="block text-slate-500">responses not tested: {op.untestedStatuses.join(', ')}</span>
                    )}
                  </span>
                  {!op.covered && canCreateRequest(op.method) && (
                    <button
                      onClick={() => createRequest(op)}
                      className="shrink-0 px-2 py-0.5 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700"
                      aria-label={`Create the request for ${op.method} ${op.path}`}
                    >
                      Create the request
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {result.unmatchedRequests.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer text-slate-400">Requests that match no operation ({result.unmatchedRequests.length})</summary>
              <ul className="mt-1 ml-4 text-slate-500">
                {result.unmatchedRequests.map((r, i) => (
                  <li key={`${r.id ?? r.name}-${i}`} className="truncate">{r.method} {r.url} — {r.name}</li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
    </div>
  );
}
