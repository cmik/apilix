import { useState } from 'react';
import type { AppCollection } from '../types';
import { baseOf, getSpecSlot, setPendingSpec, setSpecSource, type SpecSlot } from '../utils/specMemory';
import { checkSpecUpdate, describeSummary, summarizeChanges, type SpecCheck } from '../utils/specUpdates';
import SpecChangesView from './SpecChangesView';
import SpecReview from './SpecReview';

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
            Your existing requests have not been changed yet.
          </p>
          <SpecReview collection={collection} workspaceId={workspaceId} slot={{ ...slot, pending }} />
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
