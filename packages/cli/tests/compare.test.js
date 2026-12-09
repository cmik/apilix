'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-compare-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const res = (id, name, passed, ms = 100) => ({
  requestId: id, name, method: 'GET', url: `http://x/${name}`, status: passed ? 200 : 500, responseTime: ms,
  testResults: [{ name: 'is ok', passed }],
});
const report = (runId, results) => ({
  schemaVersion: 1, tool: 'apilix', runId, startedAt: '2026-01-01T00:00:00Z',
  iterations: [{ iteration: 1, dataRow: {}, results }],
});

async function write(dir, name, value) {
  await fs.writeFile(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
}

test('compare exits 1 and lists a new failure', async () => {
  await withDir(async (dir) => {
    await write(dir, 'a.json', report('r1', [res('x', 'Login', true), res('y', 'List', true, 100)]));
    await write(dir, 'b.json', report('r2', [res('x', 'Login', false), res('y', 'List', true, 900)]));
    const io = makeIo(dir);
    const code = await runCli(['compare', 'a.json', 'b.json'], io);
    assert.equal(code, 1);
    assert.match(io.out(), /\[REGRESSION\] #1 GET Login/);
    assert.match(io.out(), /status 200 -> 500/);
    assert.match(io.out(), /\[SLOWER\] #1 GET List/);
    assert.match(io.out(), /1 regression\(s\)/);
  });
});

test('compare exits 0 when nothing got worse, even if a request got slower', async () => {
  await withDir(async (dir) => {
    await write(dir, 'a.json', report('r1', [res('x', 'Login', false), res('y', 'List', true, 100)]));
    await write(dir, 'b.json', report('r2', [res('x', 'Login', true), res('y', 'List', true, 900)]));
    const io = makeIo(dir);
    assert.equal(await runCli(['compare', 'a.json', 'b.json'], io), 0);
    assert.match(io.out(), /\[FIXED\]/);
  });
});

test('compare --format json writes a machine-readable comparison to --out', async () => {
  await withDir(async (dir) => {
    await write(dir, 'a.json', report('r1', [res('x', 'Login', true)]));
    await write(dir, 'b.json', report('r2', [res('x', 'Login', false)]));
    const io = makeIo(dir);
    const code = await runCli(['compare', 'a.json', 'b.json', '--format', 'json', '--out', 'diff.json'], io);
    assert.equal(code, 1);
    const out = JSON.parse(await fs.readFile(path.join(dir, 'diff.json'), 'utf8'));
    assert.equal(out.kind, 'comparison');
    assert.equal(out.base.runId, 'r1');
    assert.equal(out.head.runId, 'r2');
    assert.equal(out.summary.regressions, 1);
    assert.equal(out.entries[0].change, 'regression');
  });
});

test('--time-min-ms and --time-min-pct change what counts as slower', async () => {
  await withDir(async (dir) => {
    await write(dir, 'a.json', report('r1', [res('y', 'List', true, 100)]));
    await write(dir, 'b.json', report('r2', [res('y', 'List', true, 150)]));
    const quiet = makeIo(dir);
    await runCli(['compare', 'a.json', 'b.json'], quiet);
    assert.doesNotMatch(quiet.out(), /SLOWER/);
    const strict = makeIo(dir);
    await runCli(['compare', 'a.json', 'b.json', '--time-min-ms', '10', '--time-min-pct', '10'], strict);
    assert.match(strict.out(), /\[SLOWER\]/);
  });
});

test('usage errors exit 2', async () => {
  await withDir(async (dir) => {
    await write(dir, 'a.json', report('r1', []));
    await write(dir, 'bad.json', '{ nope');
    await write(dir, 'other.json', { hello: 'world' });
    for (const args of [
      ['compare', 'a.json', 'missing.json'],
      ['compare', 'a.json', 'bad.json'],
      ['compare', 'a.json', 'other.json'],
      ['compare', 'a.json', 'a.json', '--format', 'xml'],
      ['compare', 'a.json', 'a.json', '--time-min-ms', 'abc'],
      ['compare', 'a.json'],
    ]) {
      const io = makeIo(dir);
      assert.equal(await runCli(args, io), 2, args.join(' '));
      assert.match(io.err(), /Error:/);
    }
  });
});
