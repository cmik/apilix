import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceData, SyncConfig } from '../types';

vi.mock('./sync/s3Adapter', () => ({
  s3Adapter: {
    push: vi.fn(),
    pull: vi.fn(),
    getRemoteTimestamp: vi.fn(),
    getRemoteState: vi.fn(),
    pullWithMeta: vi.fn(),
    applyMerged: vi.fn(),
  },
}));
vi.mock('./sync/gitAdapter', () => ({ gitAdapter: {} }));
vi.mock('./sync/httpAdapter', () => ({ httpAdapter: {} }));
vi.mock('./sync/teamAdapter', () => ({ teamAdapter: {} }));
vi.mock('./snapshotEngine', () => ({ loadSnapshot: vi.fn(), listHistory: vi.fn() }));

import { s3Adapter } from './sync/s3Adapter';
import { loadSnapshot } from './snapshotEngine';
import { receiveSynced } from './scriptQuarantine';
import { applyMerged, applyScopedLocalOverrides, hasLocalEdits, hasLocalUnpushedChanges, pullForMerge, pullWithMeta, push, rebaseAfterStale, syncBaseOf } from './syncEngine';

const pullWithMetaMock = vi.mocked(s3Adapter.pullWithMeta!);
const applyMergedMock = vi.mocked(s3Adapter.applyMerged!);

