'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeDataSource, buildTableQuery, normalizeRows, cellText, loadDataSourceRows, DataSourceError, describeDataSource } = require('../src/dataset-source');
const { InputError } = require('../src/collection-runner');

const pg = { _id: 'pg', type: 'postgres', host: 'h' };
const my = { _id: 'my', type: 'mysql', host: 'h' };
const mongo = { _id: 'mo', type: 'mongodb', database: 'shop' };
const mssql = { _id: 'ms', type: 'mssql' };
const databases = [pg, my, mongo, mssql];

function deps(extra = {}) {
  const calls = { sql: [], mongo: [] };
  return {
    calls,
    databases,
    runtimeVars: { env: 'prod' },
    sqlRows: async (config, sql, limits) => { calls.sql.push({ config, sql, limits }); return { rows: [{ id: 1, name: 'a' }, { id: 2, name: null }], truncated: false }; },
    mongoRows: async (config, op) => { calls.mongo.push({ config, op }); return [{ _id: { _bsontype: 'ObjectId', toString: () => 'abc' }, name: 'x', address: { city: 'Paris' }, n: 3 }]; },
    ...extra,
  };
}

test('sanitizeDataSource keeps known fields, bounds the limit and refuses unusable input', () => {
  const s = sanitizeDataSource({ connectionId: 'pg', mode: 'table', table: ' orders ', limit: 99999, evil: 1, columns: ['a', '', 5] });
  assert.deepEqual(s, { type: 'database', connectionId: 'pg', mode: 'table', limit: 1000, table: 'orders', columns: ['a'] });
  assert.equal(sanitizeDataSource({ connectionId: 'pg', mode: 'query', sql: 'select 1' }).limit, 100);
  for (const bad of [null, [], {}, { connectionId: 'x' }, { connectionId: 'x', mode: 'nope' }]) assert.throws(() => sanitizeDataSource(bad), InputError);
  assert.equal(describeDataSource(s), 'orders');
});

test('buildTableQuery quotes names per engine and refuses anything that is not a plain name', () => {
  const src = { schema: 'app', table: 'orders', columns: ['id', 'total'], where: "status = 'new'", orderBy: 'id DESC', limit: 5 };
  assert.equal(buildTableQuery(src, 'postgres'), 'SELECT "id", "total" FROM "app"."orders" WHERE (status = \'new\') ORDER BY id DESC LIMIT 6'); // one more than the limit: tells whether there is more
  assert.equal(buildTableQuery({ table: 't', limit: 2 }, 'mysql'), 'SELECT * FROM `t` LIMIT 3');
  for (const bad of ['a b', 'a"b', 'a;drop table x', 'x--y', '1x', 'a.b']) assert.throws(() => buildTableQuery({ table: bad, limit: 1 }, 'postgres'), DataSourceError);
  assert.throws(() => buildTableQuery({ table: 't', columns: ['ok', 'no good'], limit: 1 }, 'postgres'), DataSourceError);
  assert.throws(() => buildTableQuery({ limit: 1 }, 'postgres'), DataSourceError);
});

test('cellText turns every kind of value into the text a variable carries', () => {
  assert.equal(cellText(null), '');
  assert.equal(cellText(undefined), '');
  assert.equal(cellText(12), '12');
  assert.equal(cellText(false), 'false');
  assert.equal(cellText(10n), '10');
  assert.equal(cellText(new Date('2024-01-02T03:04:05Z')), '2024-01-02T03:04:05.000Z');
  assert.equal(cellText(new Date('x')), '');
  assert.equal(cellText({ a: [1, { b: 2 }] }), '{"a":[1,{"b":2}]}');
  assert.equal(cellText({ _bsontype: 'Decimal128', toString: () => '1.5' }), '1.5');
  assert.equal(cellText(Buffer.from([1, 2])), '(binary, 2 bytes)');
});

