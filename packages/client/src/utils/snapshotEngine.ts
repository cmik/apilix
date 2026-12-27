/**
 * Snapshot Engine
 *
 * Creates and manages point-in-time snapshots of workspace data.
 * Snapshots are stored via StorageDriver at:
 *   userData/workspaces/{workspaceId}/snapshots/{snapshotId}.json
 *   userData/workspaces/{workspaceId}/history.json  ← index
 *
 * A ring-buffer of MAX_SNAPSHOTS is maintained per workspace.
 * Oldest entries are pruned automatically, files included (except the snapshot
 * the sync merge uses as its base).
 */

import type { WorkspaceData, HistoryEntry, WorkspaceSnapshot } from '../types';
import * as StorageDriver from './storageDriver';
import { generateId } from '../store';

const MAX_SNAPSHOTS = 50;

function hasSecrets(data: WorkspaceData): boolean {
  return (
    data.environments.some(env => env.values.some(v => v.secret)) ||
    Object.values(data.globalVariableMeta ?? {}).some(meta => meta?.secret === true)
  );
}

// ─── Per-workspace serialisation ─────────────────────────────────────────────
// createSnapshot reads, modifies and rewrites history.json. The store's autosave
// and the sync flows can call it at the same time for one workspace, and an
// unserialised pair loses an index entry. Operations on one workspace therefore
// run one after the other.

const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(workspaceId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  queues.set(workspaceId, tail);
  void tail.then(() => {
    if (queues.get(workspaceId) === tail) queues.delete(workspaceId);
  });
  return run;
}

/**
 * Snapshot the three-way sync merge reads back (lastMergeBaseSnapshotId). Deleting
 * it would silently make the next merge treat every local change as unchanged.
 * Returns null when the sync config cannot be read, in which case nothing may be
 * deleted.
 */
async function mergeBaseSnapshotId(workspaceId: string): Promise<string | null | undefined> {
  try {
    const store = await StorageDriver.readSyncConfigStore();
    return store[workspaceId]?.metadata?.lastMergeBaseSnapshotId;
  } catch {
    return null;
  }
}

/** Delete the files of entries that fell out of the index. Never throws. */
async function deletePrunedFiles(workspaceId: string, pruned: HistoryEntry[]): Promise<void> {
  if (pruned.length === 0) return;
  const base = await mergeBaseSnapshotId(workspaceId);
  if (base === null) return;
  for (const entry of pruned) {
    if (entry.snapshotId === base) continue;
    try {
      await StorageDriver.deleteSnapshot(workspaceId, entry.snapshotId);
    } catch {
      // A locked or already-removed file must not fail the save; it stays on disk.
    }
  }
}

/**
 * Create a new snapshot for the given workspace.
 * Called automatically by store.tsx after every debounced save.
 */
export function createSnapshot(
  workspaceId: string,
  data: WorkspaceData,
  summary?: string,
): Promise<string> {
  return enqueue(workspaceId, () => writeSnapshot(workspaceId, data, summary));
}

/** The version both sides of a sync agree on, which the next merge starts from. Kept in the web version too. */
export function createSyncBase(workspaceId: string, data: WorkspaceData, summary: string): Promise<string> {
  return enqueue(workspaceId, () => writeSnapshot(workspaceId, data, summary, true));
}

async function writeSnapshot(
  workspaceId: string,
  data: WorkspaceData,
  summary?: string,
  isSyncBase = false,
): Promise<string> {
  const snapshotId = generateId();
  const timestamp = new Date().toISOString();
  const autoSummary = summary ?? `${data.collections.length} collection(s), auto-save`;

  const encryptedData = hasSecrets(data)
    ? await StorageDriver.encryptWorkspaceSecrets(data)
    : data;
  const snapshot: WorkspaceSnapshot = { snapshotId, timestamp, summary: autoSummary, data: encryptedData };
  await StorageDriver.writeSnapshot(workspaceId, snapshotId, snapshot, isSyncBase);

  // Update history index
  const idx = (await StorageDriver.readHistoryIndex(workspaceId) ?? []) as HistoryEntry[];
  const entry: HistoryEntry = {
    snapshotId,
    timestamp,
    summary: autoSummary,
    collectionsCount: data.collections.length,
  };
  const all = [entry, ...idx];
  const updated = all.slice(0, MAX_SNAPSHOTS);
  // Index first: a crash after this line leaves an orphan file, never a dangling entry.
  await StorageDriver.writeHistoryIndex(workspaceId, updated);
  await deletePrunedFiles(workspaceId, all.slice(MAX_SNAPSHOTS));
  return snapshotId;
}

export interface SnapshotDeleteResult {
  deleted: number;
  failed: number;
  /** Files kept on purpose because the sync merge uses them as its base. */
  kept: number;
}

async function deleteFiles(workspaceId: string, ids: string[], keep: Set<string>): Promise<SnapshotDeleteResult> {
  const result: SnapshotDeleteResult = { deleted: 0, failed: 0, kept: 0 };
  for (const id of ids) {
    if (keep.has(id)) { result.kept++; continue; }
    try {
      if (await StorageDriver.deleteSnapshot(workspaceId, id)) result.deleted++;
      else result.failed++;
    } catch {
      result.failed++;
    }
  }
  return result;
}

