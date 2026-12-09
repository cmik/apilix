'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let Database = null;
try { Database = require('better-sqlite3'); new Database(':memory:').close(); } catch { Database = null; } // native module built for Electron here
const sqliteTest = (name, fn) => test(name, { skip: Database ? false : 'better-sqlite3 is not built for this Node' }, fn);
const { readOnlyQuery } = require('./database-readonly');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-ro-'));
  const file = path.join(dir, 't.db');
  const db = new Database(file);
  db.exec("CREATE TABLE t (id INTEGER, name TEXT, blob BLOB); INSERT INTO t VALUES (1,'a',x'0102'),(2,'b',NULL),(3,'c',NULL);");
  db.close();
  return { type: 'sqlite', filePath: file };
}

sqliteTest('sqlite: rows come back, capped, with binary values described', async () => {
  const cfg = fixture();
  const r = await readOnlyQuery(cfg, 'SELECT id, name, blob FROM t ORDER BY id', { maxRows: 2 });
  assert.deepEqual(r.columns, ['id', 'name', 'blob']);
  assert.equal(r.rows.length, 2);
  assert.equal(r.truncated, true);
  assert.equal(r.rows[0].blob, '(binary, 2 bytes)');
});

sqliteTest('sqlite: nothing can be written, whatever the text of the query', async () => {
  const cfg = fixture();
  for (const sql of ['DELETE FROM t', "INSERT INTO t VALUES (9,'z',NULL)", 'DROP TABLE t', "SELECT 1; DROP TABLE t", "WITH x AS (SELECT 1) DELETE FROM t", 'PRAGMA query_only = OFF; DELETE FROM t']) {
    await assert.rejects(() => readOnlyQuery(cfg, sql), /./, sql);
  }
  const check = new Database(cfg.filePath, { readonly: true });
  assert.equal(check.prepare('SELECT count(*) AS n FROM t').get().n, 3);
  check.close();
});

test('other engines and bad input are refused', async () => {
  await assert.rejects(() => readOnlyQuery({ type: 'oracle' }, 'select 1'), /support/);
  await assert.rejects(() => readOnlyQuery({ type: 'mongodb' }, 'select 1'), /support/);
  await assert.rejects(() => readOnlyQuery({ type: 'sqlite', filePath: 'x.db' }, '  '), /sql must be/);
});
