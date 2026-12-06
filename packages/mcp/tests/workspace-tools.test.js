'use strict';

/** Workspace and content tools on workspace files, end to end over stdio. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./client');
const { makeTmp, writeJson } = require('./fixtures');

const FULL = ['--allow', 'workspaces:read,create,write,delete', '--allow', 'requests:read,write,delete', '--allow', 'environments:read,write,delete'];

async function setup(extra = [], { dir = makeTmp('apilix-wt-'), withApproval = false } = {}) {
  const s = startServer(['--workspace', dir, ...FULL, ...(withApproval ? [] : ['--no-approval']), ...extra]);
  await s.initialize();
  return { s, dir, done: async () => { await s.close(); assert.equal(s.badStdout.length, 0); } };
}

const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const ok = (r) => { assert.equal(r.isError, false, r.text); return r.data; };

/** Create "Team" with one collection; returns the ids and the last revision. */
async function seed(s) {
  const ws = ok(await s.call('create_workspace', { name: 'Team' }));
  const col = ok(await s.call('create_collection', { workspace: ws.workspace, revision: ws.revision, name: 'API' }));
  return { ws: ws.workspace, collection: col.collection, revision: col.revision };
}

test('all the tools, with every right granted, follow the schema conventions', async () => {
  const { s, done } = await setup();
  try {
    const tools = (await s.request('tools/list', {})).result.tools;
    const names = tools.map((t) => t.name).sort();
    for (const n of ['list_workspaces', 'create_workspace', 'rename_workspace', 'duplicate_workspace', 'delete_workspace', 'create_collection', 'delete_collection', 'upsert_folder', 'upsert_request', 'move_item', 'delete_item', 'set_collection_variables', 'upsert_environment', 'delete_environment', 'set_globals']) assert.ok(names.includes(n), n);
    for (const t of tools) {
      assert.equal(t.inputSchema.additionalProperties, false, t.name);
      assert.ok(t.description.length > 40, t.name);
      if (t.name.startsWith('delete_') && t.name !== 'delete_workspace' || t.name === 'delete_workspace') {
        assert.equal(t.annotations.destructiveHint, true, t.name);
        if (t.name !== 'list_workspaces') assert.ok(t.inputSchema.required.includes('basis'), `${t.name} requires basis`);
      }
      if (/^(create|upsert|set|move|rename|duplicate)_/.test(t.name)) assert.equal(t.annotations.readOnlyHint, false, t.name);
    }
  } finally { await done(); }
});

test('create_workspace writes an empty app-format workspace file, list_workspaces shows it', async () => {
  const { s, dir, done } = await setup();
  try {
    const ws = ok(await s.call('create_workspace', { name: 'My Team' }));
    assert.equal(ws.workspace, 'My Team.workspace.json');
    const doc = read(dir, 'My Team.workspace.json');
    for (const k of ['collections', 'environments', 'collectionVariables', 'globalVariables', 'globalVariableMeta', 'cookieJar', 'mockCollections', 'mockRoutes', 'responseSchemas']) assert.ok(k in doc, k);
    const list = ok(await s.call('list_workspaces'));
    assert.deepEqual(list.workspaces.map((w) => [w.id, w.name, w.collections, w.environments]), [['My Team.workspace.json', 'My Team', 0, 0]]);
    assert.equal(list.workspaces[0].revision, ws.revision);
    assert.equal(list.untrustedContent, true);
    // never replaces, and names are checked
    assert.match((await s.call('create_workspace', { name: 'My Team' })).text, /already exists/);
    for (const bad of ['../evil', 'a/b', '.hidden', 'x.', 'con\u0000', 'a'.repeat(61)]) {
      const r = await s.call('create_workspace', { name: bad });
      assert.equal(r.isError, true, bad);
    }
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== '.apilix-journal').sort(), ['My Team.workspace.json']); // the journal lives in its own hidden folder
  } finally { await done(); }
});

