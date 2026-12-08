'use strict';

/** Rights policy end to end: what an agent can list, read, run and write, per workspace. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./client');
const { startFakeApi } = require('./fake-server');
const { makeTmp, writeJson, collectionFixture, environmentFixture } = require('./fixtures');

/** App data with two workspaces: Alpha and Beta, each with one collection and one environment. */
function makeAppData(base) {
  const dir = makeTmp('apilix-rights-');
  writeJson(dir, 'workspaces.json', { activeWorkspaceId: 'wsa', workspaces: [{ id: 'wsa', name: 'Alpha' }, { id: 'wsb', name: 'Beta' }] });
  for (const id of ['wsa', 'wsb']) {
    writeJson(dir, `workspaces/${id}.json`, {
      collections: [{ ...collectionFixture(), _id: `col-${id}`, info: { name: `Collection ${id}` } }],
      environments: [environmentFixture(base)],
      collectionVariables: {}, globalVariables: {},
    });
  }
  return dir;
}

function writePolicy(doc) {
  return writeJson(makeTmp('apilix-policy-'), 'policy.json', doc);
}

async function setup(args, { api = true } = {}) {
  const fake = api ? await startFakeApi() : null;
  const dir = makeAppData(fake ? fake.base : 'http://127.0.0.1:1');
  const host = fake ? new URL(fake.base).host : '127.0.0.1';
  const s = startServer(['--app-data-dir', dir, ...args(host)]);
  await s.initialize();
  return { s, fake, dir, host, done: async () => { await s.close(); if (fake) await fake.close(); assert.equal(s.badStdout.length, 0); } };
}

test('a workspace with no right at all is as good as absent', async () => {
  const policy = (host) => writePolicy({ workspaces: { Beta: { requests: [], environments: [], docs: [], runner: [] } } });
  const { s, done } = await setup((host) => ['--policy', policy(host)], { api: false });
  try {
    const list = await s.call('list_collections');
    assert.deepEqual(list.data.collections.map((c) => c.id), ['wsa.json#0']);
    assert.deepEqual(list.data.environments.map((e) => e.id), ['wsa.json#0']);
    // loading it by id gives the same answer as an id that does not exist
    const hidden = await s.call('get_request', { collection: 'wsb.json#0', request: 'req-ping' });
    const missing = await s.call('get_request', { collection: 'wsz.json#0', request: 'req-ping' });
    assert.equal(hidden.isError, true);
    assert.equal(hidden.text, missing.text.replace(/wsz/g, 'wsb'));
    const res = await s.request('resources/list', {});
    assert.ok(res.result.resources.every((r) => !r.uri.includes('wsb')), 'resources/list leaves Beta out');
    const read = await s.request('resources/read', { uri: `apilix://collection/${encodeURIComponent('wsb.json#0')}` });
    assert.ok(read.error, 'resources/read refuses Beta');
    assert.equal((await s.call('get_request', { collection: 'wsa.json#0', request: 'req-ping' })).isError, false);
  } finally { await done(); }
});

test('read refused on one workspace, allowed on another: the refusal names the right and the workspace', async () => {
  const policy = () => writePolicy({ workspaces: { Beta: { requests: [], runner: ['read'] , environments: ['read'] } } });
  const { s, done } = await setup(() => ['--policy', policy()], { api: false });
  try {
    const r = await s.call('get_request', { collection: 'wsb.json#0', request: 'req-ping' });
    assert.equal(r.isError, true);
    assert.match(r.text, /Not allowed by the server policy: requests:read on workspace "Beta"/);
    const docs = await s.call('export_docs', { collection: 'wsb.json#0', format: 'markdown' });
    assert.match(docs.text, /requests:read/);
    assert.equal((await s.call('export_docs', { collection: 'wsa.json#0', format: 'markdown' })).isError, false);
  } finally { await done(); }
});

