import { useMemo, useState } from 'react';
import type { AppCollection, RunPreset } from '../types';
import { addPresetToCollection, listRequestChoices } from '../utils/schedulePresetDraft';
import { MAX_NAME } from '../utils/runPresets';

const btn = 'px-2 py-1 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed';
const btnPrimary = 'px-2 py-1 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed';
const input = 'w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-orange-500';
const label = 'block text-[11px] uppercase tracking-wide text-slate-500 mb-0.5';

/** Inline form to make a run preset (a name, some requests, iterations and delay) for the collection of a schedule. */
export default function SchedulePresetCreator({ collection, newId, onCreate, onCancel }: {
  collection: AppCollection;
  newId: () => string;
  /** Called with the collection holding the new preset, and the preset. */
  onCreate: (collection: AppCollection, preset: RunPreset) => void;
  onCancel: () => void;
}) {
  const choices = useMemo(() => listRequestChoices(collection.item), [collection.item]);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [iterations, setIterations] = useState('1');
  const [delay, setDelay] = useState('0');
  const [error, setError] = useState<string | null>(null);

  const q = filter.trim().toLowerCase();
  const shown = q ? choices.filter(c => c.name.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q)) : choices;
  const toggle = (id: string) => setPicked(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  function submit() {
    const res = addPresetToCollection(collection, { name, requestIds: [...picked], iterations: Number(iterations === '' ? 1 : iterations), delay: Number(delay === '' ? 0 : delay) }, newId());
    if (!res.ok) { setError(res.error); return; }
    onCreate(res.collection, res.preset);
  }

  return (
    <div
      className="col-span-2 border border-slate-700 rounded p-3 space-y-2 bg-slate-950/50" role="group" aria-label="New run preset" data-testid="preset-creator"
      onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); onCancel(); }
        else if (e.key === 'Enter' && (e.target as HTMLElement).id === 'preset-name') { e.preventDefault(); submit(); }
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-3">
        <div className="col-span-full">
          <label className={label} htmlFor="preset-name">Preset name</label>
          <input id="preset-name" className={input} value={name} maxLength={MAX_NAME} onChange={e => { setName(e.target.value); setError(null); }} placeholder="Smoke tests" autoFocus />
        </div>
        <div>
          <label className={label} htmlFor="preset-iterations">Iterations</label>
          <input id="preset-iterations" type="number" min={1} max={100} className={input} value={iterations} onChange={e => setIterations(e.target.value)} />
        </div>
        <div>
          <label className={label} htmlFor="preset-delay">Delay between requests (ms)</label>
          <input id="preset-delay" type="number" min={0} max={5000} className={input} value={delay} onChange={e => setDelay(e.target.value)} />
        </div>
      </div>

      <div>
        <div className="flex items-center gap-2 mb-1">
          <span className={`${label} !mb-0`}>Requests ({picked.size} of {choices.length})</span>
          <input aria-label="Filter requests" className={`${input} !w-40`} value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter" />
          <button type="button" className={btn} onClick={() => setPicked(prev => new Set([...prev, ...shown.map(c => c.id)]))}>Select {q ? 'shown' : 'all'}</button>
          <button type="button" className={btn} onClick={() => setPicked(prev => { const next = new Set(prev); shown.forEach(c => next.delete(c.id)); return next; })}>Clear {q ? 'shown' : 'all'}</button>
        </div>
        <div className="max-h-48 overflow-y-auto border border-slate-800 rounded divide-y divide-slate-800">
          {choices.length === 0 && <p className="p-2 text-xs text-slate-500">This collection has no request yet.</p>}
          {choices.length > 0 && shown.length === 0 && <p className="p-2 text-xs text-slate-500">No request matches.</p>}
          {shown.map(c => (
            <label key={c.id} className="flex items-center gap-2 px-2 py-1 text-xs text-slate-300 hover:bg-slate-900 cursor-pointer">
              <input type="checkbox" checked={picked.has(c.id)} onChange={() => { toggle(c.id); setError(null); }} />
              <span className="truncate">{c.name}</span>
              {c.folder && <span className="text-[10px] text-slate-500 truncate">{c.folder}</span>}
            </label>
          ))}
        </div>
      </div>

      {error && <p className="text-[11px] text-red-400" role="alert">{error}</p>}
      <p className="text-[11px] text-slate-500">The preset is stored in the collection when you save the schedule, so the Runner and the CLI can use it too. Requests run in the order of the collection.</p>
      <div className="flex justify-end gap-2">
        <button type="button" className={btn} onClick={onCancel}>Cancel</button>
        <button type="button" className={btnPrimary} onClick={submit}>Save preset</button>
      </div>
    </div>
  );
}