test('a full flow: collection, folder, requests, variables, environment, globals', async () => {
  const { s, dir, done } = await setup();
  try {
    let { ws, collection, revision } = await seed(s);
    let r = ok(await s.call('upsert_folder', { collection, revision, name: 'Users' })); revision = r.revision;
    r = ok(await s.call('upsert_request', { collection, revision, parent: 'Users', request: { name: 'List', method: 'GET', url: '{{baseUrl}}/users', headers: [{ key: 'X-Trace', value: '1' }], auth: { type: 'bearer', token: '{{token}}' }, scripts: { test: 'apx.test("ok", function () {});' } } }));
    revision = r.revision;
    assert.equal(r.created, true);
    r = ok(await s.call('set_collection_variables', { collection, revision, set: [{ key: 'baseUrl', value: 'http://localhost:3000' }, { key: 'token', secret: true }] })); revision = r.revision;
    r = ok(await s.call('upsert_environment', { workspace: ws, revision, name: 'Local', set: [{ key: 'baseUrl', value: 'http://localhost:3000' }, { key: 'password', secret: true }] })); revision = r.revision;
    assert.equal(r.environment, 'Team.workspace.json#0');
    r = ok(await s.call('set_globals', { workspace: ws, revision, set: { region: 'eu' }, secrets: ['apiKey'] })); revision = r.revision;

    const doc = read(dir, 'Team.workspace.json');
    assert.equal(doc.collections[0].item[0].item[0].name, 'List');
    assert.deepEqual(doc.collections[0].variable, [{ key: 'baseUrl', value: 'http://localhost:3000', type: 'string' }, { key: 'token', value: '', type: 'secret' }]);
    assert.deepEqual(doc.environments[0].values.map((v) => [v.key, v.secret === true]), [['baseUrl', false], ['password', true]]);
    assert.deepEqual(doc.globalVariableMeta, { apiKey: { secret: true } });

    // the standard read tools see what was written
    const list = ok(await s.call('list_collections'));
    assert.equal(list.collections[0].name, 'API');
    assert.equal(list.collections[0].requests, 1);
    const reqs = ok(await s.call('list_requests', { collection }));
    assert.deepEqual(reqs.items.map((i) => i.path), ['Users', 'Users/List']);
    const one = ok(await s.call('get_request', { collection, request: 'Users/List' }));
    assert.equal(one.request.method, 'GET');
    assert.equal(ok(await s.call('list_workspaces')).workspaces[0].revision, revision);
    assert.ok(!JSON.stringify(read(dir, 'Team.workspace.json').environments).includes('S3CRET'));
  } finally { await done(); }
});

test('a stale revision, or a file edited behind the server, is refused and nothing is written', async () => {
  const { s, dir, done } = await setup();
  try {
    const { ws, collection, revision } = await seed(s);
    const before = fs.readFileSync(path.join(dir, 'Team.workspace.json'), 'utf8');
    const stale = await s.call('upsert_folder', { collection, revision: 'deadbeefdeadbeef', name: 'X' });
    assert.equal(stale.isError, true);
    assert.match(stale.text, /changed since you read it/);
    assert.equal(fs.readFileSync(path.join(dir, 'Team.workspace.json'), 'utf8'), before);
    // someone edits the file (the app, another tool): the revision the agent holds no longer matches
    const doc = read(dir, 'Team.workspace.json'); doc.globalVariables.x = '1';
    fs.writeFileSync(path.join(dir, 'Team.workspace.json'), JSON.stringify(doc));
    const late = await s.call('upsert_folder', { collection, revision, name: 'X' });
    assert.match(late.text, /changed since you read it/);
    assert.equal(read(dir, 'Team.workspace.json').globalVariables.x, '1');
    // reading again gives the new revision
    const fresh = ok(await s.call('list_workspaces')).workspaces[0].revision;
    assert.notEqual(fresh, revision);
    ok(await s.call('upsert_folder', { collection, revision: fresh, name: 'X' }));
    assert.equal(ws, 'Team.workspace.json');
  } finally { await done(); }
});

test('approval on (the default): scripts, URLs, auth and variables are refused, previews and the rest work', async () => {
  const { s, dir, done } = await setup([], { withApproval: true });
  try {
    const { ws, collection, revision } = await seed(s);
    const before = fs.readFileSync(path.join(dir, 'Team.workspace.json'), 'utf8');
    const refused = await s.call('upsert_request', { collection, revision, request: { name: 'R', url: 'http://x' } });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /approval window/);
    assert.equal(fs.readFileSync(path.join(dir, 'Team.workspace.json'), 'utf8'), before);
    for (const [tool, args] of [
      ['set_collection_variables', { collection, revision, set: [{ key: 'a', value: '1' }] }],
      ['upsert_environment', { workspace: ws, revision, name: 'E', set: [{ key: 'a', value: '1' }] }],
      ['set_globals', { workspace: ws, revision, set: { a: '1' } }],
    ]) assert.match((await s.call(tool, args)).text, /approval window/, tool);
    // a preview is allowed and writes nothing
    const dry = ok(await s.call('upsert_request', { collection, revision, request: { name: 'R', url: 'http://x' }, dryRun: true }));
    assert.equal(dry.dryRun, true);
    assert.equal(dry.sensitive, true);
    assert.deepEqual(dry.changes, ['+ request "R": url']);
    assert.equal(fs.readFileSync(path.join(dir, 'Team.workspace.json'), 'utf8'), before);
    // changes that touch none of those go through
    ok(await s.call('upsert_request', { collection, revision, request: { name: 'R', method: 'POST', description: 'd' } }));
    assert.match(s.stderr, /approval is on and this mode has no approval window/);
  } finally { await done(); }
});

