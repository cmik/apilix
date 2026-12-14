'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');
const { startServer, PROTO } = require('../../core/tests/grpc-helpers');

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

test('apilix run executes a gRPC request, its tests and its status', async () => {
  const s = await startServer();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-grpc-'));
  try {
    const grpc = (method, message) => ({ target: `127.0.0.1:${s.port}`, tls: { mode: 'none' }, proto: { source: PROTO }, service: 'demo.Greeter', method, message });
    const collection = {
      info: { name: 'G', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [
        { id: 'a', name: 'Hello', request: { method: 'GRPC', requestType: 'grpc', grpc: grpc('SayHello', '{"name":"CLI"}') },
          event: [{ listen: 'test', script: { exec: ["apx.test('message', () => apx.expect(apx.response.json().message).to.equal('Hello CLI'));"] } }] },
        { id: 'b', name: 'Missing', request: { method: 'GRPC', requestType: 'grpc', grpc: grpc('Fail', '{}') },
          event: [{ listen: 'test', script: { exec: ["apx.test('not found', () => apx.expect(apx.response.code).to.equal(404));"] } }] },
      ],
    };
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(collection));
    const io = makeIo(dir);
    const code = await runCli(['run', path.join(dir, 'c.json'), '--reporter', 'json', '--out', path.join(dir, 'r.json')], io);
    assert.equal(code, 0, io.err());
    const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8'));
    const results = (report.iterations ? report.iterations.flatMap(i => i.results) : report.results);
    assert.deepEqual(results.map(r => [r.name, r.protocol, r.status]), [['Hello', 'grpc', 200], ['Missing', 'grpc', 404]]);
    assert.ok(results.every(r => r.testResults.every(t => t.passed)));
  } finally { s.forceStop(); await fs.rm(dir, { recursive: true, force: true }); }
});
