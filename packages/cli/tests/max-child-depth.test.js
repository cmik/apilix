'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');
const { setExecutorConfig } = require('@apilix/core/request-engine');

test.afterEach(() => setExecutorConfig({ maxChildDepth: 10 }));

async function withLoop(fn) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-depth-'));
  try {
    const col = { info: { name: 'L', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ id: 'l', name: 'Loop', request: { method: 'GET', url: { raw: `http://127.0.0.1:${server.address().port}/x` } }, event: [{ listen: 'test', script: { exec: ["apx.executeRequest('Loop', () => {});"] } }] }] };
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(col));
    await fn(dir, hits);
  } finally { await new Promise(r => server.close(r)); await fs.rm(dir, { recursive: true, force: true }); }
}
const makeIo = (cwd) => { const err = []; return { cwd, stdout: { write() {} }, stderr: { write: c => err.push(String(c)) }, err: () => err.join('') }; };

test('usage documents --max-child-depth', () => {
  assert.match(usage(), /--max-child-depth <n>/);
});

test('a self-calling request stops after the depth given by --max-child-depth', async () => {
  await withLoop(async (dir, hits) => {
    const code = await runCli(['run', 'c.json', '--execute-child-requests', '--max-child-depth', '2', '--no-color'], makeIo(dir));
    assert.equal(hits.length, 3);
    assert.equal(code, 1); // the depth-limit test failed
  });
});

test('--max-child-depth refuses a value that is not a whole number from 0 to 1000', async () => {
  await withLoop(async (dir) => {
    for (const bad of ['-1', 'x', '1.5', '5000', '', ' ', '0x10', '1e2']) {
      const io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--execute-child-requests', '--max-child-depth', bad], io), 2);
      assert.match(io.err(), /--max-child-depth must be/);
    }
  });
});

test('the table lists the nested requests of a self-calling request, one step further in each time', async () => {
  await withLoop(async (dir) => {
    const out = [];
    const io = { cwd: dir, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => out.push(String(c)) } };
    await runCli(['run', 'c.json', '--execute-child-requests', '--max-child-depth', '3', '--no-color'], io);
    const text = out.join('');
    assert.equal((text.match(/->/g) || []).length, 3);
    assert.match(text, /\| {5}-> Loop/);
  });
});
