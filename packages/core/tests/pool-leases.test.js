'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPoolLeases } = require('../src/pool-leases');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a replaced pool is closed when its last query is over; one that comes back stays open', async () => {
  const open = new Set(); const log = [];
  const leases = createPoolLeases({ open: async (key) => { if (!open.has(key)) { open.add(key); log.push(`open ${key}`); } return key; }, close: async (key) => { await wait(5); open.delete(key); log.push(`close ${key}`); } });
  const active = new Map();
  const query = (key, ms) => leases.use(active, 'db', key, {}, async (pool) => { await wait(ms); assert.ok(open.has(pool), `${pool} was closed`); return pool; });
  assert.deepEqual(await Promise.all([query('a', 30), query('b', 10), query('a', 20), query('c', 5)]), ['a', 'b', 'a', 'c']);
  await wait(20);
  assert.deepEqual([...open], ['c']);
  await Promise.all([query('d', 1), query('c', 20)]);
  await wait(20);
  assert.deepEqual([...open], ['c']);
  // one after the other: the one before is closed first
  log.length = 0;
  await query('e', 1); await query('c', 1);
  await wait(10);
  assert.deepEqual(log, ['close c', 'open e', 'close e', 'open c']);
  await assert.rejects(leases.use(active, 'db', 'c', {}, async () => { throw new Error('no'); }), /no/);
  assert.equal(await query('c', 1), 'c');
});
