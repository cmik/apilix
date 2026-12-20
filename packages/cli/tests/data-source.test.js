'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');
const { readDataSource } = require('../src/dataset');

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

const pg = { _id: 'pg', type: 'postgres', host: 'h', database: 'd' };
const mo = { _id: 'mo', type: 'mongodb', connectionUri: 'mongodb://h', database: 'shop' };
const asIs = (c) => c;

test('rows of a table become strings, NULL empty, and the limit is read with one more row', async () => {
  const calls = [];
  const db = [pg];
  // exercised through the public function with a stub driver layer
  const { datasetDeps } = require('../src/dataset');
  const deps = datasetDeps(db, {}, null, asIs);
  deps.sqlRows = async (config, sql, limits) => { calls.push({ sql, limits }); return { rows: [{ id: 1, email: 'a@x', note: null }, { id: 2, email: 'b@x', note: 'n' }, { id: 3, email: 'c@x', note: null }], truncated: false }; };
  const { loadDataSourceRows } = require('@apilix/core/dataset-source');
  const out = await loadDataSourceRows({ type: 'database', connectionId: 'pg', mode: 'table', table: 'users', limit: 2 }, deps);
  assert.deepEqual(out.rows, [{ id: '1', email: 'a@x', note: '' }, { id: '2', email: 'b@x', note: 'n' }]);
  assert.equal(out.truncated, true);
  assert.equal(calls[0].limits.maxRows, 3);
});

test('the MongoDB adapter sends find and aggregate to the CLI client with a time limit', async () => {
  const seen = [];
  const mongoApi = { mongoQuery: async (id, op, doc, opts) => { seen.push({ id, op, doc, opts }); return { result: [{ name: 'Ada', address: { city: 'Paris' } }] }; } };
  const found = await readDataSource({ type: 'database', connectionId: 'mo', mode: 'collection', collection: 'people', filter: '{"age":{"$gte":30}}', columns: ['name', 'address.city'] }, [mo], {}, mongoApi, asIs);
  assert.deepEqual(found.rows, [{ name: 'Ada', 'address.city': 'Paris' }]);
  assert.equal(seen[0].op, 'find');
  assert.deepEqual(seen[0].doc, { database: 'shop', collection: 'people', query: { age: { $gte: 30 } } });
  assert.equal(seen[0].opts.maxTimeMS, 30000);
  await readDataSource({ type: 'database', connectionId: 'mo', mode: 'query', collection: 'people', pipeline: '[{"$match":{}}]' }, [mo], {}, mongoApi, asIs);
  assert.equal(seen[1].op, 'aggregate');
  assert.equal(seen[1].opts.maxTimeMS, 30000);
});

test('readDataSource tells a typed limit from the default one when rows are left out', async () => {
  const docs = n => ({ mongoQuery: async () => ({ result: Array.from({ length: n }, (_, i) => ({ n: i })) }) });
  const base = { type: 'database', connectionId: 'mo', mode: 'collection', collection: 'people' };
  const typed = await readDataSource({ ...base, limit: 10 }, [mo], {}, docs(50), asIs);
  assert.deepEqual([typed.rows.length, typed.truncated, typed.limitChosen], [10, true, true]);
  const dflt = await readDataSource({ ...base, limit: 100 }, [mo], {}, docs(500), asIs);
  assert.deepEqual([dflt.rows.length, dflt.truncated, dflt.limitChosen], [100, true, false]);
  const unset = await readDataSource(base, [mo], {}, docs(500), asIs);
  assert.deepEqual([unset.rows.length, unset.truncated, unset.limitChosen], [100, true, false]);
});

test('an empty result is an error', async () => {
  const mongoApi = { mongoQuery: async () => ({ result: [] }) };
  await assert.rejects(readDataSource({ type: 'database', connectionId: 'mo', mode: 'collection', collection: 'people' }, [mo], {}, mongoApi, asIs), /no rows/);
});

test('a database that cannot be reached is reported without the usage text', async () => {
  await withDir(async dir => {
    await setup(dir);
    const io = makeIo(dir);
    const code = await runCli(['run', 'c.json', '--databases', 'db.json', '--data-source', 'ds.json', '--no-color'], io);
    assert.equal(code, 2);
    assert.match(io.err(), /Data source: /);
    assert.doesNotMatch(io.err(), /Usage:/);
  });
});
