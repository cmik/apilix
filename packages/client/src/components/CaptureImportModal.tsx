import { useEffect, useMemo, useState } from 'react';
import { detectCandidates, sanitizeVarName, countInItem, type Candidate, type CandidateMode } from '../utils/captureVariables';
import { entryToCollectionItem } from '../utils/captureConvert';
import { schemaGroups } from '../utils/captureEnrich';
import { describeRule, isValidVariableName, sameRule, sanitizeRules } from '../utils/captureRules';
import type { AppCollection, AppEnvironment, CaptureEntry, CaptureRule } from '../types';

export interface CaptureImportChoice {
  targetCollectionId: string;
  candidates: Candidate[];
  /** Existing environment id, or 'new' (a new environment named `newEnvName`). */
  environmentId: string;
  newEnvName: string;
  assertions: boolean;
  schemas: boolean;
  dropBrowserHeaders: boolean;
}

interface Props {
  entries: CaptureEntry[];
  collections: AppCollection[];
  environments: AppEnvironment[];
  activeEnvironmentId: string | null;
  initialTarget: string;
  /** `capture`: import selected captured requests. `collection`: variabilize requests that are already saved. */
  mode?: 'capture' | 'collection';
  title?: string;
  rules?: CaptureRule[];
  onRulesChange?: (rules: CaptureRule[]) => void;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (choice: CaptureImportChoice) => void;
}

const MODE_LABEL: Record<CandidateMode, string> = { env: 'Environment variable', secret: 'Secret variable', capture: 'Capture from response' };

function mask(c: Candidate, reveal: boolean): string {
  const v = c.value;
  if (c.secret && !reveal) return v.length > 8 ? `${v.slice(0, 3)}••••••${v.slice(-2)}` : '••••••';
  return v.length > 44 ? `${v.slice(0, 40)}…` : v;
}

