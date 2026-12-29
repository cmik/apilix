/**
 * syncEngine — provider-agnostic sync orchestrator.
 *
 * Each adapter implements the { push, pull, getRemoteTimestamp } interface.
 * The engine negotiates conflict resolution between local and remote state.
 */

import type {
  WorkspaceData,
  EncryptedDataEnvelope,
  SyncConfig,
  SyncRemoteState,
  SyncPullResult,
  ConflictPackage,
  MergeResult,
} from '../types';
import { loadSnapshot, listHistory } from './snapshotEngine';
import { countUndecryptableSecrets, looksLikeEncryptedBlob } from './storageDriver';
import { mergeWorkspaces, untested } from './merge/workspaceMerge';
import { deepEqual } from './merge/workspaceDiffer';
import { filledFrom, loadedShape } from './loadedShape';
import { takeLatestTokens, withLatestTokens } from './oauthTokens';
import { receiveSynced, toWire } from './scriptQuarantine';
import { StaleVersionError } from './sync/errors';
import {
  encryptWorkspaceData,
  decryptWorkspaceData,
  isEncryptedEnvelope,
} from './syncExportUtils';

export type ConflictResolution = 'keep-local' | 'keep-remote';

/** Payload that may be pushed to a remote provider: plain or encrypted. */
export type SyncPushPayload = WorkspaceData | EncryptedDataEnvelope;

/**
 * Refuse to push secrets that are still encrypted blobs: they could not be decrypted
 * on this computer, so pushing them would spread unusable values to the remote and
 * to every other computer.
 */
function assertNoUndecryptableSecrets(data: WorkspaceData): void {
  const count = countUndecryptableSecrets(data);
  if (count > 0) {
    throw new Error(
      `${count} secret value${count === 1 ? '' : 's'} cannot be decrypted on this computer ` +
      '(encrypted on another computer or account). Re-enter them before syncing.',
    );
  }
}

function isEnvSyncEnabled(syncConfig: SyncConfig): boolean {
  return syncConfig.syncEnvironments !== false;
}

function isGlobalSyncEnabled(syncConfig: SyncConfig): boolean {
  return syncConfig.syncGlobalVariables !== false;
}

export function applyScopedLocalOverrides(
  target: WorkspaceData,
  localData: WorkspaceData,
  syncConfig: SyncConfig,
): WorkspaceData {
  const scopedMeta = isGlobalSyncEnabled(syncConfig)
    ? (target.globalVariableMeta ?? {})
    : (localData.globalVariableMeta ?? {});
  return {
    ...target,
    environments: isEnvSyncEnabled(syncConfig) ? target.environments : localData.environments,
    activeEnvironmentId: isEnvSyncEnabled(syncConfig) ? target.activeEnvironmentId : localData.activeEnvironmentId,
    globalVariables: isGlobalSyncEnabled(syncConfig) ? target.globalVariables : localData.globalVariables,
    globalVariableMeta: scopedMeta,
  };
}

function buildOutboundWorkspaceData(
  localData: WorkspaceData,
  remoteData: WorkspaceData | null,
  syncConfig: SyncConfig,
): WorkspaceData {
  const scopedMeta = isGlobalSyncEnabled(syncConfig)
    ? (localData.globalVariableMeta ?? {})
    : (remoteData?.globalVariableMeta ?? {});
  return {
    ...localData,
    environments: isEnvSyncEnabled(syncConfig) ? localData.environments : (remoteData?.environments ?? []),
    activeEnvironmentId: isEnvSyncEnabled(syncConfig) ? localData.activeEnvironmentId : (remoteData?.activeEnvironmentId ?? null),
    globalVariables: isGlobalSyncEnabled(syncConfig) ? localData.globalVariables : (remoteData?.globalVariables ?? {}),
    globalVariableMeta: scopedMeta,
  };
}

async function fetchRemoteResult(
  adapter: SyncAdapter,
  syncConfig: SyncConfig,
): Promise<SyncPullResult> {
  let result: SyncPullResult;
  if (adapter.pullWithMeta) {
    result = await adapter.pullWithMeta(syncConfig.workspaceId, syncConfig.config);
  } else {
    const [data, remoteState] = await Promise.all([
      adapter.pull(syncConfig.workspaceId, syncConfig.config),
      getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config),
    ]);
    result = { data, remoteState };
  }

  if (result.data && isEncryptedEnvelope(result.data)) {
    if (!syncConfig.remotePassphrase) {
      throw new Error(
        'Remote data is encrypted — enter the workspace passphrase in Sync settings to pull.',
      );
    }
    result = { ...result, data: await decryptWorkspaceData(result.data, syncConfig.remotePassphrase) };
  }

  return result;
}