function makeData(overrides: Partial<WorkspaceData> = {}): WorkspaceData {
  return {
    collections: [],
    environments: [{ _id: 'env-1', name: 'Environment', values: [] }],
    activeEnvironmentId: 'env-1',
    collectionVariables: {},
    globalVariables: { TOKEN: 'local-token' },
    globalVariableMeta: { TOKEN: { secret: true } },
    cookieJar: {},
    mockCollections: [],
    mockRoutes: [],
    mockPort: 3001,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<SyncConfig> = {}): SyncConfig {
  return {
    workspaceId: 'workspace-1',
    provider: 's3',
    config: {},
    syncEnvironments: false,
    syncGlobalVariables: false,
    ...overrides,
  };
}

describe('sync option scoping', () => {
  beforeEach(() => vi.clearAllMocks());

  it('preserves disabled local fields when applying pulled data', () => {
    const local = makeData();
    const remote = makeData({
      environments: [{ _id: 'env-2', name: 'Remote', values: [] }],
      activeEnvironmentId: 'env-2',
      globalVariables: { TOKEN: 'remote-token' },
      globalVariableMeta: {},
    });

    const applied = applyScopedLocalOverrides(remote, local, makeConfig());

    expect(applied.environments).toEqual(local.environments);
    expect(applied.activeEnvironmentId).toBe(local.activeEnvironmentId);
    expect(applied.globalVariables).toEqual(local.globalVariables);
    expect(applied.globalVariableMeta).toEqual(local.globalVariableMeta);
  });

  it('pushes remote values for disabled fields and local values for enabled fields', async () => {
    const local = makeData({
      environments: [{ _id: 'env-local', name: 'Local', values: [] }],
      activeEnvironmentId: 'env-local',
      globalVariables: { TOKEN: 'local-token' },
    });
    const remote = makeData({
      environments: [{ _id: 'env-remote', name: 'Remote', values: [] }],
      activeEnvironmentId: 'env-remote',
      globalVariables: { TOKEN: 'remote-token' },
    });
    pullWithMetaMock.mockResolvedValue({
      data: remote,
      remoteState: { timestamp: null, version: null },
    });
    vi.mocked(s3Adapter.push).mockResolvedValue(undefined);

    await push(makeConfig({ syncGlobalVariables: true }), local);

    const pushed = vi.mocked(s3Adapter.push).mock.calls[0][1] as WorkspaceData;
    expect(pushed.environments).toEqual(remote.environments);
    expect(pushed.activeEnvironmentId).toBe(remote.activeEnvironmentId);
    expect(pushed.globalVariables).toEqual(local.globalVariables);
  });

  it('refuses to push secrets that this computer could not decrypt', async () => {
    const blob = 'djEw' + 'A'.repeat(40);
    vi.mocked(s3Adapter.push).mockClear();
    const local = makeData({
      environments: [{ _id: 'env-1', name: 'Environment', values: [{ key: 'token', value: blob, enabled: true, secret: true }] }],
    });
    await expect(push(makeConfig({ syncEnvironments: true, syncGlobalVariables: true }), local)).rejects.toThrow(/cannot be decrypted/);
    expect(s3Adapter.push).not.toHaveBeenCalled();
  });

  it('keeps disabled fields local when applying a merged write', async () => {
    const local = makeData({
      environments: [{ _id: 'env-local', name: 'Local', values: [] }],
      activeEnvironmentId: 'env-local',
      globalVariables: { TOKEN: 'local-token' },
    });
    const remote = makeData({
      environments: [{ _id: 'env-remote', name: 'Remote', values: [] }],
      activeEnvironmentId: 'env-remote',
      globalVariables: { TOKEN: 'remote-token' },
    });
    pullWithMetaMock.mockResolvedValue({
      data: remote,
      remoteState: { timestamp: null, version: null },
    });
    applyMergedMock.mockResolvedValue(undefined);

    await applyMerged(makeConfig({ syncEnvironments: true }), local, 'remote-version');

    const written = applyMergedMock.mock.calls[0][1] as WorkspaceData;
    expect(written.environments).toEqual(local.environments);
    expect(written.activeEnvironmentId).toBe(local.activeEnvironmentId);
    expect(written.globalVariables).toEqual(remote.globalVariables);
  });
});
describe('scripts received by sync', () => {
  beforeEach(() => vi.clearAllMocks());
  const collection = (code: string, name = 'Get') => ({
    _id: 'c', info: { name: 'Shared', schema: '' },
    item: [{ id: 'r', name, request: { method: 'GET', url: { raw: 'https://example.test' } }, event: [{ listen: 'test', script: { type: 'text/javascript', exec: [code] } }] }],
  }) as unknown as WorkspaceData['collections'][number];
  const cfg = makeConfig({ syncEnvironments: true, syncGlobalVariables: true, metadata: { lastSyncedAt: '2026-01-01T00:00:00Z', lastMergeBaseSnapshotId: 's' } });
  const remote = makeData({ collections: [collection('theirs()')] });
  const waiting = receiveSynced(remote, makeData());
  const serve = (data: WorkspaceData) => pullWithMetaMock.mockResolvedValue({ data, remoteState: { timestamp: null, version: 'v2' } });

  it('a pull sets the unknown ones aside', async () => {
    serve(remote);
    const pulled = (await pullWithMeta(cfg, makeData(), 'keep-remote')).data as WorkspaceData;
    expect(pulled.collections[0].item[0].event).toBeUndefined();
    expect(pulled.collections[0].item[0].apilixPendingEvent).toHaveLength(1);
    expect((await pullWithMeta(cfg, remote, 'keep-remote')).data).toMatchObject(remote);
  });

  it('a pull leaves what is not synced alone', async () => {
    serve(makeData({ environments: [], globalVariables: {} }));
    const pulled = (await pullWithMeta({ ...cfg, syncEnvironments: false, syncGlobalVariables: false }, makeData(), 'keep-remote')).data;
    expect(pulled).toMatchObject({ environments: makeData().environments, globalVariables: makeData().globalVariables });
  });

  it('waiting here is not a change to push, and a push sends them as received', async () => {
    vi.mocked(loadSnapshot).mockResolvedValue({ data: waiting } as never);
    expect(await hasLocalUnpushedChanges(cfg, waiting)).toBe(false);
    expect(await hasLocalUnpushedChanges(cfg, remote)).toBe(false); // enabled since
    await push(cfg, waiting);
    expect(vi.mocked(s3Adapter.push).mock.calls[0][1]).toEqual(remote);
    await applyMerged(cfg, waiting, 'v1');
    expect(applyMergedMock.mock.calls[0][1]).toEqual(remote);
  });

  it('a field the remote leaves out, filled when the workspace is loaded, is not a local change', async () => {
    vi.mocked(loadSnapshot).mockResolvedValue({ data: remote } as never);
    expect(await hasLocalUnpushedChanges(cfg, { ...remote, databases: [], responseSchemas: [] })).toBe(false);
    expect(await hasLocalUnpushedChanges(cfg, { ...remote, databases: [{ _id: 'd' }] as never })).toBe(true);
  });

  it('a remote without ids nor optional fields: its next change still arrives, and nothing counts as changed here', async () => {
    const bare = (url: string) => ({ collections: [{ _id: 'c', info: { name: 'C', schema: '' }, item: [{ name: 'Folder', item: [{ name: 'A', request: { method: 'GET', header: [], url: { raw: url } } }, { name: 'A', request: { method: 'GET', header: [], url: { raw: 'twin' } } }] }] }] }) as unknown as WorkspaceData;
    const empty = makeData({ environments: [], activeEnvironmentId: null, globalVariables: {}, globalVariableMeta: {}, mockPort: 3002 });
    vi.mocked(loadSnapshot).mockResolvedValue(null);
    serve(bare('one'));
    const pulled = (await pullWithMeta(cfg, empty, 'keep-remote')).data!;
    const ids = pulled.collections[0].item[0].item!.map((i) => i.id);
    expect(new Set(ids).size).toBe(2);
    for (const base of [pulled, bare('one')]) { // the base of today, and one saved by an older version
      vi.mocked(loadSnapshot).mockResolvedValue({ data: base } as never);
      expect(await hasLocalUnpushedChanges(cfg, pulled)).toBe(false);
      serve(bare('two'));
      const { mergeResult } = await pullForMerge(cfg, { ...pulled, globalVariables: { mine: '1' } });
      expect(mergeResult.conflicts).toEqual([]);
      expect(mergeResult.merged.collections[0].item[0].item!.map((i) => [i.id, (i.request!.url as { raw: string }).raw])).toEqual([[ids[0], 'two'], [ids[1], 'twin']]);
      expect(mergeResult.merged.globalVariables).toEqual({ mine: '1' });
    }
  });

  it('fields the remote leaves out are not deletions', async () => {
    const full = makeData({ databases: [{ _id: 'd1', name: 'D' }] as never, responseSchemas: [{ id: 's1', name: 'S', schema: '{}' }] as never, mockRoutes: [{ id: 'm1' }] as never });
    vi.mocked(loadSnapshot).mockResolvedValue({ data: full } as never);
    const { databases: _d, responseSchemas: _s, mockRoutes: _m, ...older } = full; void [_d, _s, _m];
    serve({ ...older, globalVariables: { TOKEN: 'theirs' } } as unknown as WorkspaceData);
    for (const pkg of [await pullForMerge(cfg, full), await rebaseAfterStale(cfg, full, full)]) {
      expect(pkg.mergeResult.conflicts).toEqual([]);
      expect(pkg.mergeResult.merged).toMatchObject({ databases: full.databases, responseSchemas: full.responseSchemas, mockRoutes: full.mockRoutes, globalVariables: { TOKEN: 'theirs' } });
    }
  });

  it('nor on the next pull, once they are merged', async () => {
    const full = makeData({ databases: [{ _id: 'd1', name: 'D' }] as never, mockRoutes: [{ id: 'm1' }] as never });
    const { databases: _d, mockRoutes: _m, ...older } = full; void [_d, _m];
    vi.mocked(loadSnapshot).mockResolvedValue({ data: full } as never);
    serve(older as unknown as WorkspaceData);
    expect((await pullWithMeta(cfg, full, 'keep-remote')).data).toMatchObject({ databases: full.databases, mockRoutes: full.mockRoutes });
  });

  it('a read-only workspace without edits becomes exactly the remote', async () => {
    const item = (code: string) => ({ id: 'r', name: 'R', request: { method: 'GET', header: [], url: { raw: 'u' } }, event: [{ listen: 'test', script: { id: 'sid', packages: {}, type: 'text/javascript', exec: [code] } }] });
    const data = (code: string) => makeData({ collections: [{ _id: 'c', info: { name: 'C', schema: '' }, item: [item(code)] }] as never });
    vi.mocked(loadSnapshot).mockResolvedValue({ data: data('one') } as never);
    serve(data('two'));
    const readOnly = await pullForMerge({ ...cfg, readOnly: true }, { ...data('one'), cookieJar: { 'x.io': [] } });
    expect(readOnly.mergeResult.merged.collections).toEqual(data('two').collections);
    expect(readOnly.mergeResult.merged.cookieJar).toEqual({ 'x.io': [] });
    // with an edit elsewhere, what was not touched here is still exactly the remote
    const edited = await pullForMerge({ ...cfg, readOnly: true }, { ...data('one'), globalVariables: { TOKEN: 'mine' } });
    expect(edited.mergeResult.merged.collections).toEqual(data('two').collections);
    expect(edited.mergeResult.merged.globalVariables).toEqual({ TOKEN: 'mine' });
  });

  it('turning the sync of environments on does not delete those of either side', async () => {
    const env = (id: string) => ({ _id: id, name: id, values: [] });
    const mine = makeData({ environments: [env('mine')] });
    const saved = syncBaseOf({ ...cfg, syncEnvironments: false }, mine);
    vi.mocked(loadSnapshot).mockResolvedValue({ data: saved } as never);
    serve(makeData({ environments: [env('theirs')] }));
    expect(await hasLocalEdits({ ...cfg, syncEnvironments: false }, mine)).toBe(false);
    expect((await pullForMerge({ ...cfg, syncEnvironments: false }, mine)).mergeResult.merged.environments).toEqual([env('mine')]);
    expect(await hasLocalEdits(cfg, mine)).toBe(true);
    const { mergeResult } = await pullForMerge(cfg, mine);
    expect(mergeResult.conflicts).toEqual([]);
    expect(mergeResult.merged.environments.map((e) => e._id).sort()).toEqual(['mine', 'theirs']);
  });

  it('a sync base restored from History has everything, synced or not', () => {
    const mine = makeData();
    expect(syncBaseOf({ ...cfg, syncEnvironments: false, syncGlobalVariables: false }, mine)).toMatchObject(mine);
  });

  it('a damaged base does not block a pull', async () => {
    vi.mocked(loadSnapshot).mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));
    serve(remote);
    expect((await pullWithMeta(cfg, makeData(), 'keep-remote')).data!.collections).toHaveLength(1);
    expect(await hasLocalUnpushedChanges(cfg, remote)).toBe(true);
    expect(await hasLocalEdits(cfg, remote)).toBe(true);
  });

  it('fields of a newer version, and traces of a merge, are not edits', async () => {
    vi.mocked(loadSnapshot).mockResolvedValue({ data: { ...remote, fromTheFuture: 1 } } as never);
    expect(await hasLocalEdits(cfg, remote)).toBe(false);
    expect(await hasLocalUnpushedChanges(cfg, remote)).toBe(false);
    vi.mocked(loadSnapshot).mockResolvedValue({ data: { ...remote, collectionVariables: { gone: { a: '1' } } } } as never);
    serve(remote);
    const { mergeResult } = await pullForMerge(cfg, { ...remote, collectionVariables: { gone: { a: '1' } }, globalVariables: { TOKEN: 'mine' } });
    expect(mergeResult.merged.collectionVariables).toEqual({});
  });

  it('a request renamed here is still the same one for a remote without ids', async () => {
    const item = (name: string, id?: string) => ({ ...(id ? { id } : {}), name, request: { method: 'GET', header: [], url: { raw: name.toLowerCase() } } });
    const data = (...item_: ReturnType<typeof item>[]) => makeData({ collections: [{ _id: 'c', info: { name: 'C', schema: '' }, item: item_ }] as never });
    vi.mocked(loadSnapshot).mockResolvedValue({ data: data(item('A', 'x')) } as never);
    serve(data(item('A'), item('B')));
    // A was renamed to B here and a new A was written; the remote has its own new B
    const { mergeResult, remoteData } = await pullForMerge(cfg, data(item('B', 'x'), item('A', 'new')));
    expect(remoteData.collections[0].item[0].id).toBe('x');
    expect(remoteData.collections[0].item[1].id).toMatch(/^sync-/);
    expect(mergeResult.conflicts).toEqual([]);
    expect(mergeResult.merged.collections[0].item.map((i) => i.name).sort()).toEqual(['A', 'B', 'B']);
  });

  it('using a workspace is not editing it', async () => {
    vi.mocked(loadSnapshot).mockResolvedValue({ data: remote } as never);
    expect(await hasLocalEdits(cfg, { ...remote, activeEnvironmentId: null, cookieJar: { 'x.io': [] } })).toBe(false);
    expect(await hasLocalEdits(cfg, { ...remote, globalVariables: { TOKEN: 'mine' } })).toBe(true);
    vi.mocked(loadSnapshot).mockResolvedValue(null);
    const empty = makeData({ environments: [], globalVariables: {}, globalVariableMeta: {} });
    expect(await hasLocalEdits(cfg, empty)).toBe(false);
    expect(await hasLocalEdits(cfg, remote)).toBe(true);
  });

  describe('OAuth tokens renewed by using the workspace', () => {
    const oauth = (more: object = {}) => ({ grantType: 'refresh_token', clientId: 'c', clientSecret: 's', tokenUrl: 't', refreshToken: 'R1', accessToken: 'A1', expiresAt: 1000, ...more });
    const data = (o: object, name = 'C') => makeData({ collections: [{ _id: 'c', info: { name, schema: '' }, auth: { type: 'oauth2', oauth2: o }, item: [] }] as never });
    const here = oauth({ refreshToken: 'R2', accessToken: 'A2', expiresAt: 2000, tokensAt: 2 });
    const there = oauth({ refreshToken: 'R3', accessToken: 'A3', expiresAt: 3000, tokensAt: 3 });
    beforeEach(() => { vi.mocked(loadSnapshot).mockResolvedValue({ data: data(oauth()) } as never); });

    it('are not an edit; other settings, or a refresh token typed by hand, are', async () => {
      expect(await hasLocalEdits(cfg, data(here))).toBe(false);
      expect(await hasLocalEdits(cfg, data({ ...here, clientId: 'mine' }))).toBe(true);
      expect(await hasLocalEdits(cfg, data({ ...here, refreshToken: 'typed', refreshTokenTypedAt: 5, tokensAt: undefined }))).toBe(true);
    });

    it('are not a conflict: the last ones obtained are kept', async () => {
      serve(data(there, 'Renamed'));
      const { mergeResult } = await pullForMerge(cfg, data(here));
      expect(mergeResult.conflicts).toEqual([]);
      expect(mergeResult.merged.collections[0]).toMatchObject({ info: { name: 'Renamed' }, auth: { oauth2: there } });
    });

    it('do not stand in the way of a change or a deletion of the other side', async () => {
      serve(data(oauth({ scopes: ['more'] })));
      const changed = await pullForMerge(cfg, data(here));
      expect(changed.mergeResult.conflicts).toEqual([]);
      expect(changed.mergeResult.merged.collections[0].auth?.oauth2).toMatchObject({ scopes: ['more'], refreshToken: 'R2' });
      serve(makeData());
      const deleted = await pullForMerge(cfg, data(here));
      expect(deleted.mergeResult.conflicts).toEqual([]);
      expect(deleted.mergeResult.merged.collections).toEqual([]);
    });

    it('nor the other way round: sent there, changed or deleted here', async () => {
      serve(data(there));
      const changed = await pullForMerge(cfg, data(oauth({ scopes: ['more'] })));
      expect(changed.mergeResult.conflicts).toEqual([]);
      expect(changed.mergeResult.merged.collections[0].auth?.oauth2).toMatchObject({ scopes: ['more'], refreshToken: 'R3' });
      const deleted = await pullForMerge(cfg, makeData());
      expect(deleted.mergeResult.conflicts).toEqual([]);
      expect(deleted.mergeResult.merged.collections).toEqual([]);
    });

    it('typed by hand on one side and renewed on the other: the typed one is kept', async () => {
      const typed = { ...oauth(), refreshToken: 'typed', refreshTokenTypedAt: 5 };
      for (const [mine, theirs] of [[typed, there], [here, typed]]) {
        serve(data(theirs));
        const { mergeResult } = await pullForMerge(cfg, data(mine));
        expect(mergeResult.conflicts).toEqual([]);
        expect(mergeResult.merged.collections[0].auth?.oauth2).toMatchObject({ refreshToken: 'typed' });
      }
    });

    it('typed by hand on both sides: the user is asked', async () => {
      serve(data({ ...oauth(), refreshToken: 'theirs', refreshTokenTypedAt: 6 }));
      const { mergeResult } = await pullForMerge(cfg, data({ ...oauth(), refreshToken: 'mine', refreshTokenTypedAt: 5 }));
      expect(mergeResult.conflicts.length).toBeGreaterThan(0);
    });

    it('are not lost to the used ones of the remote', async () => {
      serve(data(oauth(), 'Renamed'));
      // the base says what the remote has, so that the tokens of here are still to be sent
      expect((await pullWithMeta(cfg, data(here), 'keep-remote')).data!.collections[0].auth?.oauth2).toMatchObject(oauth());
      expect((await pullForMerge({ ...cfg, readOnly: true }, data(here))).mergeResult.merged.collections[0]).toMatchObject({ info: { name: 'Renamed' }, auth: { oauth2: here } });
    });
  });

  it('without a known base, local changes count and nothing is taken for the remote version', async () => {
    vi.mocked(loadSnapshot).mockResolvedValue(null);
    expect(await hasLocalUnpushedChanges(cfg, remote)).toBe(true);
    serve(makeData({ collections: [{ ...collection('theirs()'), _id: 'other' }] }));
    const { mergeResult } = await pullForMerge(cfg, remote);
    expect(mergeResult.merged.collections.map((c) => c._id).sort()).toEqual(['c', 'other']);
  });

  it('a merge compares the scripts as the remote has them', async () => {
    vi.mocked(loadSnapshot).mockResolvedValue({ data: waiting } as never);
    serve(makeData({ collections: [collection('theirs2()')] }));
    for (const pkg of [await pullForMerge(cfg, waiting), await rebaseAfterStale(cfg, waiting, remote)]) {
      expect(pkg.mergeResult.conflicts).toEqual([]);
      expect(pkg.mergeResult.merged.collections[0].item[0].event![0].script.exec).toEqual(['theirs2()']);
      expect(receiveSynced(pkg.mergeResult.merged, waiting).collections[0].item[0].event).toBeUndefined();
    }
  });
});
