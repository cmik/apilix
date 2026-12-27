/**
 * Full-backup package: every workspace in one passphrase-protected file, used to move
 * Apilix to a new computer. Pure functions only (no storage access) — see backupService.ts.
 *
 * Why this exists: secret values are encrypted on disk with a key that belongs to the
 * computer (Keychain / DPAPI) and never leaves it, so copying the data folder does not work.
 * A backup re-encrypts the secrets with a key derived from a passphrase instead.
 */
import { databaseSlots } from '@apilix/core/stored-secrets';
import type { Workspace, WorkspaceData } from '../types';
import { deriveKey, encryptField, decryptField } from './syncExportUtils';
import { parseWorkspaceExportPackage, buildWorkspaceExportPackage } from './workspaceExportUtils';
import { looksLikeEncryptedBlob } from './storageDriver';

/** '2': the credentials of the databases are encrypted too. An older Apilix refuses it instead of restoring them unreadable. */
export const BACKUP_VERSION = '2' as const;
const READABLE_VERSIONS: unknown[] = ['1', BACKUP_VERSION];
/** Higher than the sync export (200k): a backup is a long-lived file that can be attacked offline. */
export const BACKUP_PBKDF2_ITERATIONS = 600_000;
const MAX_ITERATIONS = 5_000_000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface BackupWorkspaceEntry {
  workspace: Workspace;
  data: WorkspaceData;
}

interface BackupContent {
  activeWorkspaceId: string;
  workspaces: BackupWorkspaceEntry[];
}

export interface BackupPackage {
  apilixBackup: '1' | typeof BACKUP_VERSION;
  exportedAt: string;
  kdf: { name: 'PBKDF2-SHA256'; iterations: number; salt: string };
  /** true: the whole content is one encrypted blob. false: only secret values are encrypted. */
  encryptedAll: boolean;
  /** Present when encryptedAll. */
  payload?: string;
  /** Present when !encryptedAll; secret values are encrypted, the rest is readable. */
  activeWorkspaceId?: string;
  workspaces?: BackupWorkspaceEntry[];
  /** Encrypted known string, lets a wrong passphrase fail fast with a clear message. */
  check: string;
}

export interface BuildBackupResult {
  pkg: BackupPackage;
  /** Secret values and credentials that were already unreadable blobs (not recoverable, included as-is). */
  undecryptableSecrets: number;
}

const CHECK_PLAINTEXT = 'apilix-backup';

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function fromB64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

/** Apply `fn` to every secret value (environments and global variables) of a copy of `data`. */
async function mapSecrets(data: WorkspaceData, fn: (v: string) => Promise<string>): Promise<WorkspaceData> {
  const environments = await Promise.all(
    data.environments.map(async env => ({
      ...env,
      values: await Promise.all(env.values.map(async v => (v.secret ? { ...v, value: await fn(v.value) } : v))),
    })),
  );
  const meta = data.globalVariableMeta ?? {};
  const globalVariables: Record<string, string> = { ...data.globalVariables };
  for (const key of Object.keys(globalVariables)) {
    if (meta[key]?.secret) globalVariables[key] = await fn(globalVariables[key]);
  }
  return { ...data, environments, globalVariables };
}

/** Marks an encrypted database credential: older backups hold them in plain text. */
const DB_TAG = 'apilix-encrypted:';

async function mapDatabases(data: WorkspaceData, fn: (v: string) => Promise<string>, only?: (v: string) => boolean): Promise<WorkspaceData> {
  if (!data.databases) return data;
  const databases = structuredClone(data.databases);
  for (const s of databaseSlots(databases, only)) s.set(await fn(s.value));
  return { ...data, databases };
}

/**
 * Build a backup. `entries` must hold plaintext data (as returned by StorageDriver.readWorkspace).
 */