export interface SyncConflict {
  workspaceId: string;
  localLastSaved: string;
  remoteLastModified: string;
}

export interface SyncAdapter {
  push(
    workspaceId: string,
    data: SyncPushPayload,
    config: Record<string, string>,
    options?: { expectedVersion?: string },
  ): Promise<void>;
  pull(workspaceId: string, config: Record<string, string>): Promise<WorkspaceData | null>;
  getRemoteTimestamp(workspaceId: string, config: Record<string, string>): Promise<string | null>;
  getRemoteState?(workspaceId: string, config: Record<string, string>): Promise<SyncRemoteState>;
  pullWithMeta?(workspaceId: string, config: Record<string, string>): Promise<SyncPullResult>;
  applyMerged?(
    workspaceId: string,
    mergedData: SyncPushPayload,
    config: Record<string, string>,
    expectedVersion: string,
  ): Promise<void>;
  testConnection?(
    workspaceId: string,
    config: Record<string, string>,
  ): Promise<{ ok: boolean; message: string }>;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Push the active workspace data to the configured provider.
 * If remote encryption is configured, the data is encrypted before upload.
 * Throws on provider error; caller should dispatch SET_SYNC_STATUS accordingly.
 */
export async function push(syncConfig: SyncConfig, localData: WorkspaceData): Promise<void> {
  const data = toWire(localData);
  assertNoUndecryptableSecrets(data);
  const adapter = adapterFor(syncConfig);
  const remoteData = (!isEnvSyncEnabled(syncConfig) || !isGlobalSyncEnabled(syncConfig))
    ? (await fetchRemoteResult(adapter, syncConfig)).data ?? null
    : null;
  const outboundData = buildOutboundWorkspaceData(data, remoteData, syncConfig);
  const payload: SyncPushPayload = syncConfig.encryptRemote && syncConfig.remotePassphrase
    ? await encryptWorkspaceData(outboundData, syncConfig.remotePassphrase)
    : outboundData;
  await adapter.push(syncConfig.workspaceId, payload, syncConfig.config);
}

export async function applyMerged(
  syncConfig: SyncConfig,
  mergedData: WorkspaceData,
  expectedVersion: string,
): Promise<void> {
  assertNoUndecryptableSecrets(mergedData);
  const adapter = adapterFor(syncConfig);
  const remoteData = (!isEnvSyncEnabled(syncConfig) || !isGlobalSyncEnabled(syncConfig))
    ? (await fetchRemoteResult(adapter, syncConfig)).data ?? null
    : null;
  const outboundData = buildOutboundWorkspaceData(toWire(mergedData), remoteData, syncConfig);
  const payload: SyncPushPayload = syncConfig.encryptRemote && syncConfig.remotePassphrase
    ? await encryptWorkspaceData(outboundData, syncConfig.remotePassphrase)
    : outboundData;
  if (adapter.applyMerged) {
    await adapter.applyMerged(syncConfig.workspaceId, payload, syncConfig.config, expectedVersion);
    return;
  }
  // Fallback for providers that don't support optimistic conditional writes yet.
  await adapter.push(syncConfig.workspaceId, payload, syncConfig.config, { expectedVersion });
}

/**
 * Pull workspace data from the configured provider.
 * Returns null if no remote data exists yet.
 * Throws on provider or conflict — caller should handle ConflictError.
 */
export async function pull(
  syncConfig: SyncConfig,
  localData: WorkspaceData,
  resolution?: ConflictResolution,
): Promise<WorkspaceData | null> {
  const result = await pullWithMeta(syncConfig, localData, resolution);
  return result.data;
}

/**
 * The scripts of the returned data that are not enabled in `localData` are set aside: they wait for a review. What is
 * not synced (environments, globals) keeps its local value. The OAuth tokens are those of the remote, as its base must
 * say: `withCurrentTokens` gives what to store.
 */
export async function pullWithMeta(
  syncConfig: SyncConfig,
  localData: WorkspaceData,
  resolution?: ConflictResolution,
): Promise<SyncPullResult> {
  const adapter = adapterFor(syncConfig);

  if (!resolution) {
    // Check for conflict before pulling
    const remoteState = await getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config);
    const localTs = syncConfig.metadata?.lastSyncedAt ?? syncConfig.lastSynced ?? null;
    if (remoteState.timestamp && localTs) {
      const remoteMs = Date.parse(remoteState.timestamp);
      const localMs = Date.parse(localTs);
      if (!isNaN(remoteMs) && !isNaN(localMs) && remoteMs > localMs) {
        const err = new ConflictError(syncConfig.workspaceId, localTs, remoteState.timestamp, remoteState.version);
        throw err;
      }
    }
  }