test('--dry-run-only: change tools describe and never write', async () => {
  const { s, dir, done } = await setup(['--dry-run-only']);
  try {
    const created = ok(await s.call('create_workspace', { name: 'Team' }));
    assert.equal(created.dryRun, true);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { await done(); }
});

test('secrets: values cannot be written or removed through the tools, and never show up in an answer', async () => {
  const { s, dir, done } = await setup();
  try {
    let { ws, revision } = await seed(s);
    let r = ok(await s.call('upsert_environment', { workspace: ws, revision, name: 'Local', set: [{ key: 'token', secret: true }, { key: 'base', value: 'http://x' }] })); revision = r.revision;
    // the operator types the secret in the app
    const doc = read(dir, 'Team.workspace.json'); doc.environments[0].values[0].value = 'OperatorTyped_Secret_77';
    fs.writeFileSync(path.join(dir, 'Team.workspace.json'), JSON.stringify(doc));
    revision = ok(await s.call('list_workspaces')).workspaces[0].revision;
    const env = r.environment;
    for (const set of [[{ key: 'token', value: 'x' }], [{ key: 'token', secret: false }]]) {
      const bad = await s.call('upsert_environment', { environment: env, revision, set });
      assert.equal(bad.isError, true);
    }
    assert.equal((await s.call('upsert_environment', { environment: env, revision, unset: ['token'] })).isError, true);
    assert.equal((await s.call('delete_environment', { environment: env, revision, basis: 'user_requested' })).isError, true, 'holds a secret');
    // an ordinary update keeps the secret value untouched, and the answers never contain it
    const upd = await s.call('upsert_environment', { environment: env, revision, set: [{ key: 'base', value: 'http://y' }] });
    ok(upd);
    assert.ok(!upd.text.includes('OperatorTyped_Secret_77'));
    assert.equal(read(dir, 'Team.workspace.json').environments[0].values[0].value, 'OperatorTyped_Secret_77');
    const all = (await s.call('list_collections')).text + (await s.call('list_workspaces')).text;
    assert.ok(!all.includes('OperatorTyped_Secret_77'));
  } finally { await done(); }
});

test('delete tools: basis is required, a backup is kept, ids shift and a fresh revision is needed', async () => {
  const { s, dir, done } = await setup();
  try {
    const ws = ok(await s.call('create_workspace', { name: 'Team' }));
    let c1 = ok(await s.call('create_collection', { workspace: ws.workspace, revision: ws.revision, name: 'A' }));
    let c2 = ok(await s.call('create_collection', { workspace: ws.workspace, revision: c1.revision, name: 'B' }));
    assert.deepEqual([c1.collection, c2.collection], ['Team.workspace.json#0', 'Team.workspace.json#1']);
    const noBasis = await s.call('delete_collection', { collection: c1.collection, revision: c2.revision });
    assert.equal(noBasis.isError, true);
    assert.match(noBasis.text, /basis/);
    const wrongBasis = await s.call('delete_collection', { collection: c1.collection, revision: c2.revision, basis: 'because' });
    assert.equal(wrongBasis.isError, true);
    const dry = ok(await s.call('delete_collection', { collection: c1.collection, revision: c2.revision, basis: 'user_requested', dryRun: true }));
    assert.deepEqual(dry.changes, ['- collection "A"']);
    ok(await s.call('delete_collection', { collection: c1.collection, revision: c2.revision, basis: 'user_requested' }));
    assert.deepEqual(read(dir, 'Team.workspace.json').collections.map((c) => c.info.name), ['B']);
    const backups = fs.readdirSync(path.join(dir, '.apilix-backups'));
    assert.ok(backups.length >= 1);
    assert.ok(backups.every((b) => b.startsWith('Team.workspace.json.') && b.endsWith('.bak')));
    assert.match(s.stderr, /delete_workspace|delete_collection: Team.workspace.json: 1 change/);
    // backups are never readable through MCP
    assert.equal((await s.call('list_collections')).data.collections.length, 1);

    const rev = ok(await s.call('list_workspaces')).workspaces[0].revision;
    const del = ok(await s.call('delete_workspace', { workspace: 'Team.workspace.json', revision: rev, basis: 'user_confirmed' }));
    assert.equal(fs.existsSync(path.join(dir, 'Team.workspace.json')), false);
    assert.ok(fs.existsSync(path.join(dir, del.backup)));
    assert.match(s.stderr, /delete_workspace: Team.workspace.json \(basis: user_confirmed\)/);
  } finally { await done(); }
});

test('rename and duplicate: never replace an existing file', async () => {
  const { s, dir, done } = await setup();
  try {
    const a = ok(await s.call('create_workspace', { name: 'A' }));
    const b = ok(await s.call('create_workspace', { name: 'B' }));
    const clash = await s.call('rename_workspace', { workspace: a.workspace, revision: a.revision, newName: 'B' });
    assert.equal(clash.isError, true);
    assert.match(clash.text, /already exists/);
    const r = ok(await s.call('rename_workspace', { workspace: a.workspace, revision: a.revision, newName: 'C' }));
    assert.equal(r.workspace, 'C.workspace.json');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== '.apilix-journal').sort(), ['B.workspace.json', 'C.workspace.json']);
    const dup = ok(await s.call('duplicate_workspace', { workspace: 'C.workspace.json', newName: 'D' }));
    assert.equal(dup.workspace, 'D.workspace.json');
    assert.equal((await s.call('duplicate_workspace', { workspace: 'C.workspace.json', newName: 'D' })).isError, true);
    assert.equal(ok(await s.call('list_workspaces')).total, 3);
    assert.equal(b.workspace, 'B.workspace.json');
  } finally { await done(); }
});

