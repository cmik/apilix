/**
 * StorageDriver — disk-first persistence with localStorage write-through fallback.
 *
 * When running inside Electron, all reads/writes go to
 * `app.getPath('userData')` via IPC and are mirrored to localStorage as a
 * hot-reload / browser-dev-mode fallback.
 *
 * When `window.electronAPI` is absent (browser dev mode), only localStorage
 * is used, and the module remains crash-free.
 */

import { deleteSyncBase, readSyncBase, saveSyncBase } from './syncBaseStore';
import { databaseSlots, looksEncrypted, syncConfigSlots, syncEntrySlots, workspaceSlots } from '@apilix/core/stored-secrets';
import { aiDestination, normalizeBaseUrl } from './aiDefaults';
import type { WorkspaceData, Workspace, SyncMetadata, SyncActivityEntry, AppSettings, HistoryRequest, SavedRunnerRun, RunHistoryEntry, SyncSharePolicy, AiSettings, AiKeyStatus } from '../types';

// ─── Electron API shim ────────────────────────────────────────────────────────

interface ElectronAPI {
  getDataDir: () => Promise<string>;
  readJsonFile: (filePath: string) => Promise<unknown>;
  writeJsonFile: (filePath: string, data: unknown) => Promise<void>;
  deleteFile: (filePath: string) => Promise<void>;
  deleteDirectory: (dirPath: string) => Promise<void>;
  listDir: (dirPath: string) => Promise<string[]>;
  shellOpenPath: (dirPath: string) => Promise<void>;
  openFileDialog: (filters: Array<{ name: string; extensions: string[] }>) => Promise<string | null>;
  encryptString: (value: string) => Promise<string | null>;
  decryptString: (encrypted: string) => Promise<string | null>;
  onWillClose: (cb: () => void) => void;
  askingBeforeClose?: () => void;
  respondClose: (confirmed: boolean) => void;
  // Terminal
  terminalStart: (opts: { shellPath?: string; cwd?: string; cols?: number; rows?: number }) => Promise<{ sessionId: string; pid: number; cwd: string; shell: string }>;
  terminalInput: (sessionId: string, data: string) => Promise<void>;
  terminalResize: (sessionId: string, cols: number, rows: number) => Promise<void>;
  terminalStop: (sessionId: string) => Promise<void>;
  terminalOnData: (cb: (sessionId: string, data: string) => void) => () => void;
  terminalOnExit: (cb: (sessionId: string, exitCode: number | null) => void) => () => void;
}

function eAPI(): ElectronAPI | null {
  return (window as unknown as { electronAPI?: ElectronAPI }).electronAPI ?? null;
}

// ─── localStorage helpers ────────────────────────────────────────────────────

const LS_MANIFEST = 'apilix_workspaces';
const LS_WORKSPACE = (id: string) => `apilix_workspace_${id}`;
/** The values last given to the inputs of the flows (see flowInputs.ts). */
export const LS_FLOW_INPUTS = (id: string) => `apilix_flow_inputs_${id}`;
/** The breakpoints of the flows (see breakpoints.ts). */
export const LS_FLOW_BREAKPOINTS = (id: string) => `apilix_flow_breakpoints_${id}`;
const LS_SETTINGS = 'apilix_settings';
const LS_SYNC_CONFIG = 'apilix_sync_config';
const LS_SYNC_ACTIVITY = 'apilix_sync_activity';
const LS_AI_CONFIG = 'apilix_ai_config';

/** Deleted since the app started: a flow that was running does not write its run back. */
const deletedWorkspaces = new Set<string>();

function lsRead<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** False when it could not be written (quota exceeded). */
function lsWrite(key: string, data: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function lsDelete(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

// ─── Manifest ────────────────────────────────────────────────────────────────

export interface WorkspaceManifest {
  workspaces: Workspace[];
  activeWorkspaceId: string;
}

export async function readManifest(): Promise<WorkspaceManifest | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces.json`);
      if (data) return data as WorkspaceManifest;
    } catch {
      // fall through to localStorage
    }
  }
  return lsRead<WorkspaceManifest>(LS_MANIFEST);
}

export async function writeManifest(manifest: WorkspaceManifest): Promise<void> {
  lsWrite(LS_MANIFEST, manifest);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces.json`, manifest);
  }
}

// ─── Workspace data ───────────────────────────────────────────────────────────

export async function readWorkspace(id: string): Promise<WorkspaceData | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces/${id}.json`);
      if (data) return decryptWorkspaceSecrets(data as WorkspaceData);
    } catch {
      // fall through to localStorage
    }
  }
  const ls = lsRead<WorkspaceData>(LS_WORKSPACE(id));
  if (ls) return decryptWorkspaceSecrets(ls);
  return null;
}

export async function writeWorkspace(id: string, data: WorkspaceData): Promise<void> {
  deletedWorkspaces.delete(id); // brought back
  const encrypted = await encryptWorkspaceSecrets(data);
  lsWrite(LS_WORKSPACE(id), encrypted);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces/${id}.json`, encrypted);
  }
}

