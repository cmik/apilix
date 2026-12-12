'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizePreset, readPresets, findPreset } = require('../src/run-presets');

test('sanitizePreset keeps valid fields and drops the others', () => {
  const p = sanitizePreset({
    id: ' p1 ', name: '  Smoke  ', requestIds: ['a', 'b', 'a', 7, ''], iterations: 3, delay: 99999, maxRetries: 2,
    retryBackoff: 'weird', retryOn: 'errors', bail: true, executeChildRequests: 'yes', budgetMaxMs: 500, budgetP95Ms: 0, extra: 'x',
  });
  assert.deepEqual(p, { id: 'p1', name: 'Smoke', requestIds: ['a', 'b'], iterations: 3, maxRetries: 2, retryOn: 'errors', bail: true, budgetMaxMs: 500 });
});

test('sanitizePreset rejects a preset without id or name', () => {
  for (const bad of [null, 'x', [], {}, { id: 'a' }, { name: 'a' }, { id: ' ', name: 'x' }]) {
    assert.equal(sanitizePreset(bad), null, JSON.stringify(bad));
  }
});

test('requestIds may be empty or absent: absent means "everything"', () => {
  assert.equal(sanitizePreset({ id: 'a', name: 'All' }).requestIds, undefined);
  assert.deepEqual(sanitizePreset({ id: 'a', name: 'None', requestIds: [] }).requestIds, []);
});

test('readPresets removes duplicates by id and by name, and ignores junk', () => {
  const list = readPresets({ presets: [
    { id: '1', name: 'Smoke' }, { id: '1', name: 'Other' }, { id: '2', name: 'smoke' }, { id: '3', name: 'Full' }, null, 'x',
  ] });
  assert.deepEqual(list.map(p => p.id), ['1', '3']);
  assert.deepEqual(readPresets(undefined), []);
  assert.deepEqual(readPresets({ presets: 'nope' }), []);
});

test('readPresets caps the list', () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ id: `i${i}`, name: `n${i}` }));
  assert.equal(readPresets({ presets: many }).length, 50);
});

test('findPreset matches by id first, then by name ignoring case', () => {
  const presets = readPresets({ presets: [{ id: 'abc', name: 'Smoke' }, { id: 'smoke', name: 'Other' }] });
  assert.equal(findPreset(presets, 'smoke').name, 'Other');
  assert.equal(findPreset(presets, 'SMOKE').id, 'abc');
  assert.equal(findPreset(presets, 'abc').name, 'Smoke');
  assert.equal(findPreset(presets, 'nope'), undefined);
  assert.equal(findPreset(presets, ''), undefined);
});

test('presets keep a valid tag filter and drop invalid tags', () => {
  const p = sanitizePreset({ id: 'p', name: 'Smoke', tags: ['Smoke', 'two words', 'smoke', 'auth'], excludeTags: ['#Slow'] });
  assert.deepEqual(p.tags, ['smoke', 'auth']);
  assert.deepEqual(p.excludeTags, ['slow']);
  const none = sanitizePreset({ id: 'p', name: 'X', tags: ['bad tag'], excludeTags: 'slow' });
  assert.equal('tags' in none, false);
  assert.equal('excludeTags' in none, false);
});
