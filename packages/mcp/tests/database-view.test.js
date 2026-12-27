'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { publicDatabase } = require('../src/ops');

test('credentials encrypted by the app are shown as set, never as their encrypted text', () => {
  const blob = `djEw${'A'.repeat(40)}`;
  assert.equal(publicDatabase({ _id: 'a', name: 'M', type: 'mongodb', connectionUri: blob }).connectionUri, '(set, hidden)');
  assert.equal(publicDatabase({ _id: 'b', name: 'S', type: 'mysql', host: 'h', password: blob }).password, '(set, hidden)');
  assert.equal(publicDatabase({ _id: 'a', name: 'M', type: 'mongodb', connectionUri: 'mongodb://u:p@h/d' }).connectionUri, 'mongodb://<credentials>@h/d');
});