/**
 * Delete the given snapshots (index entry first, then file). Deleting the snapshot
 * the sync merge uses as its base is allowed here because the user asked for it.
 */
export function deleteSnapshots(workspaceId: string, ids: string[]): Promise<SnapshotDeleteResult> {
  return enqueue(workspaceId, async () => {
    const idx = (await StorageDriver.readHistoryIndex(workspaceId) ?? []) as HistoryEntry[];
    const drop = new Set(ids);
    await StorageDriver.writeHistoryIndex(workspaceId, idx.filter(e => !drop.has(e.snapshotId)));
    return deleteFiles(workspaceId, ids, new Set());
  });
}

/**
 * Delete every snapshot of a workspace, except the sync merge base (kept so the next
 * sync does not lose its reference; it can be deleted on its own).
 */
export function deleteAllSnapshots(workspaceId: string): Promise<SnapshotDeleteResult> {
  return enqueue(workspaceId, async () => {
    const base = await mergeBaseSnapshotId(workspaceId);
    if (base === null) throw new Error('The sync configuration could not be read, so no snapshot was deleted.');
    const files = await StorageDriver.listSnapshotIds(workspaceId);
    const idx = (await StorageDriver.readHistoryIndex(workspaceId) ?? []) as HistoryEntry[];
    const ids = [...new Set([...files, ...idx.map(e => e.snapshotId)])];
    await StorageDriver.writeHistoryIndex(workspaceId, idx.filter(e => e.snapshotId === base));
    return deleteFiles(workspaceId, ids, new Set(base ? [base] : []));
  });
}

async function orphanIds(workspaceId: string): Promise<string[]> {
  const base = await mergeBaseSnapshotId(workspaceId);
  if (base === null) throw new Error('The sync configuration could not be read.');
  const files = await StorageDriver.listSnapshotIds(workspaceId);
  if (files.length === 0) return [];
  const raw = await StorageDriver.readHistoryIndex(workspaceId);
  // Without a readable index every file would look orphaned: refuse rather than guess.
  if (!Array.isArray(raw)) throw new Error('The history index is missing or unreadable, so orphaned files cannot be told apart.');
  const indexed = new Set((raw as HistoryEntry[]).map(e => e.snapshotId));
  return files.filter(id => !indexed.has(id) && id !== base);
}

/** Snapshot files on disk that the history index no longer lists. */
export function findOrphanSnapshots(workspaceId: string): Promise<string[]> {
  return enqueue(workspaceId, () => orphanIds(workspaceId));
}

/** Delete the files the history index no longer lists. */
export function cleanupOrphanSnapshots(workspaceId: string): Promise<SnapshotDeleteResult> {
  return enqueue(workspaceId, async () => deleteFiles(workspaceId, await orphanIds(workspaceId), new Set()));
}

/**
 * Retrieve the ordered history index (newest first).
 */
export async function listHistory(workspaceId: string): Promise<HistoryEntry[]> {
  const raw = await StorageDriver.readHistoryIndex(workspaceId);
  return (raw as HistoryEntry[] | null) ?? [];
}

/**
 * Load a specific snapshot by id.
 */
export async function loadSnapshot(
  workspaceId: string,
  snapshotId: string,
): Promise<WorkspaceSnapshot | null> {
  const raw = await StorageDriver.readSnapshot(workspaceId, snapshotId) as WorkspaceSnapshot | null;
  if (!raw) return null;
  return {
    ...raw,
    data: await StorageDriver.decryptWorkspaceSecrets(raw.data),
  };
}

/**
 * Produce a simple structural diff between two WorkspaceData instances.
 * Returns human-readable lines describing what changed.
 */
export function diffSnapshots(a: WorkspaceData, b: WorkspaceData): string[] {
  const lines: string[] = [];

  const aColIds = new Set(a.collections.map(c => c._id));
  const bColIds = new Set(b.collections.map(c => c._id));
  const aColMap = new Map(a.collections.map(c => [c._id, c]));
  const bColMap = new Map(b.collections.map(c => [c._id, c]));

  for (const id of bColIds) {
    if (!aColIds.has(id)) {
      lines.push(`+ Collection added: ${bColMap.get(id)!.info.name}`);
    }
  }
  for (const id of aColIds) {
    if (!bColIds.has(id)) {
      lines.push(`- Collection removed: ${aColMap.get(id)!.info.name}`);
    }
  }
  for (const id of aColIds) {
    if (bColIds.has(id)) {
      const ac = aColMap.get(id)!;
      const bc = bColMap.get(id)!;
      if (ac.info.name !== bc.info.name) lines.push(`~ Collection renamed: ${ac.info.name} → ${bc.info.name}`);
      const aItems = JSON.stringify(ac.item ?? []);
      const bItems = JSON.stringify(bc.item ?? []);
      if (aItems !== bItems) lines.push(`~ Collection modified: ${bc.info.name}`);
    }
  }

  const aEnvIds = new Set(a.environments.map(e => e._id));
  const bEnvMap = new Map(b.environments.map(e => [e._id, e]));
  for (const [id, env] of bEnvMap) {
    if (!aEnvIds.has(id)) lines.push(`+ Environment added: ${env.name}`);
  }
  for (const env of a.environments) {
    if (!bEnvMap.has(env._id)) lines.push(`- Environment removed: ${env.name}`);
  }

  if (lines.length === 0) lines.push('No structural changes detected');
  return lines;
}
