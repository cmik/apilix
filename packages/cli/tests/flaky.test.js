'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-flaky-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const res = (id, passed, extra = {}) => ({
  requestId: id, name: `Req ${id}`, method: 'GET', url: `http://x/${id}`, status: passed ? 200 : 500, responseTime: 100,
  testResults: [{ name: 'is ok', passed }], ...extra,
});
const report = (n, results, extra = {}) => ({
  schemaVersion: 1, tool: 'apilix', runId: `r${n}`, collectionName: 'C',
  startedAt: `2026-01-0${n}T00:00:00Z`, iterations: [{ iteration: 1, results }], ...extra,
});

async function write(dir, name, value) {
  await fs.writeFile(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
}

async function threeRuns(dir) {
  await write(dir, 'r1.json', report(1, [res('a', true), res('b', true)]));
  await write(dir, 'r2.json', report(2, [res('a', true), res('b', false)]));
  await write(dir, 'r3.json', report(3, [res('a', true), res('b', true)]));
}

test('flaky lists the unstable request and exits 0 by default', async () => {
  await withDir(async (dir) => {
    await threeRuns(dir);
    const io = makeIo(dir);
    assert.equal(await runCli(['flaky', 'r1.json', 'r2.json', 'r3.json'], io), 0);
    assert.match(io.out(), /\[FLAKY\] GET Req b \| failed 1\/3 \(33%\)/);
    assert.ok(!/Req a \|/.test(io.out()));
    assert.match(io.err(), /1 flaky/);
  });
});

test('--fail-on-flaky exits 1 only when a request is flaky', async () => {
  await withDir(async (dir) => {
    await threeRuns(dir);
    assert.equal(await runCli(['flaky', 'r1.json', 'r2.json', 'r3.json', '--fail-on-flaky'], makeIo(dir)), 1);
    await write(dir, 'ok2.json', report(2, [res('a', true), res('b', true)]));
    assert.equal(await runCli(['flaky', 'r1.json', 'ok2.json', 'r3.json', '--fail-on-flaky'], makeIo(dir)), 0);
  });
});

test('a directory is read in full, ignoring files that are not reports', async () => {
  await withDir(async (dir) => {
    await fs.mkdir(path.join(dir, 'reports'));
    const sub = path.join(dir, 'reports');
    await write(sub, 'r1.json', report(1, [res('b', true)]));
    await write(sub, 'r2.json', report(2, [res('b', false)]));
    await write(sub, 'r3.json', report(3, [res('b', true)]));
    await write(sub, 'notes.json', '{"hello":1}');
    await write(sub, 'readme.txt', 'x');
    const io = makeIo(dir);
    assert.equal(await runCli(['flaky', 'reports'], io), 0);
    assert.match(io.out(), /\[FLAKY\]/);
    assert.match(io.err(), /Skipped 1 file\(s\).*notes\.json/);
  });
});

test('reports are ordered by date, whatever the order of the arguments', async () => {
  await withDir(async (dir) => {
    await threeRuns(dir);
    const io = makeIo(dir);
    await runCli(['flaky', 'r3.json', 'r1.json', 'r2.json', '--format', 'json'], io);
    const json = JSON.parse(io.out());
    assert.deepEqual(json.reports, ['r1.json', 'r2.json', 'r3.json']);
    assert.equal(json.kind, 'flakiness');
    assert.equal(json.items.find(i => i.requestId === 'b').status, 'flaky');
  });
});

test('--min-runs, --out and the warning about mixed collections', async () => {
  await withDir(async (dir) => {
    await write(dir, 'r1.json', report(1, [res('b', true)]));
    await write(dir, 'r2.json', report(2, [res('b', false)], { collectionName: 'Other' }));
    const io = makeIo(dir);
    assert.equal(await runCli(['flaky', 'r1.json', 'r2.json', '--min-runs', '2', '--out', 'out/a.txt'], io), 0);
    assert.match(io.err(), /not all from the same collection/);
    assert.match(await fs.readFile(path.join(dir, 'out', 'a.txt'), 'utf8'), /\[REGRESSED\]/);
  });
});

test('usage errors exit 2', async () => {
  await withDir(async (dir) => {
    await write(dir, 'r1.json', report(1, [res('a', true)]));
    await write(dir, 'bad.json', '{"nope":1}');
    const cases = [
      [['flaky', 'r1.json'], /At least 2 reports/],
      [['flaky', 'r1.json', 'bad.json'], /Invalid bad\.json report/],
      [['flaky', 'r1.json', 'missing.json'], /Unable to read report file/],
      [['flaky', 'r1.json', 'r1.json', '--min-runs', 'x'], /Invalid --min-runs/],
      [['flaky', 'r1.json', 'r1.json', '--min-runs', '1'], /minRuns/],
      [['flaky', 'r1.json', 'r1.json', '--format', 'xml'], /Unsupported --format/],
    ];
    for (const [argv, re] of cases) {
      const io = makeIo(dir);
      assert.equal(await runCli(argv, io), 2, argv.join(' '));
      assert.match(io.err(), re, argv.join(' '));
    }
  });
});