export default function CaptureImportModal({ entries, collections, environments, activeEnvironmentId, initialTarget, mode = 'capture', title, rules: rulesProp, onRulesChange, busy, onCancel, onConfirm }: Props) {
  const rules = useMemo(() => sanitizeRules(rulesProp), [rulesProp]);
  const [candidates, setCandidates] = useState<Candidate[]>(() => detectCandidates(entries, rules));
  const [dropBrowserHeaders, setDropBrowserHeaders] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const isCollection = mode === 'collection';
  const [reveal, setReveal] = useState(false);
  const [target, setTarget] = useState(initialTarget);
  const [environmentId, setEnvironmentId] = useState(activeEnvironmentId && environments.some(e => e._id === activeEnvironmentId) ? activeEnvironmentId : 'new');
  const [newEnvName, setNewEnvName] = useState('Capture');
  const [assertions, setAssertions] = useState(false);
  const [schemas, setSchemas] = useState(false);
  const [manualValue, setManualValue] = useState('');
  const [manualName, setManualName] = useState('');

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape' && !busy) onCancel(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel, busy]);

  const withResponse = entries.filter(e => e.state === 'complete' && e.status !== undefined && e.responseBody).length;
  const groups = useMemo(() => schemaGroups(entries).length, [entries]);

  const enabled = candidates.filter(c => c.enabled);
  const lowerNames = enabled.map(c => c.name.toLowerCase());
  const nameError = (c: Candidate): string | null => {
    if (!c.enabled) return null;
    if (!isValidVariableName(c.name)) return 'Use letters, digits and _ (64 characters at most)';
    if (lowerNames.filter(n => n === c.name.toLowerCase()).length > 1) return 'Name already used';
    return null;
  };
  const invalid = candidates.some(c => nameError(c) !== null);
  const needsEnv = enabled.some(c => c.mode !== 'capture');
  const targetEnv = environments.find(e => e._id === environmentId);
  const collisions = needsEnv && targetEnv
    ? enabled.filter(c => c.mode !== 'capture' && targetEnv.values.some(v => v.key === c.name && v.value !== c.value)).map(c => c.name)
    : [];

  const patch = (id: string, change: Partial<Candidate>) => setCandidates(list => list.map(c => (c.id === id ? { ...c, ...change } : c)));

  function remember(c: Candidate) {
    const occ = c.occurrences.find(o => o.key);
    if (!occ?.key || !onRulesChange) return;
    const where = occ.place === 'url' ? 'any' : occ.place;
    // A body field keeps its full path (indexes become *), so `data.user.id` does not become every `id`
    const key = occ.place === 'body' ? occ.key.split('[').map((part, i) => (i === 0 ? part : `*${part.slice(part.indexOf(']'))}`)).join('[') : occ.key;
    const next: CaptureRule = { id: `r${Date.now().toString(36)}`, where, key, variable: c.name, secret: c.mode === 'secret' || c.secret, enabled: true };
    if (!isValidVariableName(next.variable) || rules.some(r => sameRule(r, next))) return;
    onRulesChange([...rules, next]);
  }

  function addManual() {
    const value = manualValue;
    if (!value.trim() || candidates.some(c => c.value === value)) return;
    const items = entries.map(e => entryToCollectionItem(e, e.id));
    const hits = entries.filter((_, i) => countInItem(items[i], value) > 0);
    let name = sanitizeVarName(manualName || 'value');
    for (let i = 2; candidates.some(c => c.name.toLowerCase() === name.toLowerCase()); i++) name = `${sanitizeVarName(manualName || 'value')}${i}`;
    setCandidates(list => [...list, {
      id: `m${list.length}-${Date.now()}`, value, name, kind: 'custom', reason: hits.length ? 'added by you' : 'added by you (not found in the selection)',
      occurrences: hits.map(e => ({ entryId: e.id, place: 'url' as const })), secret: false, mode: 'env', enabled: true,
    }]);
    setManualValue(''); setManualName('');
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60" role="dialog" aria-label="Import captured requests" data-testid="capture-import-modal">
      <div className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-[760px] max-w-[94vw] max-h-[90vh] flex flex-col">
        <div className="px-5 pt-4 pb-2">
          <h3 className="text-sm font-semibold text-slate-200">{title ?? `Import ${entries.length} captured request${entries.length === 1 ? '' : 's'}`}</h3>
          <p className="text-xs text-slate-500 mt-1">Choose the values to replace by variables. Nothing is changed until you confirm.</p>
        </div>

        <div className="px-5 pb-3 overflow-y-auto space-y-4 min-h-0">
          <section>
            <div className="flex items-center gap-2 mb-1.5">
              <h4 className="text-xs font-semibold text-slate-300">Variables <span className="text-slate-500 font-normal">({enabled.length} of {candidates.length} kept)</span></h4>
              <button className="ml-auto text-[11px] text-slate-400 hover:text-slate-200" onClick={() => setCandidates(l => l.map(c => ({ ...c, enabled: true })))}>All</button>
              <button className="text-[11px] text-slate-400 hover:text-slate-200" onClick={() => setCandidates(l => l.map(c => ({ ...c, enabled: false })))}>None</button>
              <button className="text-[11px] text-slate-400 hover:text-slate-200" onClick={() => setReveal(v => !v)}>{reveal ? 'Hide secrets' : 'Show secrets'}</button>
            </div>
            {candidates.length === 0 && <p className="text-xs text-slate-500 italic py-2">No token, identifier or repeated value found. You can add one below.</p>}
            <ul className="space-y-1.5">
              {candidates.map(c => {
                const err = nameError(c);
                const requests = new Set(c.occurrences.map(o => o.entryId)).size;
                return (
                  <li key={c.id} className={`rounded border px-2.5 py-1.5 ${c.enabled ? 'border-slate-600 bg-slate-800/60' : 'border-slate-800 opacity-60'}`} data-testid="capture-candidate">
                    <div className="flex items-center gap-2">
                      <input type="checkbox" checked={c.enabled} onChange={e => patch(c.id, { enabled: e.target.checked })} aria-label={`Replace ${c.name}`} />
                      <code className="text-[11px] text-orange-300 font-mono truncate flex-1 min-w-0" title={c.secret && !reveal ? 'Secret value' : c.value}>{mask(c, reveal)}</code>
                      <span className="text-[10px] text-slate-500 shrink-0">{requests} request{requests === 1 ? '' : 's'}</span>
                    </div>
                    <div className="flex items-center gap-2 mt-1 pl-6">
                      <span className="text-slate-500 text-xs">{'{{'}</span>
                      <input
                        value={c.name} onChange={e => patch(c.id, { name: e.target.value })} aria-label={`Variable name for ${mask(c, false)}`} spellCheck={false}
                        className={`w-40 bg-slate-700 border rounded px-1.5 py-0.5 text-xs font-mono text-slate-100 focus:outline-none ${err ? 'border-red-500' : 'border-slate-600 focus:border-orange-500'}`}
                      />
                      <span className="text-slate-500 text-xs">{'}}'}</span>
                      <select
                        value={c.mode} onChange={e => patch(c.id, { mode: e.target.value as CandidateMode })} aria-label={`How to fill ${c.name}`}
                        className="bg-slate-700 border border-slate-600 rounded px-1.5 py-0.5 text-xs text-slate-200 focus:outline-none"
                      >
                        <option value="env">{MODE_LABEL.env}</option>
                        <option value="secret">{MODE_LABEL.secret}</option>
                        <option value="capture" disabled={!c.source}>{MODE_LABEL.capture}{c.source ? '' : ' (no earlier response has it)'}</option>
                      </select>
                      <span className="text-[10px] text-slate-500 truncate flex-1 min-w-0">{err ?? c.reason}</span>
                      {onRulesChange && c.kind !== 'host' && c.occurrences.some(o => o.key) && !err && (
                        <button onClick={() => remember(c)} title="Propose this variable for this field every time" className="text-[10px] text-slate-400 hover:text-orange-300 shrink-0">Remember</button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="flex items-center gap-2 mt-2">
              <input value={manualValue} onChange={e => setManualValue(e.target.value)} placeholder="Another value to replace everywhere…" spellCheck={false}
                className="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs font-mono text-slate-100 focus:outline-none focus:border-orange-500" aria-label="Value to add" />
              <input value={manualName} onChange={e => setManualName(e.target.value)} placeholder="name" spellCheck={false}
                className="w-32 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs font-mono text-slate-100 focus:outline-none focus:border-orange-500" aria-label="Name of the value to add" />
              <button onClick={addManual} disabled={!manualValue.trim()} className="px-2.5 py-1 bg-slate-700 hover:bg-slate-600 disabled:opacity-40 border border-slate-500 text-slate-200 text-xs rounded">Add</button>
            </div>
            {onRulesChange && (
              <div className="mt-2">
                <button onClick={() => setShowRules(v => !v)} className="text-[11px] text-slate-400 hover:text-slate-200">
                  {showRules ? '▾' : '▸'} Saved rules ({rules.length})
                </button>
                {showRules && (
                  <ul className="mt-1 space-y-1" data-testid="capture-rules">
                    {rules.length === 0 && <li className="text-[11px] text-slate-500 italic">None yet. Use “Remember” on a proposal to keep it for next time.</li>}
                    {rules.map(r => (
                      <li key={r.id} className="flex items-center gap-2 text-[11px] text-slate-300">
                        <input type="checkbox" checked={r.enabled} aria-label={`Rule ${r.key}`} onChange={e => onRulesChange(rules.map(x => (x.id === r.id ? { ...x, enabled: e.target.checked } : x)))} />
                        <span className="flex-1 min-w-0 truncate font-mono">{describeRule(r)}</span>
                        <button onClick={() => onRulesChange(rules.filter(x => x.id !== r.id))} aria-label={`Delete rule ${r.key}`} className="text-slate-500 hover:text-red-400">Delete</button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          {needsEnv && (
            <section>
              <h4 className="text-xs font-semibold text-slate-300 mb-1.5">Store the values in</h4>
              <div className="flex items-center gap-2">
                <select value={environmentId} onChange={e => setEnvironmentId(e.target.value)} aria-label="Environment"
                  className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-200 focus:outline-none">
                  {environments.map(env => <option key={env._id} value={env._id}>{env.name}</option>)}
                  <option value="new">New environment…</option>
                </select>
                {environmentId === 'new' && (
                  <input value={newEnvName} onChange={e => setNewEnvName(e.target.value)} aria-label="New environment name"
                    className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500" />
                )}
              </div>
              {collisions.length > 0 && (
                <p className="text-[11px] text-amber-400 mt-1.5" role="alert">
                  This environment already has {collisions.map(n => `“${n}”`).join(', ')} with another value: importing replaces it. Rename the variable or pick another environment to keep it.
                </p>
              )}
            </section>
          )}

          {!isCollection && (
          <section>
            <h4 className="text-xs font-semibold text-slate-300 mb-1.5">Options <span className="text-slate-500 font-normal">(optional)</span></h4>
            <label className="flex items-start gap-2 text-xs text-slate-300 mb-1.5">
              <input type="checkbox" className="mt-0.5" checked={dropBrowserHeaders} onChange={e => setDropBrowserHeaders(e.target.checked)} />
              <span>Remove browser headers <span className="text-slate-500">— User-Agent, Accept-Language/Encoding, Sec-*, Referer, Origin and the like, and Accept when it is only a browser default. Content-Type, a specific Accept and custom headers stay.</span></span>
            </label>
            <label className={`flex items-start gap-2 text-xs ${withResponse ? 'text-slate-300' : 'text-slate-600'}`}>
              <input type="checkbox" className="mt-0.5" checked={assertions} disabled={!withResponse} onChange={e => setAssertions(e.target.checked)} />
              <span>Add assertions to each request <span className="text-slate-500">— status, content type, a time limit and the type of each field. Values are never copied.</span></span>
            </label>
            <label className={`flex items-start gap-2 text-xs mt-1.5 ${groups ? 'text-slate-300' : 'text-slate-600'}`}>
              <input type="checkbox" className="mt-0.5" checked={schemas} disabled={!groups} onChange={e => setSchemas(e.target.checked)} />
              <span>Add a response schema and link it <span className="text-slate-500">— one per endpoint and status ({groups} found); calls to the same endpoint feed the same schema.</span></span>
            </label>
          </section>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-700 flex items-center gap-3">
          {!isCollection && <label className="text-xs text-slate-400 flex items-center gap-2">
            Into
            <select value={target} onChange={e => setTarget(e.target.value)} aria-label="Target collection"
              className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-200 focus:outline-none">
              <option value="">A new collection</option>
              {collections.map(c => <option key={c._id} value={c._id}>{c.info.name}</option>)}
            </select>
          </label>}
          <button onClick={onCancel} disabled={busy} className="ml-auto px-3 py-1.5 text-xs text-slate-300 hover:text-white">Cancel</button>
          <button
            onClick={() => onConfirm({ targetCollectionId: target, candidates, environmentId, newEnvName: newEnvName.trim() || 'Capture', assertions, schemas, dropBrowserHeaders })}
            disabled={invalid || busy}
            className="px-4 py-1.5 bg-orange-600 hover:bg-orange-500 disabled:bg-orange-900 disabled:text-orange-300 text-white text-xs font-semibold rounded"
          >
            {busy ? (isCollection ? 'Applying…' : 'Importing…') : isCollection ? `Replace in ${entries.length} request${entries.length === 1 ? '' : 's'}` : `Import ${entries.length} request${entries.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  );
}
