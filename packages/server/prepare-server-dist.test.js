'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { snapshotNativeModules } = require('../../scripts/prepare-server-dist.js');

function makeModules() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apx-nm-'));
  const release = path.join(dir, 'better-sqlite3', 'build', 'Release');
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(release, 'better_sqlite3.node'), 'built for node');
  fs.writeFileSync(path.join(release, 'other.txt'), 'not native');
  return { dir, release };
}

test('the compiled files a rebuild overwrote are put back', () => {
  const { dir, release } = makeModules();
  try {
    const restore = snapshotNativeModules(dir, ['better-sqlite3']);
    fs.writeFileSync(path.join(release, 'better_sqlite3.node'), 'built for electron');
    fs.writeFileSync(path.join(release, 'other.txt'), 'changed');
    assert.equal(restore(), 1);
    assert.equal(fs.readFileSync(path.join(release, 'better_sqlite3.node'), 'utf8'), 'built for node');
    assert.equal(fs.readFileSync(path.join(release, 'other.txt'), 'utf8'), 'changed'); // only .node files are managed
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a module that is not installed is ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apx-nm-'));
  try {
    assert.equal(snapshotNativeModules(dir, ['better-sqlite3', 'missing'])(), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('requiring the script does not start a build', () => {
  assert.equal(typeof snapshotNativeModules, 'function');
});