export async function deleteWorkspace(id: string): Promise<void> {
  // ── localStorage ──────────────────────────────────────────────────────────
  lsDelete(LS_WORKSPACE(id));
  lsDelete(LS_FLOW_INPUTS(id));
  lsDelete(LS_FLOW_BREAKPOINTS(id));
  lsDelete(LS_FLOW_RUNS(id));
  deletedWorkspaces.add(id);
  lsDelete(LS_REQUEST_HISTORY(id));
  lsDelete(LS_RUNNER_RECENT(id));
  lsDelete(LS_RUNNER_SAVED(id));
  lsDelete(LS_RUNNER_HISTORY(id));
  lsDelete(LS_TAB_SESSION(id));

  // Remove entry from sync-config store
  const lsSyncConfig = lsRead<SyncConfigStore>(LS_SYNC_CONFIG);
  if (lsSyncConfig) {
    delete lsSyncConfig[id];
    lsWrite(LS_SYNC_CONFIG, lsSyncConfig);
  }

  // Remove entry from sync-activity store
  const lsSyncActivity = lsRead<SyncActivityStore>(LS_SYNC_ACTIVITY);
  if (lsSyncActivity) {
    delete lsSyncActivity[id];
    lsWrite(LS_SYNC_ACTIVITY, lsSyncActivity);
  }

  // ── Electron (disk) ───────────────────────────────────────────────────────
  const api = eAPI();
  if (!api) {
    await deleteSyncBase(id);
    return;
  }
  const dir = await api.getDataDir();

  // Workspace data file
  await api.deleteFile(`${dir}/workspaces/${id}.json`).catch(() => {});

  // Tab session file
  await api.deleteFile(`${dir}/workspaces/${id}/tab-session.json`).catch(() => {});

  // Snapshot / history directory: workspaces/{id}/
  await api.deleteDirectory(`${dir}/workspaces/${id}`).catch(() => {});

  // Remove entry from shared sync-config.json
  try {
    const syncCfg = (await api.readJsonFile(`${dir}/sync-config.json`) as SyncConfigStore | null) ?? {};
    delete syncCfg[id];
    await api.writeJsonFile(`${dir}/sync-config.json`, syncCfg);
  } catch { /* ignore */ }

  // Remove entry from shared sync-activity.json
  try {
    const syncAct = (await api.readJsonFile(`${dir}/sync-activity.json`) as SyncActivityStore | null) ?? {};
    delete syncAct[id];
    await api.writeJsonFile(`${dir}/sync-activity.json`, syncAct);
  } catch { /* ignore */ }

  // Remove local git-sync repository for this workspace
  await api.deleteDirectory(`${dir}/git-sync/workspaces/${id}`).catch(() => {});
}

// ─── Settings ────────────────────────────────────────────────────────────────

export type { AppSettings };

export async function readSettings(): Promise<AppSettings | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/settings.json`);
      if (data) return data as AppSettings;
    } catch {
      // fall through
    }
  }
  return lsRead<AppSettings>(LS_SETTINGS);
}

export async function writeSettings(settings: AppSettings): Promise<void> {
  lsWrite(LS_SETTINGS, settings);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/settings.json`, settings);
  }
}

// ─── Sync config (encrypted credentials) ────────────────────────────────────

export interface StoredSyncConfig {
  provider: string;
  config: Record<string, string>;
  metadata?: SyncMetadata;
  /** legacy key kept for backward compatibility */
  lastSynced?: string;
  /** When false, environment data stays local and is never pushed or overwritten. */
  syncEnvironments?: boolean;
  /** When false, global variables stay local and is never pushed or overwritten. */
  syncGlobalVariables?: boolean;
  /** When true, push operations are blocked — workspace syncs in pull-only mode */
  readOnly?: boolean;
  /** When true, workspace data is encrypted before being pushed to the remote. */
  encryptRemote?: boolean;
  /** Remote passphrase encrypted with Electron safeStorage (base64), when the computer can encrypt. */
  encryptedRemotePassphrase?: string;
  /**
   * Transient field: populated by readSyncConfig after decrypting
   * encryptedRemotePassphrase — never written to disk.
   */
  remotePassphrase?: string;
  /** True when workspace was created by importing a shared sync export file. */
  isShared?: boolean;
  /** Sharing policy from the export package. Present only when isShared is true. */
  sharePolicy?: SyncSharePolicy;
  /** True when this workspace was imported from a passphrase-encrypted share package. */
  importedEncrypted?: boolean;
}

export type SyncConfigStore = Record<string, StoredSyncConfig>;
export type SyncActivityStore = Record<string, SyncActivityEntry[]>;

/** Read the full sync config store (all workspaces), as stored: the credentials in it are encrypted. */
export async function readSyncConfigStore(): Promise<SyncConfigStore> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const store = await api.readJsonFile(`${dir}/sync-config.json`) as SyncConfigStore | null;
      if (store) return store;
    } catch { /* fall through */ }
  }
  return lsRead<SyncConfigStore>(LS_SYNC_CONFIG) ?? {};
}