  if (resolution === 'keep-local') {
    return { data: null, remoteState: await getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config) };
  }

  const result = await fetchRemoteResult(adapter, syncConfig);
  if (!result.data) return result;
  const base = await resolveMergeBaseData(syncConfig, localData);
  const received = base
    ? loadedShape(filledFrom(result.data as WorkspaceData, base), base, localData)
    : loadedShape(result.data as WorkspaceData, localData);
  return { ...result, data: applyScopedLocalOverrides(receiveSynced(received, localData), localData, syncConfig) };
}

/**
 * Check whether the remote is newer than the local copy.
 * Returns null if no remote exists.
 */
export async function checkConflict(syncConfig: SyncConfig): Promise<SyncConflict | null> {
  const adapter = adapterFor(syncConfig);
  const remoteState = await getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config);
  const localTs = syncConfig.metadata?.lastSyncedAt ?? syncConfig.lastSynced ?? null;
  if (remoteState.timestamp && localTs) {
    const remoteMs = Date.parse(remoteState.timestamp);
    const localMs = Date.parse(localTs);
    if (!isNaN(remoteMs) && !isNaN(localMs) && remoteMs > localMs) {
      return { workspaceId: syncConfig.workspaceId, localLastSaved: localTs, remoteLastModified: remoteState.timestamp };
    }
  }
  return null;
}

export async function getRemoteSyncState(syncConfig: SyncConfig): Promise<SyncRemoteState> {
  const adapter = adapterFor(syncConfig);
  return getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config);
}

export async function testConnection(
  syncConfig: SyncConfig,
): Promise<{ ok: boolean; message: string }> {
  const adapter = adapterFor(syncConfig);
  if (!adapter.testConnection) {
    return { ok: false, message: 'This provider does not support connection testing.' };
  }
  return adapter.testConnection(syncConfig.workspaceId, syncConfig.config);
}

/**
 * Pull the remote workspace, load the last-known merge base from snapshot history,
 * run three-way merge, and return a ConflictPackage ready for the merge UI.
 *
 * Without a merge-base snapshot (first sync, base lost) nothing is known of who changed what: what only one side has
 * is kept, and what differs is a conflict for the user.
 *
 * The package holds the scripts as the remote has them, so that the merge compares like with like: pass what comes
 * out of it to `receiveSynced` before storing it.
 */
export async function pullForMerge(
  syncConfig: SyncConfig,
  currentData: WorkspaceData,
): Promise<ConflictPackage> {
  const localData = loadedShape(toWire(currentData));
  const adapter = adapterFor(syncConfig);
  const remoteResult = await fetchRemoteResult(adapter, syncConfig);

  const remoteWasEmpty = remoteResult.data === null;
  const baseData = await resolveMergeBaseData(syncConfig, localData) ?? emptyBase(localData);
  const remoteData = remoteResult.data ? loadedShape(filledFrom(remoteResult.data as WorkspaceData, baseData), baseData, localData) : localData;

  const [scopedBaseData, scopedLocalData, scopedRemoteData] = sidesToMerge(baseData, localData, remoteData, syncConfig);

  // Nothing to keep in a workspace that never sends its version: exactly the remote, not a merge that may write it otherwise.
  const asRemote = syncConfig.readOnly && !remoteWasEmpty && !editedSince(baseData, localData, syncConfig);
  const mergeResult: MergeResult = asRemote
    ? { merged: { ...scopedRemoteData, cookieJar: localData.cookieJar, activeEnvironmentId: localData.activeEnvironmentId }, conflicts: [], autoMergedCount: 0 }
    : mergeWorkspaces(scopedBaseData, scopedLocalData, scopedRemoteData);

  return {
    baseData,
    localData,
    remoteData,
    remoteWasEmpty,
    mergeResult,
    remoteVersion: remoteResult.remoteState.version,
    syncConfig,
  };
}

/**
 * The base and both sides with what is not synced as it is here, and the latest OAuth tokens of the two sides. The base
 * gets them as well: a request that was only sent on one side can still be changed or deleted on the other.
 */
