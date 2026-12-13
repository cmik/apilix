'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-cov-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const spec = {
  openapi: '3.0.3', info: { title: 'Shop', version: '1.0' },
  paths: {
    '/users': { get: { tags: ['users'], responses: { 200: {}, 401: {} } }, post: { responses: { 201: {} } } },
    '/users/{id}': { get: { responses: { 200: {}, 404: {} } }, delete: { deprecated: true, responses: { 204: {} } } },
  },
};
const yamlSpec = `openapi: 3.0.3
info: { title: Shop, version: '1.0' }
paths:
  /users:
    get:
      responses: { '200': {}, '401': {} }
    post:
      responses: { '201': {} }
  /users/{id}:
    get:
      responses: { '200': {}, '404': {} }
    delete:
      deprecated: true
      responses: { '204': {} }
`;
const request = (id, method, url, event) => ({ id, name: `${method} ${url}`, request: { method, url: { raw: url } }, ...(event ? { event } : {}) });
const collection = {
  info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [
    request('l', 'GET', '{{baseUrl}}/users', [{ listen: 'test', script: { exec: ['apx.expect(apx.response.code).to.equal(200)'] } }]),
    request('o', 'GET', '{{baseUrl}}/users/7'),
    request('x', 'GET', '{{baseUrl}}/legacy'),
  ],
};

async function setup(dir) {
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(collection));
  await fs.writeFile(path.join(dir, 'spec.json'), JSON.stringify(spec));
  await fs.writeFile(path.join(dir, 'spec.yaml'), yamlSpec);
}

test('coverage reports covered, uncovered, untested responses and unmatched requests', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const io = makeIo(dir);
    assert.equal(await runCli(['coverage', 'c.json', '--spec', 'spec.json'], io), 0);
    const out = io.out();
    assert.match(out, /Shop 1\.0 \(OpenAPI 3\.0\.3\): 4 operation\(s\)/);
    assert.match(out, /Coverage: 2\/4 operations \(50%\)/);
    assert.match(out, /Not covered \(2\):\n\s+POST \/users\n\s+DELETE \/users\/\{id\}  \(deprecated\)/);
    assert.match(out, /GET \/users: 401/);
    assert.match(out, /GET \/users\/\{id\}: 200, 404/);
    assert.match(out, /Requests that match no operation \(1\):\n\s+GET \{\{baseUrl\}\}\/legacy/);
    assert.match(io.err(), /Coverage: 2\/4 operations \(50%\)\./);
  });
});

test('a YAML specification gives the same result as JSON', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const a = makeIo(dir); const b = makeIo(dir);
    await runCli(['coverage', 'c.json', '--spec', 'spec.json', '--format', 'json'], a);
    await runCli(['coverage', 'c.json', '--spec', 'spec.yaml', '--format', 'json'], b);
    assert.deepEqual(JSON.parse(a.out()).summary, JSON.parse(b.out()).summary);
    assert.equal(JSON.parse(a.out()).kind, 'coverage');
  });
});

test('--min-coverage turns coverage into a pass/fail check', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    assert.equal(await runCli(['coverage', 'c.json', '--spec', 'spec.json', '--min-coverage', '50'], makeIo(dir)), 0);
    const io = makeIo(dir);
    assert.equal(await runCli(['coverage', 'c.json', '--spec', 'spec.json', '--min-coverage', '51'], io), 1);
    assert.match(io.err(), /required 51%/);
    // deprecated operations can be left out of the percentage: 2 of 3 covered = 66.7%
    const ignoring = (min) => runCli(['coverage', 'c.json', '--spec', 'spec.json', '--ignore-deprecated', '--min-coverage', min], makeIo(dir));
    assert.equal(await ignoring('66'), 0);
    assert.equal(await ignoring('66.6'), 0);
    assert.equal(await ignoring('67'), 1);
    // 2 of 3 is displayed as 66.7 but is below 66.7: the exit code uses the exact ratio
    assert.equal(await ignoring('66.7'), 1);
  });
});

