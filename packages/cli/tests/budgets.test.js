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
    const delay = req.url === '/slow' ? 700 : 0;
    const status = req.url === '/broken' ? 500 : 200;
    setTimeout(() => { res.writeHead(status); res.end('{}'); }, delay);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(r => server.close(r)); }
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-budget-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const statusTest = [{ listen: 'test', script: { exec: ["apx.test('is 200', () => apx.expect(apx.response.code).to.equal(200));"] } }];

async function writeCollection(dir, base, paths) {
  const item = paths.map((p, i) => ({ id: `r${i}`, name: p, request: { method: 'GET', url: { raw: `${base}/${p}` } }, event: statusTest }));
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'Budget', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item }));
}

const run = (dir, extra) => {
  const io = makeIo(dir);
  return runCli(['run', 'c.json', '--no-color', '--reporter', 'json', '--out', 'r.json', ...extra], io).then(code => ({ code, io }));
};

test('no budget: nothing changes', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, ['fast', 'slow']);
    const { code } = await run(dir, []);
    assert.equal(code, 0);
    const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8'));
    assert.equal(report.budgets, undefined);
  }));
});

test('--budget-max-ms: a slow request exits 3 when it is the only problem', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, ['fast', 'slow']);
    const { code, io } = await run(dir, ['--budget-max-ms', '400']);
    assert.equal(code, 3);
    assert.match(io.err(), /Budgets: 1 request\(s\) above 400 ms/);
    const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8'));
    assert.equal(report.budgets.maxBreaches.length, 1);
    assert.equal(report.budgets.maxBreaches[0].name, 'slow');
    assert.equal(report.summary.budgetFailed, 1);
  }));
});

test('--budget-max-ms: a generous budget passes', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, ['fast', 'slow']);
    const { code } = await run(dir, ['--budget-max-ms', '5000']);
    assert.equal(code, 0);
  }));
});

test('--budget-p95-ms: exits 3 when the p95 is above the budget', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, ['slow', 'slow']);
    const { code, io } = await run(dir, ['--budget-p95-ms', '100']);
    assert.equal(code, 3);
    assert.match(io.err(), /exceeded/);
    const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8'));
    assert.equal(report.budgets.p95Breached, true);
    assert.ok(report.budgets.p95ValueMs >= 600);
  }));
});

test('a real failure wins over a budget breach: exit 1', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, ['slow', 'broken']);
    const { code } = await run(dir, ['--budget-max-ms', '400']);
    assert.equal(code, 1);
  }));
});

test('invalid budget values exit 2', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base, ['fast']);
    for (const extra of [['--budget-max-ms', 'abc'], ['--budget-p95-ms', '0'], ['--budget-max-ms', '-3']]) {
      const { code, io } = await run(dir, extra);
      assert.equal(code, 2, extra.join(' '));
      assert.match(io.err(), /budgets\./);
    }
  }));
});