/** Read the sync config for a specific workspace. */
export async function readSyncConfig(workspaceId: string): Promise<StoredSyncConfig | null> {
  const api = eAPI();
  let store: SyncConfigStore | null = null;
  if (api) {
    try {
      const dir = await api.getDataDir();
      store = await api.readJsonFile(`${dir}/sync-config.json`) as SyncConfigStore | null;
    } catch { /* fall through */ }
  }
  if (!store) store = lsRead<SyncConfigStore>(LS_SYNC_CONFIG);
  if (!store || !store[workspaceId]) return null;
  const raw = store[workspaceId] as unknown as Record<string, unknown>;
  const provider = typeof raw.provider === 'string' ? raw.provider : '';
  const config = await mapSyncConfig((raw.config && typeof raw.config === 'object') ? raw.config as Record<string, string> : {}, 'decrypt');
  const metadata = (raw.metadata && typeof raw.metadata === 'object') ? raw.metadata as SyncMetadata : undefined;
  const lastSynced = typeof raw.lastSynced === 'string' ? raw.lastSynced : undefined;
  const syncEnvironments = raw.syncEnvironments === false ? false : raw.syncEnvironments === true ? true : undefined;
  const syncGlobalVariables = raw.syncGlobalVariables === false ? false : raw.syncGlobalVariables === true ? true : undefined;
  const readOnly = raw.readOnly === true ? true : undefined;
  const encryptRemote = raw.encryptRemote === true ? true : undefined;
  const encryptedRemotePassphrase = typeof raw.encryptedRemotePassphrase === 'string' ? raw.encryptedRemotePassphrase : undefined;
  const isShared = raw.isShared === true ? true : undefined;
  const sharePolicy = (
    raw.sharePolicy &&
    typeof raw.sharePolicy === 'object' &&
    typeof (raw.sharePolicy as Record<string, unknown>).forceReadOnly === 'boolean' &&
    typeof (raw.sharePolicy as Record<string, unknown>).sharingEnabled === 'boolean'
  ) ? raw.sharePolicy as SyncSharePolicy : undefined;
  const importedEncrypted = raw.importedEncrypted === true ? true : undefined;
  if (!provider) return null;

  let remotePassphrase: string | undefined;
  if (encryptedRemotePassphrase) {
    remotePassphrase = await decryptValue(encryptedRemotePassphrase);
  }

  return { provider, config, metadata, lastSynced, syncEnvironments, syncGlobalVariables, readOnly, encryptRemote, encryptedRemotePassphrase, remotePassphrase, isShared, sharePolicy, importedEncrypted };
}

/** Write the sync config for a specific workspace (merges into the store file). */
export async function writeSyncConfig(
  workspaceId: string,
  provider: string,
  config: Record<string, string>,
  metadata?: SyncMetadata,
  readOnly?: boolean,
  opts?: {
    encryptRemote?: boolean;
    remotePassphrase?: string;
    syncEnvironments?: boolean;
    syncGlobalVariables?: boolean;
    isShared?: boolean;
    sharePolicy?: SyncSharePolicy;
    importedEncrypted?: boolean;
  },
): Promise<void> {
  const api = eAPI();
  let store: SyncConfigStore = {};

  // Encrypt the remote passphrase before storing
  let encryptedRemotePassphrase: string | undefined;
  if (opts?.encryptRemote && opts?.remotePassphrase) {
    encryptedRemotePassphrase = await encryptValue(opts.remotePassphrase);
  }

  const entry: StoredSyncConfig = {
    provider,
    config: await mapSyncConfig(config, 'encrypt'),
    metadata,
    lastSynced: metadata?.lastSyncedAt,
    ...(opts?.syncEnvironments === false ? { syncEnvironments: false } : { syncEnvironments: true }),
    ...(opts?.syncGlobalVariables === false ? { syncGlobalVariables: false } : { syncGlobalVariables: true }),
    ...(readOnly ? { readOnly: true } : {}),
    ...(opts?.encryptRemote ? { encryptRemote: true } : {}),
    ...(encryptedRemotePassphrase ? { encryptedRemotePassphrase } : {}),
    ...(opts?.isShared ? { isShared: true } : {}),
    ...(opts?.sharePolicy ? { sharePolicy: opts.sharePolicy } : {}),
    ...(opts?.importedEncrypted ? { importedEncrypted: true } : {}),
  };
  if (api) {
    try {
      const dir = await api.getDataDir();
      store = (await api.readJsonFile(`${dir}/sync-config.json`) as SyncConfigStore | null) ?? {};
      // the other workspaces too: read before the files of an older version were converted, they would undo it
      const plain = Object.values(store).flatMap(syncEntrySlots).filter(s => !looksEncrypted(s.value));
      await Promise.all(plain.map(async s => s.set(await encryptValue(s.value))));
      store[workspaceId] = entry;
      await api.writeJsonFile(`${dir}/sync-config.json`, store);
    } catch { /* fall through */ }
  }
  lsWrite(LS_SYNC_CONFIG, { ...store, [workspaceId]: entry });
}

export async function readSyncActivity(workspaceId: string): Promise<SyncActivityEntry[]> {
  const api = eAPI();
  let store: SyncActivityStore | null = null;
  if (api) {
    try {
      const dir = await api.getDataDir();
      store = await api.readJsonFile(`${dir}/sync-activity.json`) as SyncActivityStore | null;
    } catch {
      // fall through
    }
  }
  if (!store) store = lsRead<SyncActivityStore>(LS_SYNC_ACTIVITY);
  return Array.isArray(store?.[workspaceId]) ? store![workspaceId] : [];
}

