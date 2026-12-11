'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeTag, sanitizeTags, readItemTags, parseTagFilter, hasTagFilter,
  matchesTagFilter, selectRequestsByTags, requestTagsById, listTags,
} = require('../src/run-tags');

const req = (id, tags) => ({ id, name: id, request: { method: 'GET', url: `http://x/${id}` }, ...(tags ? { apilix: { tags } } : {}) });
const tree = [
  req('login', ['smoke', 'auth']),
  { id: 'f-orders', name: 'Orders', apilix: { tags: ['orders'] }, item: [
    req('list', ['smoke']),
    { id: 'f-slow', name: 'Reports', apilix: { tags: ['slow', 'orders'] }, item: [req('report')] },
  ] },
  req('health'),
];

test('normalizeTag lower-cases, drops a leading # and refuses invalid tags', () => {
  assert.equal(normalizeTag(' #Smoke '), 'smoke');
  assert.equal(normalizeTag('api/v2:read-only_1.0'), 'api/v2:read-only_1.0');
  assert.equal(normalizeTag('two words'), null);
  assert.equal(normalizeTag('-dash'), null);
  assert.equal(normalizeTag(''), null);
  assert.equal(normalizeTag('x'.repeat(41)), null);
  assert.equal(normalizeTag(42), null);
});

test('sanitizeTags keeps valid unique tags, capped at 20', () => {
  assert.deepEqual(sanitizeTags(['Smoke', 'smoke', 'bad tag', 3, 'auth']), ['smoke', 'auth']);
  assert.equal(sanitizeTags(Array.from({ length: 30 }, (_, i) => `t${i}`)).length, 20);
  assert.deepEqual(sanitizeTags('smoke'), []);
  assert.deepEqual(readItemTags({ apilix: { tags: ['A'] } }), ['a']);
  assert.deepEqual(readItemTags({}), []);
});

test('requests inherit the tags of their folders', () => {
  const map = requestTagsById(tree);
  assert.deepEqual(map.get('login'), ['smoke', 'auth']);
  assert.deepEqual(map.get('list'), ['orders', 'smoke']);
  assert.deepEqual(map.get('report'), ['orders', 'slow']);
  assert.deepEqual(map.get('health'), []);
  assert.equal(map.has('f-orders'), false);
});

test('parseTagFilter splits comma lists, accepts repeats and reports invalid tags', () => {
  assert.deepEqual(parseTagFilter(['smoke,Auth', 'smoke'], 'slow'), { include: ['smoke', 'auth'], exclude: ['slow'], invalid: [] });
  assert.deepEqual(parseTagFilter('ok, bad tag,', undefined), { include: ['ok'], exclude: [], invalid: ['bad tag'] });
  assert.equal(hasTagFilter(parseTagFilter(undefined, undefined)), false);
  assert.equal(hasTagFilter({ include: [], exclude: ['x'] }), true);
});

test('a request is kept with any included tag and none of the excluded ones', () => {
  assert.equal(matchesTagFilter(['a', 'b'], { include: ['b', 'c'], exclude: [] }), true);
  assert.equal(matchesTagFilter(['a'], { include: ['c'], exclude: [] }), false);
  assert.equal(matchesTagFilter(['a', 'slow'], { include: [], exclude: ['slow'] }), false);
  assert.equal(matchesTagFilter([], { include: [], exclude: ['slow'] }), true);
  assert.equal(matchesTagFilter([], undefined), true);
});

test('selectRequestsByTags keeps tree order; listTags counts effective tags', () => {
  const ids = (f) => selectRequestsByTags(tree, f).map(r => r.id);
  assert.deepEqual(ids({ include: ['smoke'], exclude: [] }), ['login', 'list']);
  assert.deepEqual(ids({ include: ['orders'], exclude: ['slow'] }), ['list']);
  assert.deepEqual(ids({ include: [], exclude: ['orders'] }), ['login', 'health']);
  assert.deepEqual(listTags(tree), [
    { tag: 'auth', count: 1 }, { tag: 'orders', count: 2 }, { tag: 'slow', count: 1 }, { tag: 'smoke', count: 2 },
  ]);
});