test('only the last backups are kept', async () => {
  const { s, dir, done } = await setup();
  try {
    let { collection, revision } = await seed(s);
    for (let i = 0; i < 25; i += 1) revision = ok(await s.call('upsert_folder', { collection, revision, name: `F${i}` })).revision;
    assert.ok(fs.readdirSync(path.join(dir, '.apilix-backups')).length <= 20);
  } finally { await done(); }
});

test('rights: a folder label or a workspace name decides where the agent may write', async () => {
  const a = makeTmp('apilix-wt-a-');
  const b = makeTmp('apilix-wt-b-');
  writeJson(a, 'alpha.workspace.json', require('../src/ops').emptyWorkspace());
  writeJson(b, 'beta.workspace.json', require('../src/ops').emptyWorkspace());
  const labelA = path.basename(a);
  const labelB = path.basename(b);
  const policy = writeJson(makeTmp('apilix-wt-p-'), 'p.json', {
    global: { workspaces: ['read'], requests: ['read'] },
    workspaces: { [labelA]: { requests: ['read', 'write'] }, beta: { requests: ['read'] }, [labelB]: { workspaces: ['read', 'create'] } },
    approval: 'off',
  });
  const s = startServer(['--workspace', a, '--workspace', b, '--policy', policy]);
  await s.initialize();
  try {
    const list = ok(await s.call('list_workspaces'));
    assert.equal(list.workspaces.length, 2);
    const byName = Object.fromEntries(list.workspaces.map((w) => [w.name, w]));
    const okRes = await s.call('create_collection', { workspace: byName.alpha.id, revision: byName.alpha.revision, name: 'X' });
    assert.equal(okRes.isError, false, okRes.text);
    const no = await s.call('create_collection', { workspace: byName.beta.id, revision: byName.beta.revision, name: 'X' });
    assert.equal(no.isError, true);
    assert.match(no.text, /requests:write on workspace "beta"/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(b, 'beta.workspace.json'), 'utf8')).collections.length, 0);
    // creating a workspace needs workspaces:create on the folder: granted for B only
    const mk = await s.call('create_workspace', { name: 'New', folder: labelA });
    assert.equal(mk.isError, true);
    assert.match(mk.text, new RegExp(`workspaces:create on workspace "${labelA}"`));
    assert.equal((await s.call('create_workspace', { name: 'New', folder: labelB })).isError, false);
  } finally { await s.close(); }
});

test('with --app-data the change tools do not exist, list_workspaces does', async () => {
  const dir = makeTmp('apilix-ad-');
  writeJson(dir, 'workspaces.json', { activeWorkspaceId: 'w1', workspaces: [{ id: 'w1', name: 'One' }] });
  writeJson(dir, 'workspaces/w1.json', require('../src/ops').emptyWorkspace());
  const s = startServer(['--app-data-dir', dir, '--allow', 'workspaces:read']);
  await s.initialize();
  try {
    const names = (await s.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(names.includes('list_workspaces'));
    for (const n of ['create_workspace', 'upsert_request', 'delete_item', 'set_globals']) assert.ok(!names.includes(n), n);
    const list = ok(await s.call('list_workspaces'));
    assert.deepEqual(list.workspaces.map((w) => [w.id, w.name]), [['w1', 'One']]);
  } finally { await s.close(); }
});