export async function appendSyncActivity(workspaceId: string, entry: SyncActivityEntry): Promise<void> {
  const api = eAPI();
  let diskStore: SyncActivityStore = {};
  if (api) {
    try {
      const dir = await api.getDataDir();
      diskStore = (await api.readJsonFile(`${dir}/sync-activity.json`) as SyncActivityStore | null) ?? {};
      diskStore[workspaceId] = [entry, ...(diskStore[workspaceId] ?? [])].slice(0, 100);
      await api.writeJsonFile(`${dir}/sync-activity.json`, diskStore);
    } catch {
      // fall through
    }
  }

  const localStore = lsRead<SyncActivityStore>(LS_SYNC_ACTIVITY) ?? {};
  localStore[workspaceId] = [entry, ...(localStore[workspaceId] ?? [])].slice(0, 100);
  lsWrite(LS_SYNC_ACTIVITY, localStore);
}

// ─── Encryption helpers ───────────────────────────────────────────────────────

/**
 * True when a value has the shape of an OS-encrypted blob (Electron safeStorage:
 * base64 of a "v10"/"v11" prefix plus ciphertext). A secret that still has this
 * shape after loading could not be decrypted on this computer.
 */
export const looksLikeEncryptedBlob = (value: unknown): boolean => looksEncrypted(value);

/**
 * Number of secret values (environment variables, secret globals and database
 * credentials) that are still encrypted blobs, i.e. could not be decrypted here — typically because the
 * data directory was copied from another computer or user account.
 */
export function countUndecryptableSecrets(data: WorkspaceData): number {
  return workspaceSlots(data).filter(s => looksEncrypted(s.value)).length;
}

let encryptionRefused = false;
const refusalListeners = new Set<() => void>();
function setEncryptionRefused(refused: boolean): void {
  if (refused === encryptionRefused) return;
  encryptionRefused = refused;
  refusalListeners.forEach(listener => listener());
}
/** True when the last value to save could not be encrypted on this computer (access refused, or no keychain). */
export const isEncryptionRefused = (): boolean => encryptionRefused;
export function onEncryptionRefused(listener: () => void): () => void {
  refusalListeners.add(listener);
  return () => { refusalListeners.delete(listener); };
}

/** What this session has encrypted or decrypted, used again when the keychain stops answering. Memory only. */
const knownCiphertext = new Map<string, string>();

export async function encryptValue(value: string): Promise<string> {
  // Already encrypted: a value this computer could not decrypt when it was loaded. Encrypting it a second time, now or
  // once the keychain answers again, would make the original unrecoverable.
  if (looksEncrypted(value) || value === '') return value;
  const api = eAPI();
  if (api) {
    let encrypted: string | null = null;
    try {
      encrypted = await api.encryptString(value);
    } catch { /* like a refusal */ }
    setEncryptionRefused(!encrypted);
    // no plain text instead of a value that is encrypted on disk
    encrypted ??= knownCiphertext.get(value) ?? null;
    if (encrypted) {
      knownCiphertext.set(value, encrypted);
      return encrypted;
    }
    // A new value: saved as it is rather than lost with the rest of the workspace. The panels say so.
  }
  // Browser, or a system without a keychain: store as-is (no encryption available)
  return value;
}

export async function decryptValue(encrypted: string): Promise<string> {
  const api = eAPI();
  if (api) {
    const decrypted = await api.decryptString(encrypted);
    if (decrypted !== null) {
      if (looksEncrypted(encrypted)) knownCiphertext.set(decrypted, encrypted);
      return decrypted;
    }
    // safeStorage decryption failed — this typically means the encrypted value
    // was written on a different machine, by a different OS user, or after an
    // app reinstall that rotated the keychain key. The raw ciphertext is
    // returned as a best-effort fallback; callers should surface a warning.
    console.warn('[storageDriver] decryptValue: safeStorage decryption failed. The value may have been encrypted on a different machine or installation.');
  }
  return encrypted;
}

/** Credentials of the databases, encrypted in a copy. */
async function encryptDatabases(databases: WorkspaceData['databases']): Promise<WorkspaceData['databases']> {
  if (!eAPI() || !databases?.length) return databases;
  const copy = structuredClone(databases);
  await Promise.all(databaseSlots(copy).map(async s => s.set(await encryptValue(s.value))));
  return copy;
}

/** The reverse. A value saved before they were encrypted is left as it is. */
async function decryptDatabases(databases: WorkspaceData['databases']): Promise<WorkspaceData['databases']> {
  if (!eAPI() || !databases?.length) return databases;
  const copy = structuredClone(databases);
  await Promise.all(databaseSlots(copy).filter(s => looksEncrypted(s.value)).map(async s => s.set(await decryptValue(s.value))));
  return copy;
}

/** Credentials of a sync provider, encrypted or decrypted in a copy. */
async function mapSyncConfig(config: Record<string, string>, direction: 'encrypt' | 'decrypt'): Promise<Record<string, string>> {
  if (!eAPI()) return config;
  const copy = { ...config };
  await Promise.all(syncConfigSlots(copy).map(async s => {
    if (direction === 'encrypt') s.set(await encryptValue(s.value));
    else if (looksEncrypted(s.value)) s.set(await decryptValue(s.value));
  }));
  return copy;
}

/**
 * Encrypt the secret variables and the database credentials before writing to disk.
 * Returns a deep copy — does not mutate the input.
 *
 * IMPORTANT: Must only be called with Redux-state (plaintext) data. Never pass
 * data that was already returned by encryptWorkspaceSecrets — double-encrypting
 * will produce unrecoverable ciphertext.
 */