test('docs need both the docs right and the right to read the requests', async () => {
  const policy = () => writePolicy({ global: { docs: [] } });
  const { s, done } = await setup(() => ['--policy', policy()], { api: false });
  try {
    const tools = (await s.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(!tools.includes('export_docs'));
    const r = await s.call('export_docs', { collection: 'wsa.json#0', format: 'markdown' });
    assert.equal(r.isError, true);
    assert.match(r.text, /not allowed by the server policy/);
  } finally { await done(); }
});

test('execute without read: names only, no content, and the run works', async () => {
  const policy = (host) => writePolicy({ global: { requests: [], environments: [], docs: [], runner: { rights: ['read', 'execute'], allowHosts: [host] } } });
  const { s, done } = await setup((host) => ['--policy', policy(host)]);
  try {
    const tools = (await s.request('tools/list', {})).result.tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['get_last_results', 'list_collections', 'list_requests', 'run_collection', 'run_request']);

    const list = await s.call('list_collections');
    const col = list.data.collections.find((c) => c.id === 'wsa.json#0');
    assert.deepEqual(Object.keys(col).sort(), ['id', 'name', 'workspaceName']);
    const env = list.data.environments.find((e) => e.id === 'wsa.json#0');
    assert.deepEqual(Object.keys(env).sort(), ['id', 'name', 'workspaceName'], 'no variable counts');

    const reqs = await s.call('list_requests', { collection: 'wsa.json#0' });
    assert.ok(reqs.data.items.length > 0);
    for (const it of reqs.data.items) { assert.equal(it.method, undefined); assert.equal(it.url, undefined); }

    const denied = await s.call('get_request', { collection: 'wsa.json#0', request: 'req-ping' });
    assert.equal(denied.isError, true);
    assert.equal((await s.request('resources/list', {})).result.resources.length, 0, 'resources are definitions: read is needed');

    const run = await s.call('run_request', { collection: 'wsa.json#0', request: 'req-ping', environment: 'wsa.json#0' });
    assert.equal(run.isError, false, run.text);
    assert.equal(run.data.summary.requests, 1);
  } finally { await done(); }
});

test('execute granted on one workspace only: the other cannot be run', async () => {
  const policy = (host) => writePolicy({
    global: { runner: { rights: ['read'], allowHosts: [host] } },
    workspaces: { Alpha: { runner: ['read', 'execute'] } },
  });
  // the host list needs an execute grant somewhere: Alpha has it
  const { s, done } = await setup((host) => ['--policy', policy(host)]);
  try {
    const ok = await s.call('run_request', { collection: 'wsa.json#0', request: 'req-ping', environment: 'wsa.json#0' });
    assert.equal(ok.isError, false, ok.text);
    const no = await s.call('run_request', { collection: 'wsb.json#0', request: 'req-ping', environment: 'wsb.json#0' });
    assert.equal(no.isError, true);
    assert.match(no.text, /runner:execute on workspace "Beta"/);
    // an environment of a workspace where execute is refused cannot be borrowed either
    const borrow = await s.call('run_request', { collection: 'wsa.json#0', request: 'req-ping', environment: 'wsb.json#0' });
    assert.equal(borrow.isError, true);
    assert.match(borrow.text, /runner:execute on workspace "Beta"/);
  } finally { await done(); }
});

test('a workspace block by id wins over one by name', async () => {
  const policy = () => writePolicy({ workspaces: { Alpha: { requests: ['read'] }, wsa: { requests: [] } } });
  const { s, done } = await setup(() => ['--policy', policy()], { api: false });
  try {
    const list = await s.call('list_collections');
    assert.deepEqual(list.data.collections.map((c) => c.id), ['wsb.json#0']);
  } finally { await done(); }
});

test('get_last_results disappears when runner:read is denied', async () => {
  const policy = () => writePolicy({ global: { runner: [] } });
  const { s, done } = await setup(() => ['--policy', policy()], { api: false });
  try {
    const tools = (await s.request('tools/list', {})).result.tools.map((t) => t.name);
    assert.ok(!tools.includes('get_last_results'));
    const r = await s.call('get_last_results');
    assert.equal(r.isError, true);
  } finally { await done(); }
});

test('import_collection is allowed only in the workspace folder that grants requests:write', async () => {
  const a = makeTmp('apilix-ws-a-');
  const b = makeTmp('apilix-ws-b-');
  const labelA = require('node:path').basename(a);
  const s = startServer(['--workspace', a, '--workspace', b, '--allow-in', labelA, 'requests:write']);
  await s.initialize();
  try {
    const col = { info: { name: 'New' }, item: [{ name: 'Ping', request: { method: 'GET', url: 'http://x/ping' } }] };
    const ok = await s.call('import_collection', { workspace: labelA, file: 'new.json', collection: col });
    assert.equal(ok.isError, false, ok.text);
    const labelB = require('node:path').basename(b);
    const no = await s.call('import_collection', { workspace: labelB, file: 'new.json', collection: col });
    assert.equal(no.isError, true);
    assert.match(no.text, /requests:write/);
    assert.ok(!require('node:fs').existsSync(require('node:path').join(b, 'new.json')), 'nothing written');
  } finally { await s.close(); }
});

