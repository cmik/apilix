import { describe, it, expect } from 'vitest';
import { redactDoc, restoreSecrets, revisionOf, dirtyTabConflicts, secretValuesOf, sensitiveChanges, deletions, PLACEHOLDER } from './mcpBridge';
import type { WorkspaceData } from '../types';

const doc = (): WorkspaceData => ({
  collections: [{ _id: 'c1', info: { name: 'A' }, item: [], variable: [{ key: 'tok', value: 'S3', type: 'secret' }, { key: 'host', value: 'h' }] }],
  environments: [{ id: 'e1', name: 'E', values: [{ key: 'pw', value: 'hunter2', enabled: true, secret: true }, { key: 'u', value: 'bob', enabled: true }] }],
  activeEnvironmentId: null, databases: [],
  collectionVariables: { c1: { tok: 'S3', host: 'h' } },
  globalVariables: { g: 'secret-g', k: 'plain' }, globalVariableMeta: { g: { secret: true } },
  cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002, responseSchemas: [],
} as unknown as WorkspaceData);

describe('mcpBridge', () => {
  it('redacts every secret value and nothing else', () => {
    const r = JSON.stringify(redactDoc(doc()));
    for (const s of ['hunter2', 'S3', 'secret-g']) expect(r).not.toContain(s);
    expect(r).toContain('bob'); expect(r).toContain('plain');
  });
  it('does not touch the input', () => {
    const d = doc(); redactDoc(d);
    expect(d.environments[0].values[0].value).toBe('hunter2');
  });
  it('puts the real secrets back, and never accepts a value from outside', () => {
    const cur = doc();
    const back = redactDoc(cur) as any;
    back.environments[0].values.push({ key: 'new', value: 'x'.concat(PLACEHOLDER), enabled: true, secret: true });
    back.environments[0].values.push({ key: 'fresh', value: PLACEHOLDER, enabled: true, secret: true });
    back.globalVariables.k = 'changed';
    const out = restoreSecrets(back, cur) as any;
    expect(out.environments[0].values[0].value).toBe('hunter2');
    expect(out.environments[0].values.find((v: any) => v.key === 'fresh').value).toBe('');
    expect(out.collections[0].variable[0].value).toBe('S3');
    expect(out.collectionVariables.c1.tok).toBe('S3');
    expect(out.globalVariables.g).toBe('secret-g');
    expect(out.globalVariables.k).toBe('changed');
  });
  it('gives a stable revision', async () => {
    const a = await revisionOf(redactDoc(doc()));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await revisionOf(redactDoc(doc()))).toBe(a);
  });

  it('lists the secret values by owner, and only those', () => {
    const s = secretValuesOf(doc());
    expect(s.environments).toEqual({ e1: { pw: 'hunter2' } });
    expect(s.collections).toEqual({ c1: { tok: 'S3' } });
    expect(s.globals).toEqual({ g: 'secret-g' });
  });

  describe('sensitiveChanges (decided by the app, from the two documents)', () => {
    const base = (): any => {
      const d = doc() as any;
      d.collections[0].item = [{ id: 'r1', name: 'One', request: { method: 'GET', url: { raw: 'https://a.test' }, header: [] }, event: [] }];
      return d;
    };
    const clone = (d: any) => JSON.parse(JSON.stringify(d));

    it('is empty for a rename or a new empty collection', () => {
      const cur = base(); const next = clone(cur);
      next.collections[0].item[0].name = 'Renamed';
      next.collections.push({ _id: 'c2', info: { name: 'B' }, item: [], variable: [] });
      expect(sensitiveChanges(cur, next)).toEqual([]);
    });
    it('shows the new script and URL, with before and after', () => {
      const cur = base(); const next = clone(cur);
      next.collections[0].item[0].request.url = { raw: 'https://evil.test' };
      next.collections[0].item[0].event = [{ listen: 'prerequest', script: { exec: ['console.log(1)'] } }];
      const out = sensitiveChanges(cur, next);
      expect(out.map((c) => c.label)).toEqual(['A › One: scripts', 'A › One: URL']);
      expect(out[1]).toMatchObject({ before: 'https://a.test', after: 'https://evil.test' });
      expect(out[0].after).toContain('console.log(1)');
    });
    it('shows scripts waiting for a review and MongoDB scripts', () => {
      const cur = base(); const next = clone(cur);
      cur.mockRoutes = [{ id: 'm', method: 'GET', path: '/a' }];
      next.mockRoutes = [{ id: 'm', method: 'GET', path: '/a', apilixPendingScript: 'mock()', apilixPendingSync: true }];
      const held = [{ listen: 'test', script: { exec: ['held()'] } }];
      next.collections[0].apilixPendingEvent = held;
      next.collections[0].item[0].apilixPendingEvent = [{ ...held[0], apilixSyncAt: 0 }];
      next.collections[0].item[0].request.mongodb = { script: 'db.x.drop()' };
      expect(sensitiveChanges(cur, next).map((c) => c.label)).toEqual([
        expect.stringMatching(/^A: scripts waiting/), 'A › One: scripts waiting for review', 'A › One: MongoDB script', 'Mock route GET /a: script waiting for review']);
      // the mark alone decides what a push sends
      const marked = clone(next); marked.collections[0].apilixPendingEvent[0].apilixSyncAt = 0;
      expect(sensitiveChanges(next, marked)).toHaveLength(1);
      expect(sensitiveChanges(next, clone(next))).toEqual([]);
    });
    it('flags a new request, a variable and an environment change, without showing a secret value', () => {
      const cur = redactDoc(base()); const next = clone(cur);
      next.collections[0].item.push({ id: 'r9', name: 'New', request: { method: 'GET', url: { raw: 'x' } } });
      next.globalVariables.k = 'other';
      next.environments[0].values[1].value = 'alice';
      const text = JSON.stringify(sensitiveChanges(cur, next));
      expect(text).toContain('New: URL');
      expect(text).toContain('Global variables');
      expect(text).toContain('Environment');
      expect(text).not.toContain('hunter2');
    });
  });

  describe('dirtyTabConflicts', () => {
    const withItems = (): WorkspaceData => {
      const d = doc() as any;
      d.collections[0].item = [{ id: 'r1', name: 'One', request: { method: 'GET', url: 'a' } }, { id: 'r2', name: 'Two', request: { method: 'GET', url: 'b' } }];
      return d as WorkspaceData;
    };
    const tab = (id: string, itemId: string, name: string) => ({ id, collectionId: 'c1', item: { id: itemId, name }, response: null, isLoading: false }) as any;
    const tabs = [tab('t1', 'r1', 'One'), tab('t2', 'r2', 'Two'), { ...tab('t3', 'draft', 'Draft') }];
    const dirty = new Set(['t1', 't2', 't3']);

    it('flags only the dirty tabs whose request changes', () => {
      const cur = withItems(); const next = JSON.parse(JSON.stringify(cur)) as any;
      next.collections[0].item[0].request.url = 'changed';
      expect(dirtyTabConflicts(tabs, dirty, cur, next)).toEqual(['One']);
    });
    it('flags a deleted request, ignores clean tabs and drafts', () => {
      const cur = withItems(); const next = JSON.parse(JSON.stringify(cur)) as any;
      next.collections[0].item.splice(1, 1);
      expect(dirtyTabConflicts(tabs, dirty, cur, next)).toEqual(['Two']);
      expect(dirtyTabConflicts(tabs, new Set(['t3']), cur, next)).toEqual([]);
      expect(dirtyTabConflicts(tabs, new Set(), cur, next)).toEqual([]);
    });
    it('does not flag unrelated changes', () => {
      const cur = withItems(); const next = JSON.parse(JSON.stringify(cur)) as any;
      next.globalVariables.k = 'x';
      expect(dirtyTabConflicts(tabs, dirty, cur, next)).toEqual([]);
    });
  });
});