export async function encryptWorkspaceSecrets(data: WorkspaceData): Promise<WorkspaceData> {
  const environments = await Promise.all(
    data.environments.map(async env => ({
      ...env,
      values: await Promise.all(
        env.values.map(async v =>
          v.secret ? { ...v, value: await encryptValue(v.value) } : v
        )
      ),
    }))
  );
  const globalVariableMeta = data.globalVariableMeta ?? {};
  const globalVariables: Record<string, string> = { ...data.globalVariables };
  await Promise.all(
    Object.entries(globalVariables).map(async ([key, value]) => {
      if (globalVariableMeta[key]?.secret) {
        globalVariables[key] = await encryptValue(value);
      }
    }),
  );
  return { ...data, environments, globalVariables, databases: await encryptDatabases(data.databases) };
}

/**
 * Decrypt the secret variables and the database credentials after reading from disk.
 * Returns a deep copy — does not mutate the input.
 */
export async function decryptWorkspaceSecrets(data: WorkspaceData): Promise<WorkspaceData> {
  const environments = await Promise.all(
    data.environments.map(async env => ({
      ...env,
      values: await Promise.all(
        env.values.map(async v =>
          v.secret ? { ...v, value: await decryptValue(v.value) } : v
        )
      ),
    }))
  );
  const globalVariableMeta = data.globalVariableMeta ?? {};
  const globalVariables: Record<string, string> = { ...data.globalVariables };
  await Promise.all(
    Object.entries(globalVariables).map(async ([key, value]) => {
      if (globalVariableMeta[key]?.secret) {
        globalVariables[key] = await decryptValue(value);
      }
    }),
  );
  return { ...data, environments, globalVariables, databases: await decryptDatabases(data.databases) };
}

/**
 * The copies in localStorage are rewritten when their workspace is saved. Those of an older version may still hold
 * credentials in plain text: encrypt them now (desktop app only; the files are done by electron/stored-secrets.js).
 */
export async function protectLocalCopies(): Promise<void> {
  if (!eAPI()) return;
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && (key === LS_SYNC_CONFIG || (key.startsWith(LS_WORKSPACE('')) && key !== LS_MANIFEST))) keys.push(key);
  }
  for (const key of keys) {
    try {
      const raw = localStorage.getItem(key);
      const doc = raw ? JSON.parse(raw) : null;
      if (!doc) continue;
      const slots = (key === LS_SYNC_CONFIG ? Object.values(doc).flatMap(syncEntrySlots) : workspaceSlots(doc))
        .filter(s => !looksEncrypted(s.value));
      if (slots.length === 0) continue;
      await Promise.all(slots.map(async s => s.set(await encryptValue(s.value))));
      // saved again meanwhile: that newer copy is already encrypted
      if (localStorage.getItem(key) === raw) lsWrite(key, doc);
    } catch { /* a damaged copy stays as it is */ }
  }
}

// ─── Snapshot helpers ─────────────────────────────────────────────────────────

export async function readHistoryIndex(workspaceId: string): Promise<unknown[] | null> {
  const api = eAPI();
  if (!api) return null;
  const dir = await api.getDataDir();
  return api.readJsonFile(`${dir}/workspaces/${workspaceId}/history.json`) as Promise<unknown[] | null>;
}

export async function writeHistoryIndex(workspaceId: string, index: unknown[]): Promise<void> {
  const api = eAPI();
  if (!api) return;
  const dir = await api.getDataDir();
  await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/history.json`, index);
}

export async function readSnapshot(workspaceId: string, snapshotId: string): Promise<unknown | null> {
  const api = eAPI();
  if (!api) {
    const base = await readSyncBase(workspaceId);
    return base?.snapshotId === snapshotId ? base : null;
  }
  const dir = await api.getDataDir();
  return api.readJsonFile(`${dir}/workspaces/${workspaceId}/snapshots/${snapshotId}.json`);
}

const SAFE_FILE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Delete one snapshot file. Returns false (and touches nothing) when an id is not
 * a plain identifier, so a crafted id can never point outside the snapshots folder.
 * A missing file is not an error. No-op outside Electron.
 */
export async function deleteSnapshot(workspaceId: string, snapshotId: string): Promise<boolean> {
  const api = eAPI();
  if (!api) return false;
  if (!SAFE_FILE_ID.test(workspaceId) || !SAFE_FILE_ID.test(snapshotId)) return false;
  const dir = await api.getDataDir();
  await api.deleteFile(`${dir}/workspaces/${workspaceId}/snapshots/${snapshotId}.json`);
  return true;
}

/**
 * Ids of the snapshot files present on disk for a workspace (file names without the
 * ".json" extension). Empty outside Electron or when the folder does not exist.
 */
export async function listSnapshotIds(workspaceId: string): Promise<string[]> {
  const api = eAPI();
  if (!api || !SAFE_FILE_ID.test(workspaceId)) return [];
  const dir = await api.getDataDir();
  const names = await api.listDir(`${dir}/workspaces/${workspaceId}/snapshots`);
  return names.filter(n => n.endsWith('.json')).map(n => n.slice(0, -'.json'.length));
}

/** The web version has no snapshot history: it only keeps the last sync base. */
export async function writeSnapshot(workspaceId: string, snapshotId: string, data: unknown, isSyncBase = false): Promise<void> {
  const api = eAPI();
  if (!api) {
    if (isSyncBase) await saveSyncBase(workspaceId, data);
    return;
  }
  const dir = await api.getDataDir();
  await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/snapshots/${snapshotId}.json`, data);
}

