'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareFlowRun, executePreparedFlowRun } = require('../src/flow-runner');
const { stopFlow } = require('../src/flow-model');

const calls = [];
let flaky = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    calls.push(`${req.method} ${req.url}${body ? ` ${body}` : ''}${req.headers.authorization ? ` [${req.headers.authorization}]` : ''}`);
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', 'x-next': 'page2' }); res.end(typeof data === 'string' ? data : JSON.stringify(data)); };
    if (url.pathname === '/login') return json(200, '{"token":"t0k","id":12345678901234567890,"items":[{"id":7,"name":"a"},{"id":8,"name":"b"},{"id":9,"name":"c"}]}');
    if (url.pathname === '/xml') { res.writeHead(200, { 'content-type': 'application/xml' }); return void res.end('<items><item>only</item></items>'); }
    if (url.pathname === '/missing') return json(404, { error: 'none' });
    if (url.pathname === '/flaky') return json(++flaky < 3 ? 503 : 200, { n: flaky });
    if (url.pathname === '/cookie') { res.writeHead(200, { 'set-cookie': 'sid=abc; Path=/' }); return void res.end('{}'); }
    if (url.pathname === '/me') return json(200, { cookie: req.headers.cookie || '' });
    if (url.pathname === '/slow') return void setTimeout(() => json(200, {}), 150);
    return json(200, { path: req.url });
  });
});
let base;
test.before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.closeAllConnections(); server.close(); });
test.beforeEach(() => { calls.length = 0; flaky = 0; });

const req = (id, path, more = {}, event) => ({ id, name: id, request: { method: 'GET', url: { raw: `${base}${path}` }, header: [], ...more }, ...(event ? { event } : {}) });
const script = (listen, exec) => ({ listen, script: { exec: [exec] } });
const collections = () => [
  { _id: 'c1', info: { name: 'One' }, variable: [{ key: 'where', value: 'c1' }], auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] }, item: [
    { id: 'dir', name: 'Folder', item: [req('login', '/login', { auth: { type: 'noauth' } }), req('order', '/order/{{item.id}}?i={{index}}&w={{where}}')] },
    req('missing', '/missing', { auth: { type: 'noauth' } }), req('flaky', '/flaky', { auth: { type: 'noauth' } }), req('slow', '/slow', { auth: { type: 'noauth' } }),
    req('expected404', '/missing', { auth: { type: 'noauth' } }, [script('test', 'apx.test("is 404", () => apx.expect(apx.response.code).to.equal(404));')]),
    req('sets', '/sets', { auth: { type: 'noauth' } }, [script('test', 'apx.environment.set("fromEnv","E"); apx.collectionVariables.set("fromColl","C1"); apx.execution.setNextRequest("missing");')]),
    req('spy', '/spy?k={{copy}}', { auth: { type: 'noauth' } }, [script('test', 'apx.test("copy is " + [apx.iterationData.get("copy"), apx.environment.get("copy"), apx.variables.get("copy"), apx.variables.get("plain")].join("|"), () => {});')]),
    req('cookie', '/cookie', { auth: { type: 'noauth' } }), req('me', '/me', { auth: { type: 'noauth' } }),
    req('reads', '/reads?e={{fromEnv}}&c={{fromColl}}', { auth: { type: 'noauth' } }),
  ] },
  { _id: 'c2', info: { name: 'Two' }, variable: [], item: [req('other', '/other?e={{fromEnv}}&c={{fromColl}}')] },
];
const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const r = (id, requestId, more = {}, collectionId = 'c1') => n(id, 'request', { collectionId, requestId, name: requestId, ...more });
/** "a>b" is the first output of a, "a.failure>b" a named one. */
const FIRST = { flow: 'success', script: 'success', parallel: 'done', start: 'next', request: 'success', condition: 'true', loop: 'each', variable: 'next', delay: 'next' };
const flow = (nodes, text) => ({ id: 'f', name: 'F', version: 1, nodes: [n('s', 'start'), ...nodes], edges: text.split(' ').filter(Boolean).map((l) => {
  const [left, to] = l.split('>'); const [from, out] = left.split('.');
  return { id: l, from, out: out || FIRST[[n('s', 'start'), ...nodes].find((x) => x.id === from).type], to };
}) });
const run = (f, payload = {}, options) => executePreparedFlowRun(prepareFlowRun({ flow: f, collections: collections(), ...payload }), options);
const trail = (out) => out.steps.map((s) => `${s.nodeId}${s.out ? `:${s.out}` : ''}`).join(' ');

test('a value of a response goes into the next requests; inherited authentication and loops over a list', async () => {
  const f = flow([r('a', 'login'), n('v', 'variable', { name: 'token', mode: 'response', from: 'a', path: 'token' }), n('l', 'loop', { mode: 'list', from: 'a', path: 'items', max: 2 }), r('o', 'order'), n('e', 'end', { status: 'success', message: 'done with {{token}}' })],
    's>a a>v v>l l>o l.done>e');
  const out = await run(f);
  assert.equal(out.status, 'passed');
  assert.equal(out.message, 'done with t0k');
  assert.deepEqual(calls, ['GET /login', 'GET /order/7?i=0&w=c1 [Bearer t0k]', 'GET /order/8?i=1&w=c1 [Bearer t0k]']);
  assert.equal(trail(out), 's:next a:success v:next l:each o:success l:each o:success l:done e');
  assert.match(out.steps[3].notes[0], /3 turns asked, limited to 2/);
  assert.deepEqual(out.steps[4].path, [{ nodeId: 'l', turn: 1, of: 2 }]);
});

test('a long id keeps all its digits', async () => {
  const out = await run(flow([r('a', 'login'), n('v', 'variable', { name: 'id', mode: 'response', path: '$.id' }), r('o', 'reads')], 's>a a>v v>o'));
  assert.equal(out.steps[2].value.text, '12345678901234567890');
});

test('a condition on the response, on a variable, all or any', async () => {
  const rules = [{ on: 'response', from: 'a', assertion: { type: 'status', op: 'equals', value: '200' } }, { on: 'variable', name: 'who', op: 'equals', value: 'ada' }];
  const f = (match) => flow([r('a', 'login'), n('c', 'condition', { match, rules }), n('y', 'end', { status: 'success' }), n('z', 'end', { status: 'failure', message: 'no' })], 's>a a>c c>y c.false>z');
  assert.equal((await run(f('all'))).status, 'failed');
  assert.equal((await run(f('any'))).status, 'passed');
  const withInput = f('all');
  withInput.nodes[0].data = { inputs: [{ name: 'who', value: 'bob' }] };
  assert.equal((await run(withInput)).status, 'failed');
  assert.equal((await run(withInput, { inputs: { who: 'ada' } })).status, 'passed');
  const numbers = flow([n('v', 'variable', { name: 'x', value: '10' }), n('c', 'condition', { rules: [{ on: 'variable', name: 'x', op: 'gt', value: '9' }, { on: 'variable', name: 'x', op: 'contains', value: '1' }, { on: 'variable', name: 'gone', op: 'not-exists' }] })], 's>v v>c');
  assert.deepEqual((await run(numbers)).steps[2].rules.map((x) => x.passed), [true, true, true]);
});

test('failures: a 404 takes the failure output, unless the request expects it; not linked, it fails the flow', async () => {
  const linked = await run(flow([r('a', 'missing'), n('e', 'end', { status: 'success' })], 's>a a.failure>e'));
  assert.equal(linked.status, 'passed');
  const loose = await run(flow([r('a', 'missing')], 's>a'));
  assert.deepEqual([loose.status, loose.message], ['failed', '"missing" failed: status 404']);
  assert.equal((await run(flow([r('a', 'expected404')], 's>a'))).status, 'passed');
});

test('retries until it succeeds', async () => {
  const out = await run(flow([r('a', 'flaky', { retries: 3, retryDelay: 1 })], 's>a'));
  assert.equal(out.status, 'passed');
  assert.equal(out.steps[1].result.retryAttempts, 2);
  assert.equal(calls.length, 3);
});

test('what scripts write goes on: environment everywhere, collection variables in their collection', async () => {
  const out = await run(flow([r('a', 'sets'), r('b', 'reads'), r('c', 'other', {}, 'c2')], 's>a a>b b>c'));
  assert.deepEqual(calls.slice(1), ['GET /reads?e=E&c=C1', 'GET /other?e=E&c={{fromColl}}']);
  assert.match(out.steps[1].notes[0], /no effect in a flow/); // setNextRequest("missing") was not followed
});

test('nested loops: the end of a path goes back to the innermost loop, which starts afresh next time', async () => {
  const out = await run(flow([n('l', 'loop', { mode: 'count', count: '2', itemVar: 'i', indexVar: 'ii' }), n('m', 'loop', { mode: 'variable', variable: 'list', itemVar: 'j', indexVar: 'jj' }), r('o', 'reads'), n('v', 'variable', { name: 'list', value: '["x","y"]' })], 's>v v>l l>m m>o'));
  assert.equal(out.steps.filter((s) => s.nodeId === 'o').length, 4);
  assert.deepEqual(out.steps.filter((s) => s.nodeId === 'o').map((s) => s.path.map((x) => x.turn).join('.')), ['1.1', '1.2', '2.1', '2.2']);
  assert.equal(out.status, 'passed');
});

test('blocks that cannot work fail the flow and say why', async () => {
  const cases = [
    [[n('v', 'variable', { name: 'x', mode: 'response', path: 'a' })], 's>v', /no response to read/],
    [[r('a', 'login'), n('v', 'variable', { name: 'x', mode: 'response', path: 'nope' })], 's>a a>v', /"nope" is not in the response/],
    [[r('a', 'login'), n('l', 'loop', { mode: 'list', path: 'token' })], 's>a a>l', /"token" is not a list/],
    [[n('l', 'loop', { mode: 'count', count: 'many' })], 's>l', /"many" is not a number/],
    [[n('l', 'loop', { mode: 'variable', variable: 'zz' })], 's>l', /"zz" is not set/],
  ];
  for (const [nodes, links, expected] of cases) {
    const out = await run(flow(nodes, links));
    assert.equal(out.status, 'failed');
    assert.match(out.message, expected);
  }
});

test('a flow that goes round in circles is stopped', async () => {
  const out = await run(flow([n('d', 'delay', { ms: 0 }), n('c', 'condition', { rules: [{ on: 'variable', name: 'no', op: 'not-exists' }] })], 's>d d>c c>d'), {}, { maxSteps: 50 });
  assert.equal(out.status, 'failed');
  assert.match(out.message, /after 50 steps/);
  assert.equal(out.steps.length, 50);
});

test('stop: nothing more is sent, also while waiting; events come in order', async () => {
  const runState = { paused: false, stopped: false };
  const events = [];
  const f = flow([r('a', 'slow'), r('b', 'login')], 's>a a>b');
  const out = await run(f, {}, { runState, onEvent: (e, d) => { events.push(`${e}${d.nodeId ? ` ${d.nodeId}` : ''}`); if (e === 'step-start' && d.nodeId === 'a') setTimeout(() => { runState.stopped = true; }, 20); } });
  assert.equal(out.status, 'stopped');
  assert.deepEqual(calls, ['GET /slow']);
  assert.deepEqual(events, ['run-id', 'step-start s', 'step-end s', 'step-start a', 'step-end a', 'flow-end']);
  const waiting = { paused: false, stopped: false };
  setTimeout(() => { waiting.stopped = true; }, 30);
  const from = Date.now();
  assert.equal((await run(flow([n('d', 'delay', { ms: 5000 })], 's>d'), {}, { runState: waiting })).status, 'stopped');
  assert.ok(Date.now() - from < 2000);
});

test('a flow with an error is refused before anything is sent', () => {
  assert.throws(() => prepareFlowRun({ flow: flow([r('a', 'gone')], 's>a'), collections: collections() }), (e) => e.name === 'InputError' && /no longer exists/.test(e.message) && e.issues[0].nodeId === 'a');
  assert.throws(() => prepareFlowRun({}), /Missing flow/);
});

test('names and values from responses cannot reach the prototype', async () => {
  const f = flow([n('v', 'variable', { name: 'list', value: '[{"__proto__":{"x":1},"constructor":"c"}]' }), n('l', 'loop', { mode: 'variable', variable: 'list' }), r('o', 'reads')], 's>v v>l l>o');
  assert.equal((await run(f)).status, 'passed');
  assert.equal({}.x, undefined);
});

test('the domains a collection may call are its own', async () => {
  const f = flow([r('a', 'login'), r('b', 'other', {}, 'c2')], 's>a a>b');
  const out = await run(f, { allowedDomains: { c1: null, c2: ['example.com'] } });
  assert.equal(out.status, 'failed');
  assert.deepEqual(calls, ['GET /login']);
  assert.match(out.message, /"other" failed/);
  assert.equal((await run(f, { allowedDomains: ['127.0.0.1'] })).status, 'passed');
  assert.equal((await run(f, { allowedDomains: { c2: null } })).status, 'failed'); // a collection left out may call none
});

test('a variable copied from a secret is sent, but neither shown nor readable by scripts', async () => {
  const f = flow([n('v', 'variable', { name: 'copy', value: 'x-{{apiKey}}' }), n('p', 'variable', { name: 'plain', value: 'ok' }), r('a', 'spy'), r('b', 'reads'), n('e', 'end', { status: 'success', message: 'with {{copy}}' })], 's>v v>p p>a a>b b>e');
  const out = await run(f, { environment: { apiKey: 's3cret-key' }, secretKeys: { c1: ['apiKey'] } });
  assert.equal(out.status, 'passed');
  assert.equal(calls[0], 'GET /spy?k=x-s3cret-key');
  assert.equal(out.steps[1].value.text, '••••••');
  assert.equal(out.steps[2].value.text, 'ok');
  assert.match(out.steps[3].result.testResults[0].name, /^copy is [^|]*\|[^|]*\|[^|]*\|ok$/);
  assert.ok(!out.steps[3].result.testResults[0].name.includes('s3cret'));
  assert.equal(out.message, 'with {{copy}}');
});

