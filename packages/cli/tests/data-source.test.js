'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-ds-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}
async function setup(dir, { source, databases } = {}) {
  const collection = { info: { name: 'DS', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url: { raw: 'http://127.0.0.1:1/x' } } }] };
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(collection));
  await fs.writeFile(path.join(dir, 'ds.json'), JSON.stringify(source || { type: 'database', connectionId: 'pg', mode: 'table', table: 'users' }));
  await fs.writeFile(path.join(dir, 'rows.json'), '[{"a":"1"}]');
  await fs.writeFile(path.join(dir, 'db.json'), JSON.stringify(databases || [{ _id: 'pg', name: 'PG', type: 'postgres', host: '127.0.0.1', port: 1, username: 'u', password: 'p', database: 'd', ssl: false }]));
}

test('usage documents --data-source', () => {
  assert.match(usage(), /--data-source <file>/);
});

test('--data-source cannot be combined with another data file', async () => {
  await withDir(async dir => {
    await setup(dir);
    const io = makeIo(dir);
    const code = await runCli(['run', 'c.json', '--databases', 'db.json', '--data-source', 'ds.json', '--data', 'rows.json'], io);
    assert.equal(code, 2);
    assert.match(io.err(), /--data-source cannot be combined/);
  });
});

test('--data-source needs --databases', async () => {
  await withDir(async dir => {
    await setup(dir);
    const io = makeIo(dir);
    const code = await runCli(['run', 'c.json', '--data-source', 'ds.json'], io);
    assert.equal(code, 2);
    assert.match(io.err(), /provide --databases/);
  });
});

test('--data-source names a connection that is not in --databases', async () => {
  await withDir(async dir => {
    await setup(dir, { source: { type: 'database', connectionId: 'nope', mode: 'table', table: 'users' } });
    const io = makeIo(dir);
    const code = await runCli(['run', 'c.json', '--databases', 'db.json', '--data-source', 'ds.json'], io);
    assert.equal(code, 2);
    assert.match(io.err(), /nope/);
  });
});

test('--data-source refuses a statement that is not a read, before any connection', async () => {
  await withDir(async dir => {
    await setup(dir, { source: { type: 'database', connectionId: 'pg', mode: 'table', table: 'users', where: '1=1; DROP TABLE users' } });
    const io = makeIo(dir);
    const code = await runCli(['run', 'c.json', '--databases', 'db.json', '--data-source', 'ds.json'], io);
    assert.equal(code, 2);
    assert.match(io.err(), /semicolons/);
  });
});

test('--data-source says which engines the CLI can read', async () => {
  await withDir(async dir => {
    await setup(dir, { databases: [{ _id: 'pg', name: 'S', type: 'sqlite', filePath: '/tmp/x.db' }] });
    const io = makeIo(dir);
    const code = await runCli(['run', 'c.json', '--databases', 'db.json', '--data-source', 'ds.json'], io);
    assert.equal(code, 2);
    assert.match(io.err(), /postgres, mysql and mongodb|not sqlite|unsupported/i);
  });
});
