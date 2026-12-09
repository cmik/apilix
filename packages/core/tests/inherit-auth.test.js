'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareCollectionRun } = require('../src/collection-runner');

const auth = (type) => ({ type });
const req = (id, extra = {}) => ({ id, name: id, request: { method: 'GET', url: 'http://x.test', ...extra } });

test('a run (CLI, server and agent) gives each request what it inherits, without touching the input', () => {
  const items = [req('a'), { name: 'F', auth: auth('basic'), item: [req('b'), req('c', { auth: auth('inherit') }), req('d', { auth: auth('noauth') })] }, { name: 'G', auth: auth('inherit'), item: [req('e')] }];
  const payload = { collection: { info: { name: 'C' }, auth: auth('bearer'), item: items }, allCollectionItems: items };
  const prepared = prepareCollectionRun(payload);
  const typeOf = Object.fromEntries(prepared.requests.map((r) => [r.id, r.request.auth && r.request.auth.type]));
  assert.deepEqual(typeOf, { a: 'bearer', b: 'basic', c: 'basic', d: 'noauth', e: 'bearer' });
  assert.equal(prepared.payload.allCollectionItems[0].request.auth.type, 'bearer', 'requests started by a script too');
  assert.equal(items[0].request.auth, undefined);
});

test('nothing is added when there is nothing to inherit', () => {
  const prepared = prepareCollectionRun({ collection: { info: { name: 'C' }, item: [req('a'), req('b', { auth: auth('inherit') })] } });
  assert.deepEqual(prepared.requests.map((r) => r.request.auth), [undefined, auth('inherit')]);
});
