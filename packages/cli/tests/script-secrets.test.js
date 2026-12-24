'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');

async function withRun(fn) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.headers['x-token']); res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-secrets-'));
  try {
    const col = { info: { name: 'S', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: `http://127.0.0.1:${server.address().port}/x` }, header: [{ key: 'X-Token', value: '{{token}}' }] }, event: [{ listen: 'test', script: { exec: ["apx.test('hidden', () => apx.expect(apx.environment.get('token')).to.equal(undefined));"] } }] }] };
    const env = { name: 'E', values: [{ key: 'token', value: 'sk-very-secret', enabled: true, type: 'secret' }] };
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(col));
    await fs.writeFile(path.join(dir, 'e.json'), JSON.stringify(env));
    await fn(dir, seen);
  } finally { await new Promise(r => server.close(r)); await fs.rm(dir, { recursive: true, force: true }); }
}
const makeIo = (cwd) => ({ cwd, stdout: { write() {} }, stderr: { write() {} } });

test('usage documents --allow-script-secrets', () => {
  assert.match(usage(), /--allow-script-secrets/);
});

test('scripts cannot read a secret variable unless --allow-script-secrets is given', async () => {
  await withRun(async (dir, seen) => {
    assert.equal(await runCli(['run', 'c.json', '-e', 'e.json', '--no-color'], makeIo(dir)), 0);
    assert.equal(await runCli(['run', 'c.json', '-e', 'e.json', '--no-color', '--allow-script-secrets'], makeIo(dir)), 1);
    assert.deepEqual(seen, ['sk-very-secret', 'sk-very-secret']);
  });
});