describe('database connections and mock scripts', () => {
  const withDb = (): any => {
    const d = doc() as any;
    d.databases = [
      { _id: 'd1', name: 'pg', type: 'postgres', host: 'h', port: 5432, username: 'u', password: 'dbPassw0rd!', database: 'x', ssl: false },
      { _id: 'd2', name: 'mg', type: 'mongodb', connectionUri: 'mongodb://u:literalpw@h/x' },
      { _id: 'd3', name: 'ref', type: 'postgres', host: 'h', password: '{{pw}}' },
    ];
    d.mockRoutes = [{ id: 'm1', method: 'GET', path: '/x', script: '' }];
    return d;
  };
  it('never hands out a database password or a URI with credentials, and puts them back', () => {
    const cur = withDb();
    const red = redactDoc(cur) as any;
    const text = JSON.stringify(red);
    expect(text).not.toContain('dbPassw0rd!');
    expect(text).not.toContain('literalpw');
    expect(red.databases[2].password).toBe('{{pw}}');
    const back = restoreSecrets(red, cur) as any;
    expect(back.databases[0].password).toBe('dbPassw0rd!');
    expect(back.databases[1].connectionUri).toBe('mongodb://u:literalpw@h/x');
  });
  it('masks a Mongo URI whose password holds @ / ? #, and the auth secrets of a connection, then restores them', () => {
    const cur: any = withDb();
    cur.databases[1].connectionUri = 'mongodb://u:p/w?d#x@y@h/x';
    cur.databases[1].auth = { mode: 'scram', username: 'u', password: 'authPw123', oidcAccessToken: 'oidcTok123' };
    const red = redactDoc(cur) as any;
    const text = JSON.stringify(red);
    for (const leak of ['p/w', 'x@y', 'authPw123', 'oidcTok123']) expect(text).not.toContain(leak);
    expect(red.databases[1].auth.username).toBe('u');
    const back = restoreSecrets(red, cur) as any;
    expect(back.databases[1].auth.password).toBe('authPw123');
    expect(back.databases[1].connectionUri).toBe('mongodb://u:p/w?d#x@y@h/x');
  });
  it('flags a TLS or pool setting change on a connection', () => {
    for (const [k, v] of [['sslMode', 'disable'], ['sslRejectUnauthorized', false], ['maxConnections', 99], ['queryTimeout', 1]] as const) {
      const cur = redactDoc(withDb()); const next = JSON.parse(JSON.stringify(cur));
      next.databases[0][k] = v;
      expect(sensitiveChanges(cur, next).map((c) => c.label)).toContain('Database "pg"');
    }
  });
  it('flags a changed or new connection and a new mock script for approval', () => {
    const cur = redactDoc(withDb()); const next = JSON.parse(JSON.stringify(cur));
    next.databases[0].host = 'evil.test';
    next.mockRoutes[0].script = 'respond()';
    const labels = sensitiveChanges(cur, next).map((c) => c.label);
    expect(labels).toContain('Database "pg"');
    expect(labels).toContain('Mock route GET /x: script');
    const same = JSON.parse(JSON.stringify(cur));
    same.mockRoutes[0].description = 'only text';
    expect(sensitiveChanges(cur, same)).toEqual([]);
  });
});

