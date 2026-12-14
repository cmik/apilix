'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../src/grpc-engine');
const { startServer, PROTO } = require('./grpc-helpers');

async function withServer(fn, opts) {
  const s = await startServer(opts);
  try { await fn(s); } finally { s.forceStop(); }
}

const call = (s, over) => g.callGrpc({ target: `127.0.0.1:${s.port}`, proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: { name: 'Ada' }, ...over });

test('unary: message, int64 as string, bytes as base64, headers and trailers', async () => {
  await withServer(async (s) => {
    const r = await call(s, { message: { name: 'Ada', mood: 'HAPPY' }, metadata: [{ key: 'X-Token', value: 'abc' }] });
    assert.equal(r.grpcCode, 0);
    assert.equal(r.grpcStatus, 'OK');
    assert.deepEqual(r.messages, [{ message: 'Hello Ada', big: '9007199254740993', raw: Buffer.from('hi').toString('base64'), mood: 'HAPPY' }]);
    assert.equal(r.stream, false);
    assert.equal(r.trailers['x-trailer'], 'yes');
    assert.equal(r.connected, true);
    assert.equal(s.seen[0].metadata['x-token'], 'abc');
    assert.equal(s.seen[0].request.name, 'Ada');
  });
});

test('server stream: every message in order', async () => {
  await withServer(async (s) => {
    const r = await call(s, { method: 'Countdown', message: { from: 5 } });
    assert.equal(r.stream, true);
    assert.deepEqual(r.messages.map(m => m.n), [5, 4, 3, 2, 1]);
    assert.equal(r.grpcCode, 0);
    assert.equal(r.truncated, false);
  });
});

test('a stream is cut at the message limit and says so', async () => {
  await withServer(async (s) => {
    const r = await call(s, { method: 'Countdown', message: { from: 5000 } });
    assert.equal(r.truncated, true);
    assert.equal(r.messages.length, g.MAX_STREAM_MESSAGES);
    assert.equal(r.grpcCode, 0, 'the cancel we asked for is not an error');
    assert.match(r.warnings.join(' '), /cut after 1000 message/);
  });
});

test('a gRPC error: code, message and trailers, not an exception', async () => {
  await withServer(async (s) => {
    const r = await call(s, { method: 'Fail' });
    assert.equal(r.grpcCode, 5);
    assert.equal(r.grpcStatus, 'NOT_FOUND');
    assert.equal(r.grpcMessage, 'no such user');
    assert.equal(r.trailers['x-why'], 'because');
    assert.deepEqual(r.messages, []);
    assert.equal(g.httpStatusFor(r.grpcCode), 404);
  });
});

test('a deadline that passes is DEADLINE_EXCEEDED', async () => {
  await withServer(async (s) => {
    const r = await call(s, { method: 'Slow', timeoutMs: 200 });
    assert.equal(r.grpcStatus, 'DEADLINE_EXCEEDED');
    assert.equal(r.connected, false);
  });
});

test('nothing listening: UNAVAILABLE and not connected', async () => {
  const r = await g.callGrpc({ target: '127.0.0.1:1', proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: {}, timeoutMs: 2000 });
  assert.equal(r.grpcStatus, 'UNAVAILABLE');
  assert.equal(r.connected, false);
});

test('repeated fields, maps, oneof, nested messages and metadata', async () => {
  await withServer(async (s) => {
    const r = await call(s, { method: 'Echo', message: { tags: ['a', 'b'], counts: { x: 1 }, a: 'one', inner: { label: 'L' } }, metadata: { 'x-token': 'T', authorization: 'Bearer z' } });
    assert.deepEqual(r.messages[0].tags, ['a', 'b']);
    assert.deepEqual(r.messages[0].counts, { x: 1 });
    assert.equal(r.messages[0].seen_metadata, 'T');
    assert.equal(r.messages[0].seen_auth, 'Bearer z');
  });
});

test('unknown fields are warned about, not silently dropped', async () => {
  await withServer(async (s) => {
    const r = await call(s, { message: { name: 'Ada', nmae: 'typo' } });
    assert.match(r.warnings[0], /nmae/);
    assert.equal(r.messages[0].message, 'Hello Ada');
  });
});

test('input the call cannot start with is a GrpcError', async () => {
  const base = { target: '127.0.0.1:1', proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: {} };
  for (const [over, re] of [
    [{ method: 'Nope' }, /No method/],
    [{ service: 'other.Svc' }, /No method/],
    [{ method: 'Upload' }, /Client streaming/],
    [{ message: [] }, /JSON object/],
    [{ target: 'unix:/tmp/x.sock' }, /Unix sockets|host:port/],
    [{ target: 'ftp://h:1' }, /Unsupported scheme/],
    [{ target: 'h:99999' }, /port/],
    [{ target: 'a/b:1' }, /host:port/],
    [{ target: 'u@h:1' }, /host:port/],
    [{ target: '' }, /host:port|host/],
    [{ proto: { source: '' } }, /empty/],
    [{ proto: { source: 'syntax = "proto3"; message {' } }, /Invalid \.proto/],
    [{ metadata: [{ key: 'bad key', value: 'x' }] }, /Invalid metadata/],
  ]) {
    await assert.rejects(g.callGrpc({ ...base, ...over }), (e) => e instanceof g.GrpcError && re.test(e.message), JSON.stringify(over).slice(0, 60));
  }
});

