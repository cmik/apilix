'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomicSync } = require('./atomic-write');

const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'apilix-atomic-'));

test('creates parent folders and writes the content', () => {
  const dir = tmp();
  const file = path.join(dir, 'a', 'b', 'ws.json');
  writeFileAtomicSync(file, '{"x":1}');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"x":1}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['ws.json'], 'no temporary file is left');
});

test('replaces an existing file, keeping the old one visible until the rename', () => {
  const dir = tmp();
  const file = path.join(dir, 'ws.json');
  fs.writeFileSync(file, 'old');
  writeFileAtomicSync(file, 'new');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(dir), ['ws.json']);
});

test('a failure leaves the old file untouched and removes the temporary file', () => {
  const dir = tmp();
  const target = path.join(dir, 'ws.json');
  fs.mkdirSync(target); // renaming a file over a directory fails
  assert.throws(() => writeFileAtomicSync(target, 'data'));
  assert.deepEqual(fs.readdirSync(dir), ['ws.json']);
  assert.ok(fs.statSync(target).isDirectory());
});

test('never exposes a partial file to a reader', () => {
  const dir = tmp();
  const file = path.join(dir, 'ws.json');
  const big = JSON.stringify({ data: 'x'.repeat(2 * 1024 * 1024) });
  fs.writeFileSync(file, JSON.stringify({ data: 'old' }));
  const seen = new Set();
  // between the temporary write and the rename, the target must still parse as the old document
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => { seen.add(JSON.parse(fs.readFileSync(to, 'utf8')).data); return realRename(from, to); };
  try { writeFileAtomicSync(file, big); } finally { fs.renameSync = realRename; }
  assert.deepEqual([...seen], ['old']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).data.length, 2 * 1024 * 1024);
});