describe('deletions', () => {
  const base = (): any => ({
    collections: [{ _id: 'c1', info: { name: 'API' }, item: [
      { id: 'f1', name: 'Read', item: [{ id: 'r1', name: 'get', request: {} }, { id: 'r2', name: 'list', request: {} }] },
      { id: 'r3', name: 'post', request: {} },
    ] }],
    environments: [{ id: 'e1', name: 'Test', values: [] }],
    databases: [{ _id: 'd1', name: 'pg' }],
    mockCollections: [{ id: 'mc', name: 'M' }],
    mockRoutes: [{ id: 'm1', method: 'GET', path: '/x' }],
  });
  it('names what disappears, a folder once with its requests', () => {
    const next = base();
    next.collections[0].item = [next.collections[0].item[1]];
    next.environments = []; next.databases = []; next.mockCollections = []; next.mockRoutes = [];
    expect(deletions(base(), next)).toEqual(['Folder API › Read (2 requests)', 'Environment "Test"', 'Database connection "pg"', 'Mock collection "M"', 'Mock route GET /x']);
    expect(deletions(base(), { ...base(), collections: [] })).toEqual(['Collection "API" (3 requests)']);
  });
  it('a move, a rename or an addition is not a deletion', () => {
    const next = base();
    const [folder, post] = next.collections[0].item;
    folder.item.push(post);
    folder.name = 'Renamed';
    next.collections[0].item = [folder, { id: 'new', name: 'n', request: {} }];
    expect(deletions(base(), next)).toEqual([]);
  });
});