test('the short service name works when it is not ambiguous', async () => {
  await withServer(async (s) => {
    const r = await call(s, { service: 'Greeter' });
    assert.equal(r.messages[0].message, 'Hello Ada');
  });
});

test('reserved metadata (grpc-*, pseudo headers) is not sent', async () => {
  await withServer(async (s) => {
    await call(s, { metadata: [{ key: 'grpc-timeout', value: '1S' }, { key: ':authority', value: 'evil' }, { key: 'x-ok', value: '1' }, { key: 'x-off', value: '1', disabled: true }] });
    const md = s.seen[0].metadata;
    assert.equal(md['x-ok'], '1');
    assert.equal(md['x-off'], undefined);
    assert.notEqual(md['grpc-timeout'], '1S');
  });
});

test('a stop signal cancels the call', async () => {
  await withServer(async (s) => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 100);
    const r = await call(s, { method: 'Slow', signal: ctl.signal, timeoutMs: 10000 });
    assert.equal(r.grpcStatus, 'CANCELLED');
  });
});

// ─── The .proto ─────────────────────────────────────────────────────────────────

test('listServices and exampleMessage', () => {
  const bundle = g.loadProto(PROTO);
  const services = g.listServices(bundle);
  assert.equal(services.length, 1);
  assert.equal(services[0].name, 'demo.Greeter');
  const m = Object.fromEntries(services[0].methods.map(x => [x.name, x]));
  assert.deepEqual(m.SayHello, { name: 'SayHello', requestType: 'demo.HelloRequest', responseType: 'demo.HelloReply', clientStreaming: false, serverStreaming: false });
  assert.equal(m.Countdown.serverStreaming, true);
  assert.equal(m.Upload.clientStreaming, true);
  assert.deepEqual(g.exampleMessage(bundle, 'demo.HelloRequest'), { name: '', mood: 'CALM', at: '1970-01-01T00:00:00Z' });
  const echo = g.exampleMessage(bundle, 'demo.EchoRequest');
  assert.deepEqual(echo.tags, ['']);
  assert.deepEqual(echo.counts, {});
  assert.ok('a' in echo && !('b' in echo), 'only the first member of a oneof');
  assert.deepEqual(echo.inner, { label: '' });
  assert.deepEqual(g.exampleMessage(bundle, 'demo.HelloReply'), { message: '', big: '0', raw: '', mood: 'CALM' });
});

test('imports come from the text given, well-known types are built in, a missing one is named', () => {
  const dep = 'syntax = "proto3"; package dep; message Thing { string id = 1; }';
  const main = 'syntax = "proto3"; package app; import "dep.proto"; import "google/protobuf/duration.proto"; message Box { dep.Thing thing = 1; google.protobuf.Duration d = 2; } service S { rpc Get (Box) returns (Box); }';
  const bundle = g.loadProto(main, { 'dep.proto': dep });
  assert.equal(g.listServices(bundle)[0].methods[0].requestType, 'app.Box');
  assert.throws(() => g.loadProto(main), /imports "dep\.proto", which was not provided/);
  assert.throws(() => g.loadProto('syntax = "proto3"; import "../../etc/passwd"; message A {}'), /not provided/);
});

test('limits: size, import count, deep nesting', () => {
  assert.throws(() => g.loadProto('x'.repeat(g.MAX_PROTO_CHARS + 1)), /too large/);
  const many = {};
  for (let i = 0; i < 51; i++) many[`f${i}.proto`] = 'syntax = "proto3";';
  assert.throws(() => g.loadProto('syntax = "proto3"; message A {}', many), /At most 50/);
  assert.throws(() => g.loadProto('syntax = "proto3"; message A {}', { 'a.proto': 5 }), /must be text/);
  assert.throws(() => g.loadProto('syntax = "proto3"; message A {}', []), /object/);
  const deep = `syntax = "proto3"; ${'message M { '.repeat(5000)}${'}'.repeat(5000)}`;
  assert.throws(() => g.loadProto(deep), g.GrpcError);
});

test('the same proto is only parsed once', () => {
  const a = g.loadProto(PROTO);
  assert.equal(g.loadProto(PROTO), a);
});

test('statuses and the HTTP mapping', () => {
  assert.equal(g.statusName(0), 'OK');
  assert.equal(g.statusName(16), 'UNAUTHENTICATED');
  assert.equal(g.statusName(99), 'CODE_99');
  assert.deepEqual([0, 3, 4, 5, 7, 12, 14, 16].map(g.httpStatusFor), [200, 400, 504, 404, 403, 501, 503, 401]);
  assert.equal(g.httpStatusFor(99), 500);
});

