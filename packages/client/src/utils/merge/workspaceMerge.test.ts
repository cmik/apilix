// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import type { WorkspaceData, AppCollection, AppEnvironment, CollectionItem } from '../../types';
import { applyNodeResolution, mergeWorkspaces, resolutionError } from './workspaceMerge';
import { applyResolution } from '../../components/ConflictMergeModal';

// ─── Factories ────────────────────────────────────────────────────────────────

function makeWorkspace(overrides: Partial<WorkspaceData> = {}): WorkspaceData {
  return {
    collections: [],
    environments: [],
    activeEnvironmentId: null,
    collectionVariables: {},
    globalVariables: {},
    cookieJar: {},
    mockCollections: [],
    mockRoutes: [],
    mockPort: 3001,
    ...overrides,
  };
}

function makeCollection(id: string, name: string, items: CollectionItem[] = []): AppCollection {
  return {
    _id: id,
    info: { name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: items,
  };
}

function makeEnv(id: string, name: string): AppEnvironment {
  return { _id: id, name, values: [] };
}

// ─── Identity merge (all equal) ───────────────────────────────────────────────

describe('mergeWorkspaces — all three snapshots equal', () => {
  it('produces no conflicts when base, local, and remote are identical', () => {
    const ws = makeWorkspace({ globalVariables: { HOST: 'http://localhost' } });
    const result = mergeWorkspaces(ws, ws, ws);
    expect(result.conflicts).toHaveLength(0);
  });

  it('preserves collections unchanged', () => {
    const col = makeCollection('c1', 'API');
    const ws = makeWorkspace({ collections: [col] });
    const result = mergeWorkspaces(ws, ws, ws);
    expect(result.merged.collections).toHaveLength(1);
    expect(result.merged.collections[0]._id).toBe('c1');
  });
});

// ─── Clean (non-conflicting) merges ──────────────────────────────────────────

describe('mergeWorkspaces — non-conflicting adds', () => {
  it('includes a collection added only by local', () => {
    const base = makeWorkspace();
    const local = makeWorkspace({ collections: [makeCollection('c1', 'Local Coll')] });
    const remote = makeWorkspace();
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.collections.some(c => c._id === 'c1')).toBe(true);
    expect(result.conflicts).toHaveLength(0);
  });

  it('includes an environment added only by remote', () => {
    const base = makeWorkspace();
    const local = makeWorkspace();
    const remote = makeWorkspace({ environments: [makeEnv('e1', 'Remote Env')] });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.environments.some(e => e._id === 'e1')).toBe(true);
    expect(result.conflicts).toHaveLength(0);
  });

  it('merges collections from both sides when different ids', () => {
    const base = makeWorkspace();
    const local = makeWorkspace({ collections: [makeCollection('c1', 'From Local')] });
    const remote = makeWorkspace({ collections: [makeCollection('c2', 'From Remote')] });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.collections).toHaveLength(2);
    expect(result.conflicts).toHaveLength(0);
  });

  it('increments autoMergedCount for auto-resolved changes', () => {
    const base = makeWorkspace();
    const local = makeWorkspace({ collections: [makeCollection('c1', 'L')] });
    const remote = makeWorkspace({ environments: [makeEnv('e1', 'R')] });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.autoMergedCount).toBeGreaterThan(0);
  });
});

// ─── Global variables merge ───────────────────────────────────────────────────

describe('mergeWorkspaces — globalVariables', () => {
  it('merges non-overlapping global variable changes', () => {
    const base = makeWorkspace({ globalVariables: {} });
    const local = makeWorkspace({ globalVariables: { LOCAL_KEY: 'lv' } });
    const remote = makeWorkspace({ globalVariables: { REMOTE_KEY: 'rv' } });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.globalVariables['LOCAL_KEY']).toBe('lv');
    expect(result.merged.globalVariables['REMOTE_KEY']).toBe('rv');
    expect(result.conflicts).toHaveLength(0);
  });

  it('reports a conflict when both sides change the same key to different values', () => {
    const base = makeWorkspace({ globalVariables: { HOST: 'base' } });
    const local = makeWorkspace({ globalVariables: { HOST: 'local' } });
    const remote = makeWorkspace({ globalVariables: { HOST: 'remote' } });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.conflicts.some(c => c.domain === 'globalVariables')).toBe(true);
  });

  it('no conflict when both sides set the same key to the same new value', () => {
    const base = makeWorkspace({ globalVariables: { KEY: 'old' } });
    const local = makeWorkspace({ globalVariables: { KEY: 'new' } });
    const remote = makeWorkspace({ globalVariables: { KEY: 'new' } });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.globalVariables['KEY']).toBe('new');
    expect(result.conflicts.filter(c => c.domain === 'globalVariables')).toHaveLength(0);
  });
});

