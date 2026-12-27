'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSqlite } = require('./sqlite-driver');

test('SQLite is refused with a message on a Node.js that would crash, and works on this one', () => {
  assert.throws(() => loadSqlite('9'), /SQLite needs Node\.js 22\.14, 23\.6 or later/);
  const db = new (loadSqlite())(':memory:');
  assert.deepEqual(db.prepare('select 1 as ok').get(), { ok: 1 });
  db.close();
});
