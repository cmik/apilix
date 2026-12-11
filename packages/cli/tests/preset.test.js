'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withServer(fn) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, hits); }
  finally { await new Promise(r => server.close(r)); }
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-preset-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const req = (id, base) => ({ id, name: id.toUpperCase(), request: { method: 'GET', url: { raw: `${base}/${id}` } } });

async function writeCollection(dir, base, presets) {
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({
    info: { name: 'Presets', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [req('a', base), { name: 'Folder', item: [req('b', base), req('c', base)] }, req('d', base)],
    apilix: { presets },
  }));
}

const run = async (dir, extra) => {
  const io = makeIo(dir);
  const code = await runCli(['run', 'c.json', '--no-color', '--reporter', 'json', '--out', 'r.json', ...extra], io);
  const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8').catch(() => 'null'));
  return { code, io, report };
};

test('--preset runs only the selected requests, in the preset order', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, [{ id: 'p1', name: 'Smoke', requestIds: ['d', 'b'] }]);
    const { code, report } = await run(dir, ['--preset', 'smoke']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/d', '/b']);
    assert.equal(report.config.preset, 'Smoke');
  }));
});

test('a preset can be selected by id; without requestIds it runs everything', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, [{ id: 'p1', name: 'All' }]);
    const { code } = await run(dir, ['--preset', 'p1']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/a', '/b', '/c', '/d']);
  }));
});

test('the preset provides run options, and options typed on the command line win', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, [{ id: 'p1', name: 'Twice', requestIds: ['a'], iterations: 2 }]);
    await run(dir, ['--preset', 'Twice']);
    assert.deepEqual(hits, ['/a', '/a']);
    hits.length = 0;
    await run(dir, ['--preset', 'Twice', '--iterations', '3']);
    assert.deepEqual(hits, ['/a', '/a', '/a']);
  }));
});

test('the preset budget applies, and an explicit budget flag wins', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, [{ id: 'p1', name: 'Budget', requestIds: ['a'], budgetMaxMs: 5000 }]);
    const a = await run(dir, ['--preset', 'Budget']);
    assert.equal(a.report.budgets.maxMs, 5000);
    const b = await run(dir, ['--preset', 'Budget', '--budget-max-ms', '9000']);
    assert.equal(b.report.budgets.maxMs, 9000);
  }));
});

test('requests that no longer exist are skipped with a warning', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, [{ id: 'p1', name: 'Old', requestIds: ['a', 'gone'] }]);
    const { code, io } = await run(dir, ['--preset', 'Old']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/a']);
    assert.match(io.err(), /1 selected request\(s\) no longer exist/);
  }));
});

test('usage errors exit 2: unknown preset, nothing selectable, --rerun-failed', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, [{ id: 'p1', name: 'Ghost', requestIds: ['x', 'y'] }, { id: 'p2', name: 'Real', requestIds: ['a'] }]);
    const unknown = await run(dir, ['--preset', 'nope']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.io.err(), /not found.*"Ghost", "Real"/);
    const ghost = await run(dir, ['--preset', 'Ghost']);
    assert.equal(ghost.code, 2);
    assert.match(ghost.io.err(), /selects no request that exists/);
    await fs.writeFile(path.join(dir, 'prev.json'), JSON.stringify({ tool: 'apilix', iterations: [] }));
    const combo = await run(dir, ['--preset', 'Real', '--rerun-failed', 'prev.json']);
    assert.equal(combo.code, 2);
    assert.deepEqual(hits, []);
  }));
});

test('a request without an id outside the preset does not run', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({
      info: { name: 'Presets' },
      item: [req('a', base), { name: 'NoId', request: { method: 'GET', url: { raw: `${base}/noid` } } }],
      apilix: { presets: [{ id: 'p1', name: 'P', requestIds: ['a'] }] },
    }));
    const { code } = await run(dir, ['--preset', 'P']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/a']);
  }));
});