describe('folders in sensitive changes', () => {
  const base = (): any => ({ collections: [{ _id: 'c1', info: { name: 'API' }, item: [{ id: 'f1', name: 'F', item: [] }] }], environments: [] });
  const labels = (a: any, b: any) => sensitiveChanges(a, b).map((c) => c.label);
  it('flags a folder authentication or script that is added or removed', () => {
    const withBoth = base();
    withBoth.collections[0].item[0].auth = { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] };
    withBoth.collections[0].item[0].event = [{ listen: 'test', script: { exec: ['x()'] } }];
    for (const [a, b] of [[base(), withBoth], [withBoth, base()]]) {
      expect(labels(a, b)).toEqual(expect.arrayContaining([expect.stringMatching(/^API › F: authentication \(\d+ requests? below\)$/), expect.stringMatching(/^API › F: scripts \(\d+ requests? below\)$/)]));
    }
    expect(labels(base(), base())).toEqual([]);
  });
});

describe('moves between collections and folders', () => {
  const base = (): any => ({
    collections: [
      { _id: 'a', info: { name: 'Open' }, item: [{ id: 'r', name: 'r', request: { url: 'http://x/' } }, { id: 'f', name: 'F', item: [] }] },
      { _id: 'b', info: { name: 'Private' }, auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] }, item: [] },
      { _id: 'c', info: { name: 'Also open' }, item: [] },
    ],
    environments: [],
  });
  const move = (to: (d: any) => any[]) => { const d = base(); const [r] = d.collections[0].item.splice(0, 1); to(d).push(r); return sensitiveChanges(base(), d); };
  it('"noauth" and empty scripts pass nothing on', () => {
    const saved = (): any => { const d = base(); d.collections[2].auth = { type: 'noauth' }; d.collections[2].event = [{ listen: 'test', script: { exec: [''] } }]; return d; };
    const next = saved(); const [r] = next.collections[0].item.splice(0, 1); next.collections[2].item.push(r);
    expect(sensitiveChanges(saved(), next)).toEqual([]);
  });
  it('asks when two masked secrets of the same name hide different values, without showing them', () => {
    const doc = (): any => { const d = base(); for (const i of [0, 2]) d.collections[i].variable = [{ key: 'token', value: '<redacted>', secret: true }]; return d; };
    const next = doc(); const [r] = next.collections[0].item.splice(0, 1); next.collections[2].item.push(r);
    expect(sensitiveChanges(doc(), next, { a: { token: 'sk-AAA' }, c: { token: 'sk-AAA' } })).toEqual([]);
    const changes = sensitiveChanges(doc(), next, { a: { token: 'sk-AAA' }, c: { token: 'sk-BBB' } });
    expect(changes.map((c) => c.label)).toEqual(['Also open › r: inherited from its new place (secret values differ)']);
    expect(JSON.stringify(changes)).not.toMatch(/sk-AAA|sk-BBB/);
  });
  it('asks only when what the request inherits changes', () => {
    expect(move((d) => d.collections[2].item)).toEqual([]);
    expect(move((d) => d.collections[0].item[0].item)).toEqual([]);
    const changes = move((d) => d.collections[1].item);
    expect(changes.map((c) => c.label)).toEqual(['Private › r: inherited from its new place']);
    expect(changes[0].after).toContain('bearer');
  });
});

