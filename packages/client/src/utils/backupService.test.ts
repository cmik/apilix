import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkspaceData, Workspace } from '../types';

vi.stubGlobal('window', { electronAPI: undefined });

const store = vi.hoisted(() => ({
  manifest: null as null | { workspaces: unknown[]; activeWorkspaceId: string },
  files: new Map<string, unknown>(),
  failRead: new Set<string>(),
}));

vi.mock('./storageDriver', async () => {
  const actual = await vi.importActual<typeof import('./storageDriver')>('./storageDriver');
  return {
    ...actual,
    readManifest: vi.fn(async () => store.manifest),
    writeManifest: vi.fn(async (m: { workspaces: unknown[]; activeWorkspaceId: string }) => { store.manifest = m; }),
    readWorkspace: vi.fn(async (id: string) => {
      if (store.failRead.has(id)) throw new Error('boom');
      return (store.files.get(id) as WorkspaceData | undefined) ?? null;
    }),
    writeWorkspace: vi.fn(async (id: string, d: WorkspaceData) => { store.files.set(id, d); }),
  };
});

import { createBackup, restoreBackup, repairSecretsFromBackup } from './backupService';

function ws(id: string): Workspace {
  return { id, name: `WS ${id}`, createdAt: '2026-01-01T00:00:00Z', type: 'local' };
}
function data(secret: string): WorkspaceData {
  return {
    collections: [], environments: [], activeEnvironmentId: null, databases: [],
    collectionVariables: {}, globalVariables: { k: secret }, globalVariableMeta: { k: { secret: true } },
    cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002,
  } as WorkspaceData;
}

beforeEach(() => {
  store.manifest = { workspaces: [ws('a'), ws('b')], activeWorkspaceId: 'a' };
  store.files = new Map([['a', data('SA')], ['b', data('SB')]]);
  store.failRead.clear();
});

describe('createBackup', () => {
  it('includes every workspace', async () => {
    const r = await createBackup('pw', { iterations: 1000 });
    expect(r.workspaceCount).toBe(2);
    expect(r.failed).toEqual([]);
  });

  it('reports workspaces that could not be read instead of dropping them silently', async () => {
    store.failRead.add('b');
    const r = await createBackup('pw', { iterations: 1000 });
    expect(r.workspaceCount).toBe(1);
    expect(r.failed).toEqual(['WS b']);
  });

  it('fails when nothing could be read', async () => {
    store.failRead.add('a'); store.failRead.add('b');
    await expect(createBackup('pw', { iterations: 1000 })).rejects.toThrow(/No backup|no backup/i);
  });
});

describe('restoreBackup', () => {
  async function backup() { return (await createBackup('pw', { iterations: 1000 })).pkg; }

  it('restores into an empty install and leaves the active workspace alone', async () => {
    const pkg = JSON.parse(JSON.stringify(await backup()));
    store.manifest = { workspaces: [], activeWorkspaceId: '' };
    store.files.clear();
    const r = await restoreBackup(pkg, 'pw');
    expect(r.imported).toEqual(['WS a', 'WS b']);
    expect((store.files.get('a') as WorkspaceData).globalVariables.k).toBe('SA');
    expect(store.manifest!.workspaces).toHaveLength(2);
    expect(store.manifest!.activeWorkspaceId).toBe('a');
  });

  it('skips existing workspaces by default and does not overwrite them', async () => {
    const pkg = await backup();
    store.files.set('a', data('LOCAL-EDIT'));
    const r = await restoreBackup(pkg, 'pw');
    expect(r.skipped).toEqual(['WS a', 'WS b']);
    expect((store.files.get('a') as WorkspaceData).globalVariables.k).toBe('LOCAL-EDIT');
  });

  it('replaces on request', async () => {
    const pkg = await backup();
    store.files.set('a', data('LOCAL-EDIT'));
    const r = await restoreBackup(pkg, 'pw', { onConflict: 'replace' });
    expect(r.replaced).toContain('WS a');
    expect((store.files.get('a') as WorkspaceData).globalVariables.k).toBe('SA');
  });

  it('imports a copy with a new id on request', async () => {
    const pkg = await backup();
    let n = 0;
    const r = await restoreBackup(pkg, 'pw', { onConflict: 'copy', newId: () => `new${++n}` });
    expect(r.imported).toEqual(['WS a (restored)', 'WS b (restored)']);
    expect((store.manifest!.workspaces as Workspace[]).map(w => w.id)).toEqual(['a', 'b', 'new1', 'new2']);
  });

  it('writes nothing on a wrong passphrase', async () => {
    const pkg = await backup();
    store.manifest = { workspaces: [], activeWorkspaceId: '' };
    store.files.clear();
    await expect(restoreBackup(pkg, 'bad')).rejects.toThrow(/Wrong passphrase/);
    expect(store.files.size).toBe(0);
    expect(store.manifest!.workspaces).toHaveLength(0);
  });
});

describe('repairSecretsFromBackup', () => {
  const BLOB = 'djEw' + 'C'.repeat(40);

  it('repairs only the unreadable secret, writes only that workspace, and creates nothing', async () => {
    const pkg = JSON.parse(JSON.stringify((await createBackup('pw', { iterations: 1000 })).pkg));
    store.files.set('a', { ...data('x'), globalVariables: { k: BLOB } });
    store.files.set('b', data('LOCAL-B'));
    store.manifest = { workspaces: [ws('a'), ws('b')], activeWorkspaceId: 'a' };
    const r = await repairSecretsFromBackup(pkg, 'pw');
    expect(r.repaired).toEqual([{ name: 'WS a', count: 1 }]);
    expect(r.remaining).toBe(0);
    expect((store.files.get('a') as WorkspaceData).globalVariables.k).toBe('SA');
    expect((store.files.get('b') as WorkspaceData).globalVariables.k).toBe('LOCAL-B');
  });

  it('leaves workspaces that are not on this computer alone', async () => {
    const pkg = JSON.parse(JSON.stringify((await createBackup('pw', { iterations: 1000 })).pkg));
    store.manifest = { workspaces: [ws('a')], activeWorkspaceId: 'a' };
    store.files = new Map([['a', data('LOCAL-A')]]);
    const r = await repairSecretsFromBackup(pkg, 'pw');
    expect(r.notFound).toEqual(['WS b']);
    expect(store.files.has('b')).toBe(false);
    expect(r.repaired).toEqual([]);
  });

  it('writes nothing on a wrong passphrase', async () => {
    const pkg = (await createBackup('pw', { iterations: 1000 })).pkg;
    store.files.set('a', { ...data('x'), globalVariables: { k: BLOB } });
    await expect(repairSecretsFromBackup(pkg, 'bad')).rejects.toThrow(/Wrong passphrase/);
    expect((store.files.get('a') as WorkspaceData).globalVariables.k).toBe(BLOB);
  });
});