// ─── Conflict scenarios ───────────────────────────────────────────────────────

describe('mergeWorkspaces — conflicts', () => {
  it('reports a rename-vs-rename conflict when both sides rename differently', () => {
    const col = makeCollection('c1', 'Original');
    const base = makeWorkspace({ collections: [col] });
    const local = makeWorkspace({ collections: [makeCollection('c1', 'Name By Local')] });
    const remote = makeWorkspace({ collections: [makeCollection('c1', 'Name By Remote')] });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.conflicts).toMatchObject([{ id: 'c1#field:info.name', kind: 'rename-vs-rename', local: 'Name By Local', remote: 'Name By Remote' }]);
  });

  it('reports a delete-vs-edit conflict when a request is modified locally but deleted remotely', () => {
    const req = { id: 'req1', name: 'List Users', request: { method: 'GET', url: 'https://api.example.com/users' } };
    const reqModified = { id: 'req1', name: 'List Users', request: { method: 'POST', url: 'https://api.example.com/users' } };
    const base = makeWorkspace({ collections: [makeCollection('c1', 'API', [req])] });
    const local = makeWorkspace({ collections: [makeCollection('c1', 'API', [reqModified])] });
    const remote = makeWorkspace({ collections: [makeCollection('c1', 'API', [])] });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.conflicts.some(c => c.id === 'req1' && c.kind === 'delete-vs-edit')).toBe(true);
  });
});

// ─── Environment variable metadata preservation ───────────────────────────────
//
// The merge engine must carry per-row metadata (secret, enabled, type) through
// all merge branches.  Previously only `value` was extracted and the row was
// reconstructed bare ({ key, value, enabled: true }), silently dropping
// `secret` and resetting `enabled`.

describe('mergeWorkspaces — environment value metadata (secret, enabled)', () => {
  it('preserves secret:true when neither side changed the value', () => {
    const env = { _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'abc', enabled: true, secret: true }] };
    const ws = makeWorkspace({ environments: [env] });
    const result = mergeWorkspaces(ws, ws, ws);
    const row = result.merged.environments[0].values.find(v => v.key === 'TOKEN');
    expect(row?.secret).toBe(true);
  });

  it('preserves secret:true when only local changed the value', () => {
    const base = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }] }] });
    const local = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'new-local', enabled: true, secret: true }] }] });
    const remote = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }] }] });

    const result = mergeWorkspaces(base, local, remote);
    const row = result.merged.environments[0].values.find(v => v.key === 'TOKEN');
    expect(row?.secret).toBe(true);
    expect(row?.value).toBe('new-local');
  });

  it('preserves secret:true when only remote changed the value', () => {
    const base = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }] }] });
    const local = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }] }] });
    const remote = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'new-remote', enabled: true, secret: true }] }] });

    const result = mergeWorkspaces(base, local, remote);
    const row = result.merged.environments[0].values.find(v => v.key === 'TOKEN');
    expect(row?.secret).toBe(true);
    expect(row?.value).toBe('new-remote');
  });

  it('uses local row metadata (secret, enabled) on conflict', () => {
    const base = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'old', enabled: true, secret: false }] }] });
    const local = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'local-val', enabled: true, secret: true }] }] });
    const remote = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'remote-val', enabled: true, secret: false }] }] });

    const result = mergeWorkspaces(base, local, remote);
    const row = result.merged.environments[0].values.find(v => v.key === 'TOKEN');
    // Local wins on conflict: local set secret:true
    expect(row?.secret).toBe(true);
    expect(row?.value).toBe('local-val');
    expect(result.conflicts.some(c => c.id === 'e1#TOKEN')).toBe(true);
  });

  it('preserves enabled:false when neither side changed the value', () => {
    const env = { _id: 'e1', name: 'Prod', values: [{ key: 'DISABLED', value: 'x', enabled: false }] };
    const ws = makeWorkspace({ environments: [env] });
    const result = mergeWorkspaces(ws, ws, ws);
    const row = result.merged.environments[0].values.find(v => v.key === 'DISABLED');
    expect(row?.enabled).toBe(false);
  });

  it('preserves enabled:false when only local changed the value', () => {
    const base = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'K', value: 'old', enabled: false }] }] });
    const local = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'K', value: 'new', enabled: false }] }] });
    const remote = makeWorkspace({ environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'K', value: 'old', enabled: false }] }] });

    const result = mergeWorkspaces(base, local, remote);
    const row = result.merged.environments[0].values.find(v => v.key === 'K');
    expect(row?.enabled).toBe(false);
    expect(row?.value).toBe('new');
  });

  it('does not strip secret:false (explicit false is preserved)', () => {
    const env = { _id: 'e1', name: 'Prod', values: [{ key: 'HOST', value: 'https://example.com', enabled: true, secret: false }] };
    const ws = makeWorkspace({ environments: [env] });
    const result = mergeWorkspaces(ws, ws, ws);
    const row = result.merged.environments[0].values.find(v => v.key === 'HOST');
    // false is preserved (not dropped to undefined)
    expect(row?.secret).toBe(false);
  });
});

