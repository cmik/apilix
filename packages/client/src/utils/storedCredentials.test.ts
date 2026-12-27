// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseConnection, SyncConfig, WorkspaceData } from '../types';
import * as StorageDriver from './storageDriver';
import * as SnapshotEngine from './snapshotEngine';
import { buildBackup, decryptBackup, parseBackup, repairUnreadableSecrets } from './backupUtils';
import { pull } from './syncEngine';

const enc = (v: string) => `djEw${btoa(`${v}${'.'.repeat(20)}`)}`;
const dec = (v: string) => { try { const t = atob(v.slice(4)); return v.startsWith('djEw') && t.endsWith('.'.repeat(20)) ? t.slice(0, -20) : null; } catch { return null; } };
const disk = new Map<string, string>();
const useDesktop = (over: Record<string, unknown> = {}) => {
  (window as unknown as Record<string, unknown>).electronAPI = {
    getDataDir: async () => '/data',
    readJsonFile: async (f: string) => (disk.has(f) ? JSON.parse(disk.get(f)!) : null),
    writeJsonFile: async (f: string, d: unknown) => { disk.set(f, JSON.stringify(d)); },
    encryptString: async (v: string) => enc(v),
    decryptString: async (v: string) => dec(v),
    ...over,
  };
};
const sql = { _id: 'd1', name: 'SQL', type: 'mysql', ssl: false, createdAt: '', host: 'h', port: 3306, username: 'u', password: 'plain-pw', database: 'd' } as DatabaseConnection;
const mongo = { _id: 'd2', name: 'M', type: 'mongodb', ssl: false, createdAt: '', connectionUri: 'mongodb://u:plain-pw@h', auth: { mode: 'scram', password: 'plain-pw' } } as unknown as DatabaseConnection;
const data = (databases: DatabaseConnection[] = [sql, mongo]): WorkspaceData => ({
  collections: [], environments: [], activeEnvironmentId: null, databases, activeDatabaseId: null, collectionVariables: {}, globalVariables: {}, globalVariableMeta: {},
  cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002,
});
const everywhere = () => [...disk.values(), ...Object.keys(localStorage).map(k => localStorage.getItem(k))].join('\n');

beforeEach(() => { disk.clear(); localStorage.clear(); useDesktop(); });
afterEach(() => { (window as unknown as Record<string, unknown>).electronAPI = undefined; vi.restoreAllMocks(); });

describe('credentials on disk (desktop app)', () => {
  it('a workspace, its snapshots and their localStorage copies hold no database password', async () => {
    await StorageDriver.writeWorkspace('w', data());
    const id = await SnapshotEngine.createSnapshot('w', data());
    expect(everywhere()).toContain('djEw');
    expect(everywhere()).not.toContain('plain-pw');
    expect((await StorageDriver.readWorkspace('w'))!.databases).toEqual([sql, mongo]);
    expect((await SnapshotEngine.loadSnapshot('w', id))!.data.databases).toEqual([sql, mongo]);
  });

  it('a file of an older version is read as it is', async () => {
    disk.set('/data/workspaces/w.json', JSON.stringify(data()));
    expect((await StorageDriver.readWorkspace('w'))!.databases).toEqual([sql, mongo]);
  });

  it('sync credentials are encrypted, the rest stays readable, and saving again keeps them', async () => {
    const config = { endpoint: 'https://h/w', token: 'plain-token' };
    await StorageDriver.writeSyncConfig('w', 'http', config, { lastSyncedVersion: '1' });
    expect(everywhere()).toContain('https://h/w');
    expect(everywhere()).not.toContain('plain-token');
    const read = (await StorageDriver.readSyncConfig('w'))!;
    expect(read.config).toEqual(config);
    await StorageDriver.writeSyncConfig('w', 'http', read.config);
    expect((await StorageDriver.readSyncConfig('w'))!.config).toEqual(config);
  });

  it('a keychain that stops answering never puts plain text back on disk', async () => {
    await StorageDriver.writeWorkspace('w', data());
    for (const encryptString of [async () => { throw new Error('locked'); }, async () => null]) {
      useDesktop({ encryptString });
      await StorageDriver.writeWorkspace('w', { ...data(), mockPort: 4000 });
      expect(everywhere()).not.toContain('plain-pw');
      expect((await StorageDriver.readWorkspace('w'))!.mockPort).toBe(4000);
    }
    useDesktop({ encryptString: async () => { throw new Error('locked'); } });
    // a new value has no encrypted form: saved with the rest, and said in the panels
    await StorageDriver.writeWorkspace('w', data([{ ...sql, password: 'typed-now' } as DatabaseConnection]));
    expect((await StorageDriver.readWorkspace('w'))!.databases![0]).toMatchObject({ password: 'typed-now' });
    expect(StorageDriver.isEncryptionRefused()).toBe(true);
    useDesktop();
    await StorageDriver.writeWorkspace('w', data([{ ...sql, password: 'typed-now' } as DatabaseConnection]));
    expect(StorageDriver.isEncryptionRefused()).toBe(false);
    expect(everywhere()).not.toContain('typed-now');
  });

  it('an empty secret is not a refusal of the keychain', async () => {
    useDesktop({ encryptString: async (v: string) => (v === '' ? '' : enc(v)) });
    const environments = [{ _id: 'e', name: 'E', values: [{ key: 'a', value: 'x', enabled: true, secret: true }, { key: 'b', value: '', enabled: true, secret: true }] }];
    await StorageDriver.writeWorkspace('w', { ...data(), environments } as WorkspaceData);
    expect(StorageDriver.isEncryptionRefused()).toBe(false);
  });

  it('saving the sync of one workspace encrypts what an older version left for the others', async () => {
    disk.set('/data/sync-config.json', JSON.stringify({ other: { provider: 'http', config: { token: 'plain-token' }, encryptedRemotePassphrase: 'plain-phrase' } }));
    await StorageDriver.writeSyncConfig('w', 'http', { token: 'plain-mine' });
    expect(everywhere()).not.toMatch(/plain-/);
    expect(await StorageDriver.readSyncConfig('other')).toMatchObject({ config: { token: 'plain-token' }, remotePassphrase: 'plain-phrase' });
  });

  it('a keychain refused at load and accepted later does not encrypt twice', async () => {
    await StorageDriver.writeWorkspace('w', data());
    useDesktop({ decryptString: async () => null });
    const loaded = (await StorageDriver.readWorkspace('w'))!;
    useDesktop();
    await StorageDriver.writeWorkspace('w', loaded);
    expect((await StorageDriver.readWorkspace('w'))!.databases).toEqual([sql, mongo]);
  });

  it('copies left in localStorage by an older version are encrypted, unless saved meanwhile', async () => {
    localStorage.setItem('apilix_sync_config', JSON.stringify({ w: { provider: 'http', config: { token: 'plain-token' } } }));
    localStorage.setItem('apilix_workspace_w', JSON.stringify(data()));
    localStorage.setItem('apilix_workspace_x', '{damaged');
    await StorageDriver.protectLocalCopies();
    expect(everywhere()).not.toMatch(/plain-/);
    expect(localStorage.getItem('apilix_workspace_x')).toBe('{damaged');

    localStorage.setItem('apilix_workspace_w', JSON.stringify(data()));
    const running = StorageDriver.protectLocalCopies();
    localStorage.setItem('apilix_workspace_w', '{"newer":true}');
    await running;
    expect(localStorage.getItem('apilix_workspace_w')).toBe('{"newer":true}');
  });
});

