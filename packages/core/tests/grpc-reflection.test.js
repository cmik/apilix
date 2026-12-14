'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const grpc = require('@grpc/grpc-js');
const g = require('../src/grpc-engine');
const { reflect, describeDescriptor } = require('../src/grpc-reflection');
const { startServer, startReflectionServer } = require('./grpc-helpers');

test('reflection: services, methods and starter messages from a live server', async () => {
  const s = await startReflectionServer();
  try {
    const r = await reflect({ target: `127.0.0.1:${s.port}` });
    assert.deepEqual(r.services, ['demo.Greeter']);
    const d = describeDescriptor(r.descriptor);
    assert.equal(d.services[0].name, 'demo.Greeter');
    assert.ok(d.services[0].methods.some(m => m.name === 'Countdown' && m.serverStreaming));
    assert.deepEqual(d.examples['demo.HelloRequest'], { name: '', mood: 'CALM', at: '1970-01-01T00:00:00Z' });
  } finally { s.forceStop(); }
});

test('a call can be made from the schema got by reflection, no .proto text needed', async () => {
  const s = await startServer();
  const r = await startReflectionServer();
  try {
    // reflection from one server, the call to the test server that has the same service
    const { descriptor } = await reflect({ target: `127.0.0.1:${r.port}` });
    const res = await g.callGrpc({ target: `127.0.0.1:${s.port}`, proto: { source: '', descriptor }, service: 'demo.Greeter', method: 'SayHello', message: { name: 'Refl', at: '2020-01-02T03:04:05Z' } });
    assert.equal(res.grpcStatus, 'OK');
    assert.equal(res.messages[0].message, 'Hello Refl');
    assert.deepEqual(s.seen[0].request.at, { seconds: '1577934245', nanos: 0 });
  } finally { s.forceStop(); r.forceStop(); }
});

test('only the requested service can be asked for', async () => {
  const s = await startReflectionServer();
  try {
    await assert.rejects(reflect({ target: `127.0.0.1:${s.port}`, service: 'nope.Svc' }), /no service nope\.Svc/);
    assert.deepEqual((await reflect({ target: `127.0.0.1:${s.port}`, service: 'demo.Greeter' })).services, ['demo.Greeter']);
  } finally { s.forceStop(); }
});

test('a server without reflection is said so; a closed port is unreachable', async () => {
  const s = await startServer();
  try {
    await assert.rejects(reflect({ target: `127.0.0.1:${s.port}`, timeoutMs: 3000 }), /does not offer reflection/);
  } finally { s.forceStop(); }
  await assert.rejects(reflect({ target: '127.0.0.1:1', timeoutMs: 2000 }), /Could not reach/);
});

test('bad input: target, schema', async () => {
  await assert.rejects(reflect({ target: 'ftp://x:1' }), g.GrpcError);
  assert.throws(() => g.loadDescriptor(''), /empty/);
  assert.throws(() => g.loadDescriptor('AAAA' + 'x'.repeat(10)), g.GrpcError);
  assert.throws(() => g.loadDescriptor('A'.repeat(6 * 1024 * 1024)), /too large/);
  assert.throws(() => g.loadDescriptor(Buffer.from('not a descriptor').toString('base64')), g.GrpcError);
});

test('a TLS reflection server needs the CA, like a call', async () => {
  const { KEY, CERT } = require('../../mcp/tests/tls-fixture');
  const { ReflectionService } = require('@grpc/reflection');
  const bundle = g.loadProto(require('./grpc-helpers').PROTO);
  const server = new grpc.Server();
  server.addService(bundle.definition['demo.Greeter'], { SayHello: () => {}, Countdown: () => {}, Fail: () => {}, Slow: () => {}, Echo: () => {}, Upload: () => {} });
  new ReflectionService(bundle.definition).addToServer(server);
  const port = await new Promise((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createSsl(null, [{ private_key: Buffer.from(KEY), cert_chain: Buffer.from(CERT) }], false), (e, p) => e ? rej(e) : res(p)));
  try {
    const ok = await reflect({ target: `localhost:${port}`, tls: { mode: 'tls', ca: CERT, rejectUnauthorized: true } });
    assert.deepEqual(ok.services, ['demo.Greeter']);
    await assert.rejects(reflect({ target: `localhost:${port}`, tls: { mode: 'tls', rejectUnauthorized: true }, timeoutMs: 3000 }), /Could not reach|did not answer|failed/);
  } finally { server.forceShutdown(); }
});

test('mTLS without a certificate and key is refused before connecting; a stream closed cleanly says so', async () => {
  const { reflect: r } = require('../src/grpc-reflection');
  await assert.rejects(r({ target: 'localhost:1', tls: { mode: 'mtls', cert: 'x' } }), /needs a client certificate and its key/);
  // a server that accepts the reflection call and closes it with OK, answering nothing
  const server = new grpc.Server();
  server.addService({ ServerReflectionInfo: { path: '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo', requestStream: true, responseStream: true, requestSerialize: b => b, requestDeserialize: b => b, responseSerialize: b => b, responseDeserialize: b => b } }, { ServerReflectionInfo: (call) => { call.on('data', () => call.end()); } });
  const port = await new Promise((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => e ? rej(e) : res(p)));
  try {
    await assert.rejects(r({ target: `127.0.0.1:${port}`, timeoutMs: 3000 }), /closed the reflection stream without answering/);
  } finally { server.forceShutdown(); }
});