test('a linked schema alone does not make an HTTP error a success', async () => {
  const cols = collections();
  cols[0].item.find((i) => i.id === 'missing').request.apilix = { schemaLinks: [{ match: 'default', schemaId: 'sc' }] };
  const out = await run(flow([r('a', 'missing')], 's>a'), { collections: cols, schemas: [{ id: 'sc', name: 'S', schema: { type: 'array' } }], schemaMode: 'warn' });
  assert.equal(out.steps[1].result.testResults.length, 1); // the schema was checked
  assert.equal(out.status, 'failed');
});

test('a long id keeps its digits when the request has assertions', async () => {
  const cols = collections();
  cols[0].item[0].item[0].apilix = { assertions: [{ type: 'status', op: 'equals', value: '200' }] };
  const out = await run(flow([r('a', 'login'), n('v', 'variable', { name: 'id', mode: 'response', path: 'id' })], 's>a a>v'), { collections: cols });
  assert.equal(out.steps[1].result.testResults.length, 1);
  assert.equal(out.steps[2].value.text, '12345678901234567890');
});

test('a loop can do its 500 turns; loops that hold only loops are stopped', async () => {
  const count = (id) => n(id, 'loop', { mode: 'count', count: '500', max: 500, itemVar: id, indexVar: `${id}i` });
  const out = await run(flow([count('l'), n('v', 'variable', { name: 'x', value: '{{l}}' })], 's>l l>v'));
  assert.equal(out.status, 'passed', out.message);
  assert.equal(out.steps.filter((x) => x.type === 'variable').length, 500);
  const nested = await run(flow([count('l'), count('m'), n('d', 'loop', { mode: 'count', count: '0' })], 's>l l>m m>d'));
  assert.equal(nested.status, 'failed');
  assert.match(nested.message, /stopped after 5000 steps/);
});

