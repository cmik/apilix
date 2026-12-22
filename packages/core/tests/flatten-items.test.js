'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { flattenItems, flattenItemsWithScripts } = require('../src/flatten-items');
const engine = require('../src/request-engine');

const req = (id, exec) => ({ id, name: id, request: { method: 'GET', url: 'x' }, ...(exec ? { event: [{ listen: 'prerequest', script: { exec: [exec] } }] } : {}) });

test('flattenItems lists the requests of nested folders in order', () => {
  const items = [req('a'), { name: 'F', item: [req('b'), { name: 'G', item: [req('c')] }] }, req('d')];
  assert.deepEqual(flattenItems(items).map(i => i.id), ['a', 'b', 'c', 'd']);
});

test('flattenItemsWithScripts bakes collection, folder and request scripts in that order', () => {
  const items = [{ name: 'F', event: [{ listen: 'prerequest', script: { exec: ['folder()'] } }], item: [req('r', 'own()')] }];
  const [flat] = flattenItemsWithScripts(items, [{ listen: 'prerequest', script: { exec: ['collection()'] } }]);
  assert.deepEqual(flat.event.find(e => e.listen === 'prerequest').script.exec, ['collection()', '', 'folder()', '', 'own()']);
});

test('the request engine still exports them (same functions)', () => {
  assert.equal(engine.flattenItems, flattenItems);
  assert.equal(engine.flattenItemsWithScripts, flattenItemsWithScripts);
});
