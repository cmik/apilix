'use strict';

/** update_collection, databases, mocks, per-workspace approval and the rights of workspaces the agent created. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./client');
const { makeTmp } = require('./fixtures');

const ok = (r) => { assert.equal(r.isError, false, r.text); return r.data; };
const ALL = ['--allow', 'workspaces:read,create,write,delete', '--allow', 'requests:read,write,delete', '--allow', 'environments:read,write,delete', '--allow', 'databases:read,write', '--allow', 'mocks:read,write'];

async function boot(args, dir = makeTmp('apilix-xt-')) {
  const s = startServer(['--workspace', dir, ...args]);
  await s.initialize();
  const ws = ok(await s.call('create_workspace', { name: 'Team' }));
  return { s, dir, ws };
}

test('update_collection renames and documents, refuses duplicates, keeps ids', async () => {
  const { s, ws } = await boot([...ALL, '--no-approval']);
  try {
    let r = ok(await s.call('create_collection', { workspace: ws.workspace, revision: ws.revision, name: 'A' }));
    r = ok(await s.call('create_collection', { workspace: ws.workspace, revision: r.revision, name: 'B' }));
    const bad = await s.call('update_collection', { collection: r.collection, revision: r.revision, newName: 'A' });
    assert.equal(bad.isError, true);
    const done = ok(await s.call('update_collection', { collection: r.collection, revision: r.revision, newName: 'C' }));
    assert.match(done.changes[0], /renamed to "C"/);
  } finally { await s.close(); }
});

test('databases: no credential is ever read or written, a connection is a sensitive change', async () => {
  const strict = await boot(ALL);
  try {
    const refused = await strict.s.call('upsert_database', { workspace: strict.ws.workspace, revision: strict.ws.revision, name: 'pg', type: 'postgres', host: 'db.test' });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /approval|--no-approval/i); // approval is on and files mode has no window
  } finally { await strict.s.close(); }

  const t = await boot([...ALL, '--no-approval']);
  try {
    const w = t.ws;
    let r = ok(await t.s.call('upsert_database', { workspace: w.workspace, revision: w.revision, name: 'pg', type: 'postgres', host: 'db.test', username: 'app', password: '{{dbPw}}' }));
    const literal = await t.s.call('upsert_database', { workspace: w.workspace, revision: r.revision, id: r.database, password: 'hunter2hunter2' });
    assert.equal(literal.isError, true);
    const uri = await t.s.call('upsert_database', { workspace: w.workspace, revision: r.revision, name: 'mg', type: 'mongodb', connectionUri: 'mongodb://u:literalpw@h/x' });
    assert.equal(uri.isError, true);
    const mg = ok(await t.s.call('upsert_database', { workspace: w.workspace, revision: r.revision, name: 'mg', type: 'mongodb', connectionUri: 'mongodb://u:{{mpw}}@h/x' }));
    const listed = ok(await t.s.call('list_databases', { workspace: w.workspace }));
    const text = JSON.stringify(listed);
    assert.ok(text.includes('db.test') && text.includes('{{dbPw}}'));
    assert.ok(!text.includes('literalpw') && !text.includes('hunter2'));
    // a password already stored in the file (typed in the app) is never shown
    const file = path.join(t.dir, fs.readdirSync(t.dir).find((f) => f.endsWith('.workspace.json')));
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.databases[0].password = 'storedSecretValue123';
    fs.writeFileSync(file, JSON.stringify(doc));
    const again = ok(await t.s.call('list_databases', { workspace: w.workspace }));
    assert.ok(!JSON.stringify(again).includes('storedSecretValue123'));
    assert.match(JSON.stringify(again), /set, hidden/);
    const del = ok(await t.s.call('delete_database', { workspace: w.workspace, revision: again.revision, id: mg.database, basis: 'user_requested' }));
    assert.match(del.changes[0], /database "mg"/);
  } finally { await t.s.close(); }
});

test('mocks: routes and collections can be edited; a route script is a sensitive change', async () => {
  const { s, ws } = await boot(ALL);
  try {
    const col = ok(await s.call('upsert_mock_collection', { workspace: ws.workspace, revision: ws.revision, name: 'Users API' }));
    const route = ok(await s.call('upsert_mock_route', { workspace: ws.workspace, revision: col.revision, method: 'get', path: '/users/:id', statusCode: 200, responseBody: '{"ok":true}', collection: 'Users API' }));
    const script = await s.call('upsert_mock_route', { workspace: ws.workspace, revision: route.revision, id: route.route, script: 'respond(1)' });
    assert.equal(script.isError, true); // sensitive, approval on, files mode
    const bad = await s.call('upsert_mock_route', { workspace: ws.workspace, revision: route.revision, method: 'get', path: 'nope' });
    assert.equal(bad.isError, true);
    const list = ok(await s.call('list_mocks', { workspace: ws.workspace }));
    assert.equal(list.routes.length, 1);
    assert.equal(list.routes[0].method, 'GET');
    assert.equal(list.routes[0].collection, list.collections[0].id);
    const del = ok(await s.call('delete_mock', { workspace: ws.workspace, revision: list.revision, collectionId: list.collections[0].id, basis: 'user_requested' }));
    assert.match(del.changes[0], /1 route/);
    const noBasis = await s.call('delete_mock', { workspace: ws.workspace, revision: list.revision, routeId: 'x' });
    assert.equal(noBasis.isError, true);
  } finally { await s.close(); }
});

test('a workspace the agent created gets the created rights: it can fill it, nothing runs from it', async () => {
  const dir = makeTmp('apilix-cr-');
  const s = startServer(['--workspace', dir, '--allow', 'workspaces:create,read', '--no-approval']);
  try {
    await s.initialize();
    const names = (await s.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(names.includes('create_collection'), 'visible because the workspace it creates can be written');
    const ws = ok(await s.call('create_workspace', { name: 'Mine' }));
    ok(await s.call('create_collection', { workspace: ws.workspace, revision: ws.revision, name: 'API' }));
    // another workspace file that the agent did not create stays read-only
    fs.writeFileSync(path.join(dir, 'Other.workspace.json'), JSON.stringify({ collections: [], environments: [] }));
    const other = ok(await s.call('list_workspaces', {})).workspaces.find((w) => w.name === 'Other');
    const denied = await s.call('create_collection', { workspace: other.id, revision: other.revision, name: 'X' });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /Not allowed/);
  } finally { await s.close(); }
});

test('approval can be turned off for one workspace only', async () => {
  const dir = makeTmp('apilix-ap-');
  const policy = path.join(makeTmp('apilix-pp-'), 'p.json');
  fs.writeFileSync(policy, JSON.stringify({ version: 1, global: { workspaces: ['read', 'create'], requests: ['read', 'write'], environments: ['read', 'write'] }, workspaces: { Loose: { approval: 'off' } } }));
  fs.writeFileSync(path.join(dir, 'Loose.workspace.json'), JSON.stringify({ collections: [], environments: [] }));
  fs.writeFileSync(path.join(dir, 'Strict.workspace.json'), JSON.stringify({ collections: [], environments: [] }));
  const s = startServer(['--workspace', dir, '--policy', policy]);
  try {
    await s.initialize();
    const list = ok(await s.call('list_workspaces', {})).workspaces;
    for (const [name, expectOk] of [['Loose', true], ['Strict', false]]) {
      const w = list.find((x) => x.name === name);
      const r = await s.call('upsert_environment', { workspace: w.id, revision: w.revision, name: 'E', set: [{ key: 'a', value: 'b' }] });
      assert.equal(r.isError, !expectOk, `${name}: ${r.text}`);
    }
  } finally { await s.close(); }
});

test('the optional `workspace` of the read tools filters, and refuses an id from another workspace', async () => {
  const dir = makeTmp('apilix-wf-');
  for (const n of ['One', 'Two']) fs.writeFileSync(path.join(dir, `${n}.workspace.json`), JSON.stringify({ collections: [{ _id: n, info: { name: `Col ${n}` }, item: [{ id: `r${n}`, name: 'Req', request: { method: 'GET', url: 'http://x' } }] }], environments: [] }));
  const s = startServer(['--workspace', dir]);
  try {
    await s.initialize();
    const all = ok(await s.call('list_collections', {}));
    assert.equal(all.collections.length, 2);
    const one = ok(await s.call('list_collections', { workspace: 'One' }));
    assert.deepEqual(one.collections.map((c) => c.name), ['Col One']);
    const colTwo = all.collections.find((c) => c.name === 'Col Two').id;
    const wrong = await s.call('list_requests', { collection: colTwo, workspace: 'One' });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /not in the workspace/);
    assert.equal((await s.call('list_requests', { collection: colTwo, workspace: 'Two' })).isError, false);
  } finally { await s.close(); }
});

test('files mode keeps a journal of the changes (tool, target, names, basis), without values', async () => {
  const { s, dir, ws } = await boot([...ALL, '--no-approval']);
  try {
    const r = ok(await s.call('upsert_environment', { workspace: ws.workspace, revision: ws.revision, name: 'Prod', set: [{ key: 'region', value: 'eu' }, { key: 'token', value: 'supersecretvalue99' }] }));
    ok(await s.call('delete_environment', { environment: r.environment, revision: r.revision, basis: 'user_requested' }));
    const lines = fs.readFileSync(path.join(dir, '.apilix-journal', 'mcp-journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.tool), ['create_workspace', 'upsert_environment', 'delete_environment']);
    assert.equal(lines[2].basis, 'user_requested');
    assert.ok(lines.every((l) => l.at && Array.isArray(l.changes)));
    assert.ok(!JSON.stringify(lines).includes('supersecretvalue99') && !JSON.stringify(lines).includes('"eu"'));
  } finally { await s.close(); }
});

test('created rights come from the `created` block only: a block naming the new workspace adds nothing', async () => {
  const dir = makeTmp('apilix-cb-');
  const policy = path.join(makeTmp('apilix-cbp-'), 'p.json');
  fs.writeFileSync(policy, JSON.stringify({ version: 1, global: { workspaces: ['read', 'create'], runner: { rights: [], allowHosts: ['localhost'] } }, workspaces: { tests: { runner: ['execute'] } }, approval: 'off' }));
  const s = startServer(['--workspace', dir, '--policy', policy]);
  try {
    await s.initialize();
    const ws = ok(await s.call('create_workspace', { name: 'tests' }));
    const col = ok(await s.call('create_collection', { workspace: ws.workspace, revision: ws.revision, name: 'C' }));
    // writing is possible in the created workspace, running is not: no workspace ever has both
    const run = await s.call('run_collection', { collection: col.collection });
    assert.equal(run.isError, true);
    assert.match(run.text, /Not allowed/);
  } finally { await s.close(); }
});

test('a duplicate is not a created workspace, and a deleted created path is forgotten', async () => {
  const dir = makeTmp('apilix-dup-');
  fs.writeFileSync(path.join(dir, 'Src.workspace.json'), JSON.stringify({ collections: [], environments: [] }));
  fs.writeFileSync(path.join(dir, 'B.workspace.json'), JSON.stringify({ collections: [], environments: [] }));
  const s = startServer(['--workspace', dir, '--allow', 'workspaces:create,read,write,delete', '--no-approval']);
  try {
    await s.initialize();
    const list = ok(await s.call('list_workspaces', {})).workspaces;
    const src = list.find((w) => w.name === 'Src');
    const copy = ok(await s.call('duplicate_workspace', { workspace: src.id, newName: 'Copy' }));
    const denied = await s.call('create_collection', { workspace: copy.workspace, revision: copy.revision, name: 'X' });
    assert.equal(denied.isError, true);
    // create A, delete it, rename B onto A: B must not inherit the created rights
    const a = ok(await s.call('create_workspace', { name: 'A' }));
    ok(await s.call('delete_workspace', { workspace: a.workspace, revision: a.revision, basis: 'user_requested' }));
    const b = list.find((w) => w.name === 'B');
    const renamed = ok(await s.call('rename_workspace', { workspace: b.id, revision: b.revision, newName: 'A' }));
    const d2 = await s.call('create_collection', { workspace: renamed.workspace, revision: renamed.revision, name: 'X' });
    assert.equal(d2.isError, true);
  } finally { await s.close(); }
});

test('credential headers of any name need approval, and mock responses never show them', async () => {
  const dir = makeTmp('apilix-ch-');
  fs.writeFileSync(path.join(dir, 'W.workspace.json'), JSON.stringify({
    collections: [{ info: { name: 'C' }, item: [{ name: 'r', request: { method: 'GET', url: { raw: 'http://x/' }, header: [] } }] }], environments: [],
    mockRoutes: [{ id: 'm1', method: 'GET', path: '/a', statusCode: 200, responseHeaders: [{ key: 'Set-Cookie', value: 'sessionSecret99' }, { key: 'X-Plain', value: 'visible' }], responseBody: '{"access_token":"bodySecret99","ok":"yes"}' }],
  }));
  const s = startServer(['--workspace', dir, ...ALL]);
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces[0];
    const mocks = await s.call('list_mocks', { workspace: w.id });
    assert.equal(mocks.isError, false, mocks.text);
    assert.ok(!mocks.text.includes('sessionSecret99') && !mocks.text.includes('bodySecret99'));
    assert.ok(mocks.text.includes('visible') && mocks.text.includes('yes'));
    const col = ok(await s.call('list_collections', { workspace: w.id })).collections[0].id;
    const r = await s.call('upsert_request', { collection: col, revision: w.revision, request: { name: 'n', headers: [{ key: 'X-Access-Token', value: 'literalSecret1' }] } });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /approval/i);
  } finally { await s.close(); }
});

test('update_collection documents; move_item and copy_item work between collections of one workspace only', async () => {
  const dir = makeTmp('apilix-mv-');
  const doc = { collections: [{ _id: 'a', info: { name: 'A' }, item: [{ id: 'r1', name: 'r', request: { method: 'GET', url: { raw: 'http://x/' } } }] }, { _id: 'b', info: { name: 'B' }, item: [] }], environments: [] };
  fs.writeFileSync(path.join(dir, 'W.workspace.json'), JSON.stringify(doc));
  fs.writeFileSync(path.join(dir, 'Z.workspace.json'), JSON.stringify(doc));
  const s = startServer(['--workspace', dir, ...ALL, '--no-approval']);
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces.find((x) => x.name === 'W');
    const cols = ok(await s.call('list_collections', { workspace: w.id })).collections;
    const [a, b] = cols.map((c) => c.id);
    const other = a.replace('W.workspace', 'Z.workspace');
    const refused = await s.call('move_item', { collection: a, revision: w.revision, ref: 'r1', toCollection: other });
    assert.match(refused.text, /same workspace/);
    const documented = ok(await s.call('update_collection', { collection: a, revision: w.revision, description: '# Doc' }));
    const copied = ok(await s.call('copy_item', { collection: a, revision: documented.revision, ref: 'r1', toCollection: b, name: 'duplicate' }));
    ok(await s.call('move_item', { collection: a, revision: copied.revision, ref: 'r1', toCollection: b, position: 0 }));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'W.workspace.json'), 'utf8'));
    assert.equal(saved.collections[0].info.description, '# Doc');
    assert.equal(saved.collections[0].item.length, 0);
    assert.deepEqual(saved.collections[1].item.map((x) => x.name), ['r', 'duplicate']);
  } finally { await s.close(); }
});

test('upsert_requests writes one revision for a batch; collection scripts need approval on files', async () => {
  const dir = makeTmp('apilix-batch-');
  fs.writeFileSync(path.join(dir, 'W.workspace.json'), JSON.stringify({ collections: [{ _id: 'a', info: { name: 'A' }, item: [] }], environments: [] }));
  const s = startServer(['--workspace', dir, ...ALL]);
  try {
    await s.initialize();
    const w = ok(await s.call('list_workspaces', {})).workspaces[0];
    const [a] = ok(await s.call('list_collections', {})).collections.map((c) => c.id);
    const plain = ok(await s.call('upsert_requests', { collection: a, revision: w.revision, requests: [{ request: { name: 'one' } }, { request: { name: 'two' } }] }));
    assert.equal(plain.requests.length, 2);
    const refused = await s.call('update_collection', { collection: a, revision: plain.revision, scripts: { test: 'x()' } });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /approval/);
  } finally { await s.close(); }
});
