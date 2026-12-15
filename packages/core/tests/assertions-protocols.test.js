'use strict';

// Declarative assertions on results that are not plain HTTP/JSON: database results, gRPC calls, XML responses.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { startServer, PROTO } = require('./grpc-helpers');
const { isTruncatedDatabaseResult, schemaStatus } = require('../src/schema-link');

const outcomes = (r) => (r.testResults || []).map(t => t.passed);

test('a SQL result is checked: json paths read the rows, the status counts as 200', async () => {
  const ctx = {
    environment: {}, collectionVariables: {}, globals: {}, dataRow: {}, collVars: [], cookies: {}, collectionItems: [],
    dbQueryFn: async () => ({ rows: [{ id: 7, name: 'Ada' }], columns: ['id', 'name'], rowCount: 1 }),
    databases: [{ _id: 'db', type: 'postgres' }],
  };
  const item = (assertions) => ({
    id: 's', name: 'SQL',
    request: { method: 'POSTGRESQL', requestType: 'sql', url: { raw: '' }, sql: { connectionId: 'db', query: 'SELECT 1', params: '[]', resultView: 'table' } },
    apilix: { assertions },
  });
  const ok = await executeRequest(item([
    { type: 'status', op: 'equals', value: 200 },
    { type: 'json', path: 'rowCount', op: 'equals', value: '1' },
    { type: 'json', path: 'rows[0].name', op: 'equals', value: 'Ada' },
  ]), ctx);
  assert.equal(ok.status, 2200, 'the result keeps its own status');
  assert.deepEqual(outcomes(ok), [true, true, true], JSON.stringify(ok.testResults));
  const bad = await executeRequest(item([{ type: 'json', path: 'rows[0].name', op: 'equals', value: 'Bob' }]), ctx);
  assert.deepEqual(outcomes(bad), [false]);
});

test('a gRPC call is checked like an HTTP response', async () => {
  const s = await startServer();
  try {
    const item = (assertions) => ({
      id: 'g', name: 'Say hello',
      request: { method: 'GRPC', requestType: 'grpc', url: '', grpc: { target: `127.0.0.1:${s.port}`, tls: { mode: 'none' }, proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: '{ "name": "Ada" }', metadata: [] } },
      apilix: { assertions },
    });
    const ok = await executeRequest(item([
      { type: 'status', op: 'equals', value: 200 },
      { type: 'json', path: 'message', op: 'equals', value: 'Hello Ada' },
      { type: 'header', name: 'grpc-status', op: 'equals', value: '0' },
    ]), { environment: {} });
    assert.deepEqual(outcomes(ok), [true, true, true], JSON.stringify(ok.testResults));
    const bad = await executeRequest(item([{ type: 'json', path: 'message', op: 'equals', value: 'Bye' }]), { environment: {} });
    assert.deepEqual(outcomes(bad), [false]);
  } finally { s.forceStop(); }
});

test('json assertions read an XML response as the object it converts to', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/xml') { res.setHeader('content-type', 'application/xml'); res.end('<?xml version="1.0"?><user><id>7</id><name>Ada</name><tag>a</tag><tag>b</tag></user>'); return; }
    res.setHeader('content-type', 'application/xml'); res.end('<user><id>7</user>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, assertions) => executeRequest({ id: p, name: p, request: { method: 'GET', url: `${base}${p}` }, apilix: { assertions } }, { environment: {} });
  try {
    const ok = await get('/xml', [
      { type: 'json', path: 'user.name', op: 'equals', value: 'Ada' },
      { type: 'json', path: 'user.id', op: 'exists' },
      { type: 'json', path: 'user.tag', op: 'length-equals', value: '2' },
      { type: 'json', path: 'user.missing', op: 'not-exists' },
    ]);
    assert.deepEqual(outcomes(ok), [true, true, true, true], JSON.stringify(ok.testResults));
    // a broken document fails with a message that says XML and quotes nothing of the body
    const bad = await get('/bad', [{ type: 'json', path: 'user.id', op: 'exists' }]);
    assert.equal(bad.testResults[0].passed, false);
    assert.match(bad.testResults[0].error || bad.testResults[0].message || JSON.stringify(bad.testResults[0]), /not valid XML/);
  } finally { await new Promise(r => server.close(r)); }
});

test('a Redis result is checked like the others', async () => {
  const ctx = { environment: {}, dbRedisCommandFn: async () => ({ result: '{"id":1}' }), databases: [{ _id: 'r1', type: 'redis' }] };
  const r = await executeRequest({
    id: 'r', name: 'Redis',
    request: { requestType: 'database', method: 'REDIS', url: { raw: '' }, database: { connectionId: 'r1', databaseType: 'redis', operation: 'command', command: 'GET', args: '["k"]', resultView: 'json' } },
    apilix: { assertions: [{ type: 'status', op: 'equals', value: 200 }, { type: 'json', path: 'result', op: 'exists' }] },
  }, ctx);
  assert.deepEqual(outcomes(r), [true, true], JSON.stringify(r.testResults));
});

test('a truncated database result is recognised, and has no status to check', () => {
  for (const protocol of ['sql', 'mongodb', 'redis', 'dynamodb']) {
    const cut = { protocol, status: 2400 };
    assert.equal(isTruncatedDatabaseResult(cut), true);
    assert.equal(schemaStatus(cut), null);
    assert.equal(isTruncatedDatabaseResult({ protocol, status: 2200 }), false);
  }
  assert.equal(isTruncatedDatabaseResult({ protocol: 'http', status: 2400 }), false);
  assert.equal(isTruncatedDatabaseResult({ protocol: 'mongodb', status: 2400, error: 'x' }), false);
});

test('an XML document that parses but lacks the path fails the path check, not the parse', async () => {
  const server = http.createServer((_req, res) => { res.setHeader('content-type', 'application/xml'); res.end('<user><id>7</id></user>'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await executeRequest({ id: 'x', name: 'x', request: { method: 'GET', url: `http://127.0.0.1:${server.address().port}/` }, apilix: { assertions: [{ type: 'json', path: 'user.name', op: 'exists' }] } }, { environment: {} });
    assert.equal(r.testResults[0].passed, false);
    assert.doesNotMatch(JSON.stringify(r.testResults[0]), /not valid/);
  } finally { await new Promise(r => server.close(r)); }
});