test('--report adds the statuses the run really returned and the undocumented ones', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const result = (id, status) => ({ requestId: id, name: 'n', method: 'GET', url: id === 'l' ? 'https://api.test/users' : 'https://api.test/users/7', status });
    await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({
      tool: 'apilix', iterations: [{ iteration: 1, results: [result('l', 200), result('l', 418), result('o', 404)] }],
    }));
    const io = makeIo(dir);
    assert.equal(await runCli(['coverage', 'c.json', '--spec', 'spec.json', '--report', 'run.json'], io), 0);
    assert.match(io.out(), /Statuses returned by the run that the specification does not document:\n\s+GET \/users: 418 \(x1\)/);
    assert.match(io.out(), /GET \/users\/\{id\}: 200\n/);
    assert.ok(!/GET \/users\/\{id\}: 200, 404/.test(io.out()), '404 was returned, so it is no longer untested');
  });
});

test('--out writes the file', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const io = makeIo(dir);
    assert.equal(await runCli(['coverage', 'c.json', '--spec', 'spec.json', '--out', 'out/cov.txt'], io), 0);
    assert.match(await fs.readFile(path.join(dir, 'out', 'cov.txt'), 'utf8'), /Coverage: 2\/4/);
    assert.equal(io.out(), '');
  });
});

test('usage errors exit 2', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    await fs.writeFile(path.join(dir, 'bad.json'), '{"nope":1}');
    await fs.writeFile(path.join(dir, 'broken.yaml'), 'a: [1, 2');
    await fs.writeFile(path.join(dir, 'notrun.json'), '{"x":1}');
    const cases = [
      [['coverage', 'c.json'], /--spec/],
      [['coverage', 'missing.json', '--spec', 'spec.json'], /Unable to read collection file|collection/i],
      [['coverage', 'c.json', '--spec', 'missing.json'], /Unable to read specification file/],
      [['coverage', 'c.json', '--spec', 'bad.json'], /expected an OpenAPI 3\.x or Swagger 2\.0/],
      [['coverage', 'c.json', '--spec', 'broken.yaml'], /not valid JSON or YAML/],
      [['coverage', 'c.json', '--spec', 'spec.json', '--report', 'notrun.json'], /Invalid run report/],
      [['coverage', 'c.json', '--spec', 'spec.json', '--min-coverage', '150'], /Invalid --min-coverage/],
      [['coverage', 'c.json', '--spec', 'spec.json', '--min-coverage', 'x'], /Invalid --min-coverage/],
      [['coverage', 'c.json', '--spec', 'spec.json', '--format', 'xml'], /Unsupported --format/],
    ];
    for (const [argv, re] of cases) {
      const io = makeIo(dir);
      assert.equal(await runCli(argv, io), 2, argv.join(' '));
      assert.match(io.err(), re, argv.join(' '));
    }
  });
});

test('--format html writes a self-contained page, masks credentials in URLs and keeps the exit code of --min-coverage', async () => {
  await withDir(async (dir) => {
    await setup(dir);
    const secret = { ...collection, item: [...collection.item, request('s', 'GET', 'https://u:pw@api.test/old?api_key=SECRET123&page=2')] };
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(secret));
    const io = makeIo(dir);
    assert.equal(await runCli(['coverage', 'c.json', '--spec', 'spec.json', '--format', 'html', '--min-coverage', '80', '--out', 'cov.html'], io), 1);
    const html = await fs.readFile(path.join(dir, 'cov.html'), 'utf8');
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /Content-Security-Policy/);
    assert.doesNotMatch(html, /<script/i);
    assert.match(html, /Not covered \(2\)/);
    assert.match(html, /required: 80%/);
    assert.doesNotMatch(html, /SECRET123|u:pw/);
    assert.match(html, /page=2/);
  });
});