function sidesToMerge(baseData: WorkspaceData, localData: WorkspaceData, remoteData: WorkspaceData, syncConfig: SyncConfig): [WorkspaceData, WorkspaceData, WorkspaceData] {
  const [local, remote] = withLatestTokens(localData.collections, remoteData.collections);
  return [
    { ...applyScopedLocalOverrides(baseData, localData, syncConfig), collections: takeLatestTokens(baseData.collections, local, remote) },
    { ...applyScopedLocalOverrides(localData, localData, syncConfig), collections: local },
    { ...applyScopedLocalOverrides(remoteData, localData, syncConfig), collections: remote },
  ];
}

/**
 * Returns true when local workspace differs from the last known sync base.
 * If no sync metadata exists yet, treat local workspace as having unsynced changes.
 */
export async function hasLocalUnpushedChanges(
  syncConfig: SyncConfig,
  currentData: WorkspaceData,
): Promise<boolean> {
  const localData = loadedShape(toWire(currentData));
  if (!syncConfig.metadata?.lastMergeBaseSnapshotId && !syncConfig.metadata?.lastSyncedAt) {
    return true;
  }
  const baseData = await resolveMergeBaseData(syncConfig, localData);
  if (!baseData) return true;
  return !deepEqual(known(applyScopedLocalOverrides(baseData, localData, syncConfig)), known(localData));
}

/**
 * Whether the user edited something since the last sync. Unlike `hasLocalUnpushedChanges`, cookies, the open environment,
 * the result of a connection test and a renewed OAuth token do not count: using the workspace changes them.
 */
export async function hasLocalEdits(syncConfig: SyncConfig, currentData: WorkspaceData): Promise<boolean> {
  const localData = loadedShape(toWire(currentData));
  const baseData = await resolveMergeBaseData(syncConfig, localData) ?? emptyBase(localData);
  return editedSince(baseData, localData, syncConfig);
}

function editedSince(baseData: WorkspaceData, localData: WorkspaceData, syncConfig: SyncConfig): boolean {
  const edited = (data: WorkspaceData) => ({ ...known(data), cookieJar: {}, activeEnvironmentId: null, databases: (data.databases ?? []).map(untested) });
  const base = loadedShape(applyScopedLocalOverrides(baseData, localData, syncConfig));
  const [before, now] = withLatestTokens(base.collections, localData.collections);
  return !deepEqual(edited({ ...base, collections: before }), edited({ ...localData, collections: now }));
}

/** The fields of a workspace: a newer version may send others, which the app does not load. */
const known = (data: WorkspaceData) => ({
  collections: data.collections, environments: data.environments, activeEnvironmentId: data.activeEnvironmentId, databases: data.databases,
  collectionVariables: data.collectionVariables, globalVariables: data.globalVariables, globalVariableMeta: data.globalVariableMeta,
  cookieJar: data.cookieJar, mockCollections: data.mockCollections, mockRoutes: data.mockRoutes, mockPort: data.mockPort, responseSchemas: data.responseSchemas, flows: data.flows,
});

/**
 * A sync base is also a snapshot that can be restored from History: it holds everything, and says what was not synced.
 * Environments and globals that are not synced were never agreed on: taken as a base, they would pass for deleted by
 * the remote on the day their sync is turned on.
 */
type SyncBase = WorkspaceData & { apilixNotSynced?: { environments: boolean; globals: boolean } };

export const syncBaseOf = (syncConfig: SyncConfig, data: WorkspaceData): WorkspaceData => {
  const base: SyncBase = { ...data, apilixNotSynced: { environments: !isEnvSyncEnabled(syncConfig), globals: !isGlobalSyncEnabled(syncConfig) } };
  return base;
};

function baseFrom(saved: SyncBase, localData: WorkspaceData): WorkspaceData {
  // an autosave taken as a base also holds the open database, a choice of this device that is not synced
  const { activeDatabaseId: _open, apilixNotSynced: not, ...data } = saved; void _open;
  return loadedShape(toWire({
    ...data,
    ...(not?.environments ? { environments: [], activeEnvironmentId: null } : {}),
    ...(not?.globals ? { globalVariables: {}, globalVariableMeta: {} } : {}),
  }), localData);
}

/** A base that cannot be read (damaged file) is a missing one: it must not block the sync, nor the ways out of it. */
async function readBase(workspaceId: string, snapshotId: string) {
  try { return await loadSnapshot(workspaceId, snapshotId); } catch { return null; }
}

/** `mockPort` is not worth a conflict: the remote one is taken. */
const emptyBase = (localData: WorkspaceData): WorkspaceData => ({
  collections: [], environments: [], activeEnvironmentId: null, collectionVariables: {}, globalVariables: {}, cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: localData.mockPort,
});