test('start-up: the effective rights are logged, and a bad policy stops the server with exit 2', async () => {
  const s = startServer(['--workspace', makeTmp('apilix-ws-'), '--allow', 'requests:read']);
  await s.initialize();
  await s.close();
  assert.match(s.stderr, /rights \(flags\) global: .*requests:read/);

  const bad = [
    [['--policy', writePolicy({ global: { requests: ['write'] } })], /write without read/],
    [['--policy', writePolicy({ globl: {} })], /unknown top-level key/],
    [['--policy', writePolicy({ global: { runner: ['execute'] } })], /needs the hosts/],
    [['--policy', '/no/such/policy.json'], /--policy: cannot read the file/],
    [['--policy', writeJson(makeTmp('apilix-policy-'), 'p.json', '{not json')], /not valid JSON/],
    [['--allow', 'requests:write', '--allow-host', 'a.example.com'], /write together with execute is refused/],
    [['--policy', writePolicy({ global: { requests: ['read', 'write'] } }), '--secrets-file', '/x'], /refused with --allow-write|requires --allow-host|--secrets-file/],
  ];
  for (const [args, re] of bad) {
    const t = startServer(['--workspace', makeTmp('apilix-ws-'), ...args]);
    const exit = await t.exited;
    assert.equal(exit.code, 2, args.join(' '));
    assert.match(t.stderr, re, args.join(' '));
  }
  const t = startServer(['--app-data-dir', makeAppData('http://127.0.0.1:1'), '--allow', 'requests:write']);
  assert.equal((await t.exited).code, 2);
  assert.match(t.stderr, /refused with --app-data/);
});

test('a policy file can supply the hosts and the unsafe flag still applies to write + run', async () => {
  const policy = writePolicy({ global: { requests: ['read', 'write'], runner: { rights: ['execute'], allowHosts: ['api.example.com'] } } });
  const refused = startServer(['--workspace', makeTmp('apilix-ws-'), '--policy', policy]);
  assert.equal((await refused.exited).code, 2);
  assert.match(refused.stderr, /write together with execute is refused/);
  const accepted = startServer(['--workspace', makeTmp('apilix-ws-'), '--policy', policy, '--unsafe-allow-write-and-run']);
  await accepted.initialize();
  await accepted.close();
  assert.match(accepted.stderr, /WARNING: --unsafe-allow-write-and-run/);
});

test('write by name and execute by id on one workspace do not add up to write and run', () => {
  const policyLib = require('../src/policy');
  const doc = { workspaces: { Alpha: { requests: ['read', 'write'] }, wsa: { runner: ['read', 'execute'] } }, global: { runner: { rights: ['read'], allowHosts: ['127.0.0.1'] } } };
  const policy = policyLib.parsePolicyFile(doc);
  policyLib.validate(policy);
  const ws = { id: 'wsa', name: 'Alpha' };
  assert.equal(policyLib.rightsFor(policy, ws).runner.has('execute'), false);
  assert.equal(policyLib.rightsFor(policy, ws).requests.has('write'), true);
  policyLib.validate(policy, { unsafeAllowWriteAndRun: true });
  assert.equal(policyLib.rightsFor(policy, ws).runner.has('execute'), true);
});

test('list_collections does not name a --workspace folder where nothing is allowed', async () => {
  const open = makeTmp('apilix-open-');
  const hidden = makeTmp('apilix-hidden-');
  writeJson(open, 'a.json', collectionFixture());
  writeJson(hidden, 'b.json', collectionFixture());
  const label = require('node:path').basename(hidden);
  const policy = writePolicy({ workspaces: { [label]: { requests: [], environments: [], docs: [], runner: [] } } });
  const s = startServer(['--workspace', open, '--workspace', hidden, '--policy', policy]);
  try {
    await s.initialize();
    const list = await s.call('list_collections');
    assert.deepEqual(list.data.workspaces, [require('node:path').basename(open)]);
  } finally { await s.close(); }
});
