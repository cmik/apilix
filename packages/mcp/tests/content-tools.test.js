'use strict';

/** Active environment, saved examples and response schemas on workspace files, end to end over stdio. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./client');
const { makeTmp, writeJson } = require('./fixtures');
const { startFakeApi } = require('./fake-server');
const ops = require('../src/ops');

const FILE = 'Team.workspace.json';
const RIGHTS = ['--allow', 'workspaces:read', '--allow', 'requests:read,write,delete', '--allow', 'environments:read,write'];
const ok = (r) => { assert.equal(r.isError, false, r.text); return r.data; };
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));

function workspace(url = '{{base}}/u') {
  return {
    ...ops.emptyWorkspace(),
    collections: [{ _id: 'c1', info: { name: 'API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [], item: [{ id: 'r1', name: 'Get', request: { method: 'GET', header: [], url: { raw: url } } }] }],
    environments: [{ _id: 'dev', name: 'Dev', values: [] }, { _id: 'prod', name: 'Prod', values: [{ key: 'tok', value: 'prodSecret_5f4e3d2c', enabled: true, secret: true }] }],
    activeEnvironmentId: 'dev',
  };
}

async function setup(args = RIGHTS, doc = workspace(), approval = false) {
  const dir = makeTmp('apilix-content-');
  writeJson(dir, FILE, doc);
  const s = startServer(['--workspace', dir, ...args, ...(approval ? [] : ['--no-approval'])]);
  await s.initialize();
  const revision = ok(await s.call('list_workspaces')).workspaces[0].revision;
  return { s, dir, revision, done: async () => { await s.close(); assert.equal(s.badStdout.length, 0); } };
}

const C = `${FILE}#0`;

test('set_active_environment switches or clears it, and list_workspaces says which one it is', async () => {
  const { s, dir, revision, done } = await setup();
  try {
    assert.equal(ok(await s.call('list_workspaces')).workspaces[0].activeEnvironment, `${FILE}#0`);
    const r = ok(await s.call('set_active_environment', { workspace: FILE, revision, environment: `${FILE}#1` }));
    assert.deepEqual(r.changes, ['~ active environment: "Dev" -> "Prod"']);
    assert.equal(r.sensitive, true);
    assert.equal(read(dir).activeEnvironmentId, 'prod');
    ok(await s.call('set_active_environment', { workspace: FILE, revision: r.revision }));
    assert.equal(read(dir).activeEnvironmentId, null);
    assert.equal((await s.call('set_active_environment', { workspace: FILE, revision: 'x'.repeat(16), environment: `Other.workspace.json#0` })).isError, true);
  } finally { await done(); }
});

test('examples: added, read back with credentials masked, deleted by index', async () => {
  const { s, dir, revision, done } = await setup();
  try {
    let r = ok(await s.call('add_example', {
      collection: C, request: 'Get', revision, name: 'ok', code: 200,
      headers: [{ key: 'Set-Cookie', value: 'sid=abcdef123456' }, { key: 'X-Id', value: '7' }],
      body: JSON.stringify({ access_token: 'tokenValue_abc123', echoed: 'prodSecret_5f4e3d2c', name: 'Ann' }),
    }));
    assert.equal(r.sensitive, false);
    const listed = await s.call('list_examples', { collection: C, request: 'Get' });
    assert.match(listed.text, /Ann/);
    for (const secret of ['abcdef123456', 'tokenValue_abc123', 'prodSecret_5f4e3d2c']) assert.ok(!listed.text.includes(secret), secret);
    assert.equal((await s.call('delete_example', { collection: C, request: 'Get', revision: r.revision, example: 3, basis: 'user_requested' })).isError, true);
    r = ok(await s.call('delete_example', { collection: C, request: 'Get', revision: r.revision, example: 0, basis: 'user_requested' }));
    assert.equal(read(dir).collections[0].item[0].response, undefined);
  } finally { await done(); }
});

test('schemas: created, edited with a history, linked to a request; invalid and slow ones are refused', async () => {
  const { s, dir, revision, done } = await setup();
  try {
    let r = ok(await s.call('upsert_schema', { workspace: FILE, revision, name: 'User', schema: { type: 'object', required: ['id'] } }));
    assert.equal(r.sensitive, false);
    const id = r.schema;
    assert.equal((await s.call('upsert_schema', { workspace: FILE, revision: r.revision, name: 'user', schema: {} })).isError, true);
    assert.equal((await s.call('upsert_schema', { workspace: FILE, revision: r.revision, name: 'Bad', schema: { type: 'nope' } })).isError, true);
    assert.match((await s.call('upsert_schema', { workspace: FILE, revision: r.revision, name: 'Slow', schema: { type: 'string', pattern: '^(a+)+$' } })).text, /regular expression/);

    r = ok(await s.call('set_request_schemas', { collection: C, request: 'Get', revision: r.revision, links: [{ schema: 'User', match: '2XX', mode: 'strict' }] }));
    assert.equal(r.sensitive, false, 'a first check only adds a control');
    assert.deepEqual(read(dir).collections[0].item[0].request.apilix.schemaLinks, [{ schemaId: id, match: '2xx', mode: 'strict' }]);

    r = ok(await s.call('upsert_schema', { workspace: FILE, revision: r.revision, id, schema: { type: 'object' } }));
    assert.equal(r.sensitive, true);
    const stored = read(dir).responseSchemas[0];
    assert.equal(stored.version, 2);
    assert.deepEqual(stored.history[0].schema, { type: 'object', required: ['id'] });
    assert.equal(ok(await s.call('list_schemas', { workspace: FILE })).schemas[0].linkedRequests, 1);

    r = ok(await s.call('set_request_schemas', { collection: C, request: 'Get', revision: r.revision, links: [] }));
    assert.equal(r.sensitive, true);
    assert.equal(read(dir).collections[0].item[0].request.apilix, undefined);
  } finally { await done(); }
});

test('flows: listed, found by the request they use, read without credentials', async () => {
  const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
  const doc = workspace();
  doc.globalVariables = { gkey: 'globalSecret_77aa88' };
  doc.globalVariables.short = '1000'; // the default delay of a request: a number of the answer
  doc.globalVariableMeta = { gkey: { secret: true }, short: { secret: true } };
  doc.collections[0].item[0].name = 'Get it'; // renamed since
  doc.collections[0].variable = [{ key: 'tenant', type: 'secret', value: '' }];
  doc.collectionVariables = { c1: { tenant: 'tenantValue99' } };
  doc.responseSchemas = [{ id: 'k', name: 'K', version: 1, schema: { type: 'object', minLength: 1000, properties: { prodSecret_5f4e3d2c: { type: 'string' } } } }];
  doc.flows = [
    { id: 'f1', name: 'Checkout', description: 'On https://bob:Descr1ption@staging.example.com', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'password', value: 'hunter2-hunter2' }, { name: 'who', value: 'ada' }, { name: 'apiKey', value: 'letmeinpleas' }, { name: 'pin_token', value: 12345678 }, { name: 'dsn', value: 'postgres://bob:Sup3rSecret9@db/x' }] }), n('a', 'request', { collectionId: 'c1', requestId: 'r1', name: 'Old name', retries: 1 }),
      n('c', 'condition', { rules: [{ on: 'variable', name: 'x', op: 'equals', value: 'globalSecret_77aa88' }, { on: 'variable', name: 'y', op: 'equals', value: 'prodSecret_5f4e3d2c' }, { on: 'response', assertion: { type: 'json', path: 'user.password', op: 'equals', value: 'abc' } }, { on: 'response', assertion: { type: 'json', path: '$.apiKeys[1]', op: 'equals', value: 'zyx98' } }, { on: 'variable', name: 'loginBody', op: 'equals', value: '{"user":"ada","password":"s3sam3"}' }, { on: 'variable', name: 't', op: 'equals', value: 'tenantValue99' }] })],
    edges: [{ id: '1', from: 's', out: 'next', to: 'a' }, { id: '2', from: 'a', out: 'success', to: 'c' }] },
    { id: 'f2', name: 'Lost', version: 1, nodes: [n('s', 'start'), n('a', 'request', { collectionId: 'c1', requestId: 'gone', name: 'Old' })], edges: [{ id: '1', from: 's', out: 'next', to: 'a' }] },
    { id: 'f3', name: 'Later', version: 9, nodes: [], edges: [] },
    { id: 'f4', name: 'Calls', version: 1, nodes: [n('s', 'start'), n('x', 'flow', { flowId: 'f1', name: 'Checkout', inputs: [{ name: 'password', value: 'Inn3rGiven' }] }), n('y', 'flow', { flowId: 'f2', name: 'Lost' }), n('e', 'end', { values: [{ name: 'apiKey', value: 'Out9iven' }] })], edges: [{ id: '1', from: 's', out: 'next', to: 'x' }, { id: '2', from: 'x', out: 'success', to: 'y' }, { id: '3', from: 'y', out: 'success', to: 'e' }] },
    { id: 'f5', name: 'Scripted', version: 1, nodes: [n('s', 'start'), n('x', 'script', { collectionId: 'c1', script: "const at = 'https://bob:Scr1ptPass99@db.example.com'; send('prodSecret_5f4e3d2c'); apx.flow.set('total', 1);" }), n('w', 'script', { apilixPendingScript: 'apx.flow.set("held", 1)' })], edges: [{ id: '1', from: 's', out: 'next', to: 'x' }, { id: '2', from: 'x', out: 'success', to: 'w' }] },
    null,
  ];
  const { s, done } = await setup(['--allow', 'workspaces:read', '--allow', 'requests:read'], doc);
  try {
    const listed = await s.call('list_flows', { workspace: FILE });
    assert.ok(!listed.text.includes('Descr1ption'));
    const schemas = await s.call('list_schemas', { workspace: FILE });
    assert.ok(!schemas.text.includes('prodSecret'));
    assert.equal(ok(schemas).schemas[0].schema.minLength, 1000);
    const all = ok(listed).flows;
    assert.deepEqual(all.map((f) => [f.name, f.canRun]), [['Checkout', true], ['Lost', false], ['Later', false], ['Calls', false], ['Scripted', false]]);
    assert.deepEqual(all[0].requests, [{ block: 'a', collection: C, request: 'r1', name: 'Get it' }]);
    assert.deepEqual(ok(await s.call('list_flows', { workspace: FILE, request: 'Old name' })).flows, []);
    for (const request of ['r1', 'get it']) assert.deepEqual(ok(await s.call('list_flows', { workspace: FILE, request })).flows.map((f) => [f.id, f.through]), [['f1', undefined], ['f4', ['f1']]]);
    const r = await s.call('get_flow', { workspace: FILE, flow: 'checkout' });
    const { flow } = ok(r);
    assert.deepEqual(flow.blocks[1], { id: 'a', type: 'request', label: 'Old name', collection: C, request: 'r1', name: 'Get it', settings: { retries: 1, retryDelay: 1000 }, outputs: { success: 'c' } });
    assert.equal(flow.blocks[0].settings.inputs[1].value, 'ada');
    for (const secret of ['hunter2', 'globalSecret', 'prodSecret', 'letmein', '12345678', 'Sup3r', '"abc"', 'zyx98', 's3sam3', 'tenantValue99', 'Descr1ption']) assert.ok(!r.text.includes(secret), secret);
    const calls = await s.call('get_flow', { workspace: FILE, flow: 'f4' });
    assert.deepEqual([ok(calls).flow.blocks[1].flow, ok(calls).flow.problems.map((p) => p.block)], ['f1', ['y']]);
    assert.match(ok(calls).flow.problems[0].message, /The flow "Lost" cannot run/);
    for (const secret of ['Inn3rGiven', 'Out9iven']) assert.ok(!calls.text.includes(secret), secret);
    const scripted = await s.call('get_flow', { workspace: FILE, flow: 'f5' });
    const [, script, waiting] = ok(scripted).flow.blocks;
    assert.equal(script.collection, C);
    assert.match(script.settings.script, /apx\.flow\.set\('total', 1\)/);
    assert.equal(waiting.collection, null);
    assert.ok(ok(scripted).flow.problems.some((p) => p.block === 'w' && /waits for your review/.test(p.message)));
    // as in the scripts of a request: known secrets and the passwords of URLs
    for (const secret of ['prodSecret', 'Scr1ptPass99']) assert.ok(!scripted.text.includes(secret), secret);
    const { maskFlow, maskList, publicFlow } = require('../src/flow-ops');
    const { createRedactor } = require('../src/redact');
    const gone = { collections: [], flows: [{ id: 'g', name: 'G', version: 1, edges: [{ id: 'e', from: 's', out: 'next', to: 'a' }], nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'a', type: 'request', x: 0, y: 0, data: { collectionId: 'c', requestId: 'r', name: `https://bob:Cut0ff${'x'.repeat(90)}@h/` } }] }] };
    const { problems } = publicFlow(gone, 'w', 'g');
    assert.ok(problems.some((p) => p.message.endsWith('uses a request that no longer exists')), JSON.stringify(problems));
    assert.ok(!JSON.stringify(maskFlow(publicFlow(gone, 'w', 'g'), createRedactor())).includes('Cut0ff'));
    // a URL cut in a name that a message quotes: an input that is not there, a flow that cannot run
    const cut = `https://bob:Cut0ff${'x'.repeat(130)}@h/`;
    const inner = (name) => ({ id: 'i', name, version: 1, edges: [], nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'b', type: 'request', x: 0, y: 0, data: {} }] });
    const calling = { collections: [], flows: [{ id: 'g', name: 'G', version: 1, edges: [{ id: 'e', from: 's', out: 'next', to: 'a' }], nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'a', type: 'flow', x: 0, y: 0, data: { flowId: 'i', name: 'I', inputs: [{ name: cut, value: '1' }] } }] }, inner(cut)] };
    const quoted = publicFlow(calling, 'w', 'g').problems.map((p) => p.message).join(' ');
    assert.match(quoted, /gives a value to <url>/);
    assert.ok(!quoted.includes('Cut0ff'), quoted);
    // the names of requests and the problems that quote them
    const url = 'https://bob:Nam3dUrl@staging.example.com/login';
    const redactor = createRedactor();
    assert.ok(!JSON.stringify(maskList([{ id: 'f', name: 'F', requests: [{ name: url }] }], redactor)).includes('Nam3dUrl'));
    assert.ok(!JSON.stringify(maskFlow({ id: 'f', name: 'F', blocks: [{ id: 'a', name: url, label: url, settings: {} }], problems: [{ message: `uses a request that no longer exists ("${url}")` }] }, redactor)).includes('Nam3dUrl'));
    assert.match(ok(await s.call('get_flow', { workspace: FILE, flow: 'f2' })).flow.problems[0].message, /no longer exists|not there|deleted/);
    assert.match(ok(await s.call('get_flow', { workspace: FILE, flow: 'f3' })).flow.problems[0].message, /newer version/);
    assert.equal((await s.call('get_flow', { workspace: FILE, flow: 'nope' })).isError, true);
  } finally { await done(); }
});

test('flows: created, changed and deleted through the server', async () => {
  const { s, dir, revision, done } = await setup([...RIGHTS, '--allow', 'flows:read,write,delete']);
  try {
    const blocks = [{ id: 's', type: 'start', outputs: { next: 'a' } }, { id: 'a', type: 'request', collection: C, request: 'Get' }];
    const dry = ok(await s.call('upsert_flow', { workspace: FILE, revision, name: 'Checkout', blocks, dryRun: true }));
    assert.deepEqual([dry.dryRun, dry.sensitive, dry.problems], [true, true, []]);
    assert.deepEqual(read(dir).flows, []);
    let r = ok(await s.call('upsert_flow', { workspace: FILE, revision, name: 'Checkout', blocks }));
    assert.deepEqual([r.created, read(dir).flows[0].nodes[1].data.requestId], [true, 'r1']);
    const stale = await s.call('patch_flow', { workspace: FILE, revision, flow: r.flow, name: 'X' });
    assert.equal(stale.isError, true);
    r = ok(await s.call('patch_flow', { workspace: FILE, revision: r.revision, flow: 'Checkout', blocks: [{ id: 'd', type: 'delay' }, { id: 'a', outputs: { success: 'd' } }] }));
    assert.equal(ok(await s.call('get_flow', { workspace: FILE, flow: r.flow })).flow.blocks[1].outputs.success, 'd');
    const wrong = await s.call('patch_flow', { workspace: FILE, revision: r.revision, flow: 'Checkout', blocks: [{ id: 'd', settings: { ms: 1 }, outputs: { nowhere: 'a' } }] });
    assert.match(wrong.text, /has no output/);
    r = ok(await s.call('delete_flow', { workspace: FILE, revision: r.revision, flow: 'Checkout', basis: 'user_requested' }));
    assert.deepEqual(read(dir).flows, []);
  } finally { await done(); }
});

test('what needs approval is not written on files, and each tool needs its own right', async () => {
  const asking = await setup([...RIGHTS, '--allow', 'flows:write'], workspace(), true);
  try {
    const flow = await asking.s.call('upsert_flow', { workspace: FILE, revision: asking.revision, name: 'F', blocks: [{ id: 's', type: 'start' }] });
    assert.equal(flow.isError, true);
    assert.deepEqual(read(asking.dir).flows, []);
    const r = await asking.s.call('set_active_environment', { workspace: FILE, revision: asking.revision, environment: `${FILE}#1` });
    assert.equal(r.isError, true);
    assert.equal(read(asking.dir).activeEnvironmentId, 'dev');
  } finally { await asking.done(); }

  const reader = await setup(['--allow', 'workspaces:read', '--allow', 'requests:read']);
  try {
    const names = (await reader.s.request('tools/list', {})).result.tools.map((t) => t.name);
    for (const n of ['list_examples', 'list_schemas', 'list_flows', 'get_flow']) assert.ok(names.includes(n), n);
    for (const n of ['upsert_flow', 'patch_flow', 'delete_flow', 'set_active_environment', 'add_example', 'delete_example', 'upsert_schema', 'set_request_schemas']) assert.ok(!names.includes(n), n);
  } finally { await reader.done(); }

  // the right is checked on the workspace targeted, not only for listing the tool
  const scoped = makeTmp('apilix-content-p-');
  writeJson(scoped, FILE, workspace());
  writeJson(scoped, 'Other.workspace.json', workspace());
  const policy = path.join(makeTmp('apilix-pol-'), 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({ global: { workspaces: ['read'], requests: [], environments: [] }, workspaces: { Other: { requests: ['read', 'write', 'delete'], flows: ['read', 'write', 'delete'], environments: ['read', 'write'] } }, approval: { mode: 'off' } }));
  const s = startServer(['--workspace', scoped, '--policy', policy]);
  try {
    await s.initialize();
    for (const [tool, args] of [
      ['set_active_environment', { workspace: FILE, revision: 'x'.repeat(16) }],
      ['upsert_schema', { workspace: FILE, revision: 'x'.repeat(16), name: 'n', schema: {} }],
      ['list_schemas', { workspace: FILE }],
      ['list_flows', { workspace: FILE }],
      ['upsert_flow', { workspace: FILE, revision: 'x'.repeat(16), name: 'n' }],
      ['patch_flow', { workspace: FILE, revision: 'x'.repeat(16), flow: 'f' }],
      ['delete_flow', { workspace: FILE, revision: 'x'.repeat(16), flow: 'f', basis: 'user_requested' }],
      ['get_flow', { workspace: FILE, flow: 'f' }],
      ['list_examples', { collection: C, request: 'Get' }],
      ['add_example', { collection: C, request: 'Get', revision: 'x'.repeat(16), name: 'n', code: 200 }],
      ['delete_example', { collection: C, request: 'Get', revision: 'x'.repeat(16), example: 0, basis: 'user_requested' }],
      ['set_request_schemas', { collection: C, request: 'Get', revision: 'x'.repeat(16), links: [] }],
    ]) {
      const r = await s.call(tool, args);
      assert.equal(r.isError, true, tool);
      assert.match(r.text, /Not allowed|File not found/, `${tool}: ${r.text}`); // a workspace with no right at all looks absent
      assert.doesNotMatch(r.text, /changed since/, `${tool} passed the rights check`);
    }
  } finally { await s.close(); }
});

test('a run checks the response against the schema of the workspace library', async () => {
  const api = await startFakeApi();
  const doc = workspace(`${api.base}/echo`);
  doc.responseSchemas = [{ id: 's1', name: 'Wanted', version: 1, schema: { type: 'object', required: ['definitely_absent'] } }];
  doc.collections[0].item[0].request.apilix = { schemaLinks: [{ schemaId: 's1', match: '2xx' }] };
  const dir = makeTmp('apilix-content-run-');
  writeJson(dir, FILE, doc);
  const s = startServer(['--workspace', dir, '--allow', 'requests:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = ok(await s.call('run_request', { collection: C, request: 'Get' }));
    const check = r.result.tests.find((t) => /Schema/.test(t.name));
    assert.ok(check, JSON.stringify(r.result.tests));
    assert.match(JSON.stringify(check), /Wanted/);
    assert.doesNotMatch(JSON.stringify(check), /not found/);
    assert.equal(check.passed, true, 'warn by default');
    const strict = ok(await s.call('run_request', { collection: C, request: 'Get', schemaMode: 'strict' }));
    assert.equal(strict.summary.testsFailed, 1);
    const all = ok(await s.call('run_collection', { collection: C, schemaMode: 'strict' }));
    assert.equal(all.summary.testsFailed, 1);
    const off = ok(await s.call('run_request', { collection: C, request: 'Get', schemaMode: 'off' }));
    assert.equal(off.result.tests.length, 0);
  } finally { await s.close(); await api.close(); }
});