// ─── mockPort ─────────────────────────────────────────────────────────────────

describe('mergeWorkspaces — mockPort', () => {
  it('uses local mockPort when local changed it', () => {
    const base = makeWorkspace({ mockPort: 3001 });
    const local = makeWorkspace({ mockPort: 3100 });
    const remote = makeWorkspace({ mockPort: 3001 });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.mockPort).toBe(3100);
  });

  it('falls back to remote mockPort when only remote changed it', () => {
    const base = makeWorkspace({ mockPort: 3001 });
    const local = makeWorkspace({ mockPort: 3001 });
    const remote = makeWorkspace({ mockPort: 3200 });
    const result = mergeWorkspaces(base, local, remote);
    expect(result.merged.mockPort).toBe(3200);
  });
});

// ─── Environment variable metadata preservation ───────────────────────────────
//
// After the secret-flag fix, mergeWorkspaces must carry all per-row metadata
// (secret, enabled, type) through every merge path so that `secret: true`
// rows are not silently downgraded to plain-text on the next disk write.

describe('mergeWorkspaces — env value metadata (secret, enabled) preservation', () => {
  function makeEnvWithVars(id: string, name: string, values: AppEnvironment['values']): AppEnvironment {
    return { _id: id, name, values };
  }

  // Helper: find the merged env value by key
  function findVal(result: ReturnType<typeof mergeWorkspaces>, envId: string, key: string) {
    const env = result.merged.environments.find(e => e._id === envId);
    return env?.values.find(v => v.key === key);
  }

  it('preserves secret:true on an unchanged row (no-change path)', () => {
    const env: AppEnvironment = makeEnvWithVars('e1', 'Prod', [
      { key: 'TOKEN', value: 'abc', enabled: true, secret: true },
    ]);
    const ws = makeWorkspace({ environments: [env] });
    const result = mergeWorkspaces(ws, ws, ws);
    expect(findVal(result, 'e1', 'TOKEN')?.secret).toBe(true);
  });

  it('preserves secret:true when only local changed the value', () => {
    const base = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }])],
    });
    const local = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'new', enabled: true, secret: true }])],
    });
    const remote = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }])],
    });
    const result = mergeWorkspaces(base, local, remote);
    const val = findVal(result, 'e1', 'TOKEN');
    expect(val?.value).toBe('new');
    expect(val?.secret).toBe(true);
  });

  it('preserves secret:true when only remote changed the value', () => {
    const base = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }])],
    });
    const local = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }])],
    });
    const remote = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'remote-new', enabled: true, secret: true }])],
    });
    const result = mergeWorkspaces(base, local, remote);
    const val = findVal(result, 'e1', 'TOKEN');
    expect(val?.value).toBe('remote-new');
    expect(val?.secret).toBe(true);
  });

  it('preserves secret:true when both sides converged on the same new value', () => {
    const base = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }])],
    });
    const local = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'same-new', enabled: true, secret: true }])],
    });
    const remote = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'same-new', enabled: true, secret: true }])],
    });
    const result = mergeWorkspaces(base, local, remote);
    const val = findVal(result, 'e1', 'TOKEN');
    expect(val?.value).toBe('same-new');
    expect(val?.secret).toBe(true);
    expect(result.conflicts.filter(c => c.domain === 'environment')).toHaveLength(0);
  });

  it('preserves secret:true (local metadata) in a field-overlap conflict', () => {
    const base = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'old', enabled: true, secret: true }])],
    });
    const local = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'local-val', enabled: true, secret: true }])],
    });
    const remote = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'TOKEN', value: 'remote-val', enabled: true, secret: false }])],
    });
    const result = mergeWorkspaces(base, local, remote);
    const val = findVal(result, 'e1', 'TOKEN');
    // Local wins by default in conflicts
    expect(val?.value).toBe('local-val');
    expect(val?.secret).toBe(true);
    expect(result.conflicts.some(c => c.id === 'e1#TOKEN')).toBe(true);
  });

  it('preserves enabled:false on an unchanged row', () => {
    const env: AppEnvironment = makeEnvWithVars('e1', 'Prod', [
      { key: 'DISABLED', value: 'x', enabled: false, secret: false },
    ]);
    const ws = makeWorkspace({ environments: [env] });
    const result = mergeWorkspaces(ws, ws, ws);
    expect(findVal(result, 'e1', 'DISABLED')?.enabled).toBe(false);
  });

  it('preserves enabled:false when only local changed the value', () => {
    const base = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'HOST', value: 'old', enabled: false }])],
    });
    const local = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'HOST', value: 'new', enabled: false }])],
    });
    const remote = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'HOST', value: 'old', enabled: false }])],
    });
    const result = mergeWorkspaces(base, local, remote);
    const val = findVal(result, 'e1', 'HOST');
    expect(val?.value).toBe('new');
    expect(val?.enabled).toBe(false);
  });

  it('does not affect plain (non-secret) rows', () => {
    const base = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'HOST', value: 'old', enabled: true }])],
    });
    const local = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'HOST', value: 'new', enabled: true }])],
    });
    const remote = makeWorkspace({
      environments: [makeEnvWithVars('e1', 'Prod', [{ key: 'HOST', value: 'old', enabled: true }])],
    });
    const result = mergeWorkspaces(base, local, remote);
    const val = findVal(result, 'e1', 'HOST');
    expect(val?.value).toBe('new');
    expect(val?.secret).toBeFalsy();
  });
});

