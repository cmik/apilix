import { useMemo, useState } from 'react';
import { useApp } from '../store';
import type { AppCollection } from '../types';
import { MAX_SPEC_CHARS, requestForOperation, withAddedRequest } from '../utils/openApiCoverage';
import { addedOperations, changesToMarkdown, diffSpecTexts, impactOnCollection, type ChangeSeverity } from '../utils/specChanges';
import type { SpecSlot } from '../utils/specMemory';
import { useToast } from './Toast';

interface Props {
  collection: AppCollection;
  /** The specification loaded above: the newer version. */
  specText: string;
  slot: SpecSlot | undefined;
}

const SEVERITY_LABEL: Record<ChangeSeverity, string> = { breaking: 'Breaking', warning: 'Warning', info: 'Other' };
const SEVERITY_STYLE: Record<ChangeSeverity, string> = {
  breaking: 'bg-red-800/60 text-red-300',
  warning: 'bg-amber-800/60 text-amber-300',
  info: 'bg-slate-700 text-slate-300',
};

/** What changed between an older version of the specification and the one loaded above, and what it means for this collection. */
export default function SpecChangesView({ collection, specText, slot }: Props) {
  const { dispatch } = useApp();
  const toast = useToast();
  const [otherText, setOtherText] = useState('');
  const [otherName, setOtherName] = useState('');
  const [swapped, setSwapped] = useState(false);
  const [shown, setShown] = useState<Record<ChangeSeverity, boolean>>({ breaking: true, warning: true, info: false });

  // The older version is the one the user loaded here, else the one the current one replaced.
  const older = otherText.trim() ? { text: otherText, label: otherName || 'the pasted version' } : slot?.previous ? { text: slot.previous.text, label: slot.previous.name || 'the previous version' } : undefined;
  const [from, to] = older ? (swapped ? [specText, older.text] : [older.text, specText]) : ['', ''];

  const { diff, impacts, added, error } = useMemo(() => {
    if (!from.trim() || !to.trim()) return { diff: null, impacts: [], added: [], error: null };
    try {
      const d = diffSpecTexts(from, to);
      return { diff: d, impacts: impactOnCollection(d, from, collection), added: addedOperations(d, to, collection), error: null };
    } catch (e) {
      return { diff: null, impacts: [], added: [], error: e instanceof Error ? e.message : String(e) };
    }
  }, [from, to, collection]);

  async function loadOther(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_SPEC_CHARS) { toast.error('The specification is too large (over 5 MB).'); return; }
    setOtherText(await file.text());
    setOtherName(file.name);
  }

  function createRequest(method: string, path: string) {
    try {
      const item = requestForOperation(to, method, path);
      if (!item) { toast.error(`No request could be built for ${method} ${path}.`); return; }
      dispatch({ type: 'UPDATE_COLLECTION', payload: withAddedRequest(collection, item) });
      toast.success(`Request added at the root of "${collection.info.name}".`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  async function copy() {
    if (!diff) return;
    try {
      await navigator.clipboard.writeText(changesToMarkdown(diff, impacts));
      toast.success('Changes copied as Markdown.');
    } catch {
      toast.error('The clipboard is not available.');
    }
  }

  const items = diff ? diff.changes.map((c, i) => ({ c, i })).filter(x => shown[x.c.severity]) : [];
  const uncoveredAdded = added.filter(a => !a.covered);
  const touched = diff ? diff.changes.filter((c, i) => c.severity === 'breaking' && impacts[i]?.length).length : 0;

  return (
    <div className="space-y-3">
      <section className="space-y-2 text-xs text-slate-300">
        <div className="flex flex-wrap items-center gap-3">
          <span>{older ? <>Comparing <b className="text-slate-100">{swapped ? 'the loaded specification' : older.label}</b> → <b className="text-slate-100">{swapped ? older.label : 'the loaded specification'}</b></> : 'Compare the loaded specification with an older version.'}</span>
          <label className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700 cursor-pointer">
            Another version…
            <input type="file" accept=".json,.yaml,.yml,application/json" className="hidden" aria-label="Older specification file" onChange={e => { void loadOther(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
          {older && <button onClick={() => setSwapped(s => !s)} className="px-2 py-1 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700">Swap</button>}
        </div>
        {!older && <p className="text-slate-500">When you load another version here, the one it replaces is kept and compared automatically.</p>}
        <textarea
          value={otherText}
          onChange={e => { setOtherText(e.target.value); setOtherName(''); }}
          spellCheck={false}
          rows={2}
          placeholder="…or paste the older version here"
          aria-label="Older specification text"
          className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-200 font-mono focus:outline-none focus:border-orange-500"
        />
      </section>

      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      {diff && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-xs">
            <span className={`text-2xl font-semibold ${diff.summary.breaking ? 'text-red-400' : 'text-green-400'}`}>{diff.summary.breaking}</span>
            <span className="text-slate-300">breaking</span>
            <span className="text-amber-400">{diff.summary.warning} warning(s)</span>
            <span className="text-slate-500">{diff.summary.info} other</span>
            {touched > 0 && <span className="text-red-300">{touched} breaking change(s) touch your requests</span>}
            <button onClick={() => void copy()} className="ml-auto px-2 py-0.5 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700">Copy as Markdown</button>
          </div>

          <div className="flex gap-1" role="group" aria-label="Show">
            {(['breaking', 'warning', 'info'] as ChangeSeverity[]).map(s => (
              <button
                key={s}
                onClick={() => setShown(v => ({ ...v, [s]: !v[s] }))}
                aria-pressed={shown[s]}
                className={`px-2 py-0.5 rounded text-xs ${shown[s] ? 'bg-orange-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
              >
                {SEVERITY_LABEL[s]} ({diff.summary[s]})
              </button>
            ))}
          </div>

          {diff.changes.length === 0 && <p className="text-xs text-green-400">No difference in the operations, parameters, bodies or responses.</p>}
          {diff.changes.length > 0 && items.length === 0 && <p className="text-xs text-slate-500">Nothing to show with these filters.</p>}

          {items.length > 0 && (
            <ul className="divide-y divide-slate-800">
              {items.map(({ c, i }) => (
                <li key={i} className="py-1.5 flex items-start gap-2 text-xs">
                  <span className={`px-1.5 py-0.5 rounded font-medium shrink-0 ${SEVERITY_STYLE[c.severity]}`}>{SEVERITY_LABEL[c.severity].toLowerCase()}</span>
                  <span className="text-slate-200 flex-1 min-w-0">
                    <span className="break-all"><span className="text-slate-400">{c.method ?? 'API'}</span> {c.path}</span>
                    {c.location && c.location !== 'operation' && <span className="text-slate-500"> · {c.location}</span>}
                    <span className="block text-slate-400">{c.message}</span>
                    {impacts[i]?.length > 0 && (
                      <span className="block text-red-300">used by: {impacts[i].map(r => r.name).join(', ')}</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {uncoveredAdded.length > 0 && (
            <div className="space-y-1">
              <h3 className="text-xs font-semibold text-slate-300">New operations without a request ({uncoveredAdded.length})</h3>
              <ul className="divide-y divide-slate-800">
                {uncoveredAdded.map(a => (
                  <li key={`${a.method} ${a.path}`} className="py-1.5 flex items-center gap-2 text-xs">
                    <span className="text-slate-400 w-14 shrink-0">{a.method}</span>
                    <span className="text-slate-200 flex-1 min-w-0 break-all">{a.path}</span>
                    <button
                      onClick={() => createRequest(a.method, a.path)}
                      className="shrink-0 px-2 py-0.5 rounded bg-slate-800 border border-slate-600 text-slate-200 hover:bg-slate-700"
                      aria-label={`Create the request for ${a.method} ${a.path}`}
                    >
                      Create the request
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
