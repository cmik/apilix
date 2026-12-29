'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { sanitizeAssertions, readAssertions, evaluateAssertions, describeAssertion, parsePath, readPath, MAX_ASSERTIONS } = require('../src/assertions');
const { prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');
const { executeRequest } = require('../src/request-engine');
const { summarizeRun } = require('../src/runner-reporters');

const response = {
  status: 201,
  headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': 'abc', 'set-cookie': ['a=1', 'b=2'] },
  body: JSON.stringify({ data: { id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', name: 'Ada', age: 36, tags: ['a', 'b'], active: true, none: null, email: 'ada@x.io', nested: { k: 1 } }, items: [{ id: 1 }, { id: 2 }] }),
  responseTime: 120,
};
const run = (assertions, res = response, options) => evaluateAssertions(assertions, res, options);
const one = (a, res, options) => run([a], res, options)[0];
const passes = (a, res, options) => { const r = one(a, res, options); assert.equal(r.passed, true, `${r.name}: ${r.error}`); };
const fails = (a, pattern, res, options) => { const r = one(a, res, options); assert.equal(r.passed, false, r.name); assert.match(r.error, pattern); };

test('parsePath reads dotted paths, indexes, quoted keys and $; rejects the rest', () => {
  assert.deepEqual(parsePath('data.id'), ['data', 'id']);
  assert.deepEqual(parsePath('$.items[0].id'), ['items', 0, 'id']);
  assert.deepEqual(parsePath('[0].x'), [0, 'x']);
  assert.deepEqual(parsePath('a["b c"].d'), ['a', 'b c', 'd']);
  assert.deepEqual(parsePath("a['x.y']"), ['a', 'x.y']);
  assert.deepEqual(parsePath('$'), []);
  for (const bad of ['', '  ', 'a..b', 'a[', 'a[x]', 'a[-1]', 'a b[0]c', '.', 'a.', 'a[0]b']) assert.equal(parsePath(bad), null, JSON.stringify(bad));
});

test('readPath never walks the prototype chain', () => {
  const data = { a: { b: 1 } };
  assert.deepEqual(readPath(data, ['a', 'b']), { found: true, value: 1 });
  for (const steps of [['__proto__'], ['constructor'], ['a', 'constructor'], ['toString'], ['a', 'b', 'x'], ['a', 0]]) {
    assert.equal(readPath(data, steps).found, false, JSON.stringify(steps));
  }
  assert.equal(readPath([1], [1]).found, false);
});

test('sanitize drops what cannot work and caps the list', () => {
  const clean = sanitizeAssertions([
    { type: 'status', op: 'equals', value: 200 },
    { type: 'status', op: 'in', value: '200, 201, 700, x' },
    { type: 'status', op: 'in', value: [] },
    { type: 'header', op: 'exists' },                       // no name
    { type: 'header', op: 'exists', name: ' ETag ' },
    { type: 'json', op: 'exists', path: 'a..b' },           // bad path
    { type: 'json', op: 'equals', path: 'a' },              // no value
    { type: 'json', op: 'equals', path: 'a', value: { x: 1 } }, // object value
    { type: 'nope', op: 'equals', value: 1 },
    { type: 'body', op: 'regex', value: 'x' },
    null, 'x', 5,
  ]);
  assert.deepEqual(clean, [
    { type: 'status', op: 'equals', value: '200' },
    { type: 'status', op: 'in', value: [200, 201] },
    { type: 'header', op: 'exists', name: 'ETag' },
  ]);
  assert.deepEqual(sanitizeAssertions('x'), []);
  assert.equal(sanitizeAssertions(Array.from({ length: 500 }, () => ({ type: 'body', op: 'is-json' }))).length, MAX_ASSERTIONS);
  assert.deepEqual(readAssertions({ apilix: { assertions: [{ type: 'time', op: 'lt', value: 5 }] } }), [{ type: 'time', op: 'lt', value: '5' }]);
  assert.deepEqual(readAssertions({}), []);
  assert.deepEqual(readAssertions(null), []);
});

test('status, class and time', () => {
  passes({ type: 'status', op: 'equals', value: 201 });
  passes({ type: 'status', op: 'not-equals', value: 200 });
  passes({ type: 'status', op: 'in', value: [200, 201] });
  passes({ type: 'status', op: 'class', value: '2xx' });
  fails({ type: 'status', op: 'equals', value: 200 }, /Got status 201/);
  fails({ type: 'status', op: 'class', value: '4xx' }, /Got status 201/);
  fails({ type: 'status', op: 'class', value: '2' }, /Got status/);
  passes({ type: 'time', op: 'lt', value: 500 });
  passes({ type: 'time', op: 'lte', value: 120 });
  fails({ type: 'time', op: 'lt', value: 120 }, /Took 120 ms/);
  fails({ type: 'time', op: 'lt', value: 'fast' }, /not a number/);
});

test('headers: case-insensitive name, multiple values joined', () => {
  passes({ type: 'header', op: 'exists', name: 'Content-Type' });
  passes({ type: 'header', op: 'not-exists', name: 'x-missing' });
  passes({ type: 'header', op: 'contains', name: 'content-type', value: 'json' });
  passes({ type: 'header', op: 'starts-with', name: 'content-type', value: 'application/' });
  passes({ type: 'header', op: 'equals', name: 'x-request-id', value: 'abc' });
  passes({ type: 'header', op: 'not-equals', name: 'x-request-id', value: 'zzz' });
  passes({ type: 'header', op: 'equals', name: 'set-cookie', value: 'a=1, b=2' });
  fails({ type: 'header', op: 'exists', name: 'x-missing' }, /missing/);
  fails({ type: 'header', op: 'not-exists', name: 'x-request-id' }, /present/);
  fails({ type: 'header', op: 'equals', name: 'x-request-id', value: 'zzz' }, /Got "abc"/);
  fails({ type: 'header', op: 'contains', name: 'x-missing', value: 'a' }, /missing/);
});

test('body', () => {
  passes({ type: 'body', op: 'is-json' });
  passes({ type: 'body', op: 'contains', value: '"Ada"' });
  passes({ type: 'body', op: 'not-contains', value: 'Grace' });
  passes({ type: 'body', op: 'not-empty' });
  passes({ type: 'body', op: 'is-empty' }, { ...response, body: '  ' });
  passes({ type: 'body', op: 'equals', value: 'pong' }, { ...response, body: 'pong' });
  fails({ type: 'body', op: 'is-json' }, /not valid JSON/, { ...response, body: '<html>' });
  fails({ type: 'body', op: 'contains', value: 'Grace' }, /not found/);
  fails({ type: 'body', op: 'is-empty' }, /characters/);
  fails({ type: 'body', op: 'not-empty' }, /empty/, { ...response, body: '' });
  fails({ type: 'body', op: 'contains', value: 'x' }, /not found/, { status: 200 });
});

test('json: existence, equality across types, comparison, type, length, contains, format', () => {
  const j = (path, op, value) => ({ type: 'json', path, op, ...(value === undefined ? {} : { value }) });
  passes(j('data.id', 'exists'));
  passes(j('$.data.none', 'exists'));
  passes(j('data.missing', 'not-exists'));
  passes(j('data.name', 'equals', 'Ada'));
  passes(j('data.age', 'equals', '36'));
  passes(j('data.active', 'equals', 'true'));
  passes(j('data.none', 'equals', 'null'));
  passes(j('data.nested', 'equals', '{ "k": 1 }'));
  passes(j('data.tags', 'equals', '["a","b"]'));
  passes(j('data.name', 'not-equals', 'Grace'));
  passes(j('data.age', 'gt', 30));
  passes(j('data.age', 'gte', 36));
  passes(j('data.age', 'lt', 40));
  passes(j('data.age', 'lte', 36));
  passes(j('data.name', 'type', 'string'));
  passes(j('data.tags', 'type', 'array'));
  passes(j('data.nested', 'type', 'object'));
  passes(j('data.none', 'type', 'null'));
  passes(j('items', 'length-equals', 2));
  passes(j('items', 'length-gt', 1));
  passes(j('data.name', 'length-lt', 4));
  passes(j('data.nested', 'length-equals', 1));
  passes(j('data.name', 'contains', 'da'));
  passes(j('data.tags', 'contains', 'b'));
  passes(j('data.tags', 'not-contains', 'z'));
  passes(j('data.id', 'format', 'uuid'));
  passes(j('data.email', 'format', 'email'));
  passes(j('items[1].id', 'equals', '2'));

  fails(j('data.name', 'equals', 'Grace'), /Got "Ada"/);
  fails(j('data.age', 'equals', '37'), /Got 36/);
  fails(j('data.missing', 'exists'), /not found/);
  fails(j('data.missing', 'equals', 'x'), /not found/);
  fails(j('data.name', 'gt', 3), /not a number/);
  fails(j('data.age', 'gt', 'big'), /not a number/);
  fails(j('data.age', 'type', 'string'), /Got a number/);
  fails(j('data.age', 'type', 'banana'), /not a JSON type/);
  fails(j('data.age', 'length-equals', 2), /no length/);
  fails(j('items', 'length-equals', 3), /length is 2/);
  fails(j('data.age', 'contains', '3'), /cannot be searched/);
  fails(j('data.tags', 'contains', 'z'), /not found/);
  fails(j('data.name', 'format', 'uuid'), /not a UUID/);
  fails(j('data.age', 'format', 'uuid'), /not a string/);
  fails(j('data.id', 'format', 'ssn'), /not a known format/);
  fails(j('data.id', 'exists'), /not valid JSON/, { ...response, body: 'not json' });
  // the prototype chain is not a path
  fails(j('data.constructor', 'exists'), /not found/);
  fails(j('__proto__', 'exists'), /not found/);
});

test('{{variables}} in expected values are resolved; unresolved ones just do not match', () => {
  const resolve = (t) => t.split('{{name}}').join('Ada').split('{{limit}}').join('40');
  passes({ type: 'json', path: 'data.name', op: 'equals', value: '{{name}}' }, response, { resolve });
  passes({ type: 'json', path: 'data.age', op: 'lt', value: '{{limit}}' }, response, { resolve });
  passes({ type: 'header', op: 'equals', name: 'x-request-id', value: 'abc' }, response, { resolve });
  passes({ type: 'body', op: 'contains', value: '{{name}}' }, response, { resolve });
  fails({ type: 'json', path: 'data.name', op: 'equals', value: '{{other}}' }, /Got "Ada"/, response, { resolve });
});

test('names are stable and readable; disabled assertions do not run; one broken input does not stop the others', () => {
  assert.equal(describeAssertion({ type: 'status', op: 'equals', value: '200' }), 'Status is 200');
  assert.equal(describeAssertion({ type: 'json', path: 'data.id', op: 'format', value: 'uuid' }), 'JSON data.id is uuid');
  assert.equal(describeAssertion({ type: 'header', name: 'ETag', op: 'exists' }), 'Header ETag exists');
  assert.equal(describeAssertion({ type: 'time', op: 'lt', value: '500' }), 'Response time under 500 ms');
  const out = run([
    { type: 'status', op: 'equals', value: 201 },
    { type: 'status', op: 'equals', value: 200, enabled: false },
    { type: 'garbage' },
    { type: 'body', op: 'is-json' },
  ]);
  assert.deepEqual(out.map(t => t.name), ['Status is 201', 'Body is JSON']);
  assert.ok(out.every(t => t.assertion === true));
  assert.deepEqual(run(undefined), []);
});

test('hostile input stays fast: huge paths, long strings, deep nesting', () => {
  const t0 = Date.now();
  assert.equal(parsePath('['.repeat(50000)), null);
  assert.equal(parsePath('a.'.repeat(50000)), null);
  const long = { ...response, body: JSON.stringify({ s: 'x'.repeat(2_000_000) }) };
  assert.equal(one({ type: 'json', path: 's', op: 'format', value: 'email' }, long).passed, false);
  assert.equal(one({ type: 'body', op: 'contains', value: 'y' }, long).passed, false);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

// ─── through the engine and the runner ───────────────────────────────────────

async function withApi(fn) {
  const state = { status: 200, body: { id: 7, name: 'Ada' } };
  const server = http.createServer((req, res) => {
    res.writeHead(state.status, { 'content-type': 'application/json', 'x-trace': 't1' });
    res.end(JSON.stringify(state.body));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, state); } finally { await new Promise(r => server.close(r)); }
}

const item = (base, assertions, extra = {}) => ({ id: 'r1', name: 'Get user', request: { method: 'GET', url: `${base}/u` }, apilix: { assertions }, ...extra });

test('executeRequest appends the assertions to the script tests of the request', async () => {
  await withApi(async (base) => {
    const scripted = item(base, [{ type: 'status', op: 'equals', value: 200 }, { type: 'json', path: 'name', op: 'equals', value: 'Grace' }], {
      event: [{ listen: 'test', script: { exec: ["apx.test('script test', () => apx.expect(apx.response.code).to.equal(200));"] } }],
    });
    const result = await executeRequest(scripted, { environment: {}, collectionVariables: {}, globals: {} });
    assert.deepEqual(result.testResults.map(t => [t.name, t.passed]), [['script test', true], ['Status is 200', true], ['JSON name equals "Grace"', false]]);
    assert.equal(result.testResults[2].assertion, true);
    assert.match(result.testResults[2].error, /Got "Ada"/);
  });
});

test('a request without assertions is untouched; an error response gets none', async () => {
  await withApi(async (base) => {
    const plain = await executeRequest({ id: 'p', name: 'p', request: { method: 'GET', url: `${base}/u` } }, { environment: {} });
    assert.ok(!(plain.testResults || []).some(t => t.assertion));
    const dead = await executeRequest(item('http://127.0.0.1:1', [{ type: 'status', op: 'equals', value: 200 }]), { environment: {} });
    assert.ok(dead.error);
    assert.ok(!(dead.testResults || []).some(t => t.assertion));
  });
});

test('expected values see environment, collection variables and the data row', async () => {
  await withApi(async (base) => {
    const a = [
      { type: 'json', path: 'name', op: 'equals', value: '{{who}}' },
      { type: 'json', path: 'id', op: 'equals', value: '{{row}}' },
      { type: 'header', op: 'equals', name: 'x-trace', value: '{{trace}}' },
    ];
    const result = await executeRequest(item(base, a), { environment: { who: 'Ada' }, collectionVariables: { trace: 't1' }, globals: {}, dataRow: { row: '7' } });
    assert.deepEqual(result.testResults.map(t => t.passed), [true, true, true]);
  });
});

test('in a run, assertions count as failures, trigger retries and bail, and are summarised', async () => {
  await withApi(async (base, api) => {
    const collection = { info: { name: 'A' }, item: [
      item(base, [{ type: 'status', op: 'equals', value: 200 }]),
      { id: 'r2', name: 'Second', request: { method: 'GET', url: `${base}/two` } },
    ] };
    const payload = { collection, environment: {}, collectionVariables: {}, globals: {} };

    const ok = await executePreparedCollectionRun(prepareCollectionRun(payload));
    assert.equal(summarizeRun(ok.iterations).failed, 0);
    assert.equal(summarizeRun(ok.iterations).passed, 1);

    api.status = 500;
    const bad = await executePreparedCollectionRun(prepareCollectionRun(payload));
    assert.equal(summarizeRun(bad.iterations).failed, 1);

    // retries: the assertion fails twice, then the API recovers; the retry sees the failure
    let calls = 0;
    api.status = 500;
    const flip = http.createServer((req, res) => { calls++; res.writeHead(calls < 3 ? 500 : 200); res.end('{}'); });
    await new Promise(r => flip.listen(0, '127.0.0.1', r));
    try {
      const retryBase = `http://127.0.0.1:${flip.address().port}`;
      const retried = await executePreparedCollectionRun(prepareCollectionRun({
        ...payload, maxRetries: 3, retryDelay: 0,
        collection: { info: { name: 'R' }, item: [item(retryBase, [{ type: 'status', op: 'equals', value: 200 }])] },
      }));
      assert.equal(calls, 3);
      assert.equal(retried.iterations[0].results[0].retryAttempts, 2);
      assert.equal(summarizeRun(retried.iterations).failed, 0);
    } finally { await new Promise(r => flip.close(r)); }

    // bail: the run stops at the first failed assertion
    const bailed = await executePreparedCollectionRun(prepareCollectionRun({ ...payload, bail: true }));
    assert.equal(bailed.iterations[0].results.length, 1);
  });
});

test('assertions read the response as it was sent, not as the engine displays it', async () => {
  const bodies = { '/str': '"hello"', '/obj': '{"id":7,"name":"Ada"}', '/bad': '{oops' };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(bodies[req.url]);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, assertions) => executeRequest({ id: p, name: p, request: { method: 'GET', url: `${base}${p}` }, apilix: { assertions } }, { environment: {} });
  try {
    // a JSON string scalar is shown unwrapped (hello) but is valid JSON on the wire
    const str = await get('/str', [{ type: 'body', op: 'is-json' }, { type: 'json', path: '$', op: 'equals', value: 'hello' }, { type: 'body', op: 'equals', value: '"hello"' }]);
    assert.deepEqual(str.testResults.map(t => t.passed), [true, true, true], JSON.stringify(str.testResults));
    // the engine re-indents JSON for display; the text compared is the compact one that was sent
    const obj = await get('/obj', [{ type: 'body', op: 'contains', value: '"id":7' }, { type: 'json', path: 'name', op: 'equals', value: 'Ada' }]);
    assert.deepEqual(obj.testResults.map(t => t.passed), [true, true]);
    assert.ok(obj.body.includes('  "id": 7'), 'the displayed body is still the indented one');
    // invalid JSON is still invalid, whatever the content type says
    const bad = await get('/bad', [{ type: 'body', op: 'is-json' }]);
    assert.equal(bad.testResults[0].passed, false);
    // the wire text is not part of the result a caller serialises or copies
    assert.deepEqual(Object.keys(str).filter(k => /wire/i.test(k)), []);
    assert.ok(!JSON.stringify(str).includes('wireText'));
  } finally { await new Promise(r => server.close(r)); }
});

test('the status and the time are compared with the value of a variable', () => {
  const resolve = (t) => t.replace('{{code}}', '201').replace('{{limit}}', '100');
  const check = (a) => evaluateAssertions([a], { status: 201, responseTime: 50 }, { resolve })[0].passed;
  assert.equal(check({ type: 'status', op: 'equals', value: '{{code}}' }), true);
  assert.equal(check({ type: 'status', op: 'not-equals', value: '{{code}}' }), false);
  assert.equal(check({ type: 'time', op: 'lt', value: '{{limit}}' }), true);
});