describe('mergeWorkspaces: database connections', () => {
  it('keeps this device\'s connections when the base was saved without any', () => {
    const base = makeWorkspace({});
    const db = { id: 'd1', name: 'db' } as never;
    const local = makeWorkspace({ databases: [db], activeDatabaseId: 'd1' });
    const result = mergeWorkspaces(base, local, makeWorkspace({}));
    expect(result.merged.databases).toEqual([db]);
    expect(result.merged.activeDatabaseId).toBe('d1');
  });
});

describe('mergeWorkspaces: fields of a collection, a folder and a request', () => {
  const script = (listen: 'prerequest' | 'test', code: string) => ({ listen, script: { type: 'text/javascript', exec: code.split('\n') } });
  const start = () => makeWorkspace({
    collections: [{
      ...makeCollection('c1', 'API', [
        { id: 'f', name: 'Folder', event: [script('test', 'folder()')], item: [
          { id: 'r', name: 'Get', description: 'd', request: { method: 'GET', url: { raw: 'https://a.test/x' }, header: [{ key: 'A', value: '1' }, { key: 'B', value: '1' }], auth: { type: 'bearer', bearer: [{ key: 'token', value: 't' }] } } },
          { id: 'm', name: 'Mongo', request: { method: 'MONGO', url: '', mongodb: { operation: 'script', script: 's1', maxTimeMS: 1 } as never } },
        ] },
      ]),
      event: [script('prerequest', 'col()')],
    }],
  });
  const nodes = (ws: WorkspaceData) => { const c = ws.collections[0]; const f = c.item[0]; return { c, f, r: f.item![0], m: f.item![1] }; };
  const run = (local: (n: ReturnType<typeof nodes>) => void, remote: (n: ReturnType<typeof nodes>) => void, base: WorkspaceData = start()) => {
    const [l, r] = [start(), start()];
    local(nodes(l)); remote(nodes(r));
    const result = mergeWorkspaces(base, l, r);
    return { ...result, n: nodes(result.merged), l, r };
  };
  /** What the other person changed, everywhere. */
  const theirs = ({ c, f, r, m }: ReturnType<typeof nodes>) => {
    c.event = [script('prerequest', 'col2()')]; c.auth = { type: 'basic' } as never; c.info.description = 'about';
    f.name = 'Renamed'; f.event = [script('test', 'folder2()')];
    r.request!.method = 'POST'; r.request!.url = { raw: 'https://a.test/y' }; r.request!.auth = { type: 'noauth' } as never;
    r.request!.body = { mode: 'raw', raw: '{}' }; r.request!.header = [{ key: 'B', value: '1' }]; r.apilix = { tags: ['t'] }; delete r.description;
    (m.request!.mongodb as { script: string }).script = 's2';
  };

  it('takes every change of the other side', () => {
    const { conflicts, merged, r } = run(() => {}, theirs);
    expect(conflicts).toEqual([]);
    expect(merged.collections).toEqual(r.collections);
  });

  it('keeps every local change', () => {
    const { conflicts, merged, l } = run(theirs, () => {});
    expect(conflicts).toEqual([]);
    expect(merged.collections).toEqual(l.collections);
  });

  it('combines changes of different fields, also inside the MongoDB configuration', () => {
    const { conflicts, n } = run(({ r, m }) => { r.request!.url = { raw: 'https://mine.test' }; (m.request!.mongodb as { maxTimeMS: number }).maxTimeMS = 9; r.request!.header![0].value = '2'; },
      ({ r, m }) => { r.request!.method = 'PUT'; (m.request!.mongodb as { script: string }).script = 's2'; r.request!.header!.pop(); });
    expect(conflicts).toEqual([]);
    expect(n.r.request).toMatchObject({ method: 'PUT', url: { raw: 'https://mine.test' }, header: [{ key: 'A', value: '2' }] });
    expect(n.m.request!.mongodb).toMatchObject({ script: 's2', maxTimeMS: 9 });
  });

  it('does not take what an editor adds on save for a change', () => {
    const { conflicts, n } = run(({ r }) => { r.request!.url = { raw: 'https://a.test/x', variable: [] }; r.request!.body = undefined; r.request!.requestSettings = {}; r.event = []; }, ({ r }) => { r.request!.url = { raw: 'https://a.test/y' }; });
    expect(conflicts).toEqual([]);
    expect(n.r.request!.url).toEqual({ raw: 'https://a.test/y' });
  });

  it('asks when both changed the same field, and applies the choice', () => {
    const both = (v: string) => ({ c, f, r, m }: ReturnType<typeof nodes>) => {
      c.info.name = v; f.event = [script('test', v)]; c.event = [script('prerequest', v)]; r.name = v;
      r.request!.url = { raw: v }; r.request!.header = [{ key: 'A', value: v }]; (m.request!.mongodb as { script: string }).script = v;
      r.request!.auth = v === 'mine' ? { type: 'basic' } as never : undefined;
    };
    const { conflicts, merged, l, r } = run(both('mine'), both('yours'));
    expect(conflicts.map((c) => c.id).sort()).toEqual(['c1#field:info.name', 'c1#script:prerequest', 'f#script:test', 'm#field:request.mongodb.script', 'r#field:name', 'r#field:request.auth', 'r#field:request.header', 'r#field:request.url']);
    expect(merged.collections).toEqual(l.collections);
    for (const c of conflicts) applyNodeResolution(merged, c, c.local);
    expect(merged.collections).toEqual(l.collections);
    for (const c of conflicts) applyNodeResolution(merged, c, c.remote);
    expect(JSON.parse(JSON.stringify(merged.collections))).toEqual(JSON.parse(JSON.stringify(r.collections)));
    applyNodeResolution(merged, conflicts.find((c) => c.id === 'r#field:request.url')!, '{ not json');
    expect(nodes(merged).r.request!.url).toEqual({ raw: 'yours' });
  });

  it('a repeated header is not merged by name', () => {
    const { conflicts, n } = run(({ r }) => { r.request!.header = [{ key: 'A', value: '1' }, { key: 'A', value: '2' }]; }, ({ r }) => { r.request!.header = [{ key: 'C', value: '1' }]; });
    expect(conflicts.map((c) => c.id)).toEqual(['r#field:request.header']);
    expect(n.r.request!.header).toHaveLength(2);
  });

  it('without a base, keeps what only one side has and asks about the rest', () => {
    const { conflicts, merged } = run(({ c, r }) => { c.item.push({ id: 'mine', name: 'Mine' }); r.request!.method = 'PUT'; }, ({ c }) => { c.item.push({ id: 'yours', name: 'Yours' }); }, makeWorkspace());
    expect(merged.collections[0].item.map((i) => i.id)).toEqual(['f', 'yours', 'mine']);
    expect(conflicts.map((c) => c.id)).toEqual(['r#field:request.method']);
  });

  it('the choice to delete deletes', () => {
    const { conflicts, merged } = run(({ f }) => { f.item!.shift(); }, ({ r }) => { r.request!.method = 'PUT'; });
    expect(conflicts).toMatchObject([{ id: 'r', kind: 'delete-vs-edit', local: '' }]);
    expect(nodes(merged).f.item).toHaveLength(2);
    applyNodeResolution(merged, conflicts[0], '');
    expect(nodes(merged).f.item!.map((i) => i.id)).toEqual(['m']);
  });

  it('keeps a variable switched off by one side', () => {
    const env = (enabled: boolean) => makeWorkspace({ environments: [{ ...makeEnv('e', 'E'), values: [{ key: 'a', value: '1', enabled }] }] });
    for (const [l, r] of [[false, true], [true, false]]) {
      expect(mergeWorkspaces(env(true), env(l), env(r)).merged.environments[0].values[0].enabled).toBe(false);
    }
  });

  it('follows a request moved by one side and edited by the other', () => {
    const move = ({ c, f }: ReturnType<typeof nodes>) => { c.item.push(f.item!.shift()!); };
    const edit = ({ r }: ReturnType<typeof nodes>) => { r.request!.method = 'PUT'; };
    for (const [l, r] of [[move, edit], [edit, move]]) {
      const { conflicts, merged } = run(l, r);
      expect(conflicts).toEqual([]);
      const [c] = merged.collections;
      expect(c.item.map((i) => i.id).sort()).toEqual(['f', 'r']);
      expect(c.item.find((i) => i.id === 'r')!.request!.method).toBe('PUT');
      expect(c.item.find((i) => i.id === 'f')!.item!.map((i) => i.id)).toEqual(['m']);
    }
  });

  it('follows it into a new folder too, and loses nothing when moves contradict each other', () => {
    const toNew = ({ c, f }: ReturnType<typeof nodes>) => { c.item.push({ id: 'n', name: 'New', item: [f.item!.shift()!] }); };
    const { merged } = run(toNew, ({ r }) => { r.request!.method = 'PUT'; });
    expect(merged.collections[0].item[1].item![0].request!.method).toBe('PUT');
    const two = () => makeWorkspace({ collections: [makeCollection('c', 'C', [{ id: 'a', name: 'A', item: [] }, { id: 'b', name: 'B', item: [] }])] });
    const [l, r] = [two(), two()];
    const put = (ws: WorkspaceData, into: number) => { const items = ws.collections[0].item; const [other] = items.splice(1 - into, 1); items[0].item!.push(other); };
    put(l, 1); put(r, 0);
    const text = JSON.stringify(mergeWorkspaces(two(), l, r).merged.collections);
    expect(text).toContain('"id":"a"');
    expect(text).toContain('"id":"b"');
  });

  it('a request moved into a folder the other side deleted survives the deletion, with its edits', () => {
    const tree = (r: object, inF: boolean, withF = true) => {
      const item = { id: 'r', name: 'R', request: { method: 'GET', url: 'u', ...r } } as CollectionItem;
      return makeWorkspace({ collections: [makeCollection('c', 'C', [...(inF ? [] : [item]), ...(withF ? [{ id: 'f', name: 'F', item: inF ? [item] : [] }] : [])])] });
    };
    const check = (result: ReturnType<typeof mergeWorkspaces>) => {
      expect(result.conflicts).toMatchObject([{ id: 'f', kind: 'delete-vs-edit' }]);
      // keeping the folder does not bring a second, older copy
      applyNodeResolution(result.merged, result.conflicts[0], result.conflicts[0].local || result.conflicts[0].remote);
      expect(JSON.stringify(result.merged).match(/"id":"r"/g)).toHaveLength(1);
      applyNodeResolution(result.merged, result.conflicts[0], '');
      expect(result.merged.collections[0].item).toMatchObject([{ id: 'r', request: { method: 'PUT' } }]);
    };
    const moved = tree({}, true); const deleted = tree({ method: 'PUT' }, false, false);
    check(mergeWorkspaces(tree({}, false), deleted, moved));
    check(mergeWorkspaces(tree({}, false), moved, deleted));
    // the other way round: moved out of a folder that is deleted, edited inside it by the other
    check(mergeWorkspaces(tree({}, true), tree({ method: 'PUT' }, true), tree({}, false, false)));
  });

  it('without a base, a request in two places is one request', () => {
    const { merged, conflicts } = run(({ c, f }) => { c.item.push(f.item!.shift()!); }, () => {}, makeWorkspace());
    expect(conflicts).toEqual([]);
    expect(JSON.stringify(merged.collections).match(/"id":"r"/g)).toHaveLength(1);
  });

  it('takes the order of the side that changed it', () => {
    const list = (...ids: string[]) => makeWorkspace({ collections: [makeCollection('c', 'C', ids.map((id) => ({ id, name: id })))], environments: ids.map((id) => makeEnv(id, id)) });
    const ids = (...sides: WorkspaceData[]) => { const { merged } = mergeWorkspaces(sides[0], sides[1], sides[2]); return [merged.collections[0].item.map((i) => i.id).join(''), merged.environments.map((e) => e._id).join('')]; };
    const base = list('a', 'b', 'c');
    expect(ids(base, list('a', 'b', 'c', 'x'), list('c', 'a', 'b'))).toEqual(['cxab', 'cxab']);
    expect(ids(base, list('c', 'b', 'a'), base)).toEqual(['cba', 'cba']);
    expect(ids(base, base, list('a', 'x', 'b', 'c'))).toEqual(['axbc', 'axbc']);
    expect(ids(base, list('b', 'a', 'c'), list('c', 'b', 'a'))).toEqual(['bac', 'bac']);
  });

  it('a deleted collection whose requests were edited is a conflict', () => {
    const edited = start(); nodes(edited).r.request!.method = 'PUT';
    for (const [l, r] of [[edited, makeWorkspace()], [makeWorkspace(), edited]]) {
      const { conflicts, merged } = mergeWorkspaces(start(), l, r);
      expect(conflicts).toMatchObject([{ id: 'c1', kind: 'delete-vs-edit' }]);
      expect(merged.collections).toEqual(edited.collections);
    }
  });

  it('a request deleted by one side and moved by the other is a conflict', () => {
    const { conflicts, merged } = run(({ f }) => { f.item!.shift(); }, ({ c, f }) => { c.item.push(f.item!.shift()!); });
    expect(conflicts).toMatchObject([{ id: 'r', kind: 'delete-vs-edit', local: '' }]);
    applyNodeResolution(merged, conflicts[0], '');
    expect(JSON.stringify(merged)).not.toContain('"id":"r"');
  });

  it('a gRPC method can be emptied, and a whole entry only when a side deleted it', () => {
    const at = { domain: 'request', kind: 'field-overlap', label: '', base: null, local: '', remote: '' } as const;
    expect(resolutionError({ ...at, id: 'r#field:request.grpc.method' }, '')).toBeNull();
    expect(resolutionError({ ...at, id: 'm', domain: 'mockRoute' }, '')).toMatch(/empty/);
    expect(resolutionError({ ...at, id: 'm', domain: 'mockRoute', kind: 'delete-vs-edit' }, '')).toBeNull();
  });

  it('a name cannot be emptied', () => {
    const { conflicts, merged } = run(({ c }) => { c.info.name = 'A'; }, ({ c }) => { c.info.name = 'B'; });
    applyNodeResolution(merged, conflicts[0], '');
    expect(merged.collections[0].info.name).toBe('A');
    expect(resolutionError(conflicts[0], ' ')).toMatch(/empty/);
    expect(resolutionError(conflicts[0], 'C')).toBeNull();
  });

  it('refuses a text that cannot be read, only where JSON is needed', () => {
    const at = (id: string) => ({ id, domain: 'request', kind: 'field-overlap', label: '', base: null, local: '', remote: '' }) as const;
    expect(resolutionError(at('r#field:request.header'), '[{},]')).toMatch(/JSON/);
    expect(resolutionError(at('r#field:request.header'), '[]')).toBeNull();
    for (const id of ['r#body', 'r#script:test', 'r#field:description', 'r#field:request.mongodb.script']) expect(resolutionError(at(id), '{ x')).toBeNull();
  });
});