// ─── Utility ──────────────────────────────────────────────────────────────────

/** Opens the workspace data folder in Finder / Explorer. */
export async function openDataFolder(workspaceId?: string): Promise<void> {
  const api = eAPI();
  if (!api) return;
  const dir = await api.getDataDir();
  const target = workspaceId ? `${dir}/workspaces/${workspaceId}` : dir;
  await api.shellOpenPath(target);
}

/** Opens a native file picker and returns the selected file path, or null. */
export async function pickFile(filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> {
  const api = eAPI();
  if (!api) return null;
  return api.openFileDialog(filters ?? [{ name: 'All Files', extensions: ['*'] }]);
}

/** Returns the Electron userData directory, or null in browser mode. */
export async function getDataDir(): Promise<string | null> {
  const api = eAPI();
  if (!api) return null;
  return api.getDataDir();
}

// ─── Request history ─────────────────────────────────────────────────────────

const LS_REQUEST_HISTORY = (id: string) => `apilix_request_history_${id}`;

export async function readRequestHistory(workspaceId: string): Promise<HistoryRequest[] | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces/${workspaceId}/request-history.json`);
      if (Array.isArray(data)) return data as HistoryRequest[];
    } catch { /* fall through */ }
  }
  return lsRead<HistoryRequest[]>(LS_REQUEST_HISTORY(workspaceId));
}

export async function writeRequestHistory(workspaceId: string, entries: HistoryRequest[]): Promise<void> {
  lsWrite(LS_REQUEST_HISTORY(workspaceId), entries);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/request-history.json`, entries);
  }
}

// ─── Runner run history ───────────────────────────────────────────────────────

const LS_RUNNER_RECENT = (id: string) => `apilix_runner_recent_${id}`;
const LS_RUNNER_SAVED  = (id: string) => `apilix_runner_saved_${id}`;

export async function readRecentRuns(workspaceId: string): Promise<SavedRunnerRun[] | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces/${workspaceId}/runner-recent.json`);
      if (Array.isArray(data)) return data as SavedRunnerRun[];
    } catch { /* fall through */ }
  }
  return lsRead<SavedRunnerRun[]>(LS_RUNNER_RECENT(workspaceId));
}

export async function writeRecentRuns(workspaceId: string, runs: SavedRunnerRun[]): Promise<void> {
  lsWrite(LS_RUNNER_RECENT(workspaceId), runs);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/runner-recent.json`, runs);
  }
}

export async function readSavedRuns(workspaceId: string): Promise<SavedRunnerRun[] | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces/${workspaceId}/runner-saved.json`);
      if (Array.isArray(data)) return data as SavedRunnerRun[];
    } catch { /* fall through */ }
  }
  return lsRead<SavedRunnerRun[]>(LS_RUNNER_SAVED(workspaceId));
}

export async function writeSavedRuns(workspaceId: string, runs: SavedRunnerRun[]): Promise<void> {
  lsWrite(LS_RUNNER_SAVED(workspaceId), runs);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/runner-saved.json`, runs);
  }
}

const LS_RUNNER_HISTORY = (id: string) => `apilix_runner_history_${id}`;

/** Compact history of finished runs (complete mode of the unstable-request analysis). */
export async function readRunHistory(workspaceId: string): Promise<RunHistoryEntry[] | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces/${workspaceId}/runner-history.json`);
      if (Array.isArray(data)) return data as RunHistoryEntry[];
    } catch { /* fall through */ }
  }
  return lsRead<RunHistoryEntry[]>(LS_RUNNER_HISTORY(workspaceId));
}

export async function writeRunHistory(workspaceId: string, history: RunHistoryEntry[]): Promise<void> {
  lsWrite(LS_RUNNER_HISTORY(workspaceId), history);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/runner-history.json`, history);
  }
}

// ─── Past runs of the flows (see flowRunHistory.ts) ───────────────────────────

const LS_FLOW_RUNS = (id: string) => `apilix_flow_runs_${id}`;
/** The workspace whose list of runs is stored under this key. */
export const flowRunsOwner = (key: string | null): string | null => (key?.startsWith(LS_FLOW_RUNS('')) ? key.slice(LS_FLOW_RUNS('').length) : null);

export const isDesktop = (): boolean => eAPI() !== null;

/** null when there is none, or when it is damaged. Any other failure is thrown: the list must not be taken for empty, then replaced. */
export async function readFlowRuns(workspaceId: string): Promise<unknown> {
  const api = eAPI();
  if (!api) return lsRead(LS_FLOW_RUNS(workspaceId));
  try { return await api.readJsonFile(`${await api.getDataDir()}/workspaces/${workspaceId}/flow-runs.json`); } catch (e) {
    if (/SyntaxError/.test(String(e))) return null;
    throw e;
  }
}

export async function writeFlowRuns(workspaceId: string, runs: unknown[]): Promise<void> {
  if (deletedWorkspaces.has(workspaceId)) return;
  const api = eAPI();
  if (!api) { if (!lsWrite(LS_FLOW_RUNS(workspaceId), runs)) throw new Error('The browser has no room left'); }
  else await api.writeJsonFile(`${await api.getDataDir()}/workspaces/${workspaceId}/flow-runs.json`, runs);
}