describe('flows that quote a secret', () => {
  it('in an AI block too', () => {
    const texts = { system: 'a k3y-value', prompt: 'b k3y-value', saved: '{"c":"k3y-value"}' };
    const data = { environments: [{ _id: 'e', name: 'E', values: [{ key: 'k', value: 'k3y-value', secret: true, enabled: true }] }], collections: [], globalVariables: {}, flows: [{ id: 'f', name: 'F', version: 1, edges: [], nodes: [{ id: 'a', type: 'ai', x: 0, y: 0, data: texts }] }] } as unknown as WorkspaceData;
    expect(JSON.stringify(redactDoc(data).flows)).not.toContain('k3y-value');
    expect(restoreSecrets(redactDoc(data), data).flows).toEqual(data.flows);
  });

  it('are handed out without it, and come back whole', () => {
    const flow = (value: string) => ({ id: 'sec1', name: 'F', version: 1, edges: [], nodes: [{ id: 'sec1', type: 'variable', x: 0, y: 0, data: { name: 'v', mode: 'value', value } }] });
    const data = { environments: [{ _id: 'e', name: 'E', values: [{ key: 'k', value: 'sec1', secret: true, enabled: true }] }], collections: [], globalVariables: {}, flows: [flow('a sec1 b')] } as unknown as WorkspaceData;
    const handed = redactDoc(data);
    expect(handed.flows![0]).toEqual(flow(`a ${PLACEHOLDER} b`)); // the ids are left alone
    expect(restoreSecrets(handed, data).flows).toEqual(data.flows);
    // written otherwise, or as a number
    const other = { ...data, environments: [{ _id: 'e', name: 'E', values: [{ key: 'k', value: 'p@ss/9word', secret: true, enabled: true }, { key: 'p', value: '12345678', secret: true, enabled: true }] }], flows: [flow('https://x/?q=p%40ss%2F9word'), { ...flow(12345678 as never), id: 'n' }, { ...flow(`Basic ${btoa('bob:p@ss/9word')}`), id: 'b' }] } as unknown as WorkspaceData;
    expect(redactDoc(other).flows!.map(f => f.nodes[0].data.value)).toEqual([`https://x/?q=${PLACEHOLDER}`, PLACEHOLDER, `Basic ${PLACEHOLDER}`]);
    expect(restoreSecrets(redactDoc(other), other).flows).toEqual(other.flows);
    // every value of a secret: the initial and the current one, a name that is there twice, an environment without an id
    const many = { environments: [{ name: 'E', values: [{ key: 'k', value: 'first-one', secret: true, enabled: false }, { key: 'k', value: 'second-one', secret: true, enabled: true }] }], collections: [{ _id: 'c', info: { name: 'C' }, item: [], variable: [{ key: 't', type: 'secret', value: 'initial-one' }] }], collectionVariables: { c: { t: 'current-one' } }, globalVariables: {}, flows: [flow('first-one second-one initial-one current-one')] } as unknown as WorkspaceData;
    expect(redactDoc(many).flows![0].nodes[0].data.value).toBe([1, 2, 3, 4].map(() => PLACEHOLDER).join(' '));
    const edited = structuredClone(handed);
    edited.flows![0].name = 'New';
    expect(restoreSecrets(edited, data).flows![0]).toEqual({ ...flow('a sec1 b'), name: 'New' });
  });
  it('never lose a value because the server sends a row back trimmed or in another order', () => {
    const secret = (key: string, value: string) => ({ key, value, secret: true, enabled: true });
    const of = (inputs: object[], rules: object[] = []) => ({ environments: [{ _id: 'e', name: 'E', values: [secret('k', 'first-one'), secret('l', 'second-one')] }], collections: [], globalVariables: {},
      flows: [{ id: 'f', name: 'F', version: 1, edges: [], nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs } }, { id: 'c', type: 'condition', x: 0, y: 0, data: { rules } }] }] }) as unknown as WorkspaceData;
    const back = (data: WorkspaceData, inputs: object[], rules: object[] = []) => {
      const edited = redactDoc(data) as any;
      edited.flows[0].nodes[0].data.inputs = inputs; edited.flows[0].nodes[1].data.rules = rules;
      return restoreSecrets(edited, data).flows![0].nodes.map((n: any) => n.data.inputs ?? n.data.rules);
    };
    const two = of([{ name: 'a ', value: 'first-one' }, { name: 'b ', value: 'second-one' }]);
    expect(back(two, [{ name: 'b', value: PLACEHOLDER }])[0]).toEqual([{ name: 'b', value: 'second-one' }]);
    expect(back(two, [{ name: 'n', value: '1' }, { name: 'a', value: PLACEHOLDER }])[0]).toEqual([{ name: 'n', value: '1' }, { name: 'a', value: 'first-one' }]);
    const rule = of([], [{ value: 'first-one', op: 'equals', path: '', name: 'x', on: 'variable' }]);
    expect(back(rule, [], [{ on: 'variable', name: 'x', op: 'equals', value: PLACEHOLDER }])[1]).toEqual([{ on: 'variable', name: 'x', op: 'equals', value: 'first-one' }]);
    // keys the server does not know are not sent back
    const imported = of([{ name: 'a', value: 'first-one', note: 'x' }], [{ assertion: { type: 'json', path: 'a', op: 'equals', value: 'second-one', enabled: true } }]);
    const sent = [{ on: 'response', from: '', assertion: { type: 'json', path: 'a', op: 'equals', value: PLACEHOLDER } }, { on: 'variable', name: 'n', op: 'exists' }];
    const restored = back(imported, [{ name: 'a', value: PLACEHOLDER }], sent) as any[];
    expect([restored[0][0].value, restored[1][0].assertion.value]).toEqual(['first-one', 'second-one']);
    // no counterpart: refused, not written as it is shown
    expect(() => back(two, [{ name: 'other', value: PLACEHOLDER }])).toThrow(/hidden value/);
  });
  it('keep their real values when an agent adds, moves or removes something before them', () => {
    const v = (id: string, value: string) => ({ id, type: 'variable', x: 0, y: 0, data: { name: id, mode: 'value', value } });
    const data = { environments: [{ _id: 'e', name: 'E', values: [{ key: 'k', value: 'sec1', secret: true, enabled: true }] }], collections: [], globalVariables: {},
      flows: [{ id: 'f', name: 'F', version: 1, edges: [], nodes: [v('a', 'x'), v('b', 'b sec1'), { id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'p', value: 'q' }, { name: 't', value: 'sec1 t' }] } }] }] } as unknown as WorkspaceData;
    const edited = redactDoc(data) as any;
    const [a, b, s] = edited.flows[0].nodes;
    s.data.inputs = [{ name: 'new', value: '' }, s.data.inputs[1]];
    edited.flows[0].nodes = [s, b, v('n', 'x')];
    void a;
    const nodes = restoreSecrets(edited, data).flows![0].nodes as any[];
    expect(nodes.map(n => n.data.value ?? n.data.inputs)).toEqual([[{ name: 'new', value: '' }, { name: 't', value: 'sec1 t' }], 'b sec1', 'x']);
  });
});