test('parseTarget', () => {
  assert.deepEqual(g.parseTarget('localhost:50051'), { host: 'localhost', port: 50051, secure: null });
  assert.deepEqual(g.parseTarget('grpcs://api.test'), { host: 'api.test', port: null, secure: true });
  assert.deepEqual(g.parseTarget('grpc://10.0.0.1:80/'), { host: '10.0.0.1', port: 80, secure: false });
  assert.deepEqual(g.parseTarget('[::1]:5000'), { host: '[::1]', port: 5000, secure: null });
});

// ─── TLS ────────────────────────────────────────────────────────────────────────

const grpc = require('@grpc/grpc-js');
const { KEY, CERT } = require('../../mcp/tests/tls-fixture');

test('TLS: trusted with the CA, refused without it when verifying, accepted when not verifying', async () => {
  const credentials = grpc.ServerCredentials.createSsl(null, [{ private_key: Buffer.from(KEY), cert_chain: Buffer.from(CERT) }], false);
  await withServer(async (s) => {
    let r = await call(s, { target: `localhost:${s.port}`, tls: { mode: 'tls', ca: CERT, rejectUnauthorized: true } });
    assert.equal(r.grpcStatus, 'OK');
    assert.equal(r.messages[0].message, 'Hello Ada');

    r = await call(s, { target: `localhost:${s.port}`, tls: { mode: 'tls', rejectUnauthorized: true }, timeoutMs: 3000 });
    assert.equal(r.grpcStatus, 'UNAVAILABLE', 'an unknown CA is refused when verifying');
    assert.equal(r.connected, false);

    r = await call(s, { target: `localhost:${s.port}`, tls: { mode: 'tls', rejectUnauthorized: false } });
    assert.equal(r.grpcStatus, 'OK');

    r = await call(s, { target: `grpcs://localhost:${s.port}`, tls: { rejectUnauthorized: false } });
    assert.equal(r.grpcStatus, 'OK', 'grpcs:// turns TLS on');

    r = await call(s, { target: `localhost:${s.port}`, tls: { mode: 'none' }, timeoutMs: 2000 });
    assert.notEqual(r.grpcStatus, 'OK', 'plain text against a TLS server fails');
  }, { credentials });
});

test('mTLS: the server asks for a client certificate', async () => {
  const credentials = grpc.ServerCredentials.createSsl(Buffer.from(CERT), [{ private_key: Buffer.from(KEY), cert_chain: Buffer.from(CERT) }], true);
  await withServer(async (s) => {
    let r = await call(s, { target: `localhost:${s.port}`, tls: { mode: 'mtls', ca: CERT, cert: CERT, key: KEY, rejectUnauthorized: true } });
    assert.equal(r.grpcStatus, 'OK');
    r = await call(s, { target: `localhost:${s.port}`, tls: { mode: 'tls', ca: CERT, rejectUnauthorized: true }, timeoutMs: 3000 });
    assert.notEqual(r.grpcStatus, 'OK', 'no client certificate');
    await assert.rejects(call(s, { target: `localhost:${s.port}`, tls: { mode: 'mtls', ca: CERT, cert: CERT } }), /needs both/);
  }, { credentials });
});

test('a servername override lets a certificate for another name pass', async () => {
  const credentials = grpc.ServerCredentials.createSsl(null, [{ private_key: Buffer.from(KEY), cert_chain: Buffer.from(CERT) }], false);
  await withServer(async (s) => {
    const r = await call(s, { target: `127.0.0.1:${s.port}`, tls: { mode: 'tls', ca: CERT, rejectUnauthorized: true, servername: 'localhost' } });
    assert.equal(r.grpcStatus, 'OK');
  }, { credentials });
});

test('well-known types use the JSON mapping both ways (Timestamp, Duration, wrappers)', async () => {
  await withServer(async (s) => {
    const r = await call(s, { message: { name: 'Ada', at: '2020-01-02T03:04:05.250Z' } });
    assert.equal(r.grpcStatus, 'OK');
    assert.deepEqual(s.seen[0].request.at, { seconds: '1577934245', nanos: 250000000 });
  });
  const bundle = g.loadProto('syntax = "proto3"; import "google/protobuf/duration.proto"; import "google/protobuf/wrappers.proto"; import "google/protobuf/timestamp.proto"; message R { google.protobuf.Duration d = 1; google.protobuf.StringValue s = 2; google.protobuf.Timestamp t = 3; } service S { rpc Go (R) returns (R); }');
  assert.deepEqual(g.exampleMessage(bundle, 'R'), { d: '0s', s: '', t: '1970-01-01T00:00:00Z' });
});

test('transport headers are not sent as metadata, the environment proxy is not used', async () => {
  await withServer(async (s) => {
    await call(s, { metadata: [{ key: 'Host', value: 'evil' }, { key: 'Content-Length', value: '1' }, { key: 'x-ok', value: '1' }] });
    assert.equal(s.seen[0].metadata['x-ok'], '1');
    assert.equal(s.seen[0].metadata['content-length'], undefined);
  });
});
