/**
 * Reads/writes workspaces through StorageDriver to create and restore a full backup.
 * The format and the cryptography live in backupUtils.ts.
 */
import type { Workspace } from '../types';
import * as StorageDriver from './storageDriver';
import {
  buildBackup, decryptBackup, parseBackup,
  type BackupPackage, type BackupWorkspaceEntry,
} from './backupUtils';

export type ConflictMode = 'skip' | 'replace' | 'copy';

export interface CreateBackupResult {
  pkg: BackupPackage;
  workspaceCount: number;
  /** Workspaces that could not be read and are therefore NOT in the backup. */
  failed: string[];
  undecryptableSecrets: number;
}

/** Read every workspace of the manifest and build a backup. Never silently drops a workspace. */
export async function createBackup(
  passphrase: string,
  options: { encryptAll?: boolean; iterations?: number } = {},
): Promise<CreateBackupResult> {
  const manifest = await StorageDriver.readManifest();
  if (!manifest || manifest.workspaces.length === 0) throw new Error('There is no workspace to back up.');

  const entries: BackupWorkspaceEntry[] = [];
  const failed: string[] = [];
  for (const workspace of manifest.workspaces) {
    try {
      const data = await StorageDriver.readWorkspace(workspace.id);
      if (data) entries.push({ workspace, data });
      else failed.push(workspace.name);
    } catch {
      failed.push(workspace.name);
    }
  }
  if (entries.length === 0) throw new Error('None of the workspaces could be read, so no backup was created.');

  const { pkg, undecryptableSecrets } = await buildBackup(entries, manifest.activeWorkspaceId, passphrase, options);
  return { pkg, workspaceCount: entries.length, failed, undecryptableSecrets };
}

export interface RestoreBackupResult {
  imported: string[];
  replaced: string[];
  skipped: string[];
}

/**
 * Decrypt a backup and write its workspaces. Existing workspaces are never touched
 * unless `onConflict` is 'replace'. The manifest is written last, so an interrupted
 * restore leaves only unreferenced files, not a manifest pointing at missing data.
 * The active workspace of this computer is left unchanged.
 */
export async function restoreBackup(
  raw: unknown,
  passphrase: string,
  options: { onConflict?: ConflictMode; newId?: () => string } = {},
): Promise<RestoreBackupResult> {
  const onConflict = options.onConflict ?? 'skip';
  const decrypted = await decryptBackup(parseBackup(raw), passphrase);

  const existing = await StorageDriver.readManifest();
  const current: Workspace[] = existing?.workspaces ?? [];
  const result: RestoreBackupResult = { imported: [], replaced: [], skipped: [] };
  const next: Workspace[] = [...current];

  for (const { workspace, data } of decrypted.workspaces) {
    const clash = next.findIndex(w => w.id === workspace.id);
    if (clash === -1) {
      await StorageDriver.writeWorkspace(workspace.id, data);
      next.push(workspace);
      result.imported.push(workspace.name);
    } else if (onConflict === 'replace') {
      await StorageDriver.writeWorkspace(workspace.id, data);
      next[clash] = { ...next[clash], ...workspace };
      result.replaced.push(workspace.name);
    } else if (onConflict === 'copy') {
      if (!options.newId) throw new Error('newId is required to import copies.');
      const id = options.newId();
      const copy = { ...workspace, id, name: `${workspace.name} (restored)` };
      await StorageDriver.writeWorkspace(id, data);
      next.push(copy);
      result.imported.push(copy.name);
    } else {
      result.skipped.push(workspace.name);
    }
  }

  if (next.length !== current.length || result.replaced.length > 0) {
    await StorageDriver.writeManifest({
      workspaces: next,
      activeWorkspaceId: existing?.activeWorkspaceId || decrypted.activeWorkspaceId,
    });
  }
  return result;
}
