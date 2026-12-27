'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MongoClient } = require('mongodb');
const dbManager = require('./database-manager');

test('two first queries at the same time open one connection', async (t) => {
  let opened = 0;
  let closed = 0;
  t.mock.method(MongoClient.prototype, 'connect', async function () { opened++; await new Promise((r) => setTimeout(r, 10)); return this; });
  t.mock.method(MongoClient.prototype, 'close', async () => { closed++; });
  const config = { type: 'mongodb', connectionUri: 'mongodb://127.0.0.1:1/x' };
  await Promise.all([dbManager.createPool('race', config), dbManager.createPool('race', { ...config })]);
  assert.equal(opened, 1);
  assert.ok(dbManager.hasPool('race'));
  await dbManager.closePool('race');
  assert.equal(closed, 1);
});
