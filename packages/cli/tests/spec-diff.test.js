'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-diff-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const v1 = `openapi: 3.0.3
info: { title: Shop, version: '1.0' }
paths:
  /users:
    get: { responses: { '200': { description: ok } } }
  /users/{id}:
    delete: { responses: { '204': { description: gone } } }
`;
const v2 = {
  openapi: '3.0.3', info: { title: 'Shop', version: '2.0' },
  paths: {
    '/users': { get: { parameters: [{ name: 'tenant', in: 'header', required: true, schema: { type: 'string' } }], responses: { 200: {} } } },
    '/orders': { get: { responses: { 200: {} } } },
  },
};
const same = { ...v2, info: { title: 'Shop', version: '2.1' } };

async function setup(dir) {
  await fs.writeFile(path.join(dir, 'v1.yaml'), v1);
  await fs.writeFile(path.join(dir, 'v2.json'), JSON.stringify(v2));
  await fs.writeFile(path.join(dir, 'v2b.json'), JSON.stringify(same));
}

test('spec-diff lists breaking changes first and only reports by default (YAML against JSON)', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const io = makeIo(dir);
    assert.equal(await runCli(['spec-diff', 'v1.yaml', 'v2.json'], io), 0);
    const out = io.out();
    assert.match(out, /Shop 1\.0 \(OpenAPI 3\.0\.3\) -> Shop 2\.0 \(OpenAPI 3\.0\.3\)/);
    assert.match(out, /Breaking changes \(2\):/);
    assert.match(out, /DELETE \/users\/\{id\}: the operation was removed/);
    assert.match(out, /GET \/users  parameter header:tenant: new required parameter/);
    assert.match(out, /Other changes \(1\):\n\s+GET \/orders: the operation was added/);
    assert.match(io.err(), /2 breaking, 0 warning\(s\), 1 other change\(s\)/);
  });
});

test('--fail-on breaking exits 1 on a breaking change and 0 otherwise', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    assert.equal(await runCli(['spec-diff', 'v1.yaml', 'v2.json', '--fail-on', 'breaking'], makeIo(dir)), 1);
    assert.equal(await runCli(['spec-diff', 'v2.json', 'v2b.json', '--fail-on', 'breaking'], makeIo(dir)), 0);
    const io = makeIo(dir);
    await runCli(['spec-diff', 'v2.json', 'v2b.json'], io);
    assert.match(io.out(), /No difference/);
  });
});

test('--format json and --out', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const io = makeIo(dir);
    assert.equal(await runCli(['spec-diff', 'v1.yaml', 'v2.json', '--format', 'json', '--out', 'd.json'], io), 0);
    const doc = JSON.parse(await fs.readFile(path.join(dir, 'd.json'), 'utf8'));
    assert.equal(doc.kind, 'spec-diff');
    assert.equal(doc.schemaVersion, 1);
    assert.equal(doc.summary.breaking, 2);
    assert.equal(doc.changes[0].severity, 'breaking');
  });
});

test('usage errors give exit code 2', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    await fs.writeFile(path.join(dir, 'bad.json'), '{"hello":1}');
    for (const args of [
      ['spec-diff', 'v1.yaml', 'v2.json', '--format', 'xml'],
      ['spec-diff', 'v1.yaml', 'v2.json', '--fail-on', 'nope'],
      ['spec-diff', 'v1.yaml', 'bad.json'],
      ['spec-diff', 'v1.yaml', 'missing.json'],
    ]) {
      const io = makeIo(dir);
      assert.equal(await runCli(args, io), 2, args.join(' '));
    }
  });
});
