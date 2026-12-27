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
} from '../types';
import { loadSnapshot, listHistory } from './snapshotEngine';
import { countUndecryptableSecrets } from './storageDriver';
import { mergeWorkspaces } from './merge/workspaceMerge';
import { deepEqual } from './merge/workspaceDiffer';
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
  const adapter = getAdapter(syncConfig.provider as string);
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
  const adapter = getAdapter(syncConfig.provider as string);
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
 * not synced (environments, globals) keeps its local value.
 */
export async function pullWithMeta(
  syncConfig: SyncConfig,
  localData: WorkspaceData,
  resolution?: ConflictResolution,
): Promise<SyncPullResult> {
  const adapter = getAdapter(syncConfig.provider as string);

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
  return { ...result, data: applyScopedLocalOverrides(receiveSynced(result.data as WorkspaceData, localData), localData, syncConfig) };
}

/**
 * Check whether the remote is newer than the local copy.
 * Returns null if no remote exists.
 */
export async function checkConflict(syncConfig: SyncConfig): Promise<SyncConflict | null> {
  const adapter = getAdapter(syncConfig.provider as string);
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
  const adapter = getAdapter(syncConfig.provider as string);
  return getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config);
}

export async function testConnection(
  syncConfig: SyncConfig,
): Promise<{ ok: boolean; message: string }> {
  const adapter = getAdapter(syncConfig.provider as string);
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
  const localData = toWire(currentData);
  const adapter = getAdapter(syncConfig.provider as string);
  let remoteResult: SyncPullResult;
  if (adapter.pullWithMeta) {
    remoteResult = await adapter.pullWithMeta(syncConfig.workspaceId, syncConfig.config);
  } else {
    const [data, remoteState] = await Promise.all([
      adapter.pull(syncConfig.workspaceId, syncConfig.config),
      getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config),
    ]);
    remoteResult = { data, remoteState };
  }

  // Transparent decryption
  if (remoteResult.data && isEncryptedEnvelope(remoteResult.data)) {
    if (!syncConfig.remotePassphrase) {
      throw new Error(
        'Remote data is encrypted — enter the workspace passphrase in Sync settings to pull.',
      );
    }
    remoteResult = { ...remoteResult, data: await decryptWorkspaceData(remoteResult.data, syncConfig.remotePassphrase) };
  }

  const remoteWasEmpty = remoteResult.data === null;
  const remoteData = remoteResult.data ?? localData;

  const baseData = await resolveMergeBaseData(syncConfig) ?? emptyBase(localData);
  const scopedLocalData = applyScopedLocalOverrides(localData, localData, syncConfig);
  const scopedRemoteData = applyScopedLocalOverrides(remoteData, localData, syncConfig);

  const mergeResult = mergeWorkspaces(baseData, scopedLocalData, scopedRemoteData);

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
 * Returns true when local workspace differs from the last known sync base.
 * If no sync metadata exists yet, treat local workspace as having unsynced changes.
 */
export async function hasLocalUnpushedChanges(
  syncConfig: SyncConfig,
  currentData: WorkspaceData,
): Promise<boolean> {
  const localData = toWire(currentData);
  if (!syncConfig.metadata?.lastMergeBaseSnapshotId && !syncConfig.metadata?.lastSyncedAt) {
    return true;
  }
  const baseData = await resolveMergeBaseData(syncConfig);
  if (!baseData) return true;
  return !deepEqual(withDefaults(applyScopedLocalOverrides(baseData, localData, syncConfig)), withDefaults(localData));
}

/** A remote may leave these out; loading the workspace fills them, which is not a change made here. */
const withDefaults = (data: WorkspaceData): WorkspaceData => ({
  ...data, databases: data.databases ?? [], responseSchemas: data.responseSchemas ?? [], globalVariableMeta: data.globalVariableMeta ?? {},
});

/** `mockPort` is not worth a conflict: the remote one is taken. */
const emptyBase = (localData: WorkspaceData): WorkspaceData => ({
  collections: [], environments: [], activeEnvironmentId: null, collectionVariables: {}, globalVariables: {}, cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: localData.mockPort,
});

async function resolveMergeBaseData(syncConfig: SyncConfig): Promise<WorkspaceData | null> {
  // Load the merge base snapshot (the last version both sides agreed on)
  const baseSnapshotId = syncConfig.metadata?.lastMergeBaseSnapshotId;
  if (baseSnapshotId) {
    const snap = await loadSnapshot(syncConfig.workspaceId, baseSnapshotId);
    if (snap) return toWire(snap.data);
  }

  // Only without an id: a snapshot of another moment may hold local changes that were never sent.
  if (!baseSnapshotId && syncConfig.metadata?.lastSyncedAt) {
    // Backward-compatible fallback for older metadata that only has timestamps.
    // Choose the newest snapshot at or before lastSyncedAt.
    const history = await listHistory(syncConfig.workspaceId);
    const syncedAt = Date.parse(syncConfig.metadata.lastSyncedAt); // an HTTP date or an ISO one
    const target = history.find(h => Date.parse(h.timestamp) <= syncedAt);
    if (target) {
      const snap = await loadSnapshot(syncConfig.workspaceId, target.snapshotId);
      if (snap) return toWire(snap.data);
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
  const localData = toWire(currentData);
  const adapter = getAdapter(syncConfig.provider as string);
  let remoteResult: SyncPullResult;
  if (adapter.pullWithMeta) {
    remoteResult = await adapter.pullWithMeta(syncConfig.workspaceId, syncConfig.config);
  } else {
    const [data, remoteState] = await Promise.all([
      adapter.pull(syncConfig.workspaceId, syncConfig.config),
      getAdapterRemoteState(adapter, syncConfig.workspaceId, syncConfig.config),
    ]);
    remoteResult = { data, remoteState };
  }

  // Transparent decryption
  if (remoteResult.data && isEncryptedEnvelope(remoteResult.data)) {
    if (!syncConfig.remotePassphrase) {
      throw new Error(
        'Remote data is encrypted — enter the workspace passphrase in Sync settings to pull.',
      );
    }
    remoteResult = { ...remoteResult, data: await decryptWorkspaceData(remoteResult.data, syncConfig.remotePassphrase) };
  }

  const remoteWasEmpty = remoteResult.data === null;
  const remoteData = remoteResult.data ?? localData;
  const scopedLocalData = applyScopedLocalOverrides(localData, localData, syncConfig);
  const scopedRemoteData = applyScopedLocalOverrides(remoteData, localData, syncConfig);
  const mergeResult = mergeWorkspaces(previousRemoteData, scopedLocalData, scopedRemoteData);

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