/** The steps of one run: desktop app only. */
export async function readFlowRun(workspaceId: string, runId: string): Promise<unknown> {
  const api = eAPI();
  if (!api) return null;
  try { return await api.readJsonFile(`${await api.getDataDir()}/workspaces/${workspaceId}/flow-run-${runId}.json`); } catch { return null; }
}

export async function writeFlowRun(workspaceId: string, runId: string, run: unknown): Promise<void> {
  const api = eAPI();
  if (api && !deletedWorkspaces.has(workspaceId)) await api.writeJsonFile(`${await api.getDataDir()}/workspaces/${workspaceId}/flow-run-${runId}.json`, run);
}

export async function deleteFlowRun(workspaceId: string, runId: string): Promise<void> {
  const api = eAPI();
  if (api) await api.deleteFile(`${await api.getDataDir()}/workspaces/${workspaceId}/flow-run-${runId}.json`);
}

/** The runs that have a file. */
export async function listFlowRunFiles(workspaceId: string): Promise<string[]> {
  const api = eAPI();
  if (!api) return [];
  const names = await api.listDir(`${await api.getDataDir()}/workspaces/${workspaceId}`);
  return names.flatMap(name => /^flow-run-([\w-]{1,64})\.json$/.exec(name)?.[1] ?? []);
}

// ─── Tab session (open tabs per workspace) ────────────────────────────────────

export interface PersistedTabSession {
  tabs: Array<{ id: string; collectionId: string; itemId: string }>;
  activeTabId: string | null;
}

const LS_TAB_SESSION = (id: string) => `apilix_tab_session_${id}`;

export async function readTabSession(workspaceId: string): Promise<PersistedTabSession | null> {
  const api = eAPI();
  if (api) {
    try {
      const dir = await api.getDataDir();
      const data = await api.readJsonFile(`${dir}/workspaces/${workspaceId}/tab-session.json`);
      if (data) return data as PersistedTabSession;
    } catch { /* fall through */ }
  }
  return lsRead<PersistedTabSession>(LS_TAB_SESSION(workspaceId));
}

