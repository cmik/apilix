'use strict';

/** `--app`: the tools work on the workspace open in the app, which stays the only writer. A fake app answers the channel. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { startChannel } = require('../../../electron/mcp-channel');
const ops = require('../src/ops');
const { startServer } = require('./client');
const { makeTmp } = require('./fixtures');

const ok = (r) => { assert.equal(r.isError, false, r.text); return r.data; };

async function fakeApp(onApply) {
  const dir = makeTmp('apilix-app-');
  const state = { doc: ops.emptyWorkspace(), applied: [], others: [], ops: [] };
  const ch = await startChannel({
    dataDir: dir,
    dispatch: async (method, p) => {
      if (method === 'agent.hello') { state.hello = p; return { ok: true }; }
      if (method === 'agent.log') { (state.logs ||= []).push(p); return { ok: true }; }
      if (method === 'history.list') return { entries: [{ id: 'h1', timestamp: 1, method: 'GET', url: 'https://x.test/a?token=abcdef123456', statusCode: 200, responseTime: 5, error: null, collectionId: 'c1', itemId: 'r1' }] };
      if (method === 'agent.rights') state.asked = p;
      if (method === 'agent.rights') return state.rights || { managed: false };
      if (method === 'database.query' && state.wide) return { columns: ['c'], rows: [Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`c${i}`, 'x'.repeat(1900)]))], truncated: false };
      if (method === 'database.query') { state.queries = [...(state.queries || []), p]; if (state.failQuery) { const e = new Error(state.failQuery); e.code = 'EFAILED'; throw e; } return { columns: ['id', 'email', 'password'], rows: [{ id: 1, email: 'a@x.test', password: 'hunter2hunter2' }, { id: 2, email: null, password: 'x' }], truncated: true }; }
      if (method === 'mock.start' || method === 'mock.stop') { state.mock = [...(state.mock || []), [method, p]]; return method === 'mock.start' ? { ok: true, running: true, port: p.port || 3002, routes: 2 } : { ok: true, running: false }; }
      if (method === 'workspace.list') return [{ id: 'w1', name: (state.names && state.names.w1) || 'Main', active: true }, ...state.others];
      if (['workspace.create', 'workspace.rename', 'workspace.duplicate', 'workspace.delete'].includes(method)) {
        state.ops.push([method, p]);
        if (method === 'workspace.create') { state.others.push({ id: 'w2', name: p.name, active: false }); return { id: 'w2' }; }
        if (method === 'workspace.delete') { state.others = state.others.filter((w) => w.id !== p.id); return { deleted: true }; }
        if (method === 'workspace.rename' && p.id === 'w1') state.names = { w1: p.name };
        return { id: 'w3' };
      }
      if (method === 'workspace.read') return { doc: state.doc, name: (state.names && state.names.w1) || 'Main', revision: ops.revisionOf(state.doc) };
      if (method === 'workspace.secrets') { if (state.failSecrets) { const e = new Error('The app did not answer in time.'); e.code = 'ETIMEOUT'; throw e; } return state.shared || { shared: false }; }
      if (method === 'workspace.apply') {
        state.applied.push(p);
        if (p.baseRevision !== ops.revisionOf(state.doc)) { const e = new Error('The workspace changed'); e.code = 'ECONFLICT'; throw e; }
        if (onApply) onApply(p);
        state.doc = p.doc;
        if (state.noFlows) { state.doc = { ...p.doc }; delete state.doc.flows; }
        return { applied: true };
      }
      throw new Error('unknown');
    },
  });
  return { dir, state, close: () => ch.close() };
}

const RIGHTS = ['--allow', 'workspaces:read', '--allow', 'requests:read,write,delete', '--allow', 'environments:read,write'];

test('--app: reads the app workspace and sends changes to the app, with the approval flag', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, ...RIGHTS]);
  try {
    await s.initialize();
    const list = ok(await s.call('list_workspaces', {}));
    assert.equal(list.workspaces.length, 1);
    const w = list.workspaces[0];
    const col = ok(await s.call('create_collection', { workspace: w.id, revision: w.revision, name: 'API' }));
    assert.equal(app.state.applied.length, 1);
    assert.equal(app.state.applied[0].approval, true);
    assert.equal(app.state.applied[0].workspaceId, 'w1');
    assert.equal(app.state.doc.collections[0].info.name, 'API');
    assert.equal(col.revision, ops.revisionOf(app.state.doc));
    // a sensitive change is flagged for the approval window
    const req = ok(await s.call('upsert_request', { collection: col.collection, revision: col.revision, request: { name: 'Get', method: 'GET', url: 'https://x.test' } }));
    assert.ok(req.revision);
    assert.equal(app.state.applied[1].sensitive, true);
    assert.equal(app.state.applied[0].sensitive, false);
  } finally { await s.close(); await app.close(); }
});

test('--app: a refusal by the user comes back as an error and nothing changes', async () => {
  const app = await fakeApp((p) => { if (p.sensitive) { const e = new Error('The user refused'); e.code = 'EREJECTED'; throw e; } });
  const s = startServer(['--app', '--app-dir', app.dir, ...RIGHTS]);
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces[0];
    const col = ok(await s.call('create_collection', { workspace: w.id, revision: w.revision, name: 'API' }));
    const r = await s.call('upsert_request', { collection: col.collection, revision: col.revision, request: { name: 'Get', method: 'GET', url: 'https://x.test' } });
    assert.equal(r.isError, true);
    assert.match(r.text, /refused/);
    assert.equal(app.state.doc.collections[0].item.length, 0);
  } finally { await s.close(); await app.close(); }
});

test('--app: create, rename, duplicate and delete workspaces go through the app', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read,create,write,delete', ...RIGHTS.slice(2)]);
  try {
    await s.initialize();
    const created = ok(await s.call('create_workspace', { name: 'Other' }));
    assert.equal(created.workspace, 'app:w2');
    const list = ok(await s.call('list_workspaces', {})).workspaces;
    assert.deepEqual(list.map((w) => [w.name, !!w.open]), [['Main', true], ['Other', false]]);
    ok(await s.call('rename_workspace', { workspace: 'app:w2', newName: 'Renamed', revision: 'x'.repeat(8) }));
    ok(await s.call('duplicate_workspace', { workspace: list[0].id, newName: 'Main copy' }));
    const refused = await s.call('delete_workspace', { workspace: 'app:w2', revision: 'x'.repeat(8) });
    assert.equal(refused.isError, true); // basis is required
    ok(await s.call('delete_workspace', { workspace: 'app:w2', revision: 'x'.repeat(8), basis: 'user_requested' }));
    assert.deepEqual(app.state.ops.map((o) => o[0]), ['workspace.create', 'workspace.rename', 'workspace.duplicate', 'workspace.delete']);
    assert.deepEqual(app.state.ops[1][1], { id: 'w2', name: 'Renamed', tool: 'rename_workspace' });
    const bad = await s.call('rename_workspace', { workspace: '../../etc', newName: 'x', revision: 'x'.repeat(8) });
    assert.equal(bad.isError, true);
    assert.equal(app.state.ops.length, 4);
  } finally { await s.close(); await app.close(); }
  const s2 = startServer(['--app', '--app-dir', makeTmp('apilix-none-'), ...RIGHTS]);
  assert.equal((await s2.exited).code, 2);
});

test('--app cannot be combined with --workspace', async () => {
  const s = startServer(['--app', '--workspace', makeTmp('apilix-x-')]);
  assert.equal((await s.exited).code, 2);
});

const { startFakeApi } = require('./fake-server');
const REAL = 'realSecretValue_9f8e7d6c';

function runDoc(api) {
  return {
    ...ops.emptyWorkspace(),
    collections: [{ _id: 'c1', info: { name: 'API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [], item: [{ id: 'r1', name: 'Echo', request: { method: 'GET', header: [{ key: 'x-env-secret', value: '{{tok}}' }], url: { raw: '{{base}}/echo' } } }] }],
    environments: [{ id: 'e1', name: 'Env', values: [{ key: 'base', value: api.base, enabled: true }, { key: 'tok', value: '<redacted>', enabled: true, secret: true }] }],
  };
}

test('--app: import_collection is not offered; a run uses the secrets the app shares, in memory, and never returns them', async () => {
  const api = await startFakeApi();
  const app = await fakeApp();
  app.state.doc = runDoc(api);
  app.state.shared = { shared: true, environments: { e1: { tok: REAL } }, collections: {}, globals: {} };
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'environments:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const names = (await s.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(!names.includes('import_collection'));
    assert.ok(names.includes('run_request'));
    const r = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#0' });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.result.status, 200);
    assert.ok(!r.text.includes(REAL), 'the secret value reached the agent');
    assert.equal(api.lastHeaders && api.lastHeaders['x-env-secret'], REAL);
  } finally { await s.close(); await app.close(); await api.close(); }
});

test('--app: a run is reported to the app console (request line, tests, console.log), masked, without headers or bodies', async () => {
  const api = await startFakeApi();
  const app = await fakeApp();
  const doc = runDoc(api);
  doc.collections[0].item[0].event = [{ listen: 'test', script: { exec: ['console.log("token is " + apx.environment.get("tok"));', 'console.warn("careful");', 'apx.test("ok", function () { apx.expect(apx.response.code).to.equal(200); });'] } }];
  app.state.doc = doc;
  app.state.shared = { shared: true, environments: { e1: { tok: REAL } }, collections: {}, globals: {} };
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'environments:read', '--allow', 'runner:execute', '--allow-script-secrets', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#0' });
    assert.equal(r.isError, false, r.text);
    for (let i = 0; i < 100 && !(app.state.logs || []).length; i += 1) await new Promise((res) => setTimeout(res, 20));
    const log = app.state.logs.find((l) => l.tool === 'run_request');
    assert.ok(log && Array.isArray(log.console) && log.console.length === 1, 'the run is reported to the console');
    const line = log.console[0];
    assert.deepEqual([line.method, line.status, line.tests.map((t) => [t.name, t.passed])], ['GET', 200, [['ok', true]]]);
    assert.ok(line.url.startsWith(api.base));
    assert.deepEqual(line.logs.map((l) => l.level), ['log', 'warn']);
    assert.match(line.logs[0].message, /withheld: contains a secret/); // the line that printed the secret is held back whole
    assert.equal(line.logs[1].message, 'careful');
    assert.ok(!JSON.stringify(log).includes(REAL), 'a secret reached the console report');
    assert.ok(!('requestHeaders' in line) && !('body' in line) && !('headers' in line), 'no header or body is sent');
  } finally { await s.close(); await app.close(); await api.close(); }
});

test('--app: by default a script cannot read a secret, and the console says why', async () => {
  const api = await startFakeApi();
  const app = await fakeApp();
  const doc = runDoc(api);
  doc.collections[0].item[0].event = [{ listen: 'test', script: { exec: ['console.log("token is " + apx.environment.get("tok"));', 'console.warn("careful");', 'apx.test("ok", function () { apx.expect(apx.response.code).to.equal(200); });'] } }];
  app.state.doc = doc;
  app.state.shared = { shared: true, environments: { e1: { tok: REAL } }, collections: {}, globals: {} };
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'environments:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#0' });
    assert.equal(r.isError, false, r.text);
    for (let i = 0; i < 100 && !(app.state.logs || []).length; i += 1) await new Promise((res) => setTimeout(res, 20));
    const log = app.state.logs.find((l) => l.tool === 'run_request');
    assert.ok(log && Array.isArray(log.console) && log.console.length === 1, 'the run is reported to the console');
    const line = log.console[0];
    assert.deepEqual([line.method, line.status, line.tests.map((t) => [t.name, t.passed])], ['GET', 200, [['ok', true]]]);
    assert.ok(line.url.startsWith(api.base));
    assert.ok(line.logs.some((l) => l.message.includes('is a secret variable')), JSON.stringify(line.logs));
    assert.ok(!JSON.stringify(log).includes(REAL), 'a secret reached the console report');
    assert.ok(!('requestHeaders' in line) && !('body' in line) && !('headers' in line), 'no header or body is sent');
  } finally { await s.close(); await app.close(); await api.close(); }
});

test('--app: a run takes the secrets of the environment named by its app id, not by the Postman one', async () => {
  const api = await startFakeApi();
  const app = await fakeApp();
  const doc = runDoc(api);
  // two environments imported from the same file: same `id`, told apart by `_id` only
  const [first] = doc.environments;
  doc.environments = [{ ...first, _id: 'dev', name: 'Dev' }, { ...first, _id: 'prod', name: 'Prod' }];
  app.state.doc = doc;
  app.state.shared = { shared: true, environments: { dev: { tok: 'secretOfDev_1a2b3c4d' }, prod: { tok: REAL } }, collections: {}, globals: {} };
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'environments:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#1' });
    assert.equal(r.isError, false, r.text);
    assert.equal(api.lastHeaders && api.lastHeaders['x-env-secret'], REAL);
  } finally { await s.close(); await app.close(); await api.close(); }
});

test('--app: a secret that lives only in the collection variables, a short one, and an app error are handled', async () => {
  const api = await startFakeApi();
  const app = await fakeApp();
  const doc = runDoc(api);
  doc.collections[0].variable = [{ key: 'session', value: '<redacted>', type: 'secret' }, { key: 'pin', value: '<redacted>', type: 'secret' }];
  doc.collections[0].item[0].request.header = [{ key: 'x-env-secret', value: '{{session}}-{{pin}}' }];
  doc.collectionVariables = { c1: { session: '<redacted>', pin: '<redacted>' } };
  app.state.doc = doc;
  app.state.shared = { shared: true, environments: {}, collections: { c1: { session: 'sess_ionValue_abcdef', pin: '12' } }, globals: {} };
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'environments:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#0' });
    assert.equal(r.isError, false, r.text);
    assert.ok(!r.text.includes('sess_ionValue_abcdef'), 'a collection-variable secret reached the agent');
    assert.equal(api.lastHeaders['x-env-secret'], 'sess_ionValue_abcdef-', 'the long secret is used, the unmaskable short one is not');
    assert.match(s.stderr, /"pin".*too short/);
    app.state.shared = null;
    app.state.failSecrets = true;
    const failed = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#0' });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /secrets|answer|app/i);
    assert.ok(!/undecryptable/i.test(failed.text));
  } finally { await s.close(); await app.close(); await api.close(); }
});

test('--app: without the app sharing secrets, a secret stays undefined and is reported', async () => {
  const api = await startFakeApi();
  const app = await fakeApp();
  app.state.doc = runDoc(api);
  app.state.shared = { shared: false };
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'environments:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = await s.call('run_request', { collection: 'Main.workspace.json#0', request: 'Echo', environment: 'Main.workspace.json#0' });
    assert.equal(r.isError, false, r.text);
    assert.ok(!r.text.includes('<redacted>'));
    assert.ok(JSON.stringify(r.data).includes('tok'), 'the undefined secret is named');
    assert.ok(!api.lastHeaders || !api.lastHeaders['x-env-secret'] || !api.lastHeaders['x-env-secret'].includes('redacted'));
  } finally { await s.close(); await app.close(); await api.close(); }
});

test('--app: the id of the open workspace follows a rename and is returned', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read,write', ...RIGHTS.slice(2)]);
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces[0];
    const r = ok(await s.call('rename_workspace', { workspace: w.id, newName: 'Renamed', revision: w.revision }));
    assert.equal(r.workspace, 'Renamed.workspace.json');
    assert.ok(r.revision);
    ok(await s.call('create_collection', { workspace: r.workspace, revision: r.revision, name: 'API' }));
  } finally { await s.close(); await app.close(); }
});

test('--app: a policy block matches the app name, not the sanitised file name, and duplicate names never match by name', async () => {
  const app = await fakeApp();
  app.state.names = { w1: 'Prod/EU' };
  const policy = makeTmp('apilix-pol-');
  const file = require('node:path').join(policy, 'p.json');
  require('node:fs').writeFileSync(file, JSON.stringify({ version: 1, global: { workspaces: ['read'], requests: ['read', 'write'], environments: ['read'] }, workspaces: { 'Prod/EU': { requests: ['read'] } } }));
  const s = startServer(['--app', '--app-dir', app.dir, '--policy', file]);
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces[0];
    const r = await s.call('create_collection', { workspace: w.id, revision: w.revision, name: 'API' });
    assert.equal(r.isError, true);
    assert.match(r.text, /Not allowed/);
    assert.equal(app.state.applied.length, 0);
  } finally { await s.close(); await app.close(); }
});

test('--app: the server tells the app its rights, and list_history returns the app history without credentials', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'history:read', ...RIGHTS.slice(2)]);
  try {
    await s.initialize();
    const h = ok(await s.call('list_history', {}));
    assert.equal(h.history.length, 1);
    assert.equal(h.history[0].status, 200);
    assert.ok(!JSON.stringify(h).includes('abcdef123456'), 'a credential in the URL is masked');
    assert.ok(app.state.hello && app.state.hello.rights.some((l) => /history:read/.test(l)));
  } finally { await s.close(); await app.close(); }
  const app2 = await fakeApp();
  const denied = startServer(['--app', '--app-dir', app2.dir, '--allow', 'workspaces:read']);
  try {
    await denied.initialize();
    const names = (await denied.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(!names.includes('list_history'));
  } finally { await denied.close(); await app2.close(); }
  // outside --app the tool is not offered at all, whatever the rights
  const files = startServer(['--workspace', makeTmp('apilix-hist-'), '--allow', 'history:read']);
  try {
    await files.initialize();
    assert.ok(!(await files.request('tools/list', {})).result.tools.some((t) => t.name === 'list_history'));
  } finally { await files.close(); }
});

test('--app: the mock server starts on the open workspace with mocks:execute only', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'mocks:execute']);
  try {
    await s.initialize();
    const r = ok(await s.call('start_mock_server', { port: 4010 }));
    assert.deepEqual([r.url, r.enabledRoutes], ['http://127.0.0.1:4010', 2]);
    assert.deepEqual(app.state.mock[0], ['mock.start', { workspaceId: 'w1', port: 4010 }]);
    assert.equal(ok(await s.call('stop_mock_server', {})).running, false);
    assert.equal((await s.call('start_mock_server', { port: 80 })).isError, true); // below 1024: refused before reaching the app
    assert.equal(app.state.mock.length, 2);
  } finally { await s.close(); await app.close(); }
  const app2 = await fakeApp();
  const denied = startServer(['--app', '--app-dir', app2.dir, '--allow', 'workspaces:read', '--allow', 'mocks:read']);
  try {
    await denied.initialize();
    const names = (await denied.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(!names.includes('start_mock_server') && !names.includes('stop_mock_server'));
  } finally { await denied.close(); await app2.close(); }
  // outside --app the tools are not offered at all, whatever the rights
  const files = startServer(['--workspace', makeTmp('apilix-files-'), '--allow', 'mocks:execute']);
  try {
    await files.initialize();
    const names = (await files.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(!names.includes('start_mock_server') && !names.includes('stop_mock_server'));
  } finally { await files.close(); }
});

test('--app: run_database_query goes through the app, masks credential columns, and needs databases:execute', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'databases:execute']);
  try {
    await s.initialize();
    const r = ok(await s.call('run_database_query', { connection: 'd1', sql: 'SELECT * FROM users', maxRows: 2 }));
    assert.equal(r.untrustedContent, true);
    assert.deepEqual([r.rowCount, r.truncated, r.columns], [2, true, ['id', 'email', 'password']]);
    assert.equal(r.rows[0].id, 1);
    assert.ok(!JSON.stringify(r).includes('hunter2hunter2'), 'a credential column is masked');
    assert.deepEqual(app.state.queries[0], { workspaceId: 'w1', connectionId: 'd1', sql: 'SELECT * FROM users', maxRows: 2 });
    // one wide row cannot exceed the cap either
    app.state.wide = true;
    const wide = ok(await s.call('run_database_query', { connection: 'd1', sql: 'SELECT * FROM wide' }));
    assert.equal(wide.truncated, true);
    assert.ok(JSON.stringify(wide).length < 130000, 'a wide row is cut at the budget');
    app.state.wide = false;
    app.state.failQuery = 'connection refused';
    const failed = await s.call('run_database_query', { connection: 'd1', sql: 'SELECT 1' });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /connection refused/);
    assert.equal((await s.call('run_database_query', { connection: 'd1', sql: 'SELECT 1', maxRows: 5000 })).isError, true);
  } finally { await s.close(); await app.close(); }
  const app3 = await fakeApp();
  try {
    for (const args of [['--app', '--app-dir', app3.dir, '--allow', 'workspaces:read', '--allow', 'databases:read'], ['--workspace', makeTmp('apilix-db-'), '--allow', 'databases:execute']]) {
      const other = startServer(args);
      try {
        await other.initialize();
        const names = (await other.request('tools/list', {})).result.tools.map((t) => t.name);
        assert.ok(!names.includes('run_database_query'));
      } finally { await other.close(); }
    }
  } finally { await app3.close(); }
});

test('--app: rights managed in the app replace the command line, apply from the next call, and fail closed', async () => {
  const app = await fakeApp();
  const toolNames = async (s) => (await s.request('tools/list', {})).result.tools.map((t) => t.name);
  // the command line grants writing; the app does not manage rights yet
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read,write', '--allow', 'environments:read']);
  try {
    await s.initialize();
    assert.ok((await toolNames(s)).includes('upsert_request'), 'command-line rights while the app does not manage them');
    assert.ok(app.state.asked.features.includes('flows'), 'it says which features it knows each time');
    assert.ok(app.state.hello.policy && app.state.hello.policy.global.requests.includes('write'), 'the app gets the rights to prefill its grid');
    // managed: the app is the only source, the command line is ignored
    app.state.rights = { managed: true, doc: { version: 1, global: { requests: ['read'], environments: [], docs: [], runner: [], databases: ['execute'] } } };
    let names = await toolNames(s);
    assert.ok(!names.includes('upsert_request'), 'the command-line write right is ignored');
    assert.ok(names.includes('run_database_query'), 'a right only the app grants works');
    assert.ok(s.messages.some((m) => m.method === 'notifications/tools/list_changed'), 'the client is told the list changed');
    const refused = await s.call('upsert_request', { collection: 'x', revision: 'x'.repeat(8), request: { name: 'a' } });
    assert.equal(refused.isError, true);
    // resources/list also reads the rights again (smoke test: the fake workspace holds no collection to hide)
    app.state.rights = { managed: true, doc: { version: 1, global: { requests: [], environments: [], docs: [], runner: [] } } };
    const listed = (await s.request('resources/list', {})).result;
    assert.deepEqual(listed.resources, []);
    app.state.rights = { managed: true, doc: { version: 1, global: { requests: ['read'], environments: [], docs: [], runner: [], databases: ['execute'] } } };
    // a right removed in the app is gone at the next call
    app.state.rights = { managed: true, doc: { version: 1, global: { requests: ['read'], environments: [], docs: [], runner: [] } } };
    assert.equal((await s.call('run_database_query', { connection: 'd1', sql: 'SELECT 1' })).isError, true);
    assert.ok(!(await toolNames(s)).includes('run_database_query'));
    // unreadable or inconsistent rights from the app grant nothing
    app.state.rights = { managed: true, doc: { version: 1, global: { requests: ['write'] } } };
    names = await toolNames(s);
    assert.ok(!names.includes('upsert_request') && !names.includes('list_requests'), 'write without read is refused: nothing granted');
    assert.match(s.stderr, /rights from the app refused/);
    // turned off in the app: the command-line rights are back
    app.state.rights = { managed: false };
    assert.ok((await toolNames(s)).includes('upsert_request'));
  } finally { await s.close(); await app.close(); }
});

test('--app: reads and failures are reported to the app journal, applied changes are not reported twice', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, ...RIGHTS]);
  const until = async (n) => { for (let i = 0; i < 100 && (app.state.logs || []).length < n; i += 1) await new Promise((r) => setTimeout(r, 20)); };
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces[0];
    ok(await s.call('create_collection', { workspace: w.id, revision: w.revision, name: 'API' }));
    await s.call('get_request', { collection: `${w.id}#0`, request: 'nope' });
    await until(2);
    assert.deepEqual(app.state.logs.map((l) => [l.tool, l.outcome, l.workspaceId]), [['list_workspaces', 'ok', 'w1'], ['get_request', 'failed', 'w1']]);
    assert.ok(!JSON.stringify(app.state.logs).includes('nope'), 'no argument is reported');
  } finally { await s.close(); await app.close(); }
});

test('--app: an app too old to keep flows does not pass for one that saved them', async () => {
  const app = await fakeApp();
  app.state.noFlows = true;
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'requests:read', '--allow', 'flows:read,write']);
  try {
    await s.initialize();
    const [w] = ok(await s.call('list_workspaces', {})).workspaces;
    const r = await s.call('upsert_flow', { workspace: w.id, revision: w.revision, name: 'F', blocks: [{ id: 's', type: 'start', outputs: {} }] });
    assert.equal(r.isError, true);
    assert.match(r.text, /too old to keep flows/);
  } finally { await s.close(); await app.close(); }
});
