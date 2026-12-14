'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { executeRequest, setExecutorConfig } = require('../src/request-engine');
const { prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');
const { buildSchemaTest, schemaStatus } = require('../src/schema-link');
const { startServer, PROTO } = require('./grpc-helpers');

async function withServer(fn) {
  const s = await startServer();
  try { await fn(s); } finally { s.forceStop(); }
}

const grpcItem = (s, over = {}, events) => ({
  id: 'g1', name: 'Say hello',
  request: {
    method: 'GRPC', requestType: 'grpc', url: '',
    grpc: { target: `127.0.0.1:${s.port}`, tls: { mode: 'none' }, proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: '{ "name": "{{who}}" }', metadata: [{ key: 'x-token', value: '{{tok}}' }], ...over },
  },
  ...(events ? { event: events } : {}),
});
const ctx = { environment: { who: 'Ada', tok: 'T1' } };
const test_ = (code) => [{ listen: 'test', script: { exec: [code] } }];

test('unary: an HTTP-shaped result with protocol grpc, variables in message, metadata and target', async () => {
  await withServer(async (s) => {
    const r = await executeRequest(grpcItem(s), ctx);
    assert.equal(r.error, null);
    assert.equal(r.protocol, 'grpc');
    assert.equal(r.status, 200);
    assert.equal(r.statusText, 'OK');
    assert.equal(r.grpcCode, 0);
    assert.equal(r.grpcStatus, 'OK');
    assert.deepEqual(JSON.parse(r.body), { message: 'Hello Ada', big: '9007199254740993', raw: 'aGk=', mood: 'CALM' });
    assert.equal(r.headers['grpc-status'], '0');
    assert.equal(r.headers['x-trailer'], 'yes');
    assert.equal(r.headers['content-type'], 'application/json');
    assert.equal(r.resolvedUrl, `grpc://127.0.0.1:${s.port}/demo.Greeter/SayHello`);
    assert.equal(r.requestBody, '{ "name": "Ada" }');
    assert.equal(s.seen[0].metadata['x-token'], 'T1');
    assert.ok(r.responseTime >= 0);
  });
});

test('the target is a variable too', async () => {
  await withServer(async (s) => {
    const r = await executeRequest(grpcItem(s, { target: '{{host}}' }), { environment: { who: 'Ada', tok: 'x', host: `127.0.0.1:${s.port}` } });
    assert.equal(r.status, 200);
  });
});

test('test scripts see the message like a JSON response', async () => {
  await withServer(async (s) => {
    const item = grpcItem(s, {}, test_(`
      apx.test('status is 200', () => apx.expect(apx.response.code).to.equal(200));
      apx.test('json body', () => apx.expect(apx.response.json().message).to.equal('Hello Ada'));
    `));
    const r = await executeRequest(item, ctx);
    assert.ok(r.testResults.length >= 2, JSON.stringify(r.testResults));
    assert.ok(r.testResults.every(t => t.passed), JSON.stringify(r.testResults));
  });
});

test('a bearer token travels as the authorization metadata', async () => {
  await withServer(async (s) => {
    const item = grpcItem(s, { method: 'Echo', message: '{ "tags": ["a"] }' });
    item.request.auth = { type: 'bearer', bearer: [{ key: 'token', value: 'TOK', type: 'string' }] };
    const r = await executeRequest(item, ctx);
    assert.equal(JSON.parse(r.body).seen_auth, 'Bearer TOK');
  });
});

test('a gRPC error gets the matching HTTP status and a body with the code', async () => {
  await withServer(async (s) => {
    const r = await executeRequest(grpcItem(s, { method: 'Fail' }), ctx);
    assert.equal(r.error, null);
    assert.equal(r.status, 404);
    assert.equal(r.statusText, 'NOT_FOUND');
    assert.equal(r.grpcCode, 5);
    assert.deepEqual(JSON.parse(r.body), { code: 5, status: 'NOT_FOUND', message: 'no such user' });
    assert.equal(r.headers['grpc-message'], 'no such user');
    assert.equal(r.headers['x-why'], 'because');
  });
});

test('a server stream: the body is the array of messages', async () => {
  await withServer(async (s) => {
    const r = await executeRequest(grpcItem(s, { method: 'Countdown', message: '{ "from": 3 }' }), ctx);
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body).map(m => m.n), [3, 2, 1]);
    assert.equal(r.grpcStream, true);
    assert.equal(r.grpcMessageCount, 3);
  });
});