test('normalizeRows gives every row the same columns, in order of appearance, or the fixed paths', () => {
  const n = normalizeRows([{ a: 1 }, { b: 2, a: 3 }]);
  assert.deepEqual(n.columns, ['a', 'b']);
  assert.deepEqual(n.rows, [{ a: '1', b: '' }, { a: '3', b: '2' }]);
  const p = normalizeRows([{ x: { y: 'deep' }, z: 1 }], ['x.y', 'z', 'missing']);
  assert.deepEqual(p.rows, [{ 'x.y': 'deep', z: '1', missing: '' }]);
});

test('SQL query mode reads through the read-only function, strips the final semicolon, resolves {{variables}} and normalizes', async () => {
  const d = deps();
  const r = await loadDataSourceRows({ connectionId: 'pg', mode: 'query', sql: "SELECT id, name FROM users WHERE env = '{{env}}';", limit: 50 }, d);
  assert.equal(d.calls.sql[0].sql, "SELECT id, name FROM users WHERE env = 'prod'");
  assert.deepEqual(d.calls.sql[0].limits, { maxRows: 51, timeoutMs: 30000 });
  assert.deepEqual(r, { columns: ['id', 'name'], rows: [{ id: '1', name: 'a' }, { id: '2', name: '' }], truncated: false });
});

test('SQL table mode builds the query for the connection engine', async () => {
  const d = deps();
  await loadDataSourceRows({ connectionId: 'my', mode: 'table', table: 'users', limit: 3 }, d);
  assert.equal(d.calls.sql[0].sql, 'SELECT * FROM `users` LIMIT 4');
});

test('a cleared limit means the default, not one row', () => {
  for (const limit of [null, '', undefined, 0, -3, 'abc']) assert.equal(sanitizeDataSource({ connectionId: 'a', mode: 'query', limit }).limit, 100);
  assert.equal(sanitizeDataSource({ connectionId: 'a', mode: 'query', limit: '25' }).limit, 25);
});

test('refuses comments, semicolons and row counts in the filter and sort order of the table mode', () => {
  for (const where of ["a = 1 -- only", 'a = 1; drop table x', 'a /* x */ = 1']) assert.throws(() => buildTableQuery({ table: 't', where, limit: 1 }, 'postgres'), /comments or semicolons/);
  assert.throws(() => buildTableQuery({ table: 't', orderBy: 'id LIMIT 5', limit: 1 }, 'postgres'), /columns only/);
  assert.throws(() => buildTableQuery({ table: 't', orderBy: 'id OFFSET 5', limit: 1 }, 'postgres'), /columns only/);
});

test('table mode detects more rows than the limit', async () => {
  const d = deps({ sqlRows: async () => ({ rows: [{ a: 1 }, { a: 2 }, { a: 3 }], truncated: false }) });
  const r = await loadDataSourceRows({ connectionId: 'pg', mode: 'table', table: 't', limit: 2 }, d);
  assert.equal(r.rows.length, 2);
  assert.equal(r.truncated, true);
});

test('says when rows were cut', async () => {
  const d = deps({ sqlRows: async () => ({ rows: [{ a: 1 }], truncated: true }) });
  assert.equal((await loadDataSourceRows({ connectionId: 'pg', mode: 'query', sql: 'select 1' }, d)).truncated, true);
});

test('refuses what the connection cannot do', async () => {
  const d = deps();
  const run = (s) => loadDataSourceRows(s, d);
  await assert.rejects(run({ connectionId: 'nope', mode: 'query', sql: 'x' }), /not found/);
  await assert.rejects(run({ connectionId: 'ms', mode: 'query', sql: 'select 1' }), /not mssql/);
  await assert.rejects(run({ connectionId: 'pg', mode: 'collection', collection: 'c' }), /tables, not collections/);
  await assert.rejects(run({ connectionId: 'mo', mode: 'table', table: 't' }), /collections, not tables/);
  await assert.rejects(run({ connectionId: 'pg', mode: 'query', sql: '  ' }), DataSourceError);
  await assert.rejects(loadDataSourceRows({ connectionId: 'my', mode: 'query', sql: 'select 1' }, deps({ sqlEngines: ['postgres'] })), /not mysql/);
});