export async function writeTabSession(workspaceId: string, session: PersistedTabSession): Promise<void> {
  lsWrite(LS_TAB_SESSION(workspaceId), session);
  const api = eAPI();
  if (api) {
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces/${workspaceId}/tab-session.json`, session);
  }
}

export async function deleteTabSession(workspaceId: string): Promise<void> {
  lsDelete(LS_TAB_SESSION(workspaceId));
  const api = eAPI();
  if (api) {
    await api.deleteFile(`${(await api.getDataDir())}/workspaces/${workspaceId}/tab-session.json`).catch(() => {});
  }
}

// ─── AI configuration (global; API key handled strictly) ─────────────────────
//
// Deliberately NOT built on encryptValue/decryptValue: those fall back to the
// plaintext / the ciphertext. For an API key we want the opposite:
//   - Electron: the key is written to disk ONLY when the OS keychain encrypted it.
//     If safeStorage is unavailable the key stays in memory (status 'unavailable').
//   - A key that cannot be decrypted is reported as 'needs-reentry', never returned.
//   - The key is never mirrored to localStorage in Electron.
//   - Web: stored in localStorage only when the user chose to remember it.

interface StoredAiConfig {
  settings?: AiSettings;
  /** Electron only: base64 safeStorage ciphertext. */
  encryptedApiKey?: string;
  /** Web only: plaintext key, present only when the user chose "remember". */
  apiKey?: string;
  /** Destination (`provider|baseUrl`) the key was saved for; it must not follow a destination change. */
  keyDestination?: string;
}

export interface LoadedAiConfig {
  settings: AiSettings | null;
  apiKey: string | null;
  keyStatus: AiKeyStatus;
  /** Destination the key belongs to (null when there is no key). */
  keyDestination: string | null;
}

const AI_CONFIG_FILE = 'ai-config.json';

/** In-memory key for "don't remember" / no-keychain cases. Never put this in React state. */
let sessionAiKey: string | null = null;
let sessionKeyDestination: string | null = null;
export function getSessionAiKey(): string | null { return sessionAiKey; }
export function setSessionAiKey(key: string | null, destination?: string | null): void {
  sessionAiKey = key && key.length > 0 ? key : null;
  sessionKeyDestination = sessionAiKey ? (destination ?? sessionKeyDestination) : null;
}

/** A key saved before destinations were recorded is assumed to belong to the current settings. */
function boundDestination(stored: string | undefined, settings: AiSettings | null): string | null {
  return stored ?? (settings ? aiDestination(settings) : null);
}

async function readAiFile(api: ElectronAPI): Promise<StoredAiConfig | null> {
  try {
    const dir = await api.getDataDir();
    return (await api.readJsonFile(`${dir}/${AI_CONFIG_FILE}`)) as StoredAiConfig | null;
  } catch {
    return null;
  }
}

export async function readAiConfig(): Promise<LoadedAiConfig> {
  const api = eAPI();
  if (api) {
    const file = await readAiFile(api);
    const mirrored = lsRead<StoredAiConfig>(LS_AI_CONFIG);
    const settings = file?.settings ?? mirrored?.settings ?? null;
    if (file?.encryptedApiKey) {
      let key: string | null = null;
      try { key = await api.decryptString(file.encryptedApiKey); } catch { key = null; }
      if (key) return { settings, apiKey: key, keyStatus: 'ok', keyDestination: boundDestination(file.keyDestination, settings) };
      // Wrong machine / OS user / rotated keychain: ask for the key again, never surface the ciphertext.
      return { settings, apiKey: null, keyStatus: 'needs-reentry', keyDestination: null };
    }
    if (sessionAiKey) return { settings, apiKey: sessionAiKey, keyStatus: 'session-only', keyDestination: boundDestination(sessionKeyDestination ?? undefined, settings) };
    return { settings, apiKey: null, keyStatus: 'none', keyDestination: null };
  }
  const stored = lsRead<StoredAiConfig>(LS_AI_CONFIG);
  const settings = stored?.settings ?? null;
  if (stored?.apiKey) return { settings, apiKey: stored.apiKey, keyStatus: 'ok', keyDestination: boundDestination(stored.keyDestination, settings) };
  if (sessionAiKey) return { settings, apiKey: sessionAiKey, keyStatus: 'session-only', keyDestination: boundDestination(sessionKeyDestination ?? undefined, settings) };
  return { settings, apiKey: null, keyStatus: 'none', keyDestination: null };
}

/**
 * Persist AI settings and (optionally) the API key.
 * `apiKey`: undefined = leave the stored key untouched, null = remove it, string = set it.
 * Returns the resulting key status.
 */
export function writeAiConfig(
  settings: AiSettings,
  apiKey: string | null | undefined,
  opts: { remember: boolean },
): Promise<AiKeyStatus> {
  // Writes are read-modify-write on one file: run them one at a time so a debounced
  // settings save can never overwrite a key saved a moment earlier (or the reverse).
  const run = aiWriteQueue.then(() => writeAiConfigNow(settings, apiKey, opts));
  aiWriteQueue = run.then(() => undefined, () => undefined);
  return run;
}

let aiWriteQueue: Promise<void> = Promise.resolve();

async function writeAiConfigNow(
  settings: AiSettings,
  apiKey: string | null | undefined,
  opts: { remember: boolean },
): Promise<AiKeyStatus> {
  const api = eAPI();
  const base = normalizeBaseUrl(settings.baseUrl);
  settings = { ...settings, ...(base ? { baseUrl: base } : {}) };
  const dest = aiDestination(settings);
  if (typeof apiKey === 'string' && apiKey.length > 0) setSessionAiKey(apiKey, dest);
  if (apiKey === null) setSessionAiKey(null);

  if (api) {
    const previous = await readAiFile(api);
    let encryptedApiKey = apiKey === undefined ? previous?.encryptedApiKey : undefined;
    let status: AiKeyStatus = encryptedApiKey ? 'ok' : sessionAiKey ? 'session-only' : 'none';
    if (typeof apiKey === 'string' && apiKey.length > 0) {
      if (!opts.remember) {
        status = 'session-only';
      } else {
        let enc: string | null = null;
        try { enc = await api.encryptString(apiKey); } catch { enc = null; }
        if (enc) { encryptedApiKey = enc; status = 'ok'; } else { status = 'unavailable'; }
      }
    }
    try {
      const dir = await api.getDataDir();
      const keyDestination = apiKey === undefined ? boundDestination(previous?.keyDestination, settings) : dest;
      const file: StoredAiConfig = { settings, ...(encryptedApiKey ? { encryptedApiKey, keyDestination: keyDestination ?? dest } : {}) };
      await api.writeJsonFile(`${dir}/${AI_CONFIG_FILE}`, file);
    } catch {
      console.warn('[storageDriver] writeAiConfig: could not write ai-config.json');
    }
    // Settings only: the key must never be mirrored to localStorage in Electron.
    lsWrite(LS_AI_CONFIG, { settings });
    return status;
  }

  const previous = lsRead<StoredAiConfig>(LS_AI_CONFIG);
  let stored: string | undefined = apiKey === undefined ? previous?.apiKey : undefined;
  let status: AiKeyStatus = 'none';
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    if (opts.remember) { stored = apiKey; status = 'ok'; } else { stored = undefined; status = 'session-only'; }
  } else if (stored) {
    status = 'ok';
  } else if (sessionAiKey) {
    status = 'session-only';
  }
  const storedDest = apiKey === undefined ? boundDestination(previous?.keyDestination, settings) : dest;
  lsWrite(LS_AI_CONFIG, { settings, ...(stored ? { apiKey: stored, keyDestination: storedDest ?? dest } : {}) });
  return status;
}

/** Remove the stored key everywhere (disk, localStorage, memory). Settings are kept. */
export function clearAiKey(): Promise<void> {
  const run = aiWriteQueue.then(() => clearAiKeyNow());
  aiWriteQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function clearAiKeyNow(): Promise<void> {
  sessionAiKey = null;
  sessionKeyDestination = null;
  const api = eAPI();
  if (api) {
    const file = await readAiFile(api);
    if (file) {
      try {
        const dir = await api.getDataDir();
        await api.writeJsonFile(`${dir}/${AI_CONFIG_FILE}`, { settings: file.settings });
      } catch { /* ignore */ }
    }
  }
  const stored = lsRead<StoredAiConfig>(LS_AI_CONFIG);
  if (stored) lsWrite(LS_AI_CONFIG, { settings: stored.settings });
}
