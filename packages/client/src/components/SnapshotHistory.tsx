import { useState, useEffect, useCallback } from 'react';
import { useApp } from '../store';
import * as StorageDriver from '../utils/storageDriver';
import { withCurrentTokens } from '../utils/syncGuard';
import * as SnapshotEngine from '../utils/snapshotEngine';
import type { SnapshotDeleteResult } from '../utils/snapshotEngine';
import type { HistoryEntry } from '../types';
import ConfirmModal from './ConfirmModal';

type Notice = { kind: 'error' | 'warning' | 'ok'; text: string };
type Pending = { kind: 'one'; id: string } | { kind: 'all' } | { kind: 'orphans' } | null;

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function describeResult(r: SnapshotDeleteResult, noun: string): Notice {
  const parts = [`Deleted ${plural(r.deleted, noun)}`];
  if (r.kept > 0) parts.push(`${r.kept} kept (used as the sync base)`);
  if (r.failed > 0) parts.push(`${r.failed} could not be deleted`);
  return { kind: r.failed > 0 ? 'warning' : 'ok', text: `${parts.join(', ')}.` };
}

/** Snapshot history of the active workspace: restore, delete, clean up orphaned files. */
export default function SnapshotHistory() {
  const { state, dispatch } = useApp();
  const workspaceId = state.activeWorkspaceId;

  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [orphanCount, setOrphanCount] = useState(0);
  const [baseId, setBaseId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setEntries(await SnapshotEngine.listHistory(workspaceId));
    try {
      setOrphanCount((await SnapshotEngine.findOrphanSnapshots(workspaceId)).length);
    } catch {
      setOrphanCount(0); // unreadable index or sync config: never offer a cleanup we cannot do safely
    }
    try {
      setBaseId((await StorageDriver.readSyncConfig(workspaceId))?.metadata?.lastMergeBaseSnapshotId ?? null);
    } catch {
      setBaseId(null);
    }
    setLoading(false);
  }, [workspaceId]);

  useEffect(() => { load(); }, [load]);

  async function handleRestore(snapshotId: string) {
    setRestoring(snapshotId);
    setNotice(null);
    try {
      const snap = await SnapshotEngine.loadSnapshot(workspaceId, snapshotId);
      if (!snap) {
        setNotice({ kind: 'error', text: 'This snapshot file is not available on this computer, so it cannot be restored.' });
        return;
      }
      const data = withCurrentTokens(workspaceId, snap.data); // the OAuth tokens it holds may have been used since
      dispatch({ type: 'RESTORE_SNAPSHOT', payload: data });
      await StorageDriver.writeWorkspace(workspaceId, data);
      const undecryptable = StorageDriver.countUndecryptableSecrets(snap.data);
      setNotice(undecryptable > 0
        ? { kind: 'warning', text: `Snapshot restored, but ${plural(undecryptable, 'secret value')} could not be decrypted on this computer (encrypted on another computer or account). Re-enter them in the environments or the database connections.` }
        : { kind: 'ok', text: 'Snapshot restored.' });
    } catch (err) {
      setNotice({ kind: 'error', text: `Could not restore this snapshot: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setRestoring(null);
    }
  }

  async function runConfirmed() {
    const action = pending;
    setPending(null);
    if (!action) return;
    setBusy(true);
    setNotice(null);
    try {
      if (action.kind === 'one') {
        setNotice(describeResult(await SnapshotEngine.deleteSnapshots(workspaceId, [action.id]), 'snapshot'));
        setExpanded(null);
      } else if (action.kind === 'all') {
        setNotice(describeResult(await SnapshotEngine.deleteAllSnapshots(workspaceId), 'snapshot file'));
        setExpanded(null);
      } else {
        setNotice(describeResult(await SnapshotEngine.cleanupOrphanSnapshots(workspaceId), 'orphaned file'));
      }
    } catch (err) {
      setNotice({ kind: 'error', text: `Nothing was deleted: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setBusy(false);
      await load();
    }
  }

  if (loading) return <div className="py-8 text-center text-xs text-slate-500">Loading history…</div>;

  if (entries.length === 0 && orphanCount === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-center text-slate-500 gap-2">
        <span className="text-3xl">🕑</span>
        {notice && <p role="status" className="text-xs text-emerald-300">{notice.text}</p>}
        <p className="text-sm font-medium text-slate-400">No history yet</p>
        <p className="text-xs max-w-xs">Snapshots are created automatically every time you save. Make a change to the active workspace to start tracking.</p>
      </div>
    );
  }

  const disabled = busy || restoring !== null;

  return (
    <div className="space-y-1.5">
      <div className="flex justify-between items-center mb-2 gap-3">
        <p className="text-xs text-slate-400">{plural(entries.length, 'snapshot')}</p>
        <div className="flex items-center gap-3">
          {orphanCount > 0 && (
            <button
              onClick={() => setPending({ kind: 'orphans' })}
              disabled={disabled}
              className="text-xs text-amber-300 hover:text-amber-200 disabled:opacity-50 transition-colors"
            >
              Clean up {plural(orphanCount, 'orphaned file')}
            </button>
          )}
          {entries.length > 0 && (
            <button
              onClick={() => setPending({ kind: 'all' })}
              disabled={disabled}
              className="text-xs text-red-400 hover:text-red-300 disabled:opacity-50 transition-colors"
            >
              Delete all
            </button>
          )}
          <button onClick={load} disabled={disabled} className="text-xs text-slate-500 hover:text-slate-300 disabled:opacity-50 transition-colors">Refresh</button>
        </div>
      </div>
      {notice && (
        <p
          role={notice.kind === 'ok' ? 'status' : 'alert'}
          className={`text-xs mb-2 ${notice.kind === 'error' ? 'text-red-400' : notice.kind === 'warning' ? 'text-amber-300' : 'text-emerald-300'}`}
        >
          {notice.text}
        </p>
      )}
      {entries.map(entry => (
        <div key={entry.snapshotId} className="border border-slate-800 rounded-lg overflow-hidden">
          <button
            onClick={() => setExpanded(expanded === entry.snapshotId ? null : entry.snapshotId)}
            className="w-full flex items-center justify-between px-3 py-2 hover:bg-slate-800/40 transition-colors text-left"
          >
            <div className="flex-1 min-w-0">
              <p className="text-xs font-medium text-slate-200 truncate">{entry.summary}</p>
              <p className="text-[10px] text-slate-500 mt-0.5">{new Date(entry.timestamp).toLocaleString()} · {plural(entry.collectionsCount, 'collection')}</p>
            </div>
            <span className="text-slate-600 text-xs ml-2">{expanded === entry.snapshotId ? '▲' : '▼'}</span>
          </button>

          {expanded === entry.snapshotId && (
            <div className="px-3 pb-3 pt-0 border-t border-slate-800 bg-slate-900/40">
              <div className="flex gap-2 pt-2">
                <button
                  onClick={() => handleRestore(entry.snapshotId)}
                  disabled={disabled}
                  className="px-3 py-1 text-xs bg-orange-500 hover:bg-orange-400 disabled:opacity-50 text-white rounded transition-colors"
                >
                  {restoring === entry.snapshotId ? 'Restoring…' : 'Restore this snapshot'}
                </button>
                <button
                  onClick={() => setPending({ kind: 'one', id: entry.snapshotId })}
                  disabled={disabled}
                  className="px-3 py-1 text-xs bg-red-700 hover:bg-red-600 disabled:opacity-50 text-white rounded transition-colors"
                >
                  Delete
                </button>
              </div>
            </div>
          )}
        </div>
      ))}

      {pending && (
        <ConfirmModal
          title={pending.kind === 'one' ? 'Delete snapshot' : pending.kind === 'all' ? 'Delete all snapshots' : 'Clean up orphaned files'}
          message={
            pending.kind === 'one' ? (
              <>
                This snapshot will be permanently deleted and can no longer be restored.
                {pending.id === baseId && (
                  <> It is the reference of the next sync merge: without it the merge falls back to the current local data and may treat your local changes as unchanged.</>
                )}
              </>
            ) : pending.kind === 'all' ? (
              <>
                All {plural(entries.length + orphanCount, 'snapshot file')} of this workspace will be permanently deleted.
                {baseId && <> The snapshot used as the sync base is kept.</>}
              </>
            ) : (
              <>
                {plural(orphanCount, 'snapshot file')} no longer listed in the history will be permanently deleted. They cannot be restored from the app.
              </>
            )
          }
          confirmLabel="Delete"
          onConfirm={runConfirmed}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