describe('credentials encrypted on another computer', () => {
  const foreign = `djEw${'B'.repeat(40)}`;

  it('are counted, kept as they are on save, and never sent to a sync server', async () => {
    const stuck = data([{ ...sql, password: foreign } as DatabaseConnection]);
    expect(StorageDriver.countUndecryptableSecrets(stuck)).toBe(1);
    await StorageDriver.writeWorkspace('w', stuck);
    expect((await StorageDriver.readWorkspace('w'))!.databases).toEqual(stuck.databases);
    const fetched = vi.spyOn(globalThis, 'fetch');
    await expect(pull({ workspaceId: 'w', provider: 'http', config: { endpoint: 'https://h', token: foreign } } as SyncConfig, stuck)).rejects.toThrow(/cannot be decrypted on this computer/);
    await expect(pull({ workspaceId: 'w', provider: 'http', config: { endpoint: 'https://h' }, encryptRemote: true, remotePassphrase: foreign, isShared: true } as unknown as SyncConfig, stuck)).rejects.toThrow(/Ask for a new share file/);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('are repaired from a backup', () => {
    const fixed = repairUnreadableSecrets(data([{ ...sql, password: foreign } as DatabaseConnection, mongo]), data());
    expect([fixed.repaired, fixed.remaining]).toEqual([1, 0]);
    expect(fixed.data.databases).toEqual([sql, mongo]);
    expect(repairUnreadableSecrets(data([{ ...sql, password: foreign } as DatabaseConnection]), data([])).remaining).toBe(1);
  });
});

describe('backups', () => {
  const entry = { workspace: { id: 'w', name: 'W', createdAt: '', type: 'local' as const }, data: data() };

  it('encrypt the database credentials and give them back', async () => {
    const { pkg } = await buildBackup([entry], 'w', 'phrase', { iterations: 1 });
    expect(JSON.stringify(pkg)).not.toContain('plain-pw');
    expect((await decryptBackup(parseBackup(JSON.parse(JSON.stringify(pkg))), 'phrase')).workspaces[0].data.databases).toEqual([sql, mongo]);
  });

  it('of an older version, with plain credentials, still open', async () => {
    const { pkg } = await buildBackup([entry], 'w', 'phrase', { iterations: 1 });
    expect(pkg.apilixBackup).toBe('2');
    pkg.apilixBackup = '1';
    pkg.workspaces![0].data.databases = [sql, mongo];
    expect((await decryptBackup(parseBackup(pkg), 'phrase')).workspaces[0].data.databases).toEqual([sql, mongo]);
  });
});

describe('web version', () => {
  it('stores and reads the credentials unchanged: there is no keychain', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
    await StorageDriver.writeWorkspace('w', data());
    await StorageDriver.writeSyncConfig('w', 'http', { token: 't' });
    expect((await StorageDriver.readWorkspace('w'))!.databases).toEqual([sql, mongo]);
    expect((await StorageDriver.readSyncConfig('w'))!.config).toEqual({ token: 't' });
  });
});