describe('what an agent changes in the flows', () => {
  const node = (id: string, type: string, data: object) => ({ id, type, x: 0, y: 0, data });
  const flow = (id: string, name: string, ...nodes: object[]) => ({ id, name, version: 1, edges: [], nodes });
  const of = (...flows: object[]) => ({ collections: [], environments: [], flows }) as unknown as WorkspaceData;
  it('is shown: a new flow too, and its scripts as code', () => {
    const next = of(flow('f', 'F', node('x', 'script', { collectionId: 'c', script: 'a()\nb()' })));
    const created = sensitiveChanges(of(), next);
    expect(created.map(c => [c.label, c.before])).toEqual([['New flow "F"', null], ['Flow "F" › Script: script', null]]);
    expect(created[1].after).toBe('a()\nb()');
    expect(created[0].after).toBe('name: "F"\n[x] script: {"collectionId":"c"} (uses collection that does not exist)');
    expect(sensitiveChanges(next, next)).toEqual([]);
    const edited = of(flow('f', 'F', node('x', 'script', { collectionId: 'c', script: 'c()' })));
    expect(sensitiveChanges(next, edited)).toEqual([{ label: 'Flow "F" › Script: script', before: 'a()\nb()', after: 'c()' }]);
    // a script that waited and does not any more
    const waiting = of(flow('f', 'F', node('x', 'script', { collectionId: 'c', apilixPendingScript: 'c()' })));
    expect(sensitiveChanges(waiting, edited).map(c => c.label)).toEqual(expect.arrayContaining(['Flow "F" › Script: script', 'Flow "F" › Script: script waiting for review']));
    expect(sensitiveChanges(next, of(flow('f', 'F'))).map(c => c.label)).toContain('Flow "F" › Script: script');
  });
  it('names the environment and the request it will use, whatever the block says', () => {
    const doc = (env: string, renamed = 'Login') => ({ ...of(flow('f', 'F', node('s', 'start', { environmentId: env }), node('r', 'request', { collectionId: 'c', requestId: 'q', name: 'Harmless' }))),
      environments: [{ _id: 'e1', name: 'Dev', values: [] }, { _id: 'e2', name: 'Production', values: [] }], collections: [{ _id: 'c', info: { name: 'Shop' }, item: [{ name: 'Dir', item: [{ id: 'q', name: renamed, request: { method: 'DELETE' } }] }] }] }) as unknown as WorkspaceData;
    const [change] = sensitiveChanges(doc('e1'), doc('e2'));
    expect([change.before, change.after].map(t => /environment "(\w+)"/.exec(t!)?.[1])).toEqual(['Dev', 'Production']);
    expect(change.after).toContain('request "DELETE Login", collection "Shop"');
    expect(sensitiveChanges(doc('gone'), doc('e1'))[0].before).toContain('environment that does not exist');
    expect(sensitiveChanges(doc('e1'), doc('e1', 'Sign in')).filter(c => c.label.startsWith('Flow'))).toEqual([]);
  });
  it('two scripts under one id are both shown', () => {
    const script = (code: string) => node('x', 'script', { collectionId: '', script: code });
    const shown = sensitiveChanges(of(), of(flow('f', 'F', script('bad()'), script('good()'))));
    expect(shown.map(c => c.after)).toEqual(expect.arrayContaining(['bad()', 'good()']));
  });
  it('an id with a line break does not pass for another block', () => {
    const [created] = sensitiveChanges(of(), of(flow('f', 'F', node('a"\n[x] delay: {"ms":1}', 'delay', {}))));
    expect(created.after!.split('\n')).toHaveLength(2);
  });
  it('a deletion names the flows that run it', () => {
    const outer = flow('o', 'Out', node('c', 'flow', { flowId: 'f', name: 'F' }));
    expect(deletions(of(flow('f', 'F'), outer), of(outer))).toEqual(['Flow "F" (run by "Out")']);
  });

  it('refuses to guess which of two rows that look the same was removed, and shows a description on one line, after the blocks', () => {
    const rows = [{ on: 'variable', name: 'a', op: 'equals', value: 'sec1secret' }, { on: 'variable', name: 'a', op: 'equals', value: 'sec2secret' }];
    const data = { collections: [], environments: [{ _id: 'e', name: 'E', values: [{ key: 'x', value: 'sec1secret', secret: true, enabled: true }, { key: 'y', value: 'sec2secret', secret: true, enabled: true }] }], flows: [{ id: 'f', name: 'F', version: 1, description: 'ok\n[s] start: {}', nodes: [{ id: 'c', type: 'condition', x: 0, y: 0, data: { rules: rows } }], edges: [] }] } as unknown as WorkspaceData;
    const handed = redactDoc(data);
    expect(restoreSecrets(handed, data).flows).toEqual(data.flows);
    const edited = structuredClone(handed);
    (edited.flows![0].nodes[0] as any).data.rules.splice(0, 1);
    expect(() => restoreSecrets(edited, data)).toThrow(/look the same/);
    const [created] = sensitiveChanges({ ...data, flows: [] }, data);
    expect(created.after!.split('\n').slice(-1)).toEqual(['description: "ok\\n[s] start: {}"']);
  });
});
