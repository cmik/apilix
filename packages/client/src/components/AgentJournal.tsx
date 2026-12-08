import { useCallback, useEffect, useMemo, useState } from 'react';
import { clearJournal, readJournal, subscribeJournal, type JournalEntry } from '../utils/agentSupport';

const OUTCOMES: Record<JournalEntry['outcome'], string> = {
  applied: 'text-green-300 border-green-500/40',
  ok: 'text-slate-400 border-slate-600',
  refused: 'text-orange-300 border-orange-500/40',
  failed: 'text-red-300 border-red-500/40',
};
const SHOWN = 100;
const SELECT = 'bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200';

/** What agents did through MCP: reads, runs and changes. Names and counts only, never values. */
export default function AgentJournal({ workspaces }: { workspaces: { id: string; name: string }[] }) {
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [workspace, setWorkspace] = useState('');
  const [outcome, setOutcome] = useState('');
  const [tool, setTool] = useState('');
  const [limit, setLimit] = useState(SHOWN);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(() => { void readJournal().then(setEntries); }, []);
  useEffect(() => { load(); return subscribeJournal(load); }, [load]);

  const tools = useMemo(() => [...new Set(entries.map((e) => e.tool))].sort(), [entries]);
  const matching = entries.filter((e) => (!workspace || e.workspaceId === workspace) && (!outcome || e.outcome === outcome) && (!tool || e.tool === tool));
  const nameOf = (id?: string) => (id ? workspaces.find((w) => w.id === id)?.name ?? 'deleted workspace' : '');

  return (
    <div className="flex-1 flex flex-col min-h-0 gap-2 p-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <select aria-label="Workspace" value={workspace} onChange={(e) => setWorkspace(e.target.value)} className={SELECT}>
          <option value="">All workspaces</option>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <select aria-label="Tool" value={tool} onChange={(e) => setTool(e.target.value)} className={SELECT}>
          <option value="">All tools</option>
          {tools.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <select aria-label="Result" value={outcome} onChange={(e) => setOutcome(e.target.value)} className={SELECT}>
          <option value="">All results</option>
          {Object.keys(OUTCOMES).map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        <button
          type="button"
          disabled={entries.length === 0}
          onClick={() => { if (!confirming) { setConfirming(true); return; } setConfirming(false); void clearJournal(); }}
          onBlur={() => setConfirming(false)}
          className="rounded bg-red-900/60 px-2 py-1 text-xs text-red-200 hover:bg-red-800/70 disabled:opacity-40"
        >{confirming ? 'Click again to clear' : 'Clear'}</button>
        <span className="text-[11px] text-slate-500 ml-auto" title="Kept in mcp-journal.json in the app data folder. Reads and runs are reported by the MCP server.">{matching.length} of {entries.length} (last 500 kept)</span>
      </div>
      {matching.length === 0 ? <p className="text-xs text-slate-500">Nothing to show.</p> : (
        <ul className="flex-1 min-h-0 overflow-auto rounded border border-slate-700 divide-y divide-slate-800">
          {matching.slice(0, limit).map((e, i) => (
            <li key={`${e.at}-${i}`} className="px-2 py-1.5 text-[11px] text-slate-300">
              <div className="flex items-center gap-2">
                {e.workspaceId && <span className="text-slate-500 truncate">{nameOf(e.workspaceId)}</span>}
                <span className={`rounded border px-1 shrink-0 ${OUTCOMES[e.outcome] ?? OUTCOMES.ok}`}>{e.outcome}</span>
                <span className="font-mono shrink-0">{e.tool}</span>
                <span className="text-slate-500 shrink-0 ml-auto pl-2">{new Date(e.at).toLocaleString()}</span>
              </div>
              {e.changes?.map((c, k) => <div key={k} className="font-mono text-slate-400 break-all">{c}</div>)}
              {e.runs?.map((r, k) => (
                <div key={k} className={`font-mono break-all ${r.error || r.failed > 0 ? 'text-red-300' : 'text-slate-400'}`}>
                  {r.method} {r.host || '(unknown host)'} → {r.status || (r.error ? 'request failed' : '—')} · {r.durationMs} ms · {r.passed} passed, {r.failed} failed
                </div>
              ))}
              {e.error && <div className="text-red-300/80 break-all">{e.error}</div>}
            </li>
          ))}
        </ul>
      )}
      {matching.length > limit && <button type="button" onClick={() => setLimit((n) => n + SHOWN)} className="self-start shrink-0 text-xs text-orange-400 hover:underline">Show more ({matching.length - limit})</button>}
    </div>
  );
}
