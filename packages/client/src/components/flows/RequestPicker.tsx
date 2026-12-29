import { useMemo, useState } from 'react';
import type { AppCollection } from '../../types';
import { listRequests, type PickedRequest } from '../../utils/flowRequests';
import { fieldClass } from './flowUi';

const MAX_SHOWN = 200;

/** Every request of the workspace, with a search on its name, its folder and its collection. */
export default function RequestPicker({ collections, onPick }: { collections: AppCollection[]; onPick: (r: PickedRequest) => void }) {
  const [search, setSearch] = useState('');
  const all = useMemo(() => listRequests(collections), [collections]);
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = all.filter(r => words.every(w => `${r.name} ${r.where} ${r.method}`.toLowerCase().includes(w)));
  return (
    <div className="space-y-1" data-testid="request-picker">
      <input autoFocus aria-label="Search requests" className={fieldClass} placeholder="Search requests…" value={search} onChange={e => setSearch(e.target.value)} />
      <ul className="max-h-64 overflow-y-auto rounded border border-slate-700">
        {found.length === 0 && <li className="px-2 py-2 text-[11px] text-slate-500">{all.length === 0 ? 'This workspace has no request yet.' : 'No request matches.'}</li>}
        {found.slice(0, MAX_SHOWN).map(r => (
          <li key={`${r.collectionId} ${r.requestId}`}>
            <button type="button" className="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-slate-700" onClick={() => onPick(r)}>
              <span className="w-12 shrink-0 truncate text-[10px] font-bold text-orange-400">{r.method}</span>
              <span className="min-w-0"><span className="block truncate text-xs text-slate-200">{r.name}</span><span className="block truncate text-[10px] text-slate-500">{r.where}</span></span>
            </button>
          </li>
        ))}
        {found.length > MAX_SHOWN && <li className="px-2 py-1 text-[11px] text-slate-500">{found.length - MAX_SHOWN} more: search to narrow the list.</li>}
      </ul>
    </div>
  );
}
