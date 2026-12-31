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
  assert.equal(r.body.raw, '{"password":"<redacted>","qty":3,"note":"<redacted>"}');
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
  assert.deepEqual(file.links, [{ _id: 'c', name: 'Shop', requests: [{ id: 'list', name: 'List', method: 'GET' }, { id: 'refresh', name: 'Refresh', method: 'GET' }, { id: 'sql', name: 'Rows', method: 'GET' }] }]);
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

test('a file exported again does not change', () => {
  const { file } = build();
  const again = buildFlowPackage(file.flows[0], file);
  assert.deepEqual({ ...again.file, exportedAt: '' }, { ...file, exportedAt: '' });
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

/** The value a text has in the file, in a body, or in the data of a block. */
const bodyOf = (raw, options = {}) => {
  const ws = workspace();
  ws.collections[0].item[0].item[0].request.body = { mode: 'raw', raw };
  return build(options, ws).file.collections[0].item[0].item[0].request.body.raw;
};
const requestOf = (more, options = {}) => {
  const ws = workspace();
  Object.assign(ws.collections[0].item[0].item[0].request, more);
  return build(options, ws).file.collections[0].item[0].item[0].request;
};

test('a request that holds no credential is not changed', () => {
  for (const input of ['{"Key":{"id":{"S":"42"}}}', '{"KeyConditionExpression":"token = :t","ExpressionAttributeNames":{"#token":"token"}}']) assert.equal(requestOf({ database: { connectionId: 'd1', input } }).database.input, input);
  const sql = "select * from t JOIN u ON t.key=u.key WHERE token=$1 AND session_id=:sid AND code = 'ORDER_404'";
  assert.equal(requestOf({ sql: { query: sql } }).sql.query, sql);
  const query = '{ a(token:$token1) { id key } }';
  assert.deepEqual(requestOf({ body: { mode: 'graphql', graphql: { query, variables: '{"token":""}' } } }).body.graphql, { query, variables: '{"token":""}' });
  assert.equal(requestOf({ grpc: { message: '{"page_token":"","size":5}' } }).grpc.message, '{"page_token":"","size":5}');
  assert.equal(requestOf({ mongodb: { filter: '{"token":{"$exists":true},"n":1}', projection: '{"password":0}' } }).mongodb.projection, '{"password":0}');
  for (const url of ['http://localhost:3000/users/ada@example.com', '{{host}}:8080/users/ada@example.com', 'http://{{host}}:{{port}}/u/a@b.c', '{{base}}/x?code=ORDER_404&key=42&token={{token}}']) assert.equal(requestOf({ url: { raw: url } }).url.raw, url);
  assert.equal(bodyOf('<a><code>E_12</code><key>42</key></a>'), '<a><code>E_12</code><key>42</key></a>');
});

test('a credential is masked where it stands, and the text around it stays', () => {
  assert.equal(bodyOf('{"id":12345678901234567890, "token":"abc"}'), '{"id":12345678901234567890, "token":"<redacted>"}');
  assert.equal(bodyOf('user=ada&password=hunter'), 'user=ada&password=<redacted>');
  assert.equal(bodyOf('<a><password>hunter</password></a>'), '<a><password><redacted></password></a>');
  assert.equal(bodyOf('{"db":"https://bob:pw@h.test/x"}'), '{"db":"https://<redacted>@h.test/x"}');
  assert.equal(requestOf({ sql: { query: "update u set password = 'hunter'" } }).sql.query, "update u set password = '<redacted>'");
  assert.equal(requestOf({ url: { raw: 'https://a.test/x?api_key=zz9&key=AIzaSyD1234567890abcdefgh#t=1' } }).url.raw, 'https://a.test/x?api_key=<redacted>&key=<redacted>#t=1');
  const auth = (basic, options) => requestOf({ auth: { type: 'basic', basic } }, options).auth.basic;
  assert.deepEqual(auth([{ key: 'username', value: 'sk_live_abcdef1234567890' }, { key: 'password', value: '' }])[0].value, '<redacted>');
  assert.equal(auth([{ key: 'username', value: 'ada.lovelace@example.com' }])[0].value, 'ada.lovelace@example.com');
  // the tokens of a session, as Postman writes them
  assert.deepEqual(requestOf({ auth: { type: 'oauth2', oauth2: [{ key: 'accessToken', value: 'live-123' }, { key: 'clientSecret', value: 'cs-1' }] } }, { includeCredentials: true }).auth.oauth2, [{ key: 'clientSecret', value: 'cs-1' }]);
});

test('a credential that looks like something else', () => {
  const basic = (value) => requestOf({ auth: { type: 'basic', basic: [{ key: 'password', value }] } }).auth.basic[0].value;
  for (const value of ['@dmin2024', '$ecret2024', ':abc', 'a${b}1']) assert.equal(basic(value), '<redacted>', value);
  assert.equal(requestOf({ header: [{ key: 'X-Auth-Token', value: '12345' }] }).header[0].value, '<redacted>');
  assert.equal(requestOf({ url: { raw: 'https://a.test/?password=@dmin2024' } }).url.raw, 'https://a.test/?password=<redacted>');
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIabc123\n-----END PRIVATE KEY-----';
  assert.equal(bodyOf(`a ${pem} b`), 'a <redacted> b');
  assert.equal(bodyOf('{"k":"-----BEGIN RSA PRIVATE KEY-----abc","n":1}'), '{"k":"<redacted>","n":1}');
});

test('a body that is neither JSON, XML nor a form on one line', () => {
  assert.equal(bodyOf('user=ada&password=my secret1'), 'user=ada&password=<redacted>');
  assert.equal(bodyOf('password=hunter22\nuser=ada'), 'password=<redacted>\nuser=ada');
  assert.equal(bodyOf('db:\n  password: hunter22\n  port: 5432'), 'db:\n  password: <redacted>\n  port: 5432');
  const part = (value) => `--x\r\nContent-Disposition: form-data; name="password"\r\n\r\n${value}\r\n--x--`;
  assert.equal(bodyOf(part('hunter22')), part('<redacted>'));
});

test('a credential found in a body or an address is masked where it is repeated', () => {
  for (const more of [{ body: { mode: 'raw', raw: '{"password":"hunter-22x"}' } }, { body: { mode: 'raw', raw: '<password>hunter-22x</password>' } }, { url: { raw: 'https://bob:hunter-22x@a.test/' } }]) {
    const ws = workspace();
    Object.assign(ws.collections[0].item[0].item[0].request, more);
    ws.collections[0].item[0].item[0].event = [js("apx.expect(p).to.equal('hunter-22x')")];
    assert.ok(!JSON.stringify(build({}, ws).file).includes('hunter-22x'), JSON.stringify(more));
  }
});

test('names, hosts and numbers that only look like a credential stay', () => {
  const body = '{"token_type":"bearer","session_timeout":3600,"max_tokens":1024,"tokens":500}';
  assert.equal(bodyOf(body), body);
  assert.equal(requestOf({ sql: { query: 'select pk_orders_2024 from t' } }).sql.query, 'select pk_orders_2024 from t');
  const r = requestOf({ url: { raw: 'https://staging-2.api.test/{{sk_live_base_url1}}/v1' }, header: [{ key: 'X-Session-Env', value: 'staging-2' }] });
  assert.equal(r.url.raw, 'https://staging-2.api.test/{{sk_live_base_url1}}/v1');
});

test('a script is read as a whole, whatever its lines', () => {
  const run = (lines) => { const ws = workspace(); ws.collections[0].event = [{ listen: 'test', script: { exec: lines } }]; return build({}, ws).file.collections[0].event[0].script.exec; };
  assert.deepEqual(run(['const k = `-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBg', '-----END PRIVATE KEY-----`;', 'done()']), ['const k = `<redacted>`;', 'done()']);
  assert.deepEqual(run(["pm.environment.set('token','abc123def')", 'const b = "{\\"password\\":\\"hunter22\\"}";', "get('token', 'x')"]), ["pm.environment.set('token','<redacted>')", 'const b = "{\\"password\\":\\"<redacted>\\"}";', "get('token', 'x')"]);
});

test('addresses are not credentials, but what is in them can be', () => {
  const ws = workspace();
  ws.collections[0].variable = [{ key: 'auth_url', value: 'https://id.test' }, { key: 'tokenUrl', value: 'https://id.test/oauth/token?api_key=zz9' }];
  assert.deepEqual(build({}, ws).file.collections[0].variable.map((v) => v.value), ['https://id.test', 'https://id.test/oauth/token?api_key=<redacted>']);
  assert.equal(requestOf({ url: { protocol: 'https', host: ['bob:hunter22@api', 'test'], path: ['x', '{{id}}'], query: [{ key: 'q', value: 'a b' }, { key: 'off', value: '1', disabled: true }] } }).url.raw, 'https://<redacted>@api.test/x/{{id}}?q=a%20b');
  assert.equal(requestOf({ mongodb: { connection: { mode: 'direct', uri: 'mongodb://bob:pw@h1:27017/db?authSource=admin' } } }).mongodb.connection.uri, 'mongodb://<redacted>@h1:27017/db?authSource=admin');
  const secret = workspace();
  secret.collections[0].item[0].item[0].request.body.raw = '{"cb":"https://h.test/S3cret&Value/x?token=abc123def"}';
  assert.equal(build({}, secret).file.collections[0].item[0].item[0].request.body.raw, '{"cb":"https://h.test/<redacted>/x?token=<redacted>"}');
});

test('objects, texts in a JSON and commands of a database', () => {
  const body = '{"session":{"title":"Keynote","seats":300},"authorization":{"amount":1999,"currency":"EUR"}}';
  assert.equal(bodyOf(body), body);
  assert.equal(bodyOf('{"token":{"S":"abc"},"tokens":["d1f"],"auth":{"user":"ada","pass":"x1y"}}'), '{"token":{"S":"<redacted>"},"tokens":["<redacted>"],"auth":{"user":"ada","pass":"<redacted>"}}');
  assert.equal(bodyOf('{"payload":"{\\"password\\":\\"hunter22\\",\\"n\\":1}"}'), '{"payload":"{\\"password\\":\\"<redacted>\\",\\"n\\":1}"}');
  assert.equal(requestOf({ sql: { query: "CREATE USER bob WITH PASSWORD 'hunter22'" } }).sql.query, "CREATE USER bob WITH PASSWORD '<redacted>'");
  assert.deepEqual(requestOf({ database: { command: 'AUTH', args: '["hunter22x"]' } }).database, { command: 'AUTH', args: '["<redacted>"]' });
  assert.deepEqual(requestOf({ database: { command: 'GET', args: '["cart"]' } }).database, { command: 'GET', args: '["cart"]' });
});

test('a secret that is a word is masked where it is a value, and said when it may be left', () => {
  const run = (script) => buildFlowPackage({ ...flow, nodes: [n('s', 'start'), n('x', 'script', { script })] }, {}, { secretValues: ['winter'] });
  assert.equal(run('login("winter")').file.flows[0].nodes[1].data.script, 'login("<redacted>")');
  assert.deepEqual(run('login("winter")').warnings, []);
  assert.equal(run('apx.variables.get("winter")').file.flows[0].nodes[1].data.script, 'apx.variables.get("winter")');
  assert.match(run('// the pass is winter now').warnings[0], /can still be read/);
});

test('the usual ways to write a credential in a script, and what only looks like one', () => {
  const run = (script) => buildFlowPackage({ ...flow, nodes: [n('s', 'start'), n('x', 'script', { script })] }, {}).file.flows[0].nodes[1].data.script;
  assert.equal(run("pm.request.headers.upsert({ key: 'Authorization', value: 'abc-123-xyz' })"), "pm.request.headers.upsert({ key: 'Authorization', value: '<redacted>' })");
  assert.equal(run("headers['X-Api-Key'] = 'abc-123-zz'"), "headers['X-Api-Key'] = '<redacted>'");
  assert.equal(run('const token = `abc-123-zz`'), 'const token = `<redacted>`');
  assert.equal(run("const pw = 'it\\'s-abc-1';"), "const pw = '<redacted>';");
  assert.equal(run('const password = "it\'s-abc-1";'), 'const password = "<redacted>";');
  for (const same of ['html.match(/csrf_token="([^"]+)"/)', "if (token === 'abc-123') go()", 'const token = `${a}-1`', "row({ key: 'color', value: 'red-1' })"]) assert.equal(run(same), same);
});

test('credentials in a group, in a connection string, or of a folder', () => {
  assert.equal(bodyOf('{"api_keys":{"stripe":"ak-99-live"},"passwords":{"alice":"hunter"},"secret":{"data":"hunter22"},"token":{"type":"bearer","n2":5}}'), '{"api_keys":{"stripe":"<redacted>"},"passwords":{"alice":"<redacted>"},"secret":{"data":"<redacted>"},"token":{"type":"bearer","n2":5}}');
  const ws = workspace();
  ws.collections[0].variable = [{ key: 'conn', value: 'Server=h;User Id=sa;Password=hunter22;' }, { key: 'pg', value: 'host=h user=sa password=hunter22' }];
  ws.collections[0].item[0].variable = [{ key: 'pw', type: 'secret', value: 'fold-secret-1' }];
  ws.collections[0].item[0].item[0].request.url = 'https://h/fold-secret-1';
  const [c] = build({}, ws).file.collections;
  assert.deepEqual(c.variable.map((v) => v.value), ['Server=h;User Id=sa;Password=<redacted>;', 'host=h user=sa password=<redacted>']);
  assert.equal(c.item[0].item[0].request.url, 'https://h/<redacted>');
  const sql = 'update u set password=$1 where password=:old';
  assert.equal(requestOf({ sql: { query: sql } }).sql.query, sql);
});

test('what a response is compared with is not a credential', () => {
  const nodes = [n('s', 'start'), n('c', 'condition', { rules: [{ on: 'response', assertion: { type: 'json', path: 'error.code', op: 'equals', value: 'ORDER_404' } }, { on: 'variable', name: 'token_type', op: 'equals', value: 'bearer' }] }), n('w', 'switch', { mode: 'response', pick: 'json', path: 'error.code', cases: [{ id: 'c1', op: 'equals', value: 'E1001' }, { id: 'c2', op: 'equals', value: '1001' }] }), n('x', 'script', { script: "if (r.code === 'ORDER_404') apx.flow.set('kind', 'token');" })];
  assert.deepEqual(buildFlowPackage({ ...flow, nodes }, {}).file.flows[0].nodes, nodes);
});

test('a secret that is a plain word does not take the names with it', () => {
  const nodes = [n('s', 'start', { inputs: [{ name: 'password', value: 'admin' }] }), n('l', 'loop', { mode: 'variable', variable: 'admin' }), n('v', 'variable', { name: 'u', mode: 'value', value: '{{adminUrl}}/admin/{{password}}' }), n('x', 'script', { script: 'apx.environment.get("password"); login({"password": "admin", role: "admin"});' }), n('w', 'variable', { name: 'who', mode: 'value', value: 'admin' })];
  const out = buildFlowPackage({ ...flow, nodes }, {}, { secretValues: ['admin', 'password'] }).file.flows[0].nodes.map((x) => x.data);
  assert.deepEqual(out[0].inputs, [{ name: 'password', value: '<redacted>' }]);
  assert.equal(out[1].variable, 'admin');
  assert.equal(out[2].value, '{{adminUrl}}/admin/{{password}}');
  assert.equal(out[3].script, 'apx.environment.get("password"); login({"password": "<redacted>", role: "<redacted>"});');
  assert.equal(out[4].value, '<redacted>');
});

test('the samples of a response schema', () => {
  const schema = { type: 'object', required: ['api_key'], properties: { api_key: { type: 'string', default: 'AK-98765', examples: ['sk_live_zzzzzzzz1'] }, token_type: { enum: ['bearer', 'mac'] }, size: { default: 20 } } };
  const run = (options) => buildFlowPackage(flow, {}, { schemasOf: () => [{ id: 'x', name: 'Order', schema }], ...options }).file.responseSchemas[0].schema;
  assert.deepEqual(run({}), { ...schema, properties: { ...schema.properties, api_key: { type: 'string', default: '<redacted>', examples: ['<redacted>'] } } });
  assert.deepEqual(run({ includeCredentials: true }), schema);
});

test('a request launched by a script under a name that is put together is said to be missing', () => {
  const run = (script) => { const ws = workspace(); const one = { ...flow, nodes: [n('s', 'start'), n('x', 'script', { collectionId: 'c', script })] }; ws.collections[0].event = []; ws.collections[0].item.push(request('me', "It's me")); const r = buildFlowPackage(one, ws); return [r.warnings.length, requestsOf(r.file.collections[0]).map((x) => x.id)]; };
  assert.deepEqual(run('apx.executeRequest(`Re ${env}`)'), [1, []]);
  assert.deepEqual(run("apx.executeRequest('Re' + env)"), [1, []]);
  assert.deepEqual(run("apx.executeRequest('Gone')"), [1, []]);
  assert.deepEqual(run("await apx.executeRequest('It\\'s me')"), [0, ['me']]);
  assert.deepEqual(run("for (const r of ['Refresh', 'List']) await apx.executeRequest(r)"), [1, ['list', 'refresh']]);
});

test('long texts are read in a bounded time', () => {
  const long = 'password: a1 --x "k":'.repeat(20000);
  const ws = workspace();
  ws.collections[0].item[0].item[0].request.body.raw = long + 'name="a"\n'.repeat(30000) + 'password=a\n'.repeat(30000);
  ws.collections[0].item[0].item[0].description = long;
  ws.collections[0].item[0].event = [js("token='\\\\".repeat(30000) + '.set("a", "'.repeat(20000))];
  ws.collections[0].event = [js(`executeRequest${' '.repeat(100000)}(`.repeat(3))];
  ws.collections[0].variable = ['a'.repeat(200000), '{'.repeat(200000), 'eyJ'.repeat(70000), 'https://a:'.repeat(30000), '"\\'.repeat(60000), 'executeRequest("\\'.repeat(20000), '-----BEGIN PRIVATE KEY-----'.repeat(20000), 'name="a"\n'.repeat(30000), 'password=a\n'.repeat(30000), 'password= '.repeat(30000), "a='\\\\".repeat(30000)].map((value, i) => ({ key: `k${i}`, value }));
  const at = Date.now();
  build({}, ws);
  assert.ok(Date.now() - at < 4000, `${Date.now() - at} ms`);
});

test('the texts of an AI block leave without the credentials written in them', () => {
  const f = { id: 'ai', name: 'AI', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'k', system: 'Log in with password: hunter22x', prompt: 'curl -u bob:pass12345 then sort: urgent or not', saved: 'token: tok-1234567 {"password":{"value":"hunterXY"},"tokens":["abcdefgh"]}' })], edges: [{ id: '1', from: 's', out: 'next', to: 'i' }] };
  const text = JSON.stringify(buildFlowPackage(f, { flows: [f], collections: [] }).file);
  assert.ok(!/hunter22x|pass12345|tok-1234567|hunterXY|abcdefgh/.test(text), text);
  assert.ok(text.includes('then sort: urgent or not'));
  const named = { ...f, nodes: [f.nodes[0], n('i', 'ai', { name: 'apiKey', mode: 'saved', saved: 'letmein-please-99' })] };
  assert.ok(!JSON.stringify(buildFlowPackage(named, { flows: [named], collections: [] }).file).includes('letmein'));
});