describe('mergeWorkspaces: environments, variables and lists', () => {
  const row = (key: string, value: string, more = {}) => ({ key, value, enabled: true, ...more });
  const env = (name: string, ...values: AppEnvironment['values']) => makeWorkspace({ environments: [{ _id: 'e', name, values }] });

  it('without a base, asks about a name and keeps a secret secret', () => {
    const { conflicts, merged } = mergeWorkspaces(makeWorkspace(), env('Staging', row('t', 'abc')), env('Preprod', row('t', 'abc', { secret: true })));
    expect(conflicts).toMatchObject([{ kind: 'rename-vs-rename' }]);
    expect(merged.environments[0]).toMatchObject({ name: 'Staging', values: [{ secret: true }] });
    applyResolution(merged, conflicts[0], conflicts[0].remote);
    expect(merged.environments[0]).toMatchObject({ name: 'Preprod', values: [{ key: 't' }] });
  });

  it('a variable deleted on one side and changed on the other is kept until the choice to delete', () => {
    const base = env('E', row('constructor', '1'), row('b', '1'));
    const edited = env('E', row('constructor', '2'), row('b', '1'));
    for (const [l, r] of [[edited, env('E', row('b', '1'))], [env('E', row('b', '1')), edited]]) {
      const { conflicts, merged } = mergeWorkspaces(base, l, r);
      expect(conflicts).toMatchObject([{ kind: 'delete-vs-edit' }]);
      expect(merged.environments[0].values).toHaveLength(2);
      applyResolution(merged, conflicts[0], [conflicts[0].local, conflicts[0].remote].find((v) => v !== '2')!);
      expect(merged.environments[0].values.map((v) => v.key)).toEqual(['b']);
    }
    const flat = mergeWorkspaces(makeWorkspace({ globalVariables: { a: '1' } }), makeWorkspace({ globalVariables: { a: '2' } }), makeWorkspace());
    expect(flat.merged.globalVariables).toEqual({ a: '2' });
    applyResolution(flat.merged, flat.conflicts[0], ''); // an empty value is a value
    expect(flat.merged.globalVariables).toEqual({ a: '' });
    applyResolution(flat.merged, flat.conflicts[0], flat.conflicts[0].remote);
    expect(flat.merged.globalVariables).toEqual({});
  });

  it('a global kept after a deletion keeps its secret flag, and removing the last flag works', () => {
    const ws = (values: Record<string, string>, meta: object) => makeWorkspace({ globalVariables: values, globalVariableMeta: meta as never });
    const secret = { T: { secret: true } };
    for (const [l, r] of [[ws({}, {}), ws({ T: '2' }, secret)], [ws({ T: '2' }, secret), ws({}, {})]]) {
      expect(mergeWorkspaces(ws({ T: '1' }, secret), l, r).merged.globalVariableMeta).toEqual(secret);
    }
    expect(mergeWorkspaces(ws({ T: '1' }, secret), ws({ T: '1' }, {}), ws({ T: '1' }, secret)).merged.globalVariableMeta).toEqual({});
  });

  it('the choice of a name does not touch a list to choose too', () => {
    const { conflicts, merged } = mergeWorkspaces(makeWorkspace(), env('A', row('u', '1'), row('u', '2')), env('B', row('u', '3')));
    expect(new Set(conflicts.map((c) => c.id)).size).toBe(2);
    applyResolution(merged, conflicts.find((c) => c.kind === 'rename-vs-rename')!, '"B"');
    expect(merged.environments[0]).toMatchObject({ name: 'B', values: [{ key: 'u' }, { key: 'u' }] });
    const list = conflicts.find((c) => c.kind === 'field-overlap')!;
    applyResolution(merged, list, list.remote);
    expect(merged.environments[0]).toMatchObject({ name: 'B', values: [{ value: '3' }] });
  });

  it('keeps a variable written twice', () => {
    const base = env('E', row('u', '1'), row('u', '2', { enabled: false }));
    expect(mergeWorkspaces(base, base, base).merged.environments).toEqual(base.environments);
    const more = env('E', ...base.environments[0].values, row('x', '1'));
    expect(mergeWorkspaces(base, base, more).merged.environments).toEqual(more.environments);
    expect(mergeWorkspaces(base, env('E', row('u', '3')), more).conflicts).toMatchObject([{ id: 'e', kind: 'field-overlap' }]);
  });

  it('an environment both renamed and edited is not deleted silently', () => {
    expect(mergeWorkspaces(env('E', row('a', '1')), env('F', row('a', '2')), makeWorkspace()).conflicts).toMatchObject([{ kind: 'delete-vs-edit' }]);
  });

  it('merges connections and mock collections entry by entry', () => {
    const lists = (...ids: string[]) => makeWorkspace({ databases: ids.map((_id) => ({ _id, name: _id })) as never, mockCollections: ids.map((id) => ({ id, name: id, enabled: true, description: '' })) });
    const idsOf = (ws: WorkspaceData) => [ws.databases!.map((d) => d._id), ws.mockCollections.map((c) => c.id)];
    expect(idsOf(mergeWorkspaces(makeWorkspace(), lists('a'), lists('b')).merged)).toEqual([['a', 'b'], ['a', 'b']]);
    const [tested, moved] = [lists('a'), lists('a')];
    Object.assign(tested.databases![0], { testStatus: 'ok', lastTestedAt: 'now' }); Object.assign(moved.databases![0], { host: 'new' });
    expect(mergeWorkspaces(lists('a'), tested, moved).merged.databases).toMatchObject([{ host: 'new' }]);
    expect(idsOf(mergeWorkspaces(lists('a', 'b'), lists('b', 'c'), lists('a', 'b')).merged)).toEqual([['b', 'c'], ['b', 'c']]);
  });
});
