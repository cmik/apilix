'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareFlowRun, executePreparedFlowRun } = require('../src/flow-runner');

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
    if (url.pathname === '/missing') return json(404, { error: 'none' });
    if (url.pathname === '/flaky') return json(++flaky < 3 ? 503 : 200, { n: flaky });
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
    req('reads', '/reads?e={{fromEnv}}&c={{fromColl}}', { auth: { type: 'noauth' } }),
  ] },
  { _id: 'c2', info: { name: 'Two' }, variable: [], item: [req('other', '/other?e={{fromEnv}}&c={{fromColl}}')] },
];
const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const r = (id, requestId, more = {}, collectionId = 'c1') => n(id, 'request', { collectionId, requestId, name: requestId, ...more });
/** "a>b" is the first output of a, "a.failure>b" a named one. */
const FIRST = { start: 'next', request: 'success', condition: 'true', loop: 'each', variable: 'next', delay: 'next' };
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
  assert.deepEqual(out.steps[4].loops, [{ nodeId: 'l', turn: 1, of: 2 }]);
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
  assert.deepEqual(out.steps.filter((s) => s.nodeId === 'o').map((s) => s.loops.map((x) => x.turn).join('.')), ['1.1', '1.2', '2.1', '2.2']);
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