test('MongoDB collection mode: filter, sort, limit + 1 to detect a cut, field paths as columns, ObjectId as text', async () => {
  const d = deps();
  const r = await loadDataSourceRows({ connectionId: 'mo', mode: 'collection', collection: 'users', filter: '{"env":"{{env}}"}', sort: '{"name":1}', columns: ['name', 'address.city'], limit: 10 }, d);
  const op = d.calls.mongo[0].op;
  assert.deepEqual(op, { database: 'shop', collection: 'users', operation: 'find', filter: { env: 'prod' }, projection: { name: 1, 'address.city': 1, _id: 0 }, sort: { name: 1 }, limit: 11 });
  assert.deepEqual(r.columns, ['name', 'address.city']);
  assert.deepEqual(r.rows, [{ name: 'x', 'address.city': 'Paris' }]);
  const all = await loadDataSourceRows({ connectionId: 'mo', mode: 'collection', collection: 'users' }, deps());
  assert.deepEqual(all.columns, ['_id', 'name', 'address', 'n']);
  assert.equal(all.rows[0]._id, 'abc');
  assert.equal(all.rows[0].address, '{"city":"Paris"}');
});

test('MongoDB refuses script and write stages, bad JSON and a missing collection', async () => {
  const run = (s) => loadDataSourceRows({ connectionId: 'mo', ...s }, deps());
  await assert.rejects(run({ mode: 'collection', collection: 'c', filter: '{"$where":"1==1"}' }), /\$where is not allowed/);
  await assert.rejects(run({ mode: 'collection', collection: 'c', filter: '{"a":{"$expr":{"$function":{}}}}' }), /\$function/);
  await assert.rejects(run({ mode: 'query', collection: 'c', pipeline: '[{"$match":{}},{"$out":"x"}]' }), /\$out writes data/);
  await assert.rejects(run({ mode: 'query', collection: 'c', pipeline: '[{"$merge":{"into":"x"}}]' }), /\$merge/);
  await assert.rejects(run({ mode: 'collection', collection: 'c', filter: '{nope' }), /filter is not valid/);
  await assert.rejects(run({ mode: 'collection' }), /Choose a collection/);
  await assert.rejects(run({ mode: 'collection', collection: 'c', columns: ['a b'] }), /not a field path/);
  await assert.rejects(run({ mode: 'query', collection: 'c', pipeline: '[]' }), /non-empty/);
  await assert.rejects(run({ mode: 'query', pipeline: '[{"$match":{}}]' }), /Choose the collection/);
});

test('MongoDB aggregation: the pipeline gets a final limit', async () => {
  const d = deps();
  await loadDataSourceRows({ connectionId: 'mo', mode: 'query', collection: 'orders', pipeline: '[{"$match":{"a":1}}]', limit: 7 }, d);
  assert.deepEqual(d.calls.mongo[0].op.pipeline, [{ $match: { a: 1 } }, { $limit: 8 }]);
  assert.equal(d.calls.mongo[0].op.operation, 'aggregate');
});

test('resolves {{variables}} in the connection through the caller', async () => {
  const d = deps({ resolveConfig: (c, v) => ({ ...c, host: `${c.host}-${v.env}` }) });
  await loadDataSourceRows({ connectionId: 'pg', mode: 'query', sql: 'select 1' }, d);
  assert.equal(d.calls.sql[0].config.host, 'h-prod');
});

test('isChosenLimit: only a limit that is neither the default nor the maximum was typed on purpose', () => {
  const { isChosenLimit } = require('../src/dataset-source');
  assert.equal(isChosenLimit({ limit: 10 }), true);
  assert.equal(isChosenLimit({ limit: '25' }), true);
  assert.equal(isChosenLimit({ limit: 100 }), false);
  assert.equal(isChosenLimit({ limit: 1000 }), false);
  assert.equal(isChosenLimit({ limit: 5000 }), false); // clamped to the maximum
  assert.equal(isChosenLimit({}), false);
  assert.equal(isChosenLimit({ limit: '' }), false);
  assert.equal(isChosenLimit({ limit: null }), false);
  assert.equal(isChosenLimit(null), false);
});