export async function buildBackup(
  entries: BackupWorkspaceEntry[],
  activeWorkspaceId: string,
  passphrase: string,
  options: { encryptAll?: boolean; iterations?: number } = {},
): Promise<BuildBackupResult> {
  if (!passphrase) throw new Error('A passphrase is required to create a backup.');
  const iterations = options.iterations ?? BACKUP_PBKDF2_ITERATIONS;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(passphrase, salt, iterations);

  let undecryptableSecrets = 0;
  const protect = async (v: string) => {
    if (looksLikeEncryptedBlob(v)) undecryptableSecrets++;
    return encryptField(v, key);
  };

  const workspaces: BackupWorkspaceEntry[] = [];
  for (const e of entries) {
    workspaces.push({ workspace: e.workspace, data: await mapDatabases(await mapSecrets(e.data, protect), async v => DB_TAG + await protect(v)) });
  }

  const base = {
    apilixBackup: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    kdf: { name: 'PBKDF2-SHA256' as const, iterations, salt: toB64(salt) },
    check: await encryptField(CHECK_PLAINTEXT, key),
  };

  if (options.encryptAll) {
    const content: BackupContent = { activeWorkspaceId, workspaces };
    return {
      pkg: { ...base, encryptedAll: true, payload: await encryptField(JSON.stringify(content), key) },
      undecryptableSecrets,
    };
  }
  return { pkg: { ...base, encryptedAll: false, activeWorkspaceId, workspaces }, undecryptableSecrets };
}

export function isBackupPackage(raw: unknown): raw is BackupPackage {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
    && READABLE_VERSIONS.includes((raw as Record<string, unknown>).apilixBackup);
}

/** Validate the envelope of a parsed JSON file. Throws a user-readable error. */
export function parseBackup(raw: unknown): BackupPackage {
  if (!isBackupPackage(raw)) {
    throw new Error('Not a valid Apilix backup file.');
  }
  const o = raw as unknown as Record<string, unknown>;
  const kdf = o.kdf as Record<string, unknown> | undefined;
  if (
    !kdf || kdf.name !== 'PBKDF2-SHA256' || typeof kdf.salt !== 'string'
    || typeof kdf.iterations !== 'number' || !Number.isInteger(kdf.iterations)
    || kdf.iterations < 1 || kdf.iterations > MAX_ITERATIONS
  ) {
    throw new Error('Invalid backup file — unsupported or corrupt key derivation settings.');
  }
  if (typeof o.check !== 'string' || typeof o.encryptedAll !== 'boolean') {
    throw new Error('Invalid backup file — missing integrity fields.');
  }
  if (o.encryptedAll ? typeof o.payload !== 'string' : !Array.isArray(o.workspaces)) {
    throw new Error('Invalid backup file — no workspace content.');
  }
  return raw;
}

/** Validate and normalise workspace entries (ids, shape, prototype-pollution keys). */
function normaliseEntries(rawEntries: unknown): BackupWorkspaceEntry[] {
  if (!Array.isArray(rawEntries)) throw new Error('Invalid backup file — workspaces must be a list.');
  const seen = new Set<string>();
  return rawEntries.map((e: unknown) => {
    const w = (e as { workspace?: Record<string, unknown> } | null)?.workspace;
    if (!w || typeof w.id !== 'string' || !SAFE_ID.test(w.id)) {
      throw new Error('Invalid backup file — a workspace has an invalid ID.');
    }
    if (seen.has(w.id)) throw new Error('Invalid backup file — duplicate workspace ID.');
    seen.add(w.id);
    const name = typeof w.name === 'string' ? w.name : 'Workspace';
    // Reuse the workspace-export parser: it sanitises every data field.
    const parsed = parseWorkspaceExportPackage(
      buildWorkspaceExportPackage(name, w.id, (e as { data: WorkspaceData }).data),
    );
    const workspace: Workspace = {
      id: w.id,
      name,
      ...(typeof w.description === 'string' ? { description: w.description } : {}),
      ...(typeof w.color === 'string' ? { color: w.color } : {}),
      createdAt: typeof w.createdAt === 'string' ? w.createdAt : new Date().toISOString(),
      // Sync configuration is not part of a backup, so every restored workspace is local.
      type: 'local',
    };
    return { workspace, data: parsed.data };
  });
}

