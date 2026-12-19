import { useMemo, useState } from 'react';
import { useApp } from '../store';
import { useToast } from './Toast';
import type { AppCollection } from '../types';
import { baseOf, getSpecSlot, setPendingSpec, setSpecSource, type SpecSlot } from '../utils/specMemory';
import { checkSpecUpdate, describeSummary, summarizeChanges, type SpecCheck } from '../utils/specUpdates';
import { newOperations, withNewOperations } from '../utils/specSync';
import SpecChangesView from './SpecChangesView';

interface Props {
  collection: AppCollection;
  workspaceId: string;
  slot: SpecSlot | undefined;
}

const isHttpUrl = (v: string) => /^https?:\/\//i.test(v);
const when = (t: number) => (t ? new Date(t).toLocaleString() : '');

/**
 * Where this collection's specification comes from, and whether that source has a newer version.
 * Looking never changes the collection: a newer version is kept aside and compared with the one the collection was built from.
 */
export default function SpecUpdates({ collection, workspaceId, slot }: Props) {
  const [url, setUrl] = useState(slot?.source?.url ?? '');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<SpecCheck | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const { dispatch } = useApp();
  const toast = useToast();

  // What the newer version adds and the collection lacks (a request the user already made for it does not count).
  const { news, newsError } = useMemo(() => {
    if (!slot?.pending) return { news: [], newsError: null };
    try { return { news: newOperations(baseOf(slot).text, slot.pending.text, collection), newsError: null }; } catch (e) { return { news: [], newsError: e instanceof Error ? e.message : String(e) }; }
  }, [slot, collection]);

  if (!slot) {
    return <p className="text-[11px] text-slate-500">Load or import an OpenAPI specification first: its source address can then be checked for updates.</p>;
  }

  const source = slot.source ?? {};
  const pending = slot.pending;
  const pendingSummary = pending ? (() => { try { return summarizeChanges(baseOf(slot).text, pending.text); } catch { return null; } })() : null;

  function commitUrl(value: string): boolean {
    const v = value.trim();
    if (v && !isHttpUrl(v)) { setUrlError('Use an http:// or https:// address.'); return false; }
    setUrlError(null);
    if ((source.url ?? '') === v) return true;
    const { url: _old, ...rest } = source;
    void _old;
    setSpecSource(workspaceId, collection._id, v ? { ...rest, url: v } : rest);
    setPendingSpec(workspaceId, collection._id, undefined); // it came from the previous address
    setResult(null);
    return true;
  }

  function addNew() {
    if (!pending) return;
    const ids = news.map(o => o.id).filter(id => !unticked.has(id));
    try {
      const { collection: next, added, literalAddress } = withNewOperations(collection, pending.text, ids, source);
      if (added === 0) { toast.warning('No request could be built for the selected operations.'); return; }
      dispatch({ type: 'UPDATE_COLLECTION', payload: next });
      setUnticked(new Set());
      toast.success(`${added} request${added === 1 ? '' : 's'} added to "${collection.info.name}". Nothing else was changed.`);
      if (literalAddress > 0) toast.warning(`${literalAddress} new request${literalAddress === 1 ? ' has' : 's have'} a fixed server address (no variable could be applied): check ${literalAddress === 1 ? 'it' : 'them'} before sending.`, 10000);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  async function check() {
    if (!commitUrl(url)) return;
    setChecking(true);
    setResult(await checkSpecUpdate(workspaceId, collection._id));
    setChecking(false);
  }

  return (
    <section className="space-y-2" aria-label="Specification source">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-slate-400" htmlFor="spec-source-url">Source address</label>
        <input
          id="spec-source-url"
          value={url}
          onChange={e => { setUrl(e.target.value); setUrlError(null); }}
          onBlur={e => commitUrl(e.target.value)}
          spellCheck={false}
          placeholder="https://example.com/openapi.json"
          className="flex-1 min-w-[12rem] bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200 font-mono focus:outline-none focus:border-orange-500"
        />
        <button
          onClick={() => { void check(); }}
          disabled={checking || !url.trim()}
          className="px-3 py-1 rounded bg-slate-700 border border-slate-600 text-xs text-slate-100 hover:bg-slate-600 disabled:opacity-40"
        >
          {checking ? 'Checking…' : 'Check for updates'}
        </button>
      </div>
      {urlError && <p role="alert" className="text-xs text-red-400">{urlError}</p>}
      <label className="flex items-center gap-2 text-xs text-slate-400">
        <input
          type="checkbox"
          checked={!!source.checkOnStart}
          disabled={!url.trim()}
          onChange={e => {
            if (!commitUrl(url)) return;
            const current = getSpecSlot(workspaceId, collection._id)?.source ?? {};
            setSpecSource(workspaceId, collection._id, { ...current, checkOnStart: e.target.checked || undefined });
          }}
        />
        Check when the app starts
      </label>

      {result?.status === 'unchanged' && !pending && <p role="status" className="text-xs text-emerald-400">Up to date: the source has no change since {when(baseOf(slot).savedAt)}.</p>}
      {result?.status === 'error' && <p role="alert" className="text-xs text-red-400">Could not check: {result.message}</p>}

      {pending && (
        <div role="status" className="rounded border border-amber-700/60 bg-amber-900/20 px-3 py-2 space-y-2">
          <p className="text-xs text-amber-300">
            A newer version of the specification was found{pending.savedAt ? ` (${when(pending.savedAt)})` : ''}
            {pendingSummary ? `: ${describeSummary(pendingSummary)}${pendingSummary.breaking ? `, ${pendingSummary.breaking} breaking` : ''}` : ''}.
            Your existing requests have not been changed.
          </p>
          {newsError && <p role="alert" className="text-xs text-red-400">The new operations could not be listed: {newsError}</p>}
          {news.length > 0 && (
            <div className="space-y-1" role="group" aria-label="New operations">
              <p className="text-xs text-slate-300">New in the specification, without a request in this collection:</p>
              <ul className="space-y-0.5">
                {news.map(o => (
                  <li key={o.id}>
                    <label className="flex items-center gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={!unticked.has(o.id)}
                        onChange={e => setUnticked(prev => { const n = new Set(prev); if (e.target.checked) n.delete(o.id); else n.add(o.id); return n; })}
                      />
                      <span className="font-mono text-slate-400 w-14 shrink-0">{o.method}</span>
                      <span className="font-mono">{o.path}</span>
                      {o.tag && <span className="text-slate-500">· {o.tag}</span>}
                    </label>
                  </li>
                ))}
              </ul>
              <button
                onClick={addNew}
                disabled={news.every(o => unticked.has(o.id))}
                className="px-3 py-1 rounded bg-orange-600 hover:bg-orange-500 text-xs text-white disabled:opacity-40"
              >
                Add the selected requests
              </button>
              <p className="text-[11px] text-slate-500">They are built like the import built the others (same address rewrites) and go into the folder of their tag (found wherever you moved it). Existing requests are not touched.</p>
            </div>
          )}
          <button onClick={() => setShowDetails(v => !v)} aria-expanded={showDetails} className="text-xs text-slate-300 underline hover:text-slate-100">
            {showDetails ? 'Hide the changes' : 'Show the changes'}
          </button>
          {showDetails && (
            <SpecChangesView collection={collection} specText={pending.text} slot={{ current: pending, previous: baseOf(slot) }} />
          )}
        </div>
      )}
    </section>
  );
}
