'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withServer(fn) {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/users/1')) return res.end(JSON.stringify({ id: 1, name: 'Ada' }));
    if (req.url.startsWith('/users/2')) return res.end(JSON.stringify({ id: 'two', secret: 'TOPSECRET' }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(r => server.close(r)); }
}
async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-conf-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const specYaml = `openapi: 3.0.3
info: { title: Shop, version: '1.0' }
components:
  schemas:
    User:
      type: object
      required: [id, name]
      properties:
        id: { type: integer }
        name: { type: string }
paths:
  /users/{id}:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/User' }
        '404': { description: nope }
`;

async function setup(dir, base) {
  const item = ['users/1', 'users/2', 'users/9'].map((p, i) => ({ id: `r${i}`, name: `GET ${p}`, request: { method: 'GET', url: { raw: `${base}/${p}` } } }));
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item }));
  await fs.writeFile(path.join(dir, 'spec.yaml'), specYaml);
  await runCli(['run', 'c.json', '--no-color', '--reporter', 'json', '--out', 'r.json'], makeIo(dir));
}

test('conformance checks the bodies of a real run against the spec, without echoing values', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await setup(dir, base);
    const io = makeIo(dir);
    assert.equal(await runCli(['conformance', 'r.json', '--spec', 'spec.yaml'], io), 0);
    const out = io.out();
    assert.match(out, /Shop 1\.0 \(OpenAPI 3\.0\.3\): 2 response\(s\) checked against the schemas, 1 conform, 1 do not \(1 not checked\)/);
    assert.match(out, /GET \/users\/\{id\} -> 200  \(GET users\/2\)/);
    assert.match(out, /\/id: must be integer/);
    assert.match(out, /\(body\): missing required property "name"/);
    assert.match(out, /Not checked:\n\s+no schema documented \(1\)/);
    assert.doesNotMatch(out, /TOPSECRET/);
    assert.match(io.err(), /Conformance: 1\/2 checked response\(s\) match their schema \(1 not checked\)\./);
  }));
});

test('--fail-on-violation sets exit code 1; --format json and --out', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await setup(dir, base);
    assert.equal(await runCli(['conformance', 'r.json', '--spec', 'spec.yaml', '--fail-on-violation'], makeIo(dir)), 1);
    const io = makeIo(dir);
    assert.equal(await runCli(['conformance', 'r.json', '--spec', 'spec.yaml', '--format', 'json', '--out', 'k.json'], io), 0);
    const doc = JSON.parse(await fs.readFile(path.join(dir, 'k.json'), 'utf8'));
    assert.equal(doc.kind, 'conformance');
    assert.equal(doc.summary.violating, 1);
    assert.doesNotMatch(JSON.stringify(doc), /TOPSECRET/);
  }));
});

test('usage errors give exit code 2', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'spec.yaml'), specYaml);
    await fs.writeFile(path.join(dir, 'bad.json'), '{"a":1}');
    for (const args of [
      ['conformance', 'bad.json', '--spec', 'spec.yaml'],
      ['conformance', 'missing.json', '--spec', 'spec.yaml'],
      ['conformance', 'bad.json', '--spec', 'spec.yaml', '--format', 'xml'],
    ]) assert.equal(await runCli(args, makeIo(dir)), 2, args.join(' '));
  });
});
