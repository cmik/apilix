'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');

test('usage documents --allow-domain', () => {
  assert.match(usage(), /--allow-domain <pattern>/);
});

test('--allow-domain refuses other domains, and only when given', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits += 1; res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-domains-'));
  const err = [];
  const io = { cwd: dir, stdout: { write() {} }, stderr: { write: c => err.push(String(c)) } };
  try {
    const col = { info: { name: 'D', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: `http://127.0.0.1:${server.address().port}/x` } } }] };
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(col));
    assert.equal(await runCli(['run', 'c.json', '--no-color'], io), 0);
    assert.equal(await runCli(['run', 'c.json', '--no-color', '--allow-domain', 'api.example.com'], io), 1);
    assert.equal(await runCli(['run', 'c.json', '--no-color', '--allow-domain', 'api.example.com', '--allow-domain', '127.0.0.1'], io), 0);
    assert.equal(hits, 2);
    assert.equal(await runCli(['run', 'c.json', '--allow-domain', '*'], io), 2);
  } finally { await new Promise(r => server.close(r)); await fs.rm(dir, { recursive: true, force: true }); }
});
