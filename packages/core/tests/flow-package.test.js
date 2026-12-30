'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFlowPackage, isFlowPackage, readFlowPackage, requestsOf } = require('../src/flow-package');
const { checkFlow, workspaceSecrets } = require('../src/flow-model');

const n = (id, type, data = {}, extra = {}) => ({ id, type, x: 0, y: 0, data, ...extra });
const js = (code, listen = 'test') => ({ listen, script: { type: 'text/javascript', exec: code.split('\n') } });
const request = (id, name, more = {}, item = {}) => ({ id, name, request: { method: 'GET', url: { raw: `https://api.test/${id}`, host: ['api', 'test'] }, ...more }, ...item });

const workspace = () => ({
  environments: [{ _id: 'e1', name: 'Staging', values: [{ key: 'pin', value: 'S3cret&Value', secret: true, enabled: true }] }, { _id: 'e2', name: 'Other', values: [] }],
  databases: [{ _id: 'd1', name: 'Main', type: 'postgres', password: 'dbpass99', host: 'h' }, { _id: 'd2', name: 'Unused', type: 'redis' }],
  collections: [{
    _id: 'c', info: { name: 'Shop', schema: 'x' },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: 'literal-token-1' }] },
    variable: [{ key: 'base', value: 'https://api.test' }, { key: 'pwd', value: 'hidden-4-ever', type: 'secret' }, { key: 'api_key', value: 'AK-12345' }, { key: 'postal_code', value: '75001' }],
    event: [js("apx.executeRequest('Refresh')", 'prerequest')],
    apilix: { runPresets: [{ secret: 1 }] },
    item: [
      { id: 'dir', name: 'Orders', auth: { type: 'basic', basic: [{ key: 'username', value: 'ada' }, { key: 'password', value: 'p4ssw0rd!' }] }, item: [
        request('list', 'List', {
          url: { raw: 'https://bob:hunter22@api.test/orders?token=abc123def&page=2', query: [{ key: 'token', value: 'abc123def' }, { key: 'page', value: '2' }], host: ['bob:hunter22@api', 'test'] },
          header: [{ key: 'X-Api-Key', value: 'HEAD-99-KEY' }, { key: 'Accept', value: 'application/json' }, { key: 'Authorization', value: 'Bearer {{token}}' }],
          body: { mode: 'raw', raw: '{"password":"body-pass-1","qty":3,"note":"S3cret&Value"}' },
        }, { response: [{ name: 'saved', body: 'private data' }] }),
        request('unused', 'Unused'),
      ] },
      { id: 'empty', name: 'Nothing here', item: [request('other', 'Other')] },
      request('refresh', 'Refresh', { auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials', clientId: 'app', clientSecret: 'cs-1234567', tokenUrl: 'https://id.test/token', accessToken: 'live-access', refreshToken: 'live-refresh', expiresAt: 5 } } }),
      request('sql', 'Rows', { requestType: 'sql', url: '', sql: { connectionId: 'd1', query: 'select 1' } }),
    ],
  }, { _id: 'not-used', info: { name: 'Not used' }, item: [] }],
  flows: [],
});
const sub = { id: 'f2', name: 'Pay', version: 1, nodes: [n('s', 'start'), n('q', 'request', { collectionId: 'c', requestId: 'sql', name: 'Rows' })], edges: [] };
const flow = {
  id: 'f1', name: 'Checkout', version: 1, description: 'Signs in with S3cret&Value',
  nodes: [
    n('s', 'start', { inputs: [{ name: 'user', value: 'ada' }, { name: 'password', value: 'inp-pass-77' }], environmentId: 'e1' }),
    n('a', 'request', { collectionId: 'c', requestId: 'list', name: 'List' }, { note: 'uses inp-pass-77' }),
    n('b', 'flow', { flowId: 'f2', name: 'Pay', inputs: [] }),
    n('x', 'script', { collectionId: '', script: 'const h = "Bearer lit-bearer-12345";\napx.flow.set("a", 1);' }),
    n('w', 'switch', { mode: 'value', value: '{{api_token}}', cases: [{ id: 'c1', op: 'equals', value: 'tok-9988-x' }] }),
    n('v', 'condition', { match: 'all', rules: [{ on: 'response', from: '', assertion: { type: 'status', op: 'equals', value: '200' } }, { on: 'variable', name: 'state', op: 'equals', value: 'done' }] }),
  ],
  edges: [{ id: 'e', from: 's', out: 'next', to: 'a' }],
};
const build = (options = {}, ws = workspace()) => buildFlowPackage(flow, { ...ws, flows: [flow, sub] }, { secretValues: workspaceSecrets(ws), ...options });

