import { useMemo, useState } from 'react';
import { useApp } from '../store';
import type { AppCollection } from '../types';
import {
  analyzeCollectionCoverage,
  canCreateRequest,
  latestRunOf,
  MAX_SPEC_CHARS,
  requestForOperation,
  withAddedRequest,
  type CoverageOperation,
} from '../utils/openApiCoverage';
import { useToast } from './Toast';

interface Props {
  collection: AppCollection;
  onClose: () => void;
}

type Filter = 'all' | 'uncovered' | 'covered';

const pctColor = (p: number) => (p >= 80 ? 'text-green-400' : p >= 50 ? 'text-amber-400' : 'text-red-400');

/**
 * Which operations of an OpenAPI / Swagger specification the requests of a collection exercise,
 * and which documented responses are tested. The specification is read here and never stored.
 */
export default function CollectionCoverageModal({ collection, onClose }: Props) {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const [specText, setSpecText] = useState('');
  const [specName, setSpecName] = useState('');
  const [ignoreDeprecated, setIgnoreDeprecated] = useState(false);
  const [useRun, setUseRun] = useState(true);
  const [filter, setFilter] = useState<Filter>('uncovered');

  const run = useMemo(
    () => latestRunOf(collection._id, [...state.recentRuns, ...state.savedRuns]),
    [collection._id, state.recentRuns, state.savedRuns],
  );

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

  async function loadFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_SPEC_CHARS) {
      toast.error('The specification is too large (over 5 MB).');
      return;
    }
    setSpecText(await file.text());
    setSpecName(file.name);
  }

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
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative z-10 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-full max-w-4xl mx-4 flex flex-col max-h-[88vh]">
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700 shrink-0">
          <h2 className="text-sm font-semibold text-slate-200">
            OpenAPI coverage
            <span className="ml-2 text-slate-500 font-normal">{collection.info.name}</span>
          </h2>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-200 text-xl leading-none" aria-label="Close">×</button>
        </div>

        <div className="px-5 py-4 overflow-y-auto space-y-4">
          <section className="space-y-2">
            <div className="flex items-center gap-3">
              <label className="px-3 py-1.5 rounded bg-slate-800 border border-slate-600 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer">
                Choose a specification…
                <input
                  type="file"
                  accept=".json,.yaml,.yml,application/json"
                  className="hidden"
                  aria-label="Specification file"
                  onChange={e => { void loadFile(e.target.files?.[0]); e.target.value = ''; }}
                />
              </label>
              <span className="text-xs text-slate-500">{specName || 'or paste a JSON / YAML OpenAPI 3.x or Swagger 2.0 document below'}</span>
            </div>
            <textarea
              value={specText}
              onChange={e => { setSpecText(e.target.value); setSpecName(''); }}
              spellCheck={false}
              rows={4}
              placeholder="openapi: 3.0.3&#10;paths: …"
              aria-label="Specification text"
              className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-200 font-mono focus:outline-none focus:border-orange-500"
            />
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
          </section>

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
      </div>
    </div>
  );
}
