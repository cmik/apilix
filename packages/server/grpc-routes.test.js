'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { registerGrpcRoutes } = require('./grpc-routes');

const PROTO = 'syntax = "proto3"; package demo; message Req { string name = 1; } message Res { string msg = 1; } service Greeter { rpc Hi (Req) returns (Res); rpc Many (Req) returns (stream Res); }';

async function post(body, path = '/api/grpc/describe', config) {
  const app = express();
  app.use(express.json());
  registerGrpcRoutes(app, config);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  } finally { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
}

test('describe: services, methods and a starter message per request type', async () => {
  const { status, json } = await post({ proto: { source: PROTO } });
  assert.equal(status, 200);
  assert.equal(json.services[0].name, 'demo.Greeter');
  assert.deepEqual(json.services[0].methods.map(m => [m.name, m.serverStreaming]), [['Hi', false], ['Many', true]]);
  assert.deepEqual(json.examples, { 'demo.Req': { name: '' } });
});

test('describe: imports are taken from the text given', async () => {
  const main = 'syntax = "proto3"; package a; import "b.proto"; service S { rpc Go (b.B) returns (b.B); }';
  const ok = await post({ proto: { source: main, imports: { 'b.proto': 'syntax = "proto3"; package b; message B { int32 n = 1; }' } } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.examples, { 'b.B': { n: 0 } });
  const missing = await post({ proto: { source: main } });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /b\.proto/);
});

test('describe: refuses bad input with a 400', async () => {
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ proto: { source: 5 } })).status, 400);
  const bad = await post({ proto: { source: 'not a proto {' } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /Invalid \.proto/);
});

test('describe: a schema got by reflection (descriptor) works like a .proto', async () => {
  const { startReflectionServer } = require('../core/tests/grpc-helpers');
  const s = await startReflectionServer();
  try {
    const reflected = await post({ target: `127.0.0.1:${s.port}` }, '/api/grpc/reflect');
    assert.equal(reflected.status, 200);
    assert.deepEqual(reflected.json.services, ['demo.Greeter']);
    assert.equal(reflected.json.description.services[0].name, 'demo.Greeter');
    const again = await post({ proto: { descriptor: reflected.json.descriptor } });
    assert.equal(again.status, 200);
    assert.deepEqual(again.json, reflected.json.description);
    const bad = await post({ proto: { descriptor: 'AAAA' } });
    assert.equal(bad.status, 400);
  } finally { s.forceStop(); }
});

test('reflect: refuses bad input and says why a server cannot be asked', async () => {
  assert.equal((await post({}, '/api/grpc/reflect')).status, 400);
  assert.equal((await post({ target: 'ftp://x:1' }, '/api/grpc/reflect')).status, 400);
  const down = await post({ target: '127.0.0.1:1', timeoutMs: 2000 }, '/api/grpc/reflect');
  assert.equal(down.status, 400);
  assert.match(down.json.error, /Could not reach/);
});

test('reflect: a certificate that is not trusted is reported with its server, and the app settings apply', async () => {
  const grpc = require('@grpc/grpc-js');
  const { startReflectionServer } = require('../core/tests/grpc-helpers');
  const { KEY, CERT } = require('../mcp/tests/tls-fixture');
  const s = await startReflectionServer('v1', grpc.ServerCredentials.createSsl(null, [{ private_key: Buffer.from(KEY), cert_chain: Buffer.from(CERT) }]));
  try {
    const target = `127.0.0.1:${s.port}`;
    const ask = (config) => post({ target, tls: { mode: 'tls' } }, '/api/grpc/reflect', () => config);
    const refused = await ask({ sslVerification: true });
    assert.equal(refused.status, 502);
    assert.deepEqual(refused.json.untrustedHosts.map(h => h.host), [target]);
    for (const config of [{ tlsExceptions: [target] }, { customCAs: CERT }, { sslVerification: false }]) assert.equal((await ask(config)).status, 200, JSON.stringify(Object.keys(config)));
  } finally { s.forceStop(); }
});