async function resolveMergeBaseData(syncConfig: SyncConfig, localData: WorkspaceData): Promise<WorkspaceData | null> {
  // Load the merge base snapshot (the last version both sides agreed on)
  const baseSnapshotId = syncConfig.metadata?.lastMergeBaseSnapshotId;
  if (baseSnapshotId) {
    const snap = await readBase(syncConfig.workspaceId, baseSnapshotId);
    if (snap) return baseFrom(snap.data, localData);
  }

  // Only without an id: a snapshot of another moment may hold local changes that were never sent.
  if (!baseSnapshotId && syncConfig.metadata?.lastSyncedAt) {
    // Backward-compatible fallback for older metadata that only has timestamps.
    // Choose the newest snapshot at or before lastSyncedAt.
    const history = await listHistory(syncConfig.workspaceId);
    const syncedAt = Date.parse(syncConfig.metadata.lastSyncedAt); // an HTTP date or an ISO one
    const target = history.find(h => Date.parse(h.timestamp) <= syncedAt);
    if (target) {
      const snap = await readBase(syncConfig.workspaceId, target.snapshotId);
      if (snap) return baseFrom(snap.data, localData);
    }
  }

  return null;
}

/**
 * Rebase a user-produced merged candidate onto the newest remote snapshot after
 * an optimistic write loses the race. The previous remote snapshot becomes the
 * merge base so we only ask the user to resolve changes introduced after the
 * original merge started.
 */
export async function rebaseAfterStale(
  syncConfig: SyncConfig,
  currentData: WorkspaceData,
  previousRemoteData: WorkspaceData,
): Promise<ConflictPackage> {
  const localData = loadedShape(toWire(currentData));
  const adapter = adapterFor(syncConfig);
  const remoteResult = await fetchRemoteResult(adapter, syncConfig);

  const remoteWasEmpty = remoteResult.data === null;
  const remoteData = remoteResult.data ? loadedShape(filledFrom(remoteResult.data as WorkspaceData, previousRemoteData), previousRemoteData, localData) : localData;
  const [scopedBaseData, scopedLocalData, scopedRemoteData] = sidesToMerge(previousRemoteData, localData, remoteData, syncConfig);
  const mergeResult = mergeWorkspaces(scopedBaseData, scopedLocalData, scopedRemoteData);

  return {
    baseData: previousRemoteData,
    localData,
    remoteData,
    remoteWasEmpty,
    mergeResult,
    remoteVersion: remoteResult.remoteState.version,
    syncConfig,
  };
}

async function getAdapterRemoteState(
  adapter: SyncAdapter,
  workspaceId: string,
  config: Record<string, string>,
): Promise<SyncRemoteState> {
  if (adapter.getRemoteState) {
    return adapter.getRemoteState(workspaceId, config);
  }
  return {
    timestamp: await adapter.getRemoteTimestamp(workspaceId, config),
    version: null,
  };
}

// ─── ConflictError ────────────────────────────────────────────────────────────

export class ConflictError extends Error {
  constructor(
    public workspaceId: string,
    public localLastSaved: string,
    public remoteLastModified: string,
    public remoteVersion: string | null = null,
  ) {
    super(`Sync conflict for workspace ${workspaceId}: remote is newer`);
  }
}

export { StaleVersionError };

// ─── Adapter registry ─────────────────────────────────────────────────────────

/** The adapter of the workspace, once its credentials are known to be readable: an encrypted one is never sent. */
function adapterFor({ provider, config, encryptRemote, remotePassphrase, isShared }: SyncConfig): SyncAdapter {
  // an unreadable passphrase would encrypt the remote with a key nobody has
  if ([...Object.values(config ?? {}), encryptRemote ? remotePassphrase : ''].some(looksLikeEncryptedBlob)) {
    throw new Error('The sync credentials saved here cannot be decrypted on this computer (encrypted on another computer or account). '
      + (isShared ? 'Ask for a new share file and import it again.' : 'Enter them again in the Sync tab.'));
  }
  return getAdapter(provider as string);
}

function getAdapter(provider: string): SyncAdapter {
  switch (provider) {
    case 's3':
    case 'minio': // legacy alias — stored configs with provider:'minio' continue to work
      return s3Adapter;
    case 'git': return gitAdapter;
    case 'http': return httpAdapter;
    case 'team': return teamAdapter;
    default: throw new Error(`Unknown sync provider: ${provider}`);
  }
}

// ─── Lazy adapter imports (tree-shaken when unused) ───────────────────────────

import { s3Adapter } from './sync/s3Adapter';
import { gitAdapter } from './sync/gitAdapter';
import { httpAdapter } from './sync/httpAdapter';
import { teamAdapter } from './sync/teamAdapter';