test('scripts cannot read the items of a protected list; conditions do not tell a protected value', async () => {
  const cols = collections();
  cols[0].item.push(req('peek', '/peek?k={{it}}', { auth: { type: 'noauth' } }, [script('test', 'apx.test("it is " + [apx.iterationData.get("it"), apx.environment.get("it"), apx.iterationData.get("i")].join("|"), () => {});')]));
  const long = 'eyJ'.repeat(60);
  const f = flow([n('l', 'loop', { mode: 'variable', variable: 'keys', itemVar: 'it', indexVar: 'i' }), r('a', 'peek'), n('c', 'condition', { rules: [{ on: 'variable', name: 'jwt', op: 'equals', value: 'x' }, { on: 'variable', name: 'keys', path: '[0]', op: 'equals', value: 'x' }] })], 's>l l>a l.done>c');
  const out = await run(f, { collections: cols, environment: { keys: '["s3cret-one"]', jwt: long }, secretKeys: ['keys', 'jwt'] });
  assert.equal(calls[0], 'GET /peek?k=s3cret-one');
  const text = JSON.stringify(out.steps.map((x) => [x.rules, x.message, x.result && x.result.testResults]));
  assert.ok(!text.includes('s3cret') && !text.includes('eyJ'), text);
  assert.match(text, /\|0"/); // the position is not one
});

test('a request without an answer has no body to read, and the failure path and the attempts apply to a token that cannot be had', async () => {
  const cols = collections();
  cols[0].item.push({ id: 'down', name: 'down', request: { method: 'GET', url: { raw: 'http://127.0.0.1:1/' }, auth: { type: 'noauth' } } });
  const read = await run(flow([r('a', 'down'), n('v', 'variable', { name: 'x', mode: 'response', pick: 'body' })], 's>a a.failure>v'), { collections: cols });
  assert.equal(read.status, 'failed');
  assert.match(read.message, /got no response/);
  const rule = (op) => ({ on: 'response', assertion: { type: 'body', op } });
  const body = await run(flow([r('a', 'down'), n('c', 'condition', { rules: [rule('not-empty')] })], 's>a a.failure>c'), { collections: cols });
  assert.equal(body.steps[2].out, 'false');
  cols[0].item.push(req('oauth', '/reads', { auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials', tokenUrl: `${base}/missing`, clientId: 'a', clientSecret: 'b' } } }));
  calls.length = 0;
  const token = await run(flow([r('a', 'oauth', { retries: 1, retryDelay: 0 }), n('e', 'end', { status: 'success' })], 's>a a.failure>e'), { collections: cols });
  assert.equal(token.status, 'passed', token.message);
  assert.equal(calls.filter((c) => c.includes('/missing')).length, 2, calls.join());
});

test('lists in variables, empty counts, one-item XML lists, a variable named like the item', async () => {
  const on = (value, op, v) => ({ v: value, rule: { on: 'variable', name: 'x', op, value: v } });
  for (const [{ v, rule }, expected] of [[on('[]', 'length-gt', '0'), 'false'], [on('[1,2]', 'length-equals', '2'), 'true'], [on('abc', 'length-equals', '3'), 'true'], [on('["ab"]', 'contains', 'a'), 'false'], [on('12345', 'length-equals', '5'), 'true']]) {
    const out = await run(flow([n('c', 'condition', { rules: [rule] })], 's>c'), { environment: { x: v } });
    assert.equal(out.steps[1].out, expected, `${v} ${rule.op}`);
  }
  const empty = await run(flow([n('l', 'loop', { mode: 'count', count: '{{n}}' })], 's>l'), { environment: { n: '' } });
  assert.match(empty.message, /not a number of turns/);
  const cols = collections();
  cols[0].item.push(req('xml', '/xml', { auth: { type: 'noauth' } }));
  const xml = await run(flow([r('a', 'xml'), n('l', 'loop', { path: 'items.item' }), n('v', 'variable', { name: 'x', value: '{{item}}' })], 's>a a>l l>v'), { collections: cols });
  assert.equal(xml.status, 'passed', xml.message);
  assert.equal(xml.steps[3].value.text, 'only');
  const named = await run(flow([n('l', 'loop', { mode: 'count', count: '2' }), n('v', 'variable', { name: 'item', value: 'new{{item}}' }), r('a', 'other', {}, 'c2'), n('w', 'variable', { name: 'y', value: '{{item}}' })], 's>l l>v v>a a>w'));
  assert.deepEqual(named.steps.filter((x) => x.nodeId === 'w').map((x) => x.value.text), ['new1', 'new2']);
});

test('a secret in what is compared or counted is not told; the next items of a list are not hidden with it', async () => {
  const cols = collections();
  cols[0].item.push(req('peek', '/peek', { auth: { type: 'noauth' } }, [script('test', 'apx.test("it is " + apx.iterationData.get("it"), () => {});')]));
  const secret = { collections: cols, environment: { apiKey: 's3cret-key', list: '["s3cret-key","alpha","bravo"]' }, secretKeys: ['apiKey'] };
  const looped = await run(flow([n('l', 'loop', { mode: 'variable', variable: 'list', itemVar: 'it' }), r('a', 'peek')], 's>l l>a'), secret);
  const names = looped.steps.filter((x) => x.result).map((x) => x.result.testResults[0].name);
  assert.deepEqual(names.slice(1), ['it is alpha', 'it is bravo']);
  assert.ok(!names[0].includes('s3cret'));
  const rules = [{ on: 'variable', name: 'x', op: 'gt', value: '{{apiKey}}' }, { on: 'variable', name: 'x', op: 'equals', value: '{{apiKey}}' }];
  const compared = await run(flow([n('c', 'condition', { rules })], 's>c'), { ...secret, environment: { ...secret.environment, x: '5' } });
  assert.ok(compared.steps[1].rules.every((x) => x.error) && !JSON.stringify(compared.steps).includes('s3cret'), JSON.stringify(compared.steps[1].rules));
  const counted = await run(flow([n('l', 'loop', { mode: 'count', count: '{{apiKey}}' })], 's>l'), secret);
  assert.match(counted.message, /"\{\{apiKey\}\}" is not a number of turns/);
});

test('JUnit: a request that went well is not a failure when a limit stops the flow after it', () => {
  const { buildFlowJUnitReport } = require('../src/runner-reporters');
  const step = (ok) => ({ step: 1, label: 'Poll', path: [], ok, durationMs: 1, message: ok ? undefined : 'status 500', result: {} });
  const limited = buildFlowJUnitReport({ flowName: 'F', run: { status: 'failed', message: 'stopped after 1000 steps', durationMs: 1, steps: [step(true)] } });
  assert.match(limited, /tests="2" failures="1"/);
  const stopped = buildFlowJUnitReport({ flowName: 'F', run: { status: 'stopped', message: 'Stopped', durationMs: 1, steps: [step(false)] } });
  assert.doesNotMatch(stopped, /went on/);
});

// ─── at the same time ────────────────────────────────────────────────────────

/** How long the server takes, by what a request asks for. */
const WAITS = new Map([5, 1500, 6000, 10, 20, 80, 100, 120, 150].map((ms) => [String(ms), ms]));
const slowServer = () => {
  let now = 0;
  const seen = { most: 0, urls: [] };
  const srv = http.createServer((q, res) => {
    seen.urls.push(q.url); now++; seen.most = Math.max(seen.most, now);
    const ms = WAITS.get(new URL(q.url, 'http://x').searchParams.get('ms')) ?? 60;
    setTimeout(() => { now--; const name = q.url.split('/')[1].split('?')[0]; res.writeHead(name === 'bad' ? 500 : 200, { 'content-type': 'application/json', 'set-cookie': `${name}=1; Path=/` }); res.end(JSON.stringify({ name, items: ['a', 'b', 'old-secret'] })); }, ms);
  });
  return { srv, seen };
};
const withSlow = async (fn) => {
  const { srv, seen } = slowServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const one = (id, path, exec) => ({ id, name: id, request: { method: 'GET', url: { raw: `${url}${path}` } }, ...(exec ? { event: [script('test', exec)] } : {}) });
  const go = (f, items, payload = {}, options) => executePreparedFlowRun(prepareFlowRun({ flow: f, collections: [{ _id: 'c1', info: { name: 'S' }, item: items }], ...payload }), options);
  try { await fn({ one, go, seen }); } finally { srv.closeAllConnections(); srv.close(); }
};
const par = (id, data = {}) => n(id, 'parallel', data);

test('parallel: branches overlap, then the flow goes on once, with what they changed', () => withSlow(async ({ one, go, seen }) => {
  const f = flow([n('v', 'variable', { name: 'x', mode: 'value', value: 'start' }), par('p', { branches: 3 }), r('a', 'a'), n('va', 'variable', { name: 'x', mode: 'value', value: 'from a, was {{x}}' }), r('b', 'b'), n('vb', 'variable', { name: 'y', mode: 'response', path: 'name' }), n('t', 'variable', { name: 'x', mode: 'value', value: 'third, was {{x}}' }), r('z', 'z')],
    's>v v>p p.b1>a a>va p.b2>b b>vb p.b3>t p>z');
  const out = await go(f, [one('a', '/a?ms=150', 'apx.environment.set("ea", "1"); apx.globals.unset("g");'), one('b', '/b?ms=100', 'apx.environment.set("eb", "2");'), one('z', '/z?x={{x}}&y={{y}}&e={{ea}}{{eb}}&g={{g}}')], { globals: { g: 'G' } });
  assert.equal(out.status, 'passed', out.message);
  assert.equal(seen.most, 2);
  // branch 3 is the last in order: it wins, although it ended first
  assert.equal(decodeURIComponent(seen.urls[2]), '/z?x=third, was start&y=b&e=12&g={{g}}');
  const p = out.steps.find((s) => s.nodeId === 'p');
  assert.deepEqual([p.out, p.notes], ['done', ['"x" is given different values by several branches: the one of branch 3 is kept']]);
  assert.deepEqual(out.steps.map((s) => s.step), out.steps.map((_, i) => i + 1));
  assert.deepEqual(out.steps.find((s) => s.nodeId === 'b').path, [{ nodeId: 'p', branch: 2, step: 3 }]);
}));

test('parallel: cookies of every branch are kept, and the last response is that of the last branch', () => withSlow(async ({ one, go }) => {
  const events = [];
  const f = flow([par('p'), r('a', 'a'), r('b', 'b'), n('v', 'variable', { name: 'who', mode: 'response', path: 'name' }), n('w', 'variable', { name: 'a', mode: 'response', from: 'a', path: 'name' }), r('z', 'z', {}), n('e', 'end', { message: '{{who}} {{a}}' })], 's>p p.b1>a p.b2>b p>v v>w w>z z>e');
  const out = await go(f, [one('a', '/a?ms=120'), one('b', '/b?ms=10'), { ...one('z', '/z'), request: { ...one('z', '/z').request } }], {}, { onEvent: (e, d) => events.push([e, d]) });
  assert.equal(out.message, 'b a');
  const sent = out.steps.find((s) => s.nodeId === 'z').result.requestHeaders || {};
  assert.match(String(sent.Cookie || sent.cookie), /a=1.*b=1|b=1.*a=1/);
  assert.deepEqual(events.find(([e, d]) => e === 'step-start' && d.type === 'parallel')[1].outs, ['b1', 'b2']);
}));

test('parallel: a branch that fails stops the others, or not; its failure output', () => withSlow(async ({ one, go, seen }) => {
  const items = [one('bad', '/bad?ms=10'), one('a', '/a?ms=80'), one('b', '/b'), one('z', '/z')];
  const links = 's>p p.b1>x p.b2>a a>b p>z';
  const blocks = (data) => [par('p', data), r('x', 'bad'), r('a', 'a'), r('b', 'b'), r('z', 'z')];
  const stop = await go(flow(blocks({}), links), items);
  assert.equal(stop.status, 'failed');
  assert.equal(stop.message, '"Parallel" failed: branch 1: "bad" failed: status 500');
  assert.equal(stop.steps.find((s) => s.step === stop.failedStep).nodeId, 'x');
  assert.deepEqual(seen.urls.map((u) => u.slice(1, 2)), ['b', 'a']);
  seen.urls.length = 0;
  const wait = await go(flow(blocks({ onFailure: 'wait' }), links), items);
  assert.equal(wait.status, 'failed');
  assert.equal(seen.urls.length, 3);
  const handled = await go(flow(blocks({}), 's>p p.b1>x p.b2>a a>b p.failure>z'), items);
  assert.equal(handled.status, 'passed');
}));

test('parallel: a success at the end of one branch does not hide the failure of another', () => withSlow(async ({ one, go }) => {
  const f = flow([par('p', { onFailure: 'wait' }), r('x', 'bad'), n('d', 'delay', { ms: 120 }), n('e', 'end')], 's>p p.b1>x p.b2>d d>e');
  const out = await go(f, [one('bad', '/bad?ms=5')]);
  assert.deepEqual([out.status, out.message, out.steps.find((s) => s.step === out.failedStep).nodeId], ['failed', 'branch 1: "bad" failed: status 500', 'x']);
}));

test('parallel: a value set again to what it was counts as a change', async () => {
  const set = (id, value) => n(id, 'variable', { name: 'x', mode: 'value', value });
  const f = flow([set('v', 'start'), par('p'), set('a', 'one'), set('b', 'start'), n('e', 'end', { message: '{{x}}' })], 's>v v>p p.b1>a p.b2>b p>e');
  const out = await run(f);
  assert.equal(out.message, 'start');
  assert.match(out.steps.find((s) => s.nodeId === 'p').notes[0], /"x" is given different values/);
});

test('turns at the same time: an item is compared with the secrets this turn sees', () => withSlow(async ({ one, go }) => {
  const f = flow([r('i', 'list'), n('l', 'loop', { mode: 'list', path: 'items', together: 2 }), r('a', 'a')], 's>i i>l l>a');
  const out = await go(f, [one('list', '/list'), one('a', '/a?ms=20', 'if (apx.iterationData.get("item") === "a") apx.environment.set("pass", "another"); apx.test("item " + apx.iterationData.get("item"), () => {});')], { environment: { pass: 'old-secret' }, secretKeys: ['pass'] });
  assert.deepEqual(out.steps.filter((s) => s.nodeId === 'a').map((s) => s.result.testResults[0].name).sort(), ['item a', 'item b', 'item undefined']);
}));

test('parallel: an End block ends the whole flow; a link back to the block ends the branch', () => withSlow(async ({ one, go, seen }) => {
  const f = flow([par('p'), n('e', 'end', { status: 'failure', message: 'enough' }), r('a', 'a'), r('b', 'b'), r('z', 'z')], 's>p p.b1>e p.b2>a a>b p>z');
  const out = await go(f, [one('a', '/a'), one('b', '/b'), one('z', '/z')]);
  assert.deepEqual([out.status, out.message, seen.urls.length <= 1], ['failed', 'enough', true]);
  seen.urls.length = 0;
  const back = await go(flow([par('p'), r('a', 'a'), r('b', 'b'), r('z', 'z')], 's>p p.b1>a a>p p.b2>b p>z'), [one('a', '/a'), one('b', '/b'), one('z', '/z')]);
  assert.deepEqual([back.status, seen.urls.length], ['passed', 3]);
}));

test('a loop does several turns at the same time, each with its own item', () => withSlow(async ({ one, go, seen }) => {
  const loop = (more) => n('l', 'loop', { mode: 'variable', variable: 'ids', together: 3, ...more });
  const f = (more) => flow([n('i', 'variable', { name: 'ids', mode: 'value', value: '[10,20,30,40,50]' }), loop(more), r('a', 'a'), n('v', 'variable', { name: 'seen', mode: 'value', value: '{{seen}}{{item}}' }), r('z', 'z')], 's>i i>l l>a a>v l.done>z');
  const items = [one('a', '/a?i={{item}}&n={{index}}', 'apx.test("turn " + apx.info.iteration, () => {});'), one('z', '/z?s={{seen}}')];
  const out = await go(f(), items);
  assert.equal(out.status, 'passed', out.message);
  assert.equal(seen.most, 3);
  assert.deepEqual(seen.urls.slice(0, 5).sort(), ['/a?i=10&n=0', '/a?i=20&n=1', '/a?i=30&n=2', '/a?i=40&n=3', '/a?i=50&n=4']);
  assert.equal(decodeURIComponent(seen.urls[5]), '/z?s={{seen}}50'); // each turn starts from the same variables, the last one wins
  const ends = out.steps.filter((s) => s.nodeId === 'l');
  assert.deepEqual([ends.length, ends[0].out, ends[0].message, ends[0].notes.length, ends[5].message], [6, 'done', '5 turns, 3 at the same time', 1, 'turn 5 of 5']);
}));

test('a turn that fails stops the loop and the flow; a stop and a pause reach every lane', () => withSlow(async ({ one, go, seen }) => {
  const f = flow([n('l', 'loop', { mode: 'count', count: '20', together: 2 }), r('x', 'bad')], 's>l l>x');
  const out = await go(f, [one('bad', '/bad')]);
  assert.deepEqual([out.status, out.message, seen.urls.length], ['failed', '"bad" failed: status 500', 2]);
  seen.urls.length = 0;
  const runState = { paused: false, stopped: false };
  const g = flow([n('l', 'loop', { mode: 'count', count: '200', together: 10 }), r('a', 'a')], 's>l l>a');
  setTimeout(() => { runState.stopped = true; }, 90);
  const stopped = await go(g, [one('a', '/a')], {}, { runState });
  assert.equal(stopped.status, 'stopped');
  assert.ok(seen.urls.length <= 20);
}));

test('never more than ten requests at once, and the limit of steps counts every lane', () => withSlow(async ({ one, go, seen }) => {
  const f = flow([par('p', { branches: 3 }), ...['1', '2', '3'].flatMap((i) => [n(`l${i}`, 'loop', { mode: 'count', count: '12', together: 10 }), r(`a${i}`, 'a')])], 's>p p.b1>l1 l1>a1 p.b2>l2 l2>a2 p.b3>l3 l3>a3');
  const out = await go(f, [one('a', '/a?ms=20')]);
  assert.deepEqual([out.status, seen.urls.length, seen.most], ['passed', 36, 10]);
  const circle = await go(flow([par('p'), n('x', 'variable', { name: 'x', mode: 'value' }), n('y', 'variable', { name: 'y', mode: 'value' })], 's>p p.b1>x x>y y>x'), [], {}, { maxSteps: 50 });
  assert.match(circle.message, /stopped after 50 steps/);
}));

test('a protected value stays protected in a branch and after it', () => withSlow(async ({ one, go }) => {
  const spy = 'apx.test("sees " + [apx.iterationData.get("copy"), apx.environment.get("copy")].join("|"), () => {});';
  const f = flow([par('p'), n('c', 'variable', { name: 'copy', mode: 'value', value: '{{pass}}' }), r('a', 'a'), r('b', 'b')], 's>p p.b1>c c>a p>b');
  const out = await go(f, [one('a', '/a', spy), one('b', '/b', spy)], { environment: { pass: 'pa55-word' }, secretKeys: ['pass'] });
  assert.deepEqual(out.steps.filter((s) => s.result).map((s) => s.result.testResults[0].name), ['sees |', 'sees |']);
}));

test('parallel: a script that sets a variable to the value it had already wrote it', () => withSlow(async ({ one, go }) => {
  const sets = (value) => `apx.environment.set("x","${value}"); apx.globals.set("g","${value}"); apx.collectionVariables.set("c","${value}");`;
  const f = flow([par('p'), r('a', 'a'), r('b', 'b'), n('e', 'end', { message: '{{x}} {{g}} {{c}} {{loose}}' })], 's>p p.b1>a p.b2>b p>e');
  const values = { environment: { x: 'ok', loose: 'ok' }, globals: { g: 'ok' }, collectionVariables: { c1: { c: 'ok' } } };
  const out = await go(f, [one('a', '/a?ms=5', `${sets('failed')} apx.variables.set("loose","failed");`), one('b', '/b?ms=5', `${sets('ok')} apx.variables.set("loose","ok");`)], values);
  assert.equal(out.message, 'ok ok ok ok');
  assert.equal(out.steps.find((s) => s.nodeId === 'p').notes.length, 4);
  // also when a request the script sends does it
  const child = await go(f, [one('a', '/a?ms=5', sets('failed')), one('b', '/b?ms=5', 'apx.executeRequest("c", () => {});'), one('c', '/c?ms=5', sets('ok'))], values);
  assert.equal(child.message, 'ok ok ok ok');
}));

test('loop: a turn that goes to a block further out ends the loop, one turn at a time or several', () => withSlow(async ({ one, go, seen }) => {
  for (const together of [1, 3]) {
    seen.urls.length = 0;
    const f = flow([n('o', 'loop', { mode: 'count', count: '2', itemVar: 'i', indexVar: 'k' }), n('l', 'loop', { mode: 'count', count: '9', together }), r('a', 'a'), r('none', 'none'), n('e', 'end', { message: 'over' })], 's>o o>l l>a a>o l.done>none o.done>e');
    const out = await go(f, [one('a', '/a?ms=20'), one('none', '/none?ms=5')]);
    assert.deepEqual([out.status, out.message], ['passed', 'over']);
    assert.equal(seen.urls.filter((u) => u.startsWith('/a')).length, 2 * together);
    assert.ok(!seen.urls.some((u) => u.startsWith('/none')));
  }
}));

test('a pause holds an attempt that waits for its turn', () => withSlow(async ({ one, go, seen }) => {
  const runState = { paused: false, stopped: false };
  const f = flow([par('p', { onFailure: 'wait' }), r('x', 'bad', { retries: 1, retryDelay: 20 }), n('l', 'loop', { mode: 'count', count: '10', together: 10 }), r('a', 'a')], 's>p p.b1>x p.b2>l l>a');
  const going = go(f, [one('bad', '/bad?ms=5'), one('a', '/a?ms=150')], {}, { runState });
  const bad = () => seen.urls.filter((u) => u.startsWith('/bad')).length;
  await new Promise((r2) => setTimeout(r2, 100));
  runState.paused = true;
  await new Promise((r2) => setTimeout(r2, 400));
  assert.equal(bad(), 1);
  runState.paused = false;
  assert.equal((await going).status, 'failed');
  assert.equal(bad(), 2);
}));

// ─── a flow that runs another one ────────────────────────────────────────────

const sub = (id, nodes, text) => ({ ...flow(nodes, text), id, name: `Sub ${id}` });
const f_ = (id, flowId, inputs = {}) => n(id, 'flow', { flowId, name: `Sub ${flowId}`, inputs: Object.entries(inputs).map(([name, value]) => ({ name, value })) });
const withInputs = (g, inputs) => ({ ...g, nodes: g.nodes.map((x) => (x.type === 'start' ? { ...x, data: { inputs: Object.entries(inputs).map(([name, value]) => ({ name, value })) } } : x)) });

test('sub-flow: it sees its inputs and gives back what its End block returns; the environment is common', async () => {
  const signIn = withInputs(sub('in', [r('a', 'login'), r('b', 'sets'), n('v', 'variable', { name: 'token', mode: 'response', from: 'a', path: 'token' }), n('own', 'variable', { name: 'own', mode: 'value', value: '{{who}} {{outer}} {{plus}}' }), n('e', 'end', { message: 'hello', values: [{ name: 'session', value: '{{token}}-{{who}}' }, { name: 'seen', value: '{{own}}' }] })], 's>a a>b b>v v>own own>e'), { who: 'nobody', plus: 'default' });
  const main = flow([n('o', 'variable', { name: 'outer', mode: 'value', value: 'X' }), f_('a', 'in', { who: 'ada {{outer}}' }), n('w', 'variable', { name: 'all', mode: 'value', value: '{{session}}|{{seen}}|{{own}}|{{token}}|{{fromEnv}}' }), n('e', 'end', { message: '{{all}}' })], 's>o o>a a>w w>e');
  const out = await run(main, { flows: [signIn, main] });
  assert.equal(out.status, 'passed', out.message);
  assert.equal(out.message, 't0k-ada X|ada X {{outer}} default|{{own}}|{{token}}|E');
  const step = out.steps.find((s) => s.type === 'flow');
  assert.deepEqual([step.out, step.message, step.returned[0]], ['success', 'hello', { name: 'session', text: 't0k-ada X' }]);
  assert.deepEqual(out.steps.find((s) => s.type === 'request').path, [{ nodeId: 'a', flow: 'Sub in', step: 3 }]);
});

test('the message of a run does not quote what an input with the name of a secret was given', async () => {
  const main = (message) => withInputs(flow([n('e', 'end', { status: 'failure', message })], 's>e'), { password: '', postal_code: '' });
  const inputs = { password: 'hunter 22', postal_code: '75001' };
  const said = async (message, more = {}) => (await run(main(message), { inputs, ...more })).message;
  assert.equal(await said('refused with {{password}}'), 'refused with {{password}}');
  assert.equal(await said('refused in {{postal_code}}'), 'refused in 75001');
  // by its name when the value is short; a word of the author is no quote
  assert.equal(await said('bad {{ password }}', { inputs: { password: '123' } }), 'bad {{ password }}');
  assert.equal(await said('test failed in {{postal_code}}', { inputs: { ...inputs, password: 'test' } }), 'test failed in 75001');
  // a column of a data file, a long value that is cut, an error of the network, a way of a Switch
  const bare = (nodes, links, variables) => run(flow(nodes, links), { variables });
  assert.equal((await bare([n('e', 'end', { status: 'failure', message: 'no {{password}}' })], 's>e', { password: 'hunter 22' })).message, 'no {{password}}');
  const long = 'A1b2'.repeat(80);
  const told = await bare([n('c', 'condition', { rules: [{ on: 'variable', name: 'password', op: 'equals', value: 'x' }] }), n('w', 'switch', { mode: 'value', value: '{{password}}', cases: [{ id: 'c1', op: 'equals', value: 'x' }] })], 's>c c.false>w', { password: long });
  assert.ok(!JSON.stringify(told.steps).includes('A1b2'), JSON.stringify(told.steps));
  const lost = collections();
  lost[0].item.push({ id: 'lost', name: 'Lost', request: { method: 'GET', url: { raw: 'http://{{password}}.invalid/' } } });
  const network = await run(withInputs(flow([r('a', 'lost')], 's>a'), { password: 'Hunter22zz' }), { collections: lost }, { hideAsked: true });
  assert.match(network.message, /the error quotes a secret/);
  assert.doesNotMatch(JSON.stringify([network.message, network.steps.map((s) => [s.message, s.result?.error, s.result?.url])]), /hunter22zz/i);
  const read = await run(withInputs(flow([r('a', 'lost'), n('v', 'variable', { name: 'x', mode: 'response', from: 'a', path: 'id' })], 's>a a.failure>v'), { password: 'Hunter22zz' }), { collections: lost });
  assert.match(read.message, /the error quotes a secret/);
  const cut = await run(withInputs(flow([r('a', 'lost'), n('v', 'variable', { name: 'x', mode: 'response', from: 'a', path: 'id' })], 's>a a.failure>v'), { password: 'zq7'.repeat(100) }), { collections: lost });
  assert.ok(!cut.message.includes('zq7'), cut.message);
  // a secret variable, through an input with an ordinary name
  lost[0].item.at(-1).request.url.raw = 'http://{{tenant}}.invalid/';
  const own = await run(withInputs(flow([r('a', 'lost')], 's>a'), { tenant: '{{hush}}' }), { collections: lost, environment: { hush: 'hunter22zz' }, secretKeys: ['hush'], hiddenKeys: ['hush'] }, { hideAsked: true });
  assert.ok(own.steps[1].result.error && !(own.message + own.steps[1].result.error).includes('hunter22zz'));
  const outer = flow([f_('a', 'in', { password: 'hunter 22' })], 's>a');
  const inner = withInputs(sub('in', [n('e', 'end', { status: 'failure', message: 'no {{password}}' })], 's>e'), { password: '' });
  assert.ok(!(await run(outer, { flows: [inner, outer] })).message.includes('hunter'));
});

test('sub-flow: its failure takes the failure output; an End block ends only the flow it is in', async () => {
  const bad = sub('bad', [r('x', 'missing')], 's>x');
  const says = sub('says', [par('p'), n('e', 'end', { status: 'failure', message: 'no stock', values: [{ name: 'why', value: 'empty' }] }), n('d', 'delay', { ms: 20 })], 's>p p.b1>d d>e');
  const out = await run(flow([f_('a', 'bad')], 's>a'), { flows: [bad] });
  assert.deepEqual([out.status, out.message, out.steps.find((s) => s.step === out.failedStep).nodeId], ['failed', '"Sub bad" failed: "missing" failed: status 404', 'x']);
  const handled = await run(flow([f_('a', 'says'), n('e', 'end', { message: 'went on: {{why}}' })], 's>a a.failure>e'), { flows: [says] });
  assert.deepEqual([handled.status, handled.message], ['passed', 'went on: empty']);
});

test('sub-flow: an output that is not given does not keep the value of the call before', async () => {
  const pick = withInputs(sub('pick', [n('c', 'condition', { rules: [{ on: 'variable', name: 'i', op: 'equals', value: '0' }] }), n('e', 'end', { values: [{ name: 'o', value: 'first' }] }), n('z', 'end', {})], 's>c c.true>e c.false>z'), { i: '' });
  const show = n('v', 'variable', { name: 'seen{{index}}', mode: 'value', value: '{{o}}' });
  for (const together of [1, 2]) {
    const main = flow([n('l', 'loop', { mode: 'count', count: '2', together }), f_('a', 'pick', { i: '{{index}}' }), { ...show, data: { ...show.data, name: 'seen' } }, n('e', 'end', { message: '{{seen}}' })], 's>l l>a a>v l.done>e');
    const out = await run(main, { flows: [pick] });
    assert.deepEqual([out.status, out.message], ['passed', '{{o}}'], `together ${together}`);
  }
  // nor when it fails
  const bad = sub('bad', [r('x', 'missing'), n('e', 'end', { values: [{ name: 'o', value: 'x' }] })], 's>x x>e');
  const out = await run(flow([n('v', 'variable', { name: 'o', mode: 'value', value: 'old' }), f_('a', 'bad'), n('e', 'end', { message: '[{{o}}]' })], 's>v v>a a.failure>e'), { flows: [bad] });
  assert.equal(out.message, '[{{o}}]');
});

test('sub-flow: a branch that failed does not lose the outputs of the End block another one reaches', async () => {
  const half = sub('half', [n('p', 'parallel', { branches: 2, onFailure: 'wait' }), r('x', 'missing'), n('d', 'delay', { ms: 60 }), n('e', 'end', { values: [{ name: 'o', value: 'out' }] })], 's>p p.b1>x p.b2>d d>e');
  const out = await run(flow([f_('a', 'half'), n('e', 'end', { message: '[{{o}}]' })], 's>a a.failure>e'), { flows: [half] });
  assert.deepEqual([out.status, out.message, out.steps.find((s) => s.type === 'flow').out], ['passed', '[out]', 'failure']);
});

test('sub-flow: several at once, in loops, and the same ids of blocks as the flow that runs it', () => withSlow(async ({ one, go, seen }) => {
  const get = withInputs(sub('get', [n('l', 'loop', { mode: 'count', count: '2' }), r('a', 'a')], 's>l l>a'), { id: '' });
  const main = flow([n('l', 'loop', { mode: 'count', count: '3', together: 3 }), f_('a', 'get', { id: '{{item}}' }), r('z', 'z')], 's>l l>a l.done>z');
  const out = await go(main, [one('a', '/a?i={{id}}&n={{item}}'), one('z', '/z')], { flows: [get] });
  assert.equal(out.status, 'passed', out.message);
  assert.equal(seen.most, 3);
  assert.deepEqual(seen.urls.slice(0, 6).sort(), ['/a?i=1&n=1', '/a?i=1&n=2', '/a?i=2&n=1', '/a?i=2&n=2', '/a?i=3&n=1', '/a?i=3&n=2']);
}));

test('sub-flow: a protected value stays protected on the way in and on the way out', async () => {
  const spy = 'apx.test("sees " + [apx.iterationData.get("k"), apx.environment.get("k"), apx.iterationData.get("back")].join("|"), () => {});';
  const cols = collections();
  cols[0].item.push(req('peek', '/peek?k={{k}}{{back}}', { auth: { type: 'noauth' } }, [script('test', spy)]));
  const inner = withInputs(sub('in', [r('p', 'peek'), n('e', 'end', { values: [{ name: 'back', value: '{{k}}' }] })], 's>p p>e'), { k: '' });
  const out = await executePreparedFlowRun(prepareFlowRun({ flow: flow([f_('a', 'in', { k: '{{pass}}' }), r('b', 'peek')], 's>a a>b'), flows: [inner], collections: cols, environment: { pass: 'pa55-word' }, secretKeys: ['pass'] }));
  assert.equal(out.status, 'passed', out.message);
  assert.deepEqual(calls, ['GET /peek?k=pa55-word{{back}}', 'GET /peek?k={{k}}pa55-word']);
  assert.deepEqual(out.steps.filter((s) => s.result).map((s) => s.result.testResults[0].name), ['sees ||', 'sees ||']);
  assert.deepEqual(out.steps.find((s) => s.type === 'flow').returned, [{ name: 'back', text: '••••••' }]);
});

test('sub-flow: a stop reaches it, and its steps count in the limit of the run', async () => {
  const circle = sub('c', [n('x', 'variable', { name: 'x', mode: 'value' }), n('y', 'variable', { name: 'y', mode: 'value' })], 's>x x>y y>x');
  const out = await run(flow([f_('a', 'c'), n('b', 'end')], 's>a a.failure>b'), { flows: [circle] }, { maxSteps: 40 });
  assert.match(out.message, /stopped after 40 steps/);
  const slow = sub('w', [n('d', 'delay', { ms: 5000 })], 's>d');
  const runState = { paused: false, stopped: false };
  setTimeout(() => { runState.stopped = true; }, 60);
  const stopped = await run(flow([f_('a', 'w')], 's>a'), { flows: [slow] }, { runState });
  assert.equal(stopped.status, 'stopped');
  assert.throws(() => prepareFlowRun({ flow: flow([f_('a', 'none')], 's>a'), collections: [] }), /uses a flow that no longer exists \("Sub none"\)/);
});

const code = (id, script, collectionId = '', more = {}) => n(id, 'script', { collectionId, script, ...more });
const resultOf = (out, id) => out.steps.findLast((x) => x.nodeId === id);
const passes = (out) => assert.equal(out.status, 'passed', `${out.message} ${JSON.stringify(out.steps.flatMap((x) => x.result?.testResults || []))}`);

test('script: reads and writes the variables of the flow, reads the responses', async () => {
  const f = flow([n('v', 'variable', { name: 'n', mode: 'value', value: '2' }), r('a', 'login'), r('m', 'missing'), code('x', `
    apx.test('sees', () => {
      apx.expect(apx.flow.get('n')).to.equal('2');
      apx.expect(apx.response.code).to.equal(404);
      apx.expect(apx.flow.response('login').json().token).to.equal('t0k');
      apx.expect(apx.flow.response('login').json().id).to.equal('12345678901234567890');
      apx.expect(apx.flow.response('a').headers.get('X-Next')).to.equal('page2');
      apx.expect(apx.flow.response('nope')).to.equal(null);
      apx.expect(apx.flow.has('gone')).to.equal(false);
    });
    apx.flow.set('sum', Number(apx.flow.get('n')) + 3);
    apx.flow.set('list', [{ id: 1 }, { id: 2 }]);
    apx.variables.set('loose', 'L');
    apx.environment.set('e', 'E');
    apx.variables.set('known', 'new');
    apx.flow.unset('n');
    apx.test('its own writes', () => apx.expect([apx.flow.get('sum'), apx.variables.get('sum'), apx.flow.get('loose'), apx.flow.get('n'), apx.variables.get('n')]).to.eql(['5', '5', 'L', undefined, undefined]));
    console.log('hello', { a: 1 });
  `), n('l', 'loop', { mode: 'variable', variable: 'list' }), n('w', 'variable', { name: 'ids', mode: 'value', value: '{{ids}}{{item.id}}' }), n('e', 'end', { message: '{{sum}} {{loose}} {{e}} {{known}} {{n}} {{ids}}' })],
  's>v v>a a>m m.failure>x x>l l>w l.done>e');
  f.nodes[0].data = { inputs: [{ name: 'ids', value: '' }] };
  const out = await run(f, { environment: { known: 'old' } });
  passes(out);
  assert.equal(out.message, '5 L E new {{n}} 12');
  const { result, durationMs } = resultOf(out, 'x');
  assert.deepEqual([result.method, result.testResults.length, result.scriptLogs], ['SCRIPT', 2, [{ level: 'log', args: ['hello', '{"a":1}'] }]]);
  assert.ok(durationMs >= 0);
});

test('script: a failed test or an error takes the failure output, or ends the flow', async () => {
  const bad = await run(flow([code('x', 'apx.flow.set("kept", "1"); apx.test("no", () => apx.expect(1).to.equal(2)); apx.test("yes", () => {});'), n('e', 'end', { message: 'kept {{kept}}' })], 's>x x.failure>e'));
  passes(bad);
  assert.equal(bad.message, 'kept 1');
  const thrown = await run(flow([code('x', 'throw new Error("oops")')], 's>x'));
  assert.deepEqual([thrown.status, thrown.message, thrown.failedStep], ['failed', '"Script" failed: oops', 2]);
  const endless = await run(flow([code('x', 'await new Promise(() => {});')], 's>x'));
  assert.match(endless.message, /never happens/);
  const jump = await run(flow([code('x', 'apx.execution.setNextRequest("a"); apx.flow.set("a{b", "1");')], 's>x'));
  assert.equal(jump.status, 'failed');
  assert.match(resultOf(jump, 'x').notes[0], /no effect in a flow/);
});

test('script: without a collection it cannot reach the network, a database or a secret', async () => {
  let asked = 0;
  const payload = { environment: { apiKey: 'sup3rs3cret' }, secretKeys: { c1: ['apiKey'], c2: [] }, dbQueryFn: async () => { asked++; return { rows: [] }; }, databases: [{ _id: 'd' }] };
  const attempts = `
    const out = [];
    const ends = (start) => new Promise((resolve) => start((e) => resolve(e ? e.message : 'done')));
    out.push(await ends((cb) => apx.sendRequest('${base}/direct', cb)), await ends((cb) => apx.executeRequest('login', cb)));
    out.push((await apx.db.query('d', 'select 1')).success, String(apx.environment.get('apiKey')));
    apx.flow.set('out', out);`;
  const out = await run(flow([code('x', attempts), n('e', 'end', { message: '{{out}}' })], 's>x x>e'), payload);
  passes(out);
  const [sent, ran, db, key] = JSON.parse(out.message);
  assert.match(sent, /Blocked/);
  assert.match(ran, /not found/);
  assert.deepEqual([db, key, asked, calls], [false, 'undefined', 0, []]);
  assert.match(resultOf(out, 'x').notes.join(), /without a collection cannot send requests/);
});

test('script: with a collection, its requests, variables, domains and secrets', async () => {
  const text = `
    apx.flow.set('fromFlow', 'F');
    const ends = (start) => new Promise((resolve, reject) => start((e, r) => (e ? reject(e) : resolve(r))));
    await ends((cb) => apx.executeRequest('sets', cb));
    await ends((cb) => apx.executeRequest('reads', cb));
    apx.collection.set('mine', apx.collection.get('fromColl') + '!');
    await ends((cb) => apx.sendRequest('${base}/direct', cb));`;
  const out = await run(flow([code('x', text, 'c1'), n('e', 'end', { message: '{{fromFlow}} {{fromEnv}}' })], 's>x x>e'), { allowedDomains: { c1: null, c2: [] } });
  passes(out);
  assert.equal(out.message, 'F E');
  assert.deepEqual(calls.map((c) => c.split(' ')[1]), ['/sets', '/reads?e=E&c=C1', '/direct']);
  assert.equal(resultOf(out, 'x').result.preChildRequests.length, 2);
  calls.length = 0;
  const blocked = await run(flow([code('x', `apx.sendRequest('${base}/direct', (e) => { if (e) throw e; });`, 'c1')], 's>x'), { allowedDomains: { c1: ['example.com'] } });
  assert.equal(blocked.status, 'failed');
  assert.deepEqual([calls, resultOf(blocked, 'x').result.blockedHosts.length], [[], 1]);
});

test('script: the requests it runs see its changes, and their cookies stay in the flow', async () => {
  const child = (name) => `await new Promise((resolve, reject) => apx.executeRequest('${name}', (e, r) => (e ? reject(e) : resolve(r))));`;
  const f = flow([n('v', 'variable', { name: 'copy', mode: 'value', value: 'old' }), code('x', `apx.variables.set('copy', 'new'); apx.variables.set('fromEnv', 'changed'); ${child('spy')} ${child('reads')} ${child('cookie')} ${child('me')}`, 'c1'), r('m', 'me'), n('g', 'variable', { name: 'seen', mode: 'response', path: 'cookie' }), n('e', 'end', { message: '{{seen}} {{copy}} {{fromEnv}}' })], 's>v v>x x>m m>g g>e');
  const out = await run(f, { environment: { fromEnv: 'E' } });
  passes(out);
  assert.deepEqual(calls.slice(0, 2), ['GET /spy?k=new', 'GET /reads?e=changed&c={{fromColl}}']);
  assert.match(resultOf(out, 'x').result.preChildRequests[3].result.body, /sid=abc/);
  assert.equal(out.message, 'sid=abc new changed');
});

test('script: the next blocks read the variables of its collection, also after a branch', async () => {
  const set = code('x', 'apx.collection.set("tok", "T");', 'c1');
  const end = n('e', 'end', { message: '{{tok}} {{where}}' });
  assert.equal((await run(flow([set, end], 's>x x>e'))).message, 'T c1');
  assert.equal((await run(flow([par('p'), set, end], 's>p p.b1>x p>e'))).message, 'T c1');
});

test('script: a stop ends one that keeps sending', async () => {
  const f = flow([code('x', `for (;;) await new Promise((resolve) => apx.sendRequest('${base}/slow', () => resolve()));`, 'c1'), r('a', 'login')], 's>x x>a x.failure>a');
  const runState = { paused: false, stopped: false };
  setTimeout(() => { runState.stopped = true; }, 200);
  const out = await run(f, {}, { runState });
  assert.equal(out.status, 'stopped');
  assert.ok(calls.length >= 1 && calls.length <= 3, String(calls.length));
  const sent = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(calls.length, sent);
});

test('script: a protected value cannot be read, and one it writes is known as such', async () => {
  const f = flow([n('v', 'variable', { name: 'copy', mode: 'value', value: '{{apiKey}}' }), code('x', 'apx.flow.set("seen", String(apx.flow.get("copy")) + JSON.stringify(apx.flow.toObject())); apx.environment.set("copy", "other");', 'c1'), n('e', 'end', { message: '{{seen}} {{copy}}' })], 's>v v>x x>e');
  const payload = { environment: { apiKey: 'sup3rs3cret' }, secretKeys: { c1: ['apiKey'] } };
  const out = await run(f, payload);
  passes(out);
  assert.ok(!JSON.stringify(resultOf(out, 'x')).includes('sup3rs3cret'));
  assert.equal(out.message, '{{seen}} {{copy}}'); // the message holds the copy: shown as it is written
  const open = await run(flow([code('x', 'apx.flow.set("t", "k=" + apx.environment.get("apiKey"));', 'c1'), n('v', 'variable', { name: 'again', mode: 'value', value: '{{t}}' })], 's>x x>v'), { ...payload, secretKeys: { c1: [], c2: ['apiKey'] } });
  assert.equal(resultOf(open, 'v').value.text, '••••••');
});

test('script: a turn of a loop has its own variables; a waiting script keeps the flow from running', async () => {
  const f = flow([n('l', 'loop', { mode: 'count', count: '4', together: 4 }), code('x', 'apx.flow.set("last", apx.flow.get("item") + ":" + apx.info.iteration);'), n('e', 'end', { message: '{{last}}' })], 's>l l>x l.done>e');
  const out = await run(f);
  passes(out);
  assert.equal(out.message, '4:4');
  assert.throws(() => prepareFlowRun({ flow: flow([code('x', '1', '', { apilixPendingScript: 'bad()' })], 's>x'), collections: [] }), /waits for your review/);
  assert.throws(() => prepareFlowRun({ flow: flow([code('x', '1', 'nope')], 's>x'), collections: collections() }), /collection that no longer exists/);
  assert.throws(() => prepareFlowRun({ flow: flow([code('x', ' ')], 's>x'), collections: [] }), /has no script/);
});

// ---- the variables told with the steps ----
const changesIn = (step) => step.variables.filter((v) => v.change).map((v) => `${v.scope} ${v.name} ${v.change}${v.was === undefined ? '' : ` ${v.was}`}${v.text === undefined ? '' : `>${v.text}`}`);

test('variables: what each step changed, and the others of the flow; only when asked', async () => {
  const f = flow([n('v', 'variable', { name: 'a', mode: 'value', value: 'one' }), n('l', 'loop', { mode: 'count', count: '2' }), code('x', 'apx.flow.set("a", apx.flow.get("a") + apx.flow.get("item")); apx.environment.set("e", "new"); apx.environment.unset("gone"); apx.globals.set("g", "1"); apx.collectionVariables.set("c", "2");', 'c1'), n('e', 'end')], 's>v v>l l>x l.done>e');
  const out = await run(f, { environment: { gone: 'old', quiet: 'q' } }, { tellVariables: true });
  passes(out);
  const [s, v, l1, x1, l2, x2, done, e] = out.steps;
  assert.deepEqual(s.variables, []);
  assert.deepEqual(changesIn(v), ['flow a added>one']);
  assert.deepEqual(changesIn(l1), ['loop item added>1', 'loop index added>0']);
  assert.deepEqual(changesIn(x1), ['flow a changed one>one1', 'environment e added>new', 'environment gone removed old', 'globals g added>1', 'collection c added>2']);
  assert.deepEqual(x1.variables.filter((o) => !o.change), [{ name: 'item', scope: 'loop', text: '1' }, { name: 'index', scope: 'loop', text: '0' }]);
  assert.deepEqual(changesIn(l2), ['loop item changed 1>2', 'loop index changed 0>1']);
  assert.deepEqual(changesIn(x2), ['flow a changed one1>one12']);
  assert.deepEqual(changesIn(done), ['loop item removed 2', 'loop index removed 1']);
  assert.deepEqual(e.variables, [{ name: 'a', scope: 'flow', text: 'one12' }]);
  assert.ok((await run(f)).steps.every((o) => !('variables' in o)));
});

test('variables: a branch tells its own, the Parallel block what is kept; a flow that is run has its own', async () => {
  const inner = sub('in', [n('v', 'variable', { name: 'inside', mode: 'value', value: 'i' }), n('e', 'end', { values: [{ name: 'back', value: '{{inside}}' }] })], 's>v v>e');
  const f = flow([n('p', 'parallel', { branches: 2, onFailure: 'stop' }), n('a', 'variable', { name: 'a', mode: 'value', value: '1' }), n('b', 'variable', { name: 'b', mode: 'value', value: '2' }), f_('c', 'in')], 's>p p.b1>a p.b2>b p>c');
  const out = await run(f, { flows: [inner] }, { tellVariables: true });
  const of = (id) => out.steps.find((o) => o.nodeId === id);
  assert.deepEqual(of('a').variables.map((v) => v.name), ['a']);
  assert.deepEqual(of('b').variables.map((v) => v.name), ['b']);
  assert.deepEqual(changesIn(of('p')), ['flow a added>1', 'flow b added>2']);
  assert.deepEqual(of('v').variables.map((v) => v.name), ['inside']);
  assert.deepEqual(changesIn(of('c')), ['flow back added>i']);
});

test('variables: a secret is not told, by its name, its value, or the value it had before', async () => {
  const f = flow([n('v', 'variable', { name: 'copy', mode: 'value', value: 'Bearer {{pass}}' }), code('x', 'apx.environment.set("pass", "n3w-s3cret"); apx.environment.set("old", "was " + apx.environment.get("pass")); apx.environment.set("plain", "p".repeat(600) + "n3w-s3cret");', 'c1'), n('e', 'end')], 's>v v>x x>e');
  for (const protection of [{ hiddenKeys: ['pass'] }, { secretKeys: { c1: ['pass'] } }]) {
    const out = await run(f, { environment: { pass: 'pa55-word' }, ...protection }, { tellVariables: true });
    passes(out);
    const told = JSON.stringify(out.steps.map((o) => o.variables));
    assert.ok(!/pa55|n3w-s3/.test(told), told);
    assert.ok(changesIn(out.steps[2]).includes('environment pass changed ••••••>••••••'));
  }
});

test('variables: a long value is cut, and a run that has too much to tell stops telling', async () => {
  const f = flow([n('l', 'loop', { mode: 'count', count: '150', max: 500 }), code('x', 'for (let i = 0; i < 300; i++) apx.flow.set("v" + i, "x".repeat(600) + apx.flow.get("index"));')], 's>l l>x');
  const out = await run(f, {}, { tellVariables: true });
  passes(out);
  const first = out.steps.find((o) => o.nodeId === 'x');
  assert.equal(first.variables.length, 200);
  assert.equal(first.variablesCut, true);
  assert.equal(first.variables[0].text.length, 501);
  assert.deepEqual([out.steps.at(-1).variables, out.steps.at(-1).variablesCut], [undefined, true]);
  assert.ok(JSON.stringify(out.steps.map((o) => o.variables)).length < 10_000_000);
});

test('variables: turns at the same time tell their item, and a change of a variable the collection defines tells its value before', async () => {
  const f = flow([n('l', 'loop', { mode: 'count', count: '3', together: 2 }), n('d', 'delay', { ms: 1 }), code('x', 'apx.collectionVariables.set("where", "c2");', 'c1')], 's>l l>d l.done>x');
  const out = await run(f, {}, { tellVariables: true });
  passes(out);
  assert.deepEqual(out.steps.filter((o) => o.out === 'each').map((o) => changesIn(o).join()).sort(), ['1>0', '2>1', '3>2'].map((t) => `loop item added>${t[0]},loop index added>${t[2]}`));
  assert.deepEqual(changesIn(out.steps.at(-1)), ['collection where changed c1>c2']);
});

test('variables: the words of a secret list are not secrets elsewhere, its items are not told', async () => {
  const list = JSON.stringify([{ active: true, key: 'k3y-of-one' }]);
  for (const protection of [{ hiddenKeys: ['accounts'] }, { secretKeys: { c1: ['accounts'] } }]) {
    const f = flow([n('l', 'loop', { mode: 'variable', variable: 'accounts' }), n('v', 'variable', { name: 'done', mode: 'value', value: 'true' })], 's>l l.done>v l>d'.replace(' l>d', ''));
    f.nodes.push(n('d', 'delay', { ms: 1 })); f.edges.push({ id: 'x', from: 'l', out: 'each', to: 'd' });
    const out = await run(f, { environment: { accounts: list }, ...protection }, { tellVariables: true });
    passes(out);
    assert.ok(!JSON.stringify(out.steps.map((o) => o.variables)).includes('k3y'));
    assert.deepEqual(changesIn(out.steps.at(-1)), ['flow done added>true']);
  }
});

test('variables: what is made from a secret is not told, also when scripts may read it', async () => {
  const list = JSON.stringify([{ key: 'k3y-of-one', n: 12 }]);
  const inner = withInputs(sub('in', [n('e', 'end', { message: 'x{{q}}', values: [{ name: 'back', value: '{{q}}' }] })], 's>e'), { q: '' });
  const f = flow([n('c', 'variable', { name: 'copy', mode: 'value', value: '{{accounts}}' }), n('l', 'loop', { mode: 'variable', variable: 'copy' }), n('k', 'variable', { name: 'k', mode: 'value', value: '{{item.key}}' }), n('q', 'variable', { name: 'q', mode: 'value', value: '?cvv={{cvv}}' }), f_('i', 'in', { q: '{{q}}' }), n('p', 'parallel', { branches: 2, onFailure: 'stop' }), n('b', 'variable', { name: 'b', mode: 'value', value: '{{k}}' }), n('z', 'variable', { name: 'z', mode: 'value', value: 'plain 12' })],
    's>c c>l l>k l.done>q q>i i>p p.b1>b p.b2>z');
  const out = await run(f, { flows: [inner], environment: { accounts: list, cvv: '123' }, hiddenKeys: ['accounts', 'cvv'] }, { tellVariables: true });
  passes(out);
  const told = JSON.stringify(out.steps);
  assert.ok(!/k3y|cvv=123/.test(told), told);
  assert.deepEqual(changesIn(out.steps.find((o) => o.nodeId === 'p')), ['flow b added>••••••', 'flow z added>plain 12']);
});

test('variables: what a script copies from a secret, also in base64 or in an error, is not told; plain words are', async () => {
  const environment = { accounts: JSON.stringify([{ key: 'k3y-of-one', active: true }]), pass: 'pa55-word', cvv: '123', flag: 'true' };
  const f = flow([n('l', 'loop', { mode: 'variable', variable: 'accounts' }), code('x', 'const e = apx.environment; e.set("k", apx.flow.get("item.key")); e.set("basic", "Basic " + btoa("bob:" + e.get("pass"))); apx.flow.set("q", "?cvv=" + e.get("cvv")); e.set("n", "1234");', 'c1'),
    n('d', 'variable', { name: 'done', mode: 'value', value: '{{flag}}' }), n('k', 'variable', { name: 'k2', mode: 'value', value: '{{k}}' }), n('i', 'condition', { rules: [{ on: 'variable', name: 'item.key', op: 'equals', value: 'zzz' }] }), code('y', 'throw new Error("bad " + apx.flow.get("item.key"))', 'c1'), n('e', 'end', { message: 'Done: {{flag}}' })],
  's>l l>x x>d d>k k>i i.false>y l.done>e');
  const out = await run(f, { environment, hiddenKeys: ['accounts', 'pass', 'cvv'] }, { tellVariables: true });
  const told = JSON.stringify({ ...out, steps: out.steps.map((o) => ({ ...o, result: undefined })) }); // `result` is what the script itself wrote
  assert.match(told, /quotes a secret/);
  assert.ok(!/k3y|Ym9i|cvv=123/.test(told), told);
  assert.deepEqual(changesIn(out.steps.find((o) => o.nodeId === 'd')), ['flow done added>true']);
  const x = changesIn(out.steps.find((o) => o.nodeId === 'x'));
  assert.ok(x.includes('environment n added>1234') && x.includes('environment k added>••••••') && x.includes('environment basic added>••••••'), x.join());
});

test('variables: a large variable does not slow each step down, and a form that holds a secret is not told', async () => {
  const environment = { pass: 'p@ss word!1', ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, `secret-number-${i}`])) };
  const f = flow([code('x', 'apx.flow.set("big", "x".repeat(3000000)); apx.flow.set("form", "password=p%40ss+word%211&a=1");', 'c1'), n('l', 'loop', { mode: 'count', count: '300', max: 500 }), n('v', 'variable', { name: 'i', mode: 'value', value: '{{index}}' })], 's>x x>l l>v');
  const from = Date.now();
  const out = await run(f, { environment, hiddenKeys: Object.keys(environment) }, { tellVariables: true });
  passes(out);
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
  assert.equal(out.steps[1].variables.find((v) => v.name === 'form').text, '••••••');
});

test('variables: a secret set for the time of a request, written in JSON or in a URL, or very short, is not told', async () => {
  const cols = collections();
  cols[0].item.push(req('brief', '/brief', { auth: { type: 'noauth' } }, [script('prerequest', 'apx.environment.set("pass", "tmp-s3cret"); apx.environment.set("auth", "Bearer tmp-s3cret");'), script('test', 'apx.environment.unset("pass");')]));
  const pem = 'line "one"\nline two & more';
  const f = flow([r('b', 'brief'), code('x', 'const pem = apx.environment.get("pem"); apx.flow.set("body", JSON.stringify({ pem })); apx.flow.set("query", "?k=" + encodeURIComponent(pem));', 'c1'), n('v', 'variable', { name: 'code', mode: 'value', value: '{{cvv}}' })], 's>b b>x x>v');
  const out = await executePreparedFlowRun(prepareFlowRun({ flow: f, collections: cols, environment: { pass: 'first-one', pem, cvv: '123' }, hiddenKeys: ['pass', 'pem', 'cvv'] }), { tellVariables: true });
  passes(out);
  const told = JSON.stringify(out.steps.map((o) => o.variables));
  assert.ok(!/s3cret|line|123/.test(told), told);
  assert.ok(changesIn(out.steps[1]).includes('environment auth added>••••••'));
});

// ---- breakpoints and steps ----
/** Runs with breakpoints; `each(pause, state)` decides what to do at each pause: 'resume', 'step' or 'stop'. */
const debug = async (f, breakpoints, each, payload = {}, options = {}) => {
  const runState = { paused: false, stopped: false, step: null, breakpoints };
  const events = [];
  const onEvent = (event, data) => {
    events.push(event === 'paused' ? `|${data.nodeId}` : event === 'step-start' ? data.nodeId : '');
    if (event !== 'paused') return;
    assert.equal(runState.paused, true);
    setTimeout(() => { const act = each(data, runState) || 'resume'; if (act === 'stop') runState.stopped = true; else { runState.step = act === 'step' ? 'asked' : null; runState.paused = false; } }, 5);
  };
  const out = await executePreparedFlowRun(prepareFlowRun({ flow: f, collections: collections(), ...payload }), { runState, onEvent, tellVariables: true, ...options });
  return { out, told: events.filter(Boolean).join(' ') };
};
const v = (id, value = id) => n(id, 'variable', { name: id, mode: 'value', value });

test('breakpoint: pauses before the block, at each turn, with the variables of the moment; resume, step, stop', async () => {
  const f = flow([v('a'), n('l', 'loop', { mode: 'count', count: '2' }), v('b'), v('c')], 's>a a>l l>b l.done>c');
  const seen = [];
  const { out, told } = await debug(f, { f: ['b'], other: ['c'] }, (at) => { seen.push(at); });
  passes(out);
  assert.equal(told, 's a l |b b l |b b l c');
  assert.deepEqual([seen[0].reason, seen[0].label, seen[0].path], ['breakpoint', 'Variable', [{ nodeId: 'l', turn: 1, of: 2 }]]);
  assert.deepEqual(seen[1].variables.map((o) => `${o.name}=${o.text}${o.change || ''}`), ['a=a', 'b=b', 'item=2', 'index=1']);
  // one block at a time, then on
  const steps = await debug(f, { f: ['a'] }, (at) => (at.nodeId === 'b' ? 'resume' : 'step'));
  assert.equal(steps.told, 's |a a |l l |b b l b l c');
  passes(steps.out);
  const stopped = await debug(f, { f: ['b'] }, () => 'stop');
  assert.deepEqual([stopped.out.status, stopped.told], ['stopped', 's a l |b']);
  // taken away during the pause
  const once = await debug(f, { f: ['b'] }, (_at, state) => { state.breakpoints = {}; });
  assert.equal(once.told, 's a l |b b l b l c');
  for (const odd of [undefined, null, [], { f: 'b' }, { __proto__: ['b'] }]) assert.equal((await debug(f, odd, () => 'stop')).out.status, 'passed');
});

test('breakpoint: every branch waits; a step does one block of the branch that was stopped, then goes on with the others', async () => {
  const f = flow([n('p', 'parallel', { branches: 2, onFailure: 'stop' }), v('a1'), v('a2'), n('d', 'delay', { ms: 30 }), v('b1'), v('b2'), v('z')], 's>p p.b1>a1 a1>a2 p.b2>d d>b1 b1>b2 p>z');
  const { out, told } = await debug(f, { f: ['a1'] }, () => 'step');
  passes(out);
  assert.equal(told.split(' ').filter((t) => !t.startsWith('|')).length, 9 - 1);
  const list = told.split(' ');
  for (const id of ['a1', 'a2', 'b1', 'b2', 'z']) assert.equal(list[list.indexOf(id) - 1], `|${id}`, told); // each one after its own pause
  assert.ok(list.indexOf('a2') < list.indexOf('b1'), told);
  // two branches stop at the same time: both are seen
  const both = await debug(f, { f: ['a1', 'b1', 'z'] }, () => 'resume');
  assert.deepEqual(both.told.split(' ').filter((t) => t.startsWith('|')), ['|a1', '|b1', '|z']);
  passes(both.out);
});

test('breakpoint: in a flow that is run, a step goes in and comes back out', async () => {
  const inner = sub('in', [v('x'), n('e', 'end')], 's>x x>e');
  const f = flow([f_('i', 'in'), v('z')], 's>i i>z');
  const at = await debug(f, { in: ['x'] }, () => 'resume', { flows: [inner] });
  assert.equal(at.told, 's i s |x x e z');
  const steps = await debug(f, { f: ['i'] }, () => 'step', { flows: [inner] });
  assert.equal(steps.told, 's |i i |s s |x x |e e |z z');
  passes(steps.out);
});

test('breakpoint: turns at the same time, requests waiting for a place, and a step on a slow request', () => withSlow(async ({ one, seen }) => {
  const f = flow([n('l', 'loop', { mode: 'count', count: '12', together: 10 }), r('a', 'a'), v('z')], 's>l l>a l.done>z');
  const cols = [{ _id: 'c1', info: { name: 'One' }, item: [one('a', '/a?ms=20')] }];
  const { out, told } = await debug(f, { f: ['a'] }, () => 'step', { collections: cols });
  passes(out);
  assert.equal(seen.most, 1);
  assert.deepEqual([told.split(' ').filter((t) => t === '|a').length, told.endsWith('|z z')], [12, true]);
}));

test('breakpoint: a step does one block, whatever was about to go in the other branches', () => withSlow(async ({ one }) => {
  const cols = [{ _id: 'c1', info: { name: 'One' }, item: [one('a', '/a?ms=20')] }];
  const each = (f, payload) => debug(f, { f: ['b1'] }, () => 'step', payload);
  const one1 = await each(flow([n('p', 'parallel', { branches: 2, onFailure: 'stop' }), v('a1'), v('a2'), v('b1'), v('b2')], 's>p p.b1>a1 a1>a2 p.b2>b1 b1>b2'));
  const many = await each(flow([n('p', 'parallel', { branches: 3, onFailure: 'stop' }), n('l', 'loop', { mode: 'count', count: '10', together: 10 }), n('m', 'loop', { mode: 'count', count: '10', together: 10 }), r('a', 'a'), r('a0', 'a'), n('d', 'delay', { ms: 5 }), v('b1'), v('b2')], 's>p p.b1>l l>a p.b2>m m>a0 p.b3>d d>b1 b1>b2'), { collections: cols });
  for (const { out, told } of [one1, many]) {
    passes(out);
    const list = told.split(' ');
    for (let i = list.indexOf('|b1') + 1; i < list.length; i++) if (!list[i].startsWith('|')) assert.equal(list[i - 1], `|${list[i]}`, told);
  }
}));

test('breakpoint: when the block that was told is stopped by another branch, the next one is told', () => withSlow(async ({ one }) => {
  const cols = [{ _id: 'c1', info: { name: 'One' }, item: [one('a', '/bad?ms=150')] }];
  const f = flow([n('p', 'parallel', { branches: 2, onFailure: 'stop' }), r('a', 'a'), n('d', 'delay', { ms: 40 }), v('b'), v('after')], 's>p p.b1>a p.b2>d d>b p.failure>after');
  const runState = { paused: false, stopped: false, step: null, breakpoints: { f: ['b'] } };
  const seen = [];
  const out = await executePreparedFlowRun(prepareFlowRun({ flow: f, collections: cols }), { runState, onEvent: (event, data) => {
    if (event === 'step-start') seen.push(data.nodeId);
    if (event !== 'paused') return;
    seen.push(`|${data.nodeId}`);
    if (data.nodeId === 'after') setTimeout(() => { runState.step = 'asked'; runState.paused = false; }, 20);
  } });
  passes(out);
  assert.deepEqual(seen.slice(-3), ['|b', '|after', 'after']);
}));

test('breakpoint: a request that is tried again waits while another branch does its step', () => withSlow(async ({ one, seen }) => {
  const cols = [{ _id: 'c1', info: { name: 'One' }, item: [one('a', '/bad?ms=5')] }];
  const f = flow([n('p', 'parallel', { branches: 2, onFailure: 'wait' }), r('a', 'a', { retries: 4, retryDelay: 60 }), n('d', 'delay', { ms: 30 }), n('slow', 'delay', { ms: 500 }), v('b2'), v('z')], 's>p p.b1>a a.failure>z p.b2>d d>slow slow>b2');
  const sent = [];
  const { out, told } = await debug(f, { f: ['slow'] }, (at) => { sent.push(seen.urls.length); return at.nodeId === 'slow' ? 'step' : 'resume'; }, { collections: cols });
  passes(out);
  assert.match(told, /\|slow slow \|b2/);
  assert.equal(sent[1], sent[0], told);
  assert.equal(seen.urls.length, 5);
  // the only lane there is: a step asked during a pause made by hand is not waited for
  const runState = { paused: false, stopped: false, step: null };
  const alone = await executePreparedFlowRun(prepareFlowRun({ flow: flow([r('a', 'a', { retries: 1, retryDelay: 60 }), v('z')], 's>a a.failure>z'), collections: cols }), { runState, onEvent: (event, data) => {
    if (event === 'step-start' && data.nodeId === 'a') setTimeout(() => { runState.paused = true; setTimeout(() => { runState.step = 'asked'; runState.paused = false; }, 60); }, 20);
    if (event === 'paused') { runState.step = null; setTimeout(() => { runState.paused = false; }, 5); }
  } });
  passes(alone);
}));

test('the time of a pause does not count in the time a run may take', async () => {
  const f = flow([v('a'), v('b')], 's>a a>b');
  const runState = { paused: false, stopped: false, step: null, breakpoints: { f: ['b'] } };
  const out = await executePreparedFlowRun(prepareFlowRun({ flow: f, collections: [] }), { maxRuntimeMs: 250, runState, onEvent: (event) => { if (event === 'paused') setTimeout(() => { runState.paused = false; }, 600); } });
  passes(out);
  const slow = await run(flow([n('d', 'delay', { ms: 400 }), v('b')], 's>d d>b'), {}, { maxRuntimeMs: 250 });
  assert.match(slow.message, /ran for more than/);
});

const until = (id, requestId, rules, data = {}) => n(id, 'wait', { collectionId: 'c1', requestId, name: requestId, rules, interval: 500, timeout: 2000, ...data });
const COUNT = 'apx.environment.set("tries", String(Number(apx.environment.get("tries") || 0) + 1)); apx.test("fine", () => { throw new Error("not yet") });';
const third = [{ on: 'variable', name: 'tries', op: 'gte', value: '3' }];

test('wait until: the request is sent again until the rules are true, whatever its status and its tests', () => withSlow(async ({ one, go, seen }) => {
  const f = flow([until('w', 'job', [...third, { on: 'response', from: '', assertion: { type: 'status', op: 'equals', value: '500' } }]), v('ok'), n('e', 'end', { values: [{ name: 'got', value: '{{ok}}' }] })], 's>w w.ready>ok ok>e');
  f.nodes.find((x) => x.id === 'ok').data = { name: 'ok', mode: 'response', from: 'w', pick: 'status' };
  const out = await go(f, [one('job', '/bad?ms=5', COUNT)]);
  assert.equal(out.status, 'passed', out.message);
  assert.equal(seen.urls.length, 3);
  const step = out.steps[1];
  assert.deepEqual([step.out, step.ok, step.message, step.rules.map((x) => x.passed)], ['ready', true, 'ready after 3 requests', [true, true]]);
  assert.equal(out.steps[2].value.text, '500');
}));

test('wait until: the time is over, a request that cannot be sent, a stop', () => withSlow(async ({ one, go, seen }) => {
  const never = [{ on: 'variable', name: 'done', op: 'exists' }];
  const items = [one('job', '/job?ms=5'), { id: 'gone', name: 'gone', request: { method: 'GET', url: { raw: 'http://127.0.0.1:1/' } } }];
  const loose = await go(flow([until('w', 'job', never, { timeout: 700 })], 's>w'), items);
  assert.deepEqual([loose.status, loose.message], ['failed', '"job" failed: not ready after 0.7 s and 3 requests']);
  const linked = await go(flow([until('w', 'job', never, { timeout: 500 }), n('e', 'end')], 's>w w.timeout>e'), items);
  assert.deepEqual([linked.status, linked.steps[1].out, linked.steps[1].ok], ['passed', 'timeout', false]);
  const lost = await go(flow([until('w', 'gone', never, { timeout: 500 }), n('e', 'end')], 's>w w.failure>e'), items);
  assert.deepEqual([lost.status, lost.steps[1].out], ['passed', 'failure']);
  // a domain that is not allowed is not asked again
  const before = Date.now();
  const refused = await go(flow([until('w', 'job', never, { timeout: 5000 })], 's>w'), items, { allowedDomains: { c1: ['example.test'] } });
  assert.equal(refused.steps[1].out, 'failure');
  assert.ok(Date.now() - before < 2000);
  seen.urls.length = 0;
  const runState = { paused: false, stopped: false };
  setTimeout(() => { runState.stopped = true; }, 200);
  assert.equal((await go(flow([until('w', 'job', never, { timeout: 60000 })], 's>w'), items, {}, { runState })).status, 'stopped');
  assert.equal(seen.urls.length, 1);
}));

test('wait until: no answer is not ready, a slow answer does not go past the time, a skip and a stop are told', () => withSlow(async ({ one, go }) => {
  const body = [{ on: 'response', from: '', assertion: { type: 'body', op: 'not-contains', value: 'pending' } }];
  const gone = { id: 'gone', name: 'gone', request: { method: 'GET', url: { raw: 'http://127.0.0.1:1/' } } };
  assert.equal((await go(flow([until('w', 'gone', body, { timeout: 500 })], 's>w'), [gone])).steps[1].out, 'failure');
  assert.equal((await go(flow([until('w', 'job', body, { timeout: 5000 })], 's>w'), [one('job', '/job')], { allowedDomains: { c1: ['example.test'] } })).steps[1].out, 'failure');
  const before = Date.now();
  const slow = await go(flow([until('w', 'job', body, { timeout: 500 })], 's>w'), [{ ...one('job', '/job?ms=6000'), request: { ...one('job', '/job?ms=6000').request, requestSettings: { timeout: 0 } } }]);
  assert.equal(slow.steps[1].out, 'failure');
  assert.ok(Date.now() - before < 3000);
  const skip = { ...one('job', '/job'), event: [script('prerequest', 'apx.execution.skipRequest();')] };
  const skipped = await go(flow([until('w', 'job', [{ on: 'response', from: '', assertion: { type: 'status', op: 'class', value: '2xx' } }], { timeout: 5000 })], 's>w'), [skip]);
  assert.deepEqual([skipped.status, skipped.steps[1].out], ['passed', 'ready']);
  const never = [{ on: 'variable', name: 'done', op: 'exists' }];
  const out = await go(flow([par('p'), r('x', 'bad'), until('w', 'job', never, { timeout: 60000 })], 's>p p.b1>x p.b2>w'), [one('bad', '/bad?ms=150'), one('job', '/job?ms=5')]);
  const step = out.steps.find((x) => x.nodeId === 'w');
  assert.deepEqual([out.status, step.out, step.message], ['failed', null, 'the run ended before it was ready']);
}));

test('wait until: the limit counts for redirects, a slow body and a slow script; one token serves for all', async () => {
  let tokens = 0;
  let sent = 0;
  const srv = http.createServer((q, res) => {
    if (q.url === '/token') { tokens++; res.setHeader('content-type', 'application/json'); return res.end('{"access_token":"t","expires_in":3600}'); }
    sent++;
    if (q.url === '/drip') { const drip = setInterval(() => res.write('x'), 200); res.on('close', () => clearInterval(drip)); return undefined; }
    if (q.url === '/hop') return setTimeout(() => { res.writeHead(302, { location: '/hop' }); res.end(); }, 400);
    return res.end('{}');
  });
  await new Promise((r2) => srv.listen(0, '127.0.0.1', r2));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const never = [{ on: 'variable', name: 'done', op: 'exists' }];
  const go = (path, timeout, more = {}, event) => executePreparedFlowRun(prepareFlowRun({ flow: flow([until('w', 'job', never, { timeout })], 's>w'), collections: [{ _id: 'c1', info: { name: 'S' }, item: [{ id: 'job', name: 'job', request: { method: 'GET', url: { raw: url + path }, ...more }, ...(event ? { event } : {}) }] }] }));
  try {
    for (const args of [['/drip', 600], ['/hop', 600], ['/x', 600, {}, [script('prerequest', `apx.sendRequest('${url}/drip', () => {});`)]]]) {
      const before = Date.now();
      const out = await go(...args);
      assert.equal(out.steps[1].out, 'failure', args[0]);
      assert.match(out.steps[1].message, /No answer within/);
      assert.ok(Date.now() - before < 4500, `${args[0]} ${Date.now() - before}`);
    }
    // a request that is given up does not undo what another branch wrote
    const both = flow([par('p', { onFailure: 'wait' }), n('d', 'script', { collectionId: 'c1', script: 'apx.environment.set("jobId", "7");' }), until('w', 'job', never, { timeout: 500 }), n('e', 'end', { message: '[{{jobId}}]' })], 's>p p.b1>d p.b2>w p.failure>e');
    const kept = await executePreparedFlowRun(prepareFlowRun({ flow: both, collections: [{ _id: 'c1', info: { name: 'S' }, item: [{ id: 'job', name: 'job', request: { method: 'GET', url: { raw: `${url}/x` } }, event: [script('prerequest', `apx.environment.set("jobId", "8"); apx.sendRequest('${url}/drip', () => {});`)] }] }] }));
    assert.equal(kept.message, '[7]');
    sent = 0;
    await go('/x', 1200, { auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials', tokenUrl: `${url}/token`, clientId: 'a', clientSecret: 'b' } } });
    assert.deepEqual([tokens, sent > 2], [1, true]);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('wait until: the time another branch takes for its step does not count', () => withSlow(async ({ one, go }) => {
  const runState = { paused: false, stopped: false };
  const f = flow([par('p', { onFailure: 'wait' }), until('w', 'job', third, { timeout: 900 }), r('x', 'slow')], 's>p p.b1>w p.b2>x');
  const going = go(f, [one('job', '/job?ms=5', COUNT), one('slow', '/slow?ms=1500')], {}, { runState });
  runState.step = 'running'; // that of another lane
  setTimeout(() => { runState.step = undefined; }, 1300);
  const out = await going;
  assert.equal(out.steps.find((x) => x.nodeId === 'w').out, 'ready', out.message);
}));

test('wait until: a gRPC stream that stays open is read when it sent something, and is no answer otherwise', async () => {
  const { startServer, PROTO } = require('./grpc-helpers');
  const srv = await startServer();
  const rules = [{ on: 'response', from: '', assertion: { type: 'body', op: 'not-contains', value: 'pending' } }];
  const go = (from) => executePreparedFlowRun(prepareFlowRun({ flow: flow([until('w', 'job', rules, { timeout: 700 })], 's>w'), collections: [{ _id: 'c1', info: { name: 'S' }, item: [{ id: 'job', name: 'job', request: { method: 'GRPC', requestType: 'grpc', url: '', grpc: { target: `127.0.0.1:${srv.port}`, tls: { mode: 'none' }, proto: { source: PROTO }, service: 'demo.Greeter', method: 'Countdown', message: `{ "from": ${from} }`, metadata: [] } } }] }] }));
  try {
    assert.equal((await go(-2)).steps[1].out, 'ready');
    assert.equal((await go(-1)).steps[1].out, 'failure');
  } finally { srv.forceStop(); }
});

test('wait until: a last sending without an answer does not take the place of the answer before', async () => {
  let sent = 0;
  const srv = http.createServer((q, res) => { if (++sent === 1) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"state":"pending"}'); } });
  await new Promise((r2) => srv.listen(0, '127.0.0.1', r2));
  try {
    const f = flow([until('w', 'job', [{ on: 'variable', name: 'done', op: 'exists' }], { timeout: 700 }), n('v', 'variable', { name: 'state', mode: 'response', from: 'w', path: 'state' }), n('e', 'end', { message: '{{state}}' })], 's>w w.timeout>v v>e');
    const out = await executePreparedFlowRun(prepareFlowRun({ flow: f, collections: [{ _id: 'c1', info: { name: 'S' }, item: [{ id: 'job', name: 'job', request: { method: 'GET', url: { raw: `http://127.0.0.1:${srv.address().port}/` } } }] }] }));
    assert.deepEqual([out.status, out.message, sent, out.steps[1].out, out.steps[1].result.status], ['passed', 'pending', 2, 'timeout', 200]);
    assert.match(out.steps[1].message, /not ready after 0.7 s and 2 requests \(the last one: No answer within/);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('wait until: the time spent waiting for a free place does not count', () => withSlow(async ({ one, go }) => {
  const f = flow([par('p', { onFailure: 'wait' }), until('w', 'job', third, { timeout: 1200 }), n('l', 'loop', { mode: 'count', count: '20', together: 10 }), r('x', 'slow')], 's>p p.b1>w p.b2>l l>x');
  const out = await go(f, [one('job', '/job?ms=5', COUNT), one('slow', '/slow?ms=1500')]);
  assert.equal(out.steps.find((x) => x.nodeId === 'w').out, 'ready', out.message);
}));

test('a request nobody waits for any more does not reach the database', () => withSlow(async ({ one }) => {
  const { executeRequest } = require('../src/request-engine');
  const queries = [];
  const url = one('x', '/x?ms=1500').request.url.raw;
  const item = { id: 'q', name: 'q', request: { method: 'POSTGRESQL', requestType: 'sql', url: { raw: '' }, sql: { connectionId: 'd', query: 'DELETE FROM t' } }, event: [script('prerequest', `apx.sendRequest('${url}', () => {});`)] };
  const send = (maxTimeout) => executeRequest(item, { maxTimeout, dbQueryFn: async (_id, sql) => { queries.push(sql); return { rows: [], columns: [], rowCount: 0 }; } });
  assert.match((await send(300)).error, /No answer within 300 ms/);
  assert.deepEqual(queries, []);
  assert.equal((await send(8000)).error, null);
  assert.deepEqual(queries, ['DELETE FROM t']);
}));

test('with the variables, the secrets a run receives are told before the step that has them', async () => {
  const events = [];
  const set = (id, value) => n(id, 'variable', { name: 'x', mode: 'value', value });
  const f = flow([set('v', '1'), r('b', 'fresh')], 's>v v>b');
  const cols = collections();
  cols[0].item.push(req('fresh', '/x', { auth: { type: 'noauth' } }, [script('test', 'apx.environment.set("pass", "fresh-from-login");')]));
  const prepared = () => prepareFlowRun({ flow: f, collections: cols, environment: { pass: 'pa55-word' }, secretKeys: ['pass'] });
  await executePreparedFlowRun(prepared(), { tellVariables: true, onEvent: (event, data) => events.push([event, data]) });
  const at = events.findIndex(([event, data]) => event === 'secrets' && data.values.includes('fresh-from-login'));
  const step = events.findIndex(([event, data]) => event === 'step-end' && data.nodeId === 'b');
  assert.ok(at >= 0 && at < step);
  assert.equal(events.flatMap(([event, data]) => (event === 'secrets' ? data.values : [])).filter((v) => v === 'fresh-from-login').length, 1);
  events.length = 0;
  await executePreparedFlowRun(prepared(), { onEvent: (event) => events.push(event) });
  assert.ok(!events.includes('secrets'));
});

test('wait until: the time of a pause does not count', () => withSlow(async ({ one, go, seen }) => {
  const runState = { paused: false, stopped: false };
  setTimeout(() => { runState.paused = true; setTimeout(() => { runState.paused = false; }, 900); }, 100);
  const out = await go(flow([until('w', 'job', third, { timeout: 1500 })], 's>w'), [one('job', '/job?ms=5', COUNT)], {}, { runState });
  assert.equal(out.status, 'passed', out.message);
  assert.equal(seen.urls.length, 3);
}));

test('switch: the first case that is true wins, on a text, a variable or a part of a response; else "other"', async () => {
  const c = (id, op, value, name) => ({ id, op, value, ...(name ? { name } : {}) });
  const go = async (data, payload = {}) => {
    const out = await run(flow([r('a', 'login'), n('w', 'switch', data)], 's>a a>w'), payload);
    assert.equal(out.status, 'passed', out.message);
    return [out.steps[2].out, out.steps[2].message];
  };
  const env = { environment: { state: 'paid', n: '12', big: '150', empty: '' } };
  const words = [c('c3', 'equals', 'paid', 'Paid'), c('c1', 'contains', 'ai'), c('c2', 'equals', 'late')];
  assert.deepEqual(await go({ value: '{{state}}', cases: words }, env), ['c3', 'paid → Paid']);
  assert.deepEqual(await go({ value: '{{state}}', cases: [words[1], words[0]] }, env), ['c1', 'paid → contains ai']);
  assert.deepEqual(await go({ value: 'x-{{state}}', cases: [words[0], words[2]] }, env), ['other', 'x-paid → other']);
  assert.deepEqual(await go({ value: '{{big}}', cases: [c('c1', 'lt', '{{n}}'), c('c2', 'gte', '{{n}}')] }, env), ['c2', '150 → ≥ {{n}}']);
  assert.deepEqual(await go({ value: '{{state}}', cases: [c('c1', 'gt', '5'), c('c2', 'not-equals', '')] }, env), ['c2', 'paid → not empty']);
  assert.deepEqual(await go({ value: '{{empty}}', cases: [c('c1', 'equals', '')] }, env), ['c1', '(empty) → empty']);
  assert.deepEqual(await go({ value: '{{nobody}}', cases: [c('c1', 'contains', 'body'), c('c2', 'not-equals', 'x')] }, env), ['other', '{{nobody}} is not set → other']);
  const read = (more, ...cases) => go({ mode: 'response', from: 'a', ...more, cases });
  assert.equal((await read({ path: 'items[1].id' }, c('c1', 'equals', '7'), c('c2', 'equals', '8')))[0], 'c2');
  assert.equal((await read({ path: 'id' }, c('c1', 'equals', '12345678901234567890')))[0], 'c1');
  assert.equal((await read({ pick: 'status' }, c('c1', 'gte', '400'), c('c2', 'lt', '300')))[0], 'c2');
  assert.equal((await read({ pick: 'header', header: 'X-Next' }, c('c1', 'equals', 'page2')))[0], 'c1');
  // as in a Condition: a number whatever the spaces around it, an object however it is written, the text of a body
  assert.equal((await read({ path: 'items[0].id' }, c('c1', 'equals', '7 ')))[0], 'c1');
  assert.equal((await read({ path: 'items[0]' }, c('c1', 'equals', '{"name": "a", "id": 7}')))[0], 'c1');
  assert.equal((await read({ path: 'items[0]' }, c('c1', 'contains', '"name":"a"')))[0], 'c1');
  assert.equal((await read({ pick: 'body' }, c('c2', 'equals', 'x'), c('c1', 'contains', 't0k')))[0], 'c1');
  assert.equal((await read({ pick: 'body' }, c('c1', 'not-equals', 'x')))[0], 'c1');
  assert.deepEqual(await go({ value: '{"a":"b"}', cases: [c('c1', 'contains', '"b"')] }), ['c1', '{"a":"b"} → contains "b"']);
  assert.equal((await go({ value: '["ab"]', cases: [c('c1', 'contains', 'a'), c('c2', 'contains', 'ab')] }))[0], 'c2');
  assert.deepEqual(await read({ path: 'nope' }, c('c1', 'not-equals', 'x')), ['other', '"nope" is not in the response → other']);
});

test('switch: a link goes with its case, and a secret is neither shown nor told by the case it is equal to', async () => {
  const cases = [{ id: 'c1', op: 'equals', value: 'no' }, { id: 'c2', op: 'equals', value: 's3cret-key' }];
  const f = flow([n('w', 'switch', { value: '{{apiKey}}', cases }), n('y', 'end', { message: 'yes' }), n('z', 'end', { status: 'failure', message: 'other' })], 's>w w.c2>y w.other>z');
  const secret = { environment: { apiKey: 's3cret-key', pin: '42' }, secretKeys: ['apiKey', 'pin'] };
  const out = await run(f, secret);
  assert.deepEqual([out.message, out.steps[1].message], ['yes', '•••••• → case 2']);
  f.nodes[1].data.cases = [cases[1], cases[0]];
  assert.equal((await run(f, secret)).message, 'yes');
  f.nodes[1].data = { value: '{{pin}}', cases: [{ id: 'c2', op: 'equals', value: '42' }] };
  assert.equal((await run(f, secret)).steps[1].message, '•••••• → case 1');
  f.nodes[1].data = { value: 'x', cases: [{ id: 'c2', op: 'equals', value: '{{apiKey}}' }] };
  assert.equal((await run(f, secret)).message, 'other');
});

/** The path of the cleanup, next to that of the flow: "k>x" starts it. */
const cleaned = (nodes, text) => { FIRST.cleanup = 'next'; FIRST.end = 'none'; return flow([n('k', 'cleanup'), ...nodes], text); };
const said = (name) => n(`say-${name}`, 'variable', { name, value: '{{flowStatus}} {{made}}' });

test('cleanup: runs after a success, a failure, an End block and a limit, with the variables of the flow', async () => {
  const made = n('v', 'variable', { name: 'made', value: '7' });
  const after = async (nodes, text, options) => {
    const out = await run(cleaned([made, said('x'), ...nodes], `s>v k>say-x ${text}`), {}, options);
    const last = out.steps.at(-1);
    assert.deepEqual([last.nodeId, last.path, out.cleanup], ['say-x', [{ nodeId: 'k', cleanup: true }], { status: 'passed' }]);
    assert.deepEqual(out.steps.at(-2).path, []);
    return [out.status, last.value.text, out.message];
  };
  assert.deepEqual(await after([], ''), ['passed', 'passed 7', '']);
  assert.deepEqual(await after([r('m', 'missing')], 'v>m'), ['failed', 'failed 7', '"missing" failed: status 404']);
  assert.deepEqual(await after([n('e', 'end', { status: 'failure', message: 'no' })], 'v>e'), ['failed', 'failed 7', 'no']);
  assert.match((await after([n('c', 'condition', { rules: [{ on: 'variable', name: 'made', op: 'exists' }] })], 'v>c c>v'))[2], /stopped after 1000 steps/);
  assert.match((await after([n('d', 'delay', { ms: 200 }), n('d2', 'delay', { ms: 1 })], 'v>d d>d2', { maxRuntimeMs: 100 }))[2], /ran for more than/);
  assert.equal((await run(cleaned([made], 's>v'))).cleanup, undefined);
});

test('cleanup: a block that fails does not keep the next ones from running, and makes a flow that had passed fail', async () => {
  const chain = [r('m', 'missing'), n('v', 'variable', { name: 'x', mode: 'response', path: 'nope' }), n('l', 'loop', { mode: 'variable', variable: 'none' }), n('p', 'parallel', { branches: 2 }), r('a', 'missing'), r('b', 'login'), r('z', 'me')];
  const links = 'k>m m>v v>l l.done>p p.b1>a p.b2>b p.done>z';
  const out = await run(cleaned([...chain, n('d', 'delay', { ms: 0 })], `s>d ${links}`));
  assert.deepEqual([out.status, out.cleanup.status, out.message], ['failed', 'failed', 'The cleanup failed: "missing": status 404 (4 failures)']);
  assert.equal(out.steps.find((x) => x.step === out.failedStep).nodeId, 'm');
  assert.deepEqual(calls.map((c) => c.split(' ')[1]).sort(), ['/login', '/me', '/missing', '/missing']);
  // the flow had failed: that is what is said first
  const before = await run(cleaned([...chain, r('bad', 'missing')], `s>bad ${links}`));
  assert.deepEqual([before.message, before.cleanup.status], ['"missing" failed: status 404', 'failed']);
  assert.equal(before.steps.find((x) => x.step === before.failedStep).nodeId, 'bad');
  // a failure that is taken care of is none; an End block ends the cleanup, not the flow
  const handled = await run(cleaned([r('m', 'missing'), n('e', 'end', { message: 'ok' }), n('d', 'delay', { ms: 0 })], 's>d k>m m.failure>e'));
  assert.deepEqual([handled.status, handled.message, handled.cleanup.status], ['passed', '', 'passed']);
  const ends = await run(cleaned([n('e', 'end', { status: 'failure', message: 'left things' }), n('d', 'delay', { ms: 0 })], 's>d k>e'));
  assert.deepEqual([ends.status, ends.message], ['failed', 'The cleanup failed: left things']);
});

test('cleanup: a Stop starts it, even from a pause; a second one cuts it', async () => {
  const f = cleaned([n('d', 'delay', { ms: 5000 }), said('x'), n('w', 'delay', { ms: 300 }), r('z', 'me')], 's>d k>say-x say-x>w w>z');
  const go = async (state, on) => { const runState = { paused: false, stopped: false, step: null, ...state }; return run(f, {}, { runState, onEvent: (event, data) => on(runState, event, data) }); };
  const once = await go({}, (state, event, data) => { if (event === 'step-start' && data.nodeId === 'd') setTimeout(() => stopFlow(state), 20); });
  assert.deepEqual([once.status, once.cleanup.status, trail(once), once.steps.find((x) => x.nodeId === 'say-x').value.text], ['stopped', 'passed', 's:next d:next k:next say-x:next w:next z:success', 'stopped {{made}}']);
  const paused = await go({ breakpoints: { f: ['d', 'z'] } }, (state, event) => { if (event === 'paused') setTimeout(() => stopFlow(state), 20); });
  assert.deepEqual([paused.status, trail(paused)], ['stopped', 's:next k:next say-x:next w:next z:success']);
  calls.length = 0;
  const twice = await go({}, (state, event, data) => { if (event === 'step-start' && ['d', 'w'].includes(data.nodeId)) setTimeout(() => stopFlow(state), 20); });
  assert.deepEqual([twice.status, twice.cleanup, calls], ['stopped', { status: 'stopped', message: 'The cleanup was stopped' }, []]);
  // the flow had passed: one is enough while the cleanup runs
  const quick = cleaned([n('d', 'delay', { ms: 0 }), n('w', 'delay', { ms: 5000 })], 's>d k>w');
  const state = { paused: false, stopped: false };
  const cut = await run(quick, {}, { runState: state, onEvent: (event, data) => { if (event === 'step-start' && data.nodeId === 'w') setTimeout(() => stopFlow(state), 20); } });
  assert.deepEqual([cut.status, cut.message], ['stopped', 'The cleanup was stopped']);
  // stopped before its first block: nothing to clean
  assert.deepEqual((await run(quick, {}, { runState: { paused: false, stopped: true } })).steps, []);
});

test('cleanup: its own limits; a request does not outlive them', async () => {
  const round = cleaned([n('d', 'delay', { ms: 0 }), n('a', 'delay', { ms: 0 }), n('c', 'condition', { rules: [{ on: 'variable', name: 'flowStatus', op: 'exists' }] })], 's>d k>a a>c c>a');
  assert.equal((await run(round)).message, 'The cleanup failed: it was stopped after 100 steps');
  const from = Date.now();
  const late = await run(cleaned([n('d', 'delay', { ms: 0 }), n('w', 'delay', { ms: 5000 })], 's>d k>w'), {}, { maxCleanupMs: 100 });
  assert.match(late.message, /The cleanup failed: it ran for more than 2 minutes/);
  assert.ok(Date.now() - from < 2000);
});

test('cleanup: a Stop ends the step by step in the cleanup of a flow it runs, and what that cleanup left is told', async () => {
  const inner = { ...cleaned([n('d', 'delay', { ms: 0 }), n('w', 'delay', { ms: 150 }), r('m', 'missing'), r('z', 'me')], 's>d k>w w>m m>z'), id: 'in', name: 'In' };
  const outer = flow([n('f1', 'flow', { flowId: 'in' })], 's>f1');
  const state = { paused: false, stopped: false, step: null, breakpoints: { in: ['w'] } };
  const pauses = [];
  const out = await run(outer, { flows: [inner] }, { runState: state, onEvent: (event, data) => {
    if (event === 'paused') { pauses.push(data.nodeId); setTimeout(() => { state.step = 'asked'; state.paused = false; }, 10); }
    if (event === 'step-start' && data.nodeId === 'w') setTimeout(() => stopFlow(state), 20);
  } });
  assert.deepEqual([pauses, out.status, out.message, calls.length], [['w'], 'stopped', 'Stopped', 2]);
  assert.deepEqual(out.cleanup, { status: 'failed', message: 'The cleanup of "In" failed: "missing": status 404' });
  assert.equal(out.steps.find((x) => x.nodeId === 'f1').ok, false);
});

test('cleanup: those of the flows it runs do not use up its own', async () => {
  const chain = Array.from({ length: 25 }, (_, i) => n(`v${i}`, 'variable', { name: 'x', value: '1' }));
  const inner = { ...cleaned([n('d', 'delay', { ms: 0 }), ...chain], `s>d k>v0 ${chain.slice(1).map((_, i) => `v${i}>v${i + 1}`).join(' ')}`), id: 'in', name: 'In' };
  const out = await run(cleaned([n('l', 'loop', { mode: 'count', count: '250', max: 300 }), n('f1', 'flow', { flowId: 'in' }), r('z', 'me')], 's>l l.each>f1 k>z'), { flows: [inner] });
  assert.match(out.message, /the cleanups of the flows it runs took more than 5000 steps/);
  assert.deepEqual([out.cleanup, calls.length], [{ status: 'passed' }, 1]);
});

test('cleanup: a flow that runs another: each has its own, in the order they end', async () => {
  FIRST.cleanup = 'next';
  const inner = { ...cleaned([r('m', 'missing'), r('ki', 'login')], 's>m k>ki'), id: 'in', name: 'In' };
  const outer = (more = [], text = '') => cleaned([n('f1', 'flow', { flowId: 'in' }), r('ko', 'me'), ...more], `s>f1 k>ko ${text}`);
  const out = await run(outer(), { flows: [inner] });
  assert.deepEqual([out.status, out.message], ['failed', '"In" failed: "missing" failed: status 404'.replace('In', 'Flow')]);
  assert.deepEqual(calls.map((c) => c.split(' ')[1]), ['/missing', '/login', '/me']);
  // stopped inside: both
  calls.length = 0;
  const slow = { ...cleaned([n('d', 'delay', { ms: 5000 }), r('ki', 'login')], 's>d k>ki'), id: 'in', name: 'In' };
  const runState = { paused: false, stopped: false };
  const stopped = await run(outer(), { flows: [slow] }, { runState, onEvent: (event, data) => { if (event === 'step-start' && data.nodeId === 'd') setTimeout(() => stopFlow(runState), 20); } });
  assert.deepEqual([stopped.status, calls.map((c) => c.split(' ')[1])], ['stopped', ['/login', '/me']]);
  // it passed, its cleanup did not: its block fails
  const dirty = { ...cleaned([n('d', 'delay', { ms: 0 }), r('ki', 'missing')], 's>d k>ki'), id: 'in', name: 'In' };
  const failed = await run(outer([n('y', 'end', { message: 'handled' })], 'f1.failure>y'), { flows: [dirty] });
  assert.deepEqual([failed.status, failed.message, failed.steps.find((x) => x.nodeId === 'f1').message], ['passed', 'handled', 'The cleanup failed: "missing": status 404']);
});