test('the file holds the flow, those it runs, and the requests they send with what these inherit', () => {
  const { file, warnings, requests } = build();
  assert.deepEqual(warnings, []);
  assert.deepEqual(file.flows.map((f) => f.id), ['f1', 'f2']);
  assert.equal(file.collections.length, 1);
  // "Refresh" is run by the script of the collection
  assert.deepEqual(requestsOf(file.collections[0]).map((r) => r.id), ['list', 'refresh', 'sql']);
  assert.equal(requests, 3);
  const [dir] = file.collections[0].item;
  assert.equal(dir.name, 'Orders');
  assert.equal(dir.auth.basic[0].value, 'ada');
  assert.equal(file.collections[0].event[0].script.exec[0], "apx.executeRequest('Refresh')");
  assert.deepEqual(file.environments, [{ _id: 'e1', name: 'Staging', values: [] }]);
  assert.deepEqual(file.databases, [{ _id: 'd1', name: 'Main', type: 'postgres' }]);
  // it can be run as it is
  assert.deepEqual(checkFlow(file.flows[0], file).issues.filter((i) => i.level === 'error' && /request|environment|flow "/.test(i.message)), []);
});

test('no credential is in the file, and what is not one is left alone', () => {
  const { file, masked } = build();
  const text = JSON.stringify(file);
  for (const secret of ['S3cret', 'hidden-4-ever', 'AK-12345', 'literal-token-1', 'p4ssw0rd!', 'hunter22', 'abc123def', 'HEAD-99-KEY', 'body-pass-1', 'cs-1234567', 'live-access', 'live-refresh', 'expiresAt', 'inp-pass-77', 'lit-bearer-12345', 'tok-9988-x', 'dbpass99', 'private data', 'runPresets']) assert.ok(!text.includes(secret), secret);
  assert.ok(masked > 8);
  const c = file.collections[0];
  assert.deepEqual(c.variable.map((v) => v.value), ['https://api.test', '', '<redacted>', '75001']);
  const { request: r } = c.item[0].item[0];
  assert.equal(r.url.raw, 'https://<redacted>@api.test/orders?token=<redacted>&page=2');
  assert.deepEqual(r.header.map((h) => h.value), ['<redacted>', 'application/json', 'Bearer {{token}}']);
  assert.match(r.body.raw, /"qty": 3/);
  const [start, , , script, sw, cond] = file.flows[0].nodes;
  assert.equal(start.data.inputs[0].value, 'ada');
  assert.match(script.data.script, /apx\.flow\.set\("a", 1\);/);
  assert.equal(sw.data.value, '{{api_token}}');
  assert.deepEqual(cond, flow.nodes[5]);
});

test('with the credentials: the secret variables and the tokens of a session still stay out', () => {
  const text = JSON.stringify(build({ includeCredentials: true }).file);
  for (const kept of ['literal-token-1', 'p4ssw0rd!', 'hunter22', 'cs-1234567', 'inp-pass-77', 'AK-12345']) assert.ok(text.includes(kept), kept);
  for (const secret of ['S3cret', 'hidden-4-ever', 'live-access', 'live-refresh', 'dbpass99', 'private data']) assert.ok(!text.includes(secret), secret);
});

test('without the requests: what they are called, to find them again', () => {
  const { file, requests } = build({ includeRequests: false });
  assert.equal(requests, 0);
  assert.deepEqual(file.collections, []);
  assert.deepEqual(file.links, [{ _id: 'c', name: 'Shop', requests: [{ id: 'list', name: 'List', method: 'GET' }, { id: 'sql', name: 'Rows', method: 'GET' }] }]);
});

test('what cannot be in the file is said', () => {
  const odd = { ...flow, nodes: [...flow.nodes, n('g', 'request', { collectionId: 'c', requestId: 'gone' }), n('h', 'request', { collectionId: 'lost', requestId: 'x' }), n('i', 'flow', { flowId: 'zz', name: 'Old' }), n('j', 'script', { collectionId: 'c', script: 'await apx.executeRequest(name)' })] };
  const ws = workspace();
  const { warnings } = buildFlowPackage(odd, { ...ws, flows: [odd, sub] });
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /uses a flow that no longer exists/);
  assert.match(warnings[1], /1 request of "Shop" no longer exists/);
  assert.match(warnings[2], /chooses the request it runs/);
  assert.match(warnings[3], /1 collection used by the flow no longer exists/);
});

test('a file read again is the one that was written', () => {
  const { file, masked } = build();
  const read = readFlowPackage(JSON.parse(JSON.stringify(file)));
  assert.equal(read.flow.id, 'f1');
  assert.deepEqual(read.flows, JSON.parse(JSON.stringify(file.flows)));
  assert.equal(read.masked, masked);
  assert.deepEqual(read.collections[0].item[0].item[0].request.url, file.collections[0].item[0].item[0].request.url);
  assert.deepEqual(read.collections[0].auth, file.collections[0].auth);
  assert.deepEqual(read.databases, file.databases);
});

test('a file that is not one, or is broken', () => {
  assert.equal(isFlowPackage({}), false);
  assert.throws(() => readFlowPackage([]), /not a flow file/);
  assert.throws(() => readFlowPackage({ apilixFlowExport: 2, flows: [sub] }), /newer version/);
  assert.throws(() => readFlowPackage({ apilixFlowExport: 1, flows: 'x' }), /no flow/);
  const raw = JSON.parse('{"apilixFlowExport":1,"flows":[{"id":"f","name":"F","nodes":[null,{"id":"s","type":"start","data":{"__proto__":{"x":1}}}],"edges":[]}],"collections":[null,{"_id":"c","info":5,"auth":"x","event":[{"listen":"test"}],"item":["a",{"name":4,"request":{"url":7,"header":"no","body":{"raw":3,"urlencoded":{}}}},{"id":"b","name":"B"},{"name":"D","item":[{"request":null}]}]},{"_id":"c"}],"databases":"x","links":[{}]}');
  const read = readFlowPackage(raw);
  assert.equal(read.collections.length, 1);
  assert.deepEqual(read.collections[0].item, [{ name: 'Untitled', request: { method: 'GET', url: '', header: [], body: { raw: '', urlencoded: [] } } }, { name: 'D', item: [] }]);
  assert.equal(Object.keys(read.flow.nodes[1].data).length, 0);
  assert.equal({}.x, undefined);
  let deep = { name: 'x', item: [] };
  for (let i = 0; i < 60; i++) deep = { name: 'x', item: [deep] };
  assert.throws(() => readFlowPackage({ apilixFlowExport: 1, flows: [sub], collections: [{ _id: 'c', item: [deep] }] }), /40 levels/);
  assert.throws(() => readFlowPackage({ apilixFlowExport: 1, flows: [sub], collections: [{ _id: 'c', item: Array.from({ length: 2001 }, (_, i) => request(`r${i}`, 'R')) }] }), /2000 requests/);
});

test('long texts are read in a bounded time', () => {
  const long = 'password: a1 --x "k":'.repeat(20000);
  const ws = workspace();
  ws.collections[0].item[0].item[0].request.body.raw = long;
  ws.collections[0].item[0].item[0].description = long;
  ws.collections[0].event = [js(`executeRequest${' '.repeat(100000)}(`.repeat(3))];
  const at = Date.now();
  build({}, ws);
  assert.ok(Date.now() - at < 4000, `${Date.now() - at} ms`);
});