test('a saved JSON answer can still be used once it is masked', () => {
  const fields = [{ name: 'tokenCount', type: 'number' }, { name: 'authorized', type: 'boolean' }, { name: 'tokens', type: 'list' }, { name: 'password' }, { name: ' kind ' }, { name: '' }];
  const f = { id: 'ai', name: 'AI', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'k', mode: 'saved', output: 'json', fields, saved: '{"tokenCount":123456,"authorized":true,"tokens":["abcdefgh1"],"password":"hunter22x","kind":"bug"}' })], edges: [{ id: '1', from: 's', out: 'next', to: 'i' }] };
  assert.deepEqual(checkFlow(f).issues, []);
  const { file } = buildFlowPackage(f, { flows: [f], collections: [] });
  const text = JSON.stringify(file);
  assert.ok(!/hunter22x|abcdefgh1/.test(text), text);
  const [out] = readFlowPackage(file).flows;
  assert.deepEqual(checkFlow(out).issues, []);
  const saved = JSON.parse(out.nodes[1].data.saved);
  assert.equal(typeof saved.tokenCount, 'number');
  assert.deepEqual([saved.authorized, saved.kind], [true, 'bug']);
  const pair = { ...f, nodes: [f.nodes[0], n('i', 'ai', { name: 'k', mode: 'saved', output: 'json', fields: [{ name: 'name' }, { name: 'value' }], saved: '{"name":"password","value":"hunterXY9"}' })] };
  assert.ok(!JSON.stringify(buildFlowPackage(pair, { flows: [pair], collections: [] }).file).includes('hunterXY9'));
  const left = { ...f, nodes: [f.nodes[0], n('i', 'ai', { name: 'summary', mode: 'saved', attach: true, from: 's', pick: 'json', path: 'token', saved: 'All is good 12' })] };
  assert.ok(JSON.stringify(buildFlowPackage(left, { flows: [left], collections: [] }).file).includes('All is good 12'));
  // a number that is the value of a secret elsewhere
  const g = { ...f, nodes: [f.nodes[0], n('i', 'ai', { name: 'k', mode: 'saved', output: 'json', fields: [{ name: 'count', type: 'number' }, { name: 'kind' }], saved: '{"count":123456,"kind":"bug"}' })] };
  const [other] = readFlowPackage(buildFlowPackage(g, { flows: [g], collections: [] }, { secretValues: ['123456'] }).file).flows;
  assert.deepEqual(checkFlow(other).issues, []);
  assert.deepEqual(JSON.parse(other.nodes[1].data.saved), { count: 0, kind: 'bug' });
});
