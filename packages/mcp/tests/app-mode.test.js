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
      if (method === 'workspace.list') return [{ id: 'w1', name: (state.names && state.names.w1) || 'Main', active: true }, ...state.others];
      if (['workspace.create', 'workspace.rename', 'workspace.duplicate', 'workspace.delete'].includes(method)) {
        state.ops.push([method, p]);
        if (method === 'workspace.create') { state.others.push({ id: 'w2', name: p.name, active: false }); return { id: 'w2' }; }
        if (method === 'workspace.delete') { state.others = state.others.filter((w) => w.id !== p.id); return { deleted: true }; }
        if (method === 'workspace.rename' && p.id === 'w1') state.names = { w1: p.name };
        return { id: 'w3' };
      }
      if (method === 'workspace.read') return { doc: state.doc, name: (state.names && state.names.w1) || 'Main', revision: ops.revisionOf(state.doc) };
      if (method === 'workspace.apply') {
        state.applied.push(p);
        if (p.baseRevision !== ops.revisionOf(state.doc)) { const e = new Error('The workspace changed'); e.code = 'ECONFLICT'; throw e; }
        if (onApply) onApply(p);
        state.doc = p.doc;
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
    assert.deepEqual(app.state.ops[1][1], { id: 'w2', name: 'Renamed' });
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

test('--app: import_collection and the run tools are not offered, with a clear reason', async () => {
  const app = await fakeApp();
  const s = startServer(['--app', '--app-dir', app.dir, '--allow', 'workspaces:read', '--allow', 'runner:execute', '--allow-host', 'api.example.com']);
  try {
    await s.initialize();
    const names = (await s.request('tools/list', {})).result.tools.map((t) => t.name);
    for (const n of ['import_collection', 'run_request', 'run_collection']) assert.ok(!names.includes(n), n);
    const r = await s.call('run_request', { collection: 'x.json#0', request: 'a' });
    assert.equal(r.isError, true);
    assert.match(r.text, /--app/);
  } finally { await s.close(); await app.close(); }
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
