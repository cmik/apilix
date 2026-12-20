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
    assert.deepEqual(restore(), { changed: 1, failures: [], kept: null });
    assert.equal(fs.readFileSync(path.join(release, 'better_sqlite3.node'), 'utf8'), 'built for node');
    assert.equal(fs.readFileSync(path.join(release, 'other.txt'), 'utf8'), 'changed'); // only .node files are managed
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a module that is not installed is ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apx-nm-'));
  try {
    assert.equal(snapshotNativeModules(dir, ['better-sqlite3', 'missing'])().changed, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('nothing is reported when the rebuild left the files alone', () => {
  const { dir } = makeModules();
  try {
    assert.equal(snapshotNativeModules(dir, ['better-sqlite3'])().changed, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the files come back even when the rebuild removed build/Release, and several .node files are kept apart', () => {
  const { dir, release } = makeModules();
  try {
    fs.writeFileSync(path.join(release, 'second.node'), 'second');
    const restore = snapshotNativeModules(dir, ['better-sqlite3']);
    fs.rmSync(path.join(dir, 'better-sqlite3', 'build'), { recursive: true, force: true });
    assert.equal(restore().changed, 2);
    assert.equal(fs.readFileSync(path.join(release, 'better_sqlite3.node'), 'utf8'), 'built for node');
    assert.equal(fs.readFileSync(path.join(release, 'second.node'), 'utf8'), 'second');
    assert.deepEqual(fs.readdirSync(release).filter(n => n.endsWith('.apilix-restore')), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a restore that fails is reported, keeps the saved copy and does not throw', () => {
  const { dir, release } = makeModules();
  let kept;
  try {
    const restore = snapshotNativeModules(dir, ['better-sqlite3']);
    fs.rmSync(path.join(dir, 'better-sqlite3'), { recursive: true, force: true });
    fs.writeFileSync(path.join(dir, 'better-sqlite3'), 'a file where a folder is needed');
    const out = restore();
    kept = out.kept;
    assert.equal(out.changed, 0);
    assert.equal(out.failures.length, 1);
    assert.ok(kept && fs.existsSync(kept));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); if (kept) fs.rmSync(kept, { recursive: true, force: true }); }
});

test('requiring the script does not start a build (it would remove node_modules)', () => {
  const { spawnSync } = require('node:child_process');
  const out = spawnSync(process.execPath, ['-e', "require(process.argv[1]); console.log('required')", path.resolve(__dirname, '../../scripts/prepare-server-dist.js')], { encoding: 'utf8' });
  assert.equal(out.stdout.trim(), 'required');
  assert.ok(!/\[dist:prepare:server\]/.test(out.stdout + out.stderr));
});