/** Decrypt a backup. Throws "Wrong passphrase" on a bad passphrase. */
export async function decryptBackup(
  pkg: BackupPackage,
  passphrase: string,
): Promise<{ activeWorkspaceId: string; workspaces: BackupWorkspaceEntry[] }> {
  const key = await deriveKey(passphrase, fromB64(pkg.kdf.salt), pkg.kdf.iterations);
  if ((await decryptField(pkg.check, key)) !== CHECK_PLAINTEXT) throw new Error('Wrong passphrase — decryption failed');

  let activeWorkspaceId: string;
  let rawEntries: unknown;
  if (pkg.encryptedAll) {
    const content = JSON.parse(await decryptField(pkg.payload as string, key)) as BackupContent;
    activeWorkspaceId = content.activeWorkspaceId;
    rawEntries = content.workspaces;
  } else {
    activeWorkspaceId = pkg.activeWorkspaceId as string;
    rawEntries = pkg.workspaces;
  }

  const entries = normaliseEntries(rawEntries);
  const workspaces: BackupWorkspaceEntry[] = [];
  for (const e of entries) {
    workspaces.push({ workspace: e.workspace, data: await mapDatabases(await mapSecrets(e.data, v => decryptField(v, key)), v => decryptField(v.slice(DB_TAG.length), key), v => v.startsWith(DB_TAG)) });
  }
  return { activeWorkspaceId: typeof activeWorkspaceId === 'string' ? activeWorkspaceId : '', workspaces };
}

export interface RepairResult {
  data: WorkspaceData;
  /** Secret values replaced by their readable value from the backup. */
  repaired: number;
  /** Secret values still unreadable (not in the backup, or unreadable there too). */
  remaining: number;
}

/**
 * Replace only the secret values that are unreadable here (encrypted on another computer)
 * with the readable value of the same variable in the backup. Everything else in `local`
 * (including values changed since the backup) is left exactly as is.
 * Environments are matched by id and variables by key; globals by key.
 */
export function repairUnreadableSecrets(local: WorkspaceData, backup: WorkspaceData): RepairResult {
  let repaired = 0;
  let remaining = 0;
  const readable = (v: string | undefined): v is string => typeof v === 'string' && !looksLikeEncryptedBlob(v);

  const environments = local.environments.map(env => {
    const source = backup.environments.find(b => b._id === env._id);
    const byKey = new Map<string, string>();
    for (const v of source?.values ?? []) if (v.secret && !byKey.has(v.key)) byKey.set(v.key, v.value);
    return {
      ...env,
      values: env.values.map(v => {
        if (!v.secret || !looksLikeEncryptedBlob(v.value)) return v;
        const fixed = byKey.get(v.key);
        if (readable(fixed)) { repaired++; return { ...v, value: fixed }; }
        remaining++;
        return v;
      }),
    };
  });

  const localMeta = local.globalVariableMeta ?? {};
  const globalVariables: Record<string, string> = { ...local.globalVariables };
  for (const key of Object.keys(globalVariables)) {
    if (!localMeta[key]?.secret || !looksLikeEncryptedBlob(globalVariables[key])) continue;
    const fixed = backup.globalVariableMeta?.[key]?.secret ? backup.globalVariables[key] : undefined;
    if (readable(fixed)) { repaired++; globalVariables[key] = fixed; } else remaining++;
  }

  const databases = local.databases ? structuredClone(local.databases) : local.databases;
  for (const db of databases ?? []) {
    const source = structuredClone(backup.databases?.find(b => b._id === db._id));
    const all = () => true;
    const here = databaseSlots([db], all);
    const there = new Map(databaseSlots([source], all).map(s => [s.name, s.value]));
    for (const s of here) {
      if (!looksLikeEncryptedBlob(s.value)) continue;
      const fixed = there.get(s.name);
      if (readable(fixed)) { repaired++; s.set(fixed); } else remaining++;
    }
  }

  return { data: { ...local, environments, globalVariables, databases }, repaired, remaining };
}
