import { describe, it, expect, vi } from 'vitest';
import type { WorkspaceData, Workspace } from '../types';

vi.stubGlobal('window', { electronAPI: undefined });

import { buildBackup, parseBackup, decryptBackup, isBackupPackage } from './backupUtils';

const ITER = 1000; // fast in tests

function ws(id: string): Workspace {
  return { id, name: `WS ${id}`, createdAt: '2026-01-01T00:00:00Z', type: 'local', color: '#fff' };
}
function data(overrides: Partial<WorkspaceData> = {}): WorkspaceData {
  return {
    collections: [], environments: [
      { _id: 'e1', name: 'Env', values: [
        { key: 'host', value: 'https://api.example.com', enabled: true },
        { key: 'token', value: 'S3CRET', enabled: true, secret: true },
      ] },
    ] as unknown as WorkspaceData['environments'],
    activeEnvironmentId: 'e1', databases: [], collectionVariables: {},
    globalVariables: { gk: 'GLOBALSECRET', plain: 'visible' },
    globalVariableMeta: { gk: { secret: true } },
    cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002,
    ...overrides,
  } as WorkspaceData;
}

describe('backup round-trip', () => {
  it('restores secrets exactly, with the right passphrase', async () => {
    const { pkg } = await buildBackup([{ workspace: ws('a'), data: data() }], 'a', 'pw', { iterations: ITER });
    const out = await decryptBackup(parseBackup(JSON.parse(JSON.stringify(pkg))), 'pw');
    expect(out.activeWorkspaceId).toBe('a');
    const d = out.workspaces[0].data;
    expect(d.environments[0].values[1].value).toBe('S3CRET');
    expect(d.globalVariables.gk).toBe('GLOBALSECRET');
    expect(d.globalVariables.plain).toBe('visible');
    expect(d.globalVariableMeta?.gk?.secret).toBe(true);
  });

  it('does not leave secrets readable in the file (secrets-only mode)', async () => {
    const { pkg } = await buildBackup([{ workspace: ws('a'), data: data() }], 'a', 'pw', { iterations: ITER });
    const text = JSON.stringify(pkg);
    expect(text).not.toContain('S3CRET');
    expect(text).not.toContain('GLOBALSECRET');
    expect(text).toContain('api.example.com');
    expect(pkg.encryptedAll).toBe(false);
  });

  it('hides everything with encryptAll', async () => {
    const { pkg } = await buildBackup([{ workspace: ws('a'), data: data() }], 'a', 'pw', { encryptAll: true, iterations: ITER });
    const text = JSON.stringify(pkg);
    expect(text).not.toContain('api.example.com');
    expect(text).not.toContain('WS a');
    const out = await decryptBackup(parseBackup(JSON.parse(text)), 'pw');
    expect(out.workspaces[0].workspace.name).toBe('WS a');
    expect(out.workspaces[0].data.environments[0].values[1].value).toBe('S3CRET');
  });

  it('fails with a clear message on a wrong passphrase', async () => {
    const { pkg } = await buildBackup([{ workspace: ws('a'), data: data() }], 'a', 'pw', { iterations: ITER });
    await expect(decryptBackup(pkg, 'nope')).rejects.toThrow(/Wrong passphrase/);
  });

  it('refuses an empty passphrase', async () => {
    await expect(buildBackup([], 'a', '')).rejects.toThrow(/passphrase/);
  });

  it('counts secrets that were already unreadable blobs', async () => {
    const blob = 'djEw' + 'A'.repeat(40);
    const d = data({ globalVariables: { gk: blob }, globalVariableMeta: { gk: { secret: true } } });
    const { undecryptableSecrets } = await buildBackup([{ workspace: ws('a'), data: d }], 'a', 'pw', { iterations: ITER });
    expect(undecryptableSecrets).toBe(1);
  });

  it('restores restored workspaces as local, even if the source was synced', async () => {
    const synced = { ...ws('a'), type: 'synced' } as unknown as Workspace;
    const { pkg } = await buildBackup([{ workspace: synced, data: data() }], 'a', 'pw', { iterations: ITER });
    const out = await decryptBackup(pkg, 'pw');
    expect(out.workspaces[0].workspace.type).toBe('local');
  });
});

describe('parseBackup / decryptBackup validation', () => {
  it('rejects non-backups', () => {
    expect(isBackupPackage({})).toBe(false);
    expect(() => parseBackup({ foo: 1 })).toThrow(/Not a valid/);
  });

  it('rejects absurd iteration counts (denial of service)', async () => {
    const { pkg } = await buildBackup([{ workspace: ws('a'), data: data() }], 'a', 'pw', { iterations: ITER });
    expect(() => parseBackup({ ...pkg, kdf: { ...pkg.kdf, iterations: 1e12 } })).toThrow(/key derivation/);
    expect(() => parseBackup({ ...pkg, kdf: { ...pkg.kdf, iterations: 0 } })).toThrow(/key derivation/);
  });

  it('rejects unsafe workspace ids after decryption', async () => {
    const { pkg } = await buildBackup([{ workspace: { ...ws('a'), id: '../evil' }, data: data() }], 'a', 'pw', { iterations: ITER });
    await expect(decryptBackup(pkg, 'pw')).rejects.toThrow(/invalid ID/);
  });

  it('rejects duplicate workspace ids', async () => {
    const { pkg } = await buildBackup(
      [{ workspace: ws('a'), data: data() }, { workspace: ws('a'), data: data() }], 'a', 'pw', { iterations: ITER });
    await expect(decryptBackup(pkg, 'pw')).rejects.toThrow(/duplicate/);
  });

  it('detects tampering of an encrypted value', async () => {
    const { pkg } = await buildBackup([{ workspace: ws('a'), data: data() }], 'a', 'pw', { iterations: ITER });
    const v = pkg.workspaces![0].data.environments[0].values[1];
    v.value = v.value.slice(0, -4) + 'AAAA';
    await expect(decryptBackup(pkg, 'pw')).rejects.toThrow();
  });
});