test('a server that cannot be reached is an error result, like a refused HTTP connection', async () => {
  const item = { id: 'x', name: 'x', request: { requestType: 'grpc', grpc: { target: '127.0.0.1:1', proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: '{}', timeoutMs: 2000 } } };
  const r = await executeRequest(item, {});
  assert.equal(r.protocol, 'grpc');
  assert.equal(r.status, 0);
  assert.match(r.error, /UNAVAILABLE/);
});

test('bad input is an error result with the reason', async () => {
  await withServer(async (s) => {
    for (const [over, re] of [[{ message: '{ not json' }, /not valid JSON/], [{ method: 'Nope' }, /No method/], [{ proto: { source: 'garbage' } }, /Invalid \.proto/], [{ tls: { mode: 'mtls' } }, /client certificate/], [{ metadata: [{ key: 'bad key', value: '1' }] }, /Invalid metadata/]]) {
      const r = await executeRequest(grpcItem(s, over), ctx);
      assert.match(r.error || '', re, JSON.stringify(over).slice(0, 50));
      assert.equal(r.protocol, 'grpc');
    }
  });
});

test('a mock base does not rewrite a gRPC target, and cookies are not added', async () => {
  await withServer(async (s) => {
    const r = await executeRequest(grpcItem(s), { ...ctx, mockBase: 'http://localhost:9', cookies: { '127.0.0.1': [{ name: 'a', value: 'b', domain: '127.0.0.1', path: '/' }] } });
    assert.equal(r.status, 200);
    assert.equal(r.requestHeaders.Cookie, undefined);
  });
});

test('the Runner runs it: protocol, method label, schema check on the message', async () => {
  await withServer(async (s) => {
    const item = grpcItem(s, {}, test_("apx.test('ok', () => apx.expect(apx.response.code).to.equal(200));"));
    const schemas = [{ id: 's', name: 'Reply', schema: { type: 'object', required: ['message'], properties: { message: { type: 'string' } } } }];
    const prepared = prepareCollectionRun({ collection: { info: { name: 'c' }, item: [item] }, environment: { who: 'Ada', tok: 't' }, collectionVariables: {}, globals: {}, schemaMode: 'strict', schemas, links: { g1: [{ schemaId: 's', match: '200' }] } });
    const run = await executePreparedCollectionRun(prepared, {});
    const result = run.iterations[0].results[0];
    assert.equal(result.protocol, 'grpc');
    assert.equal(result.method, 'GRPC:SayHello');
    assert.equal(result.grpcStatus, 'OK');
    assert.equal(result.status, 200);
    const tests = result.testResults;
    assert.ok(tests.every(t => t.passed), JSON.stringify(tests));
    assert.ok(tests.some(t => t.name === 'Schema: 200'), JSON.stringify(tests));
  });
});

test('schemaStatus gives a gRPC result its HTTP status', () => {
  assert.equal(schemaStatus({ protocol: 'grpc', status: 404 }), 404);
  assert.equal(schemaStatus({ protocol: 'grpc', status: 200 }), 200);
  assert.equal(schemaStatus({ protocol: 'grpc', status: 0, error: 'x' }), null);
  const t = buildSchemaTest({ protocol: 'grpc', status: 200, body: '{"message":5}' }, [{ schemaId: 's', match: '2xx' }], [{ id: 's', name: 'R', schema: { type: 'object', properties: { message: { type: 'string' } } } }], 'strict');
  assert.equal(t.passed, false);
});

test('the load test leaves gRPC requests out', () => {
  const { isHttpRequest } = require('../src/load-runner');
  assert.equal(isHttpRequest({ request: { requestType: 'grpc', grpc: {} } }), false);
  assert.equal(isHttpRequest({ request: { method: 'GET', url: 'http://a' } }), true);
});
