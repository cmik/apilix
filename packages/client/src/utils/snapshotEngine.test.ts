import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkspaceData, HistoryEntry } from '../types';

// snapshotEngine pulls generateId from the store, which drags in the whole UI state.
let idCounter = 0;
vi.mock('../store', () => ({ generateId: () => `snap${++idCounter}` }));

const disk = {
  index: [] as HistoryEntry[] | null,
  files: new Set<string>(),
  syncStore: {} as Record<string, { metadata?: { lastMergeBaseSnapshotId?: string } }>,
};

vi.mock('./storageDriver', () => ({
  encryptWorkspaceSecrets: vi.fn(async (d: WorkspaceData) => ({ ...d, encrypted: true })),
  decryptWorkspaceSecrets: vi.fn(async (d: WorkspaceData) => d),
  writeSnapshot: vi.fn(async (_ws: string, id: string) => { disk.files.add(id); }),
  readHistoryIndex: vi.fn(async () => disk.index),
  writeHistoryIndex: vi.fn(async (_ws: string, idx: HistoryEntry[]) => { disk.index = idx; }),
  readSnapshot: vi.fn(),
  readSyncConfigStore: vi.fn(async () => disk.syncStore),
  deleteSnapshot: vi.fn(async (_ws: string, id: string) => { disk.files.delete(id); return true; }),
}));

import * as StorageDriver from './storageDriver';
import { createSnapshot } from './snapshotEngine';

function makeData(overrides: Partial<WorkspaceData> = {}): WorkspaceData {
  return {
    collections: [],
    environments: [],
    activeEnvironmentId: null,
    collectionVariables: {},
    globalVariables: {},
    cookieJar: {},
    mockCollections: [],
    mockRoutes: [],
    mockPort: 3002,
    ...overrides,
  };
}

function seedFullIndex(count = 50): string[] {
  const ids: string[] = [];
  disk.index = [];
  for (let i = count; i >= 1; i--) {
    const id = `old${i}`;
    ids.push(id);
    disk.index.push({ snapshotId: id, timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`, summary: 's', collectionsCount: 0 });
    disk.files.add(id);
  }
  return ids; // newest first: old50 ... old1
}

beforeEach(() => {
  idCounter = 0;
  disk.index = [];
  disk.files = new Set();
  disk.syncStore = {};
  vi.mocked(StorageDriver.deleteSnapshot).mockClear();
  vi.mocked(StorageDriver.encryptWorkspaceSecrets).mockClear();
  vi.mocked(StorageDriver.deleteSnapshot).mockImplementation(async (_ws, id) => { disk.files.delete(id); return true; });
});

describe('createSnapshot pruning', () => {
  it('keeps the index at 50 entries and deletes the file of the entry that fell out', async () => {
    seedFullIndex(50);
    const id = await createSnapshot('ws', makeData());
    expect(disk.index).toHaveLength(50);
    expect(disk.index![0].snapshotId).toBe(id);
    expect(disk.files.has('old1')).toBe(false); // oldest entry pruned, file removed
    expect(disk.files.has('old2')).toBe(true);
    expect(disk.files.has(id)).toBe(true);
  });

  it('deletes nothing while the index is not full', async () => {
    seedFullIndex(10);
    await createSnapshot('ws', makeData());
    expect(StorageDriver.deleteSnapshot).not.toHaveBeenCalled();
    expect(disk.files.size).toBe(11);
  });

  it('never deletes the snapshot the sync merge uses as its base', async () => {
    seedFullIndex(50);
    disk.syncStore = { ws: { metadata: { lastMergeBaseSnapshotId: 'old1' } } };
    await createSnapshot('ws', makeData());
    expect(disk.files.has('old1')).toBe(true);
  });

  it('only protects the base of its own workspace', async () => {
    seedFullIndex(50);
    disk.syncStore = { other: { metadata: { lastMergeBaseSnapshotId: 'old1' } } };
    await createSnapshot('ws', makeData());
    expect(disk.files.has('old1')).toBe(false);
  });

  it('deletes nothing when the sync config cannot be read', async () => {
    seedFullIndex(50);
    vi.mocked(StorageDriver.readSyncConfigStore).mockRejectedValueOnce(new Error('unreadable'));
    await createSnapshot('ws', makeData());
    expect(StorageDriver.deleteSnapshot).not.toHaveBeenCalled();
    expect(disk.files.has('old1')).toBe(true);
  });

  it('does not fail the save when a file cannot be deleted', async () => {
    seedFullIndex(50);
    vi.mocked(StorageDriver.deleteSnapshot).mockRejectedValueOnce(new Error('EPERM: file locked'));
    await expect(createSnapshot('ws', makeData())).resolves.toBe('snap1');
    expect(disk.index).toHaveLength(50);
  });

  it('writes the index before deleting files', async () => {
    seedFullIndex(50);
    const order: string[] = [];
    vi.mocked(StorageDriver.writeHistoryIndex).mockImplementationOnce(async (_ws, idx) => { order.push('index'); disk.index = idx as HistoryEntry[]; });
    vi.mocked(StorageDriver.deleteSnapshot).mockImplementationOnce(async () => { order.push('delete'); return true; });
    await createSnapshot('ws', makeData());
    expect(order).toEqual(['index', 'delete']);
  });
});

describe('createSnapshot concurrency', () => {
  it('keeps every entry when several snapshots of one workspace are created at once', async () => {
    const results = await Promise.all([
      createSnapshot('ws', makeData()),
      createSnapshot('ws', makeData()),
      createSnapshot('ws', makeData()),
    ]);
    expect(disk.index!.map(e => e.snapshotId).sort()).toEqual([...results].sort());
  });

  it('keeps working after one snapshot fails', async () => {
    vi.mocked(StorageDriver.writeHistoryIndex).mockRejectedValueOnce(new Error('disk full'));
    const failed = createSnapshot('ws', makeData());
    const next = createSnapshot('ws', makeData());
    await expect(failed).rejects.toThrow('disk full');
    await expect(next).resolves.toMatch(/^snap/);
  });
});

describe('createSnapshot secrets', () => {
  it('encrypts a workspace whose only secrets are global variables', async () => {
    await createSnapshot('ws', makeData({ globalVariables: { TOKEN: 'abc' }, globalVariableMeta: { TOKEN: { secret: true } } }));
    expect(StorageDriver.encryptWorkspaceSecrets).toHaveBeenCalledTimes(1);
  });

  it('does not encrypt a workspace without secrets', async () => {
    await createSnapshot('ws', makeData({ globalVariables: { A: '1' }, globalVariableMeta: { A: {} } }));
    expect(StorageDriver.encryptWorkspaceSecrets).not.toHaveBeenCalled();
  });
});
