'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', 'scripts', 'sync-wiki.js');
const run = (source, target) => spawnSync(process.execPath, [script, source, target, 'v1', 'o/r'], { encoding: 'utf8' });

test('sync-wiki copies images, removes the ones deleted from the repository, and reports skipped names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-wiki-'));
  const source = path.join(root, 'wiki');
  const target = path.join(root, 'clone');
  fs.mkdirSync(path.join(source, 'images'), { recursive: true });
  fs.mkdirSync(path.join(target, 'images'), { recursive: true });
  fs.writeFileSync(path.join(source, 'Home.md'), '# Home\n');
  fs.writeFileSync(path.join(source, 'images', 'keep.png'), 'a');
  fs.writeFileSync(path.join(source, 'images', 'Has Space.png'), 'b');
  fs.writeFileSync(path.join(target, 'images', 'old.png'), 'c');
  fs.writeFileSync(path.join(target, 'images', 'keep.png'), 'stale');

  const result = run(source, target);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(fs.readdirSync(path.join(target, 'images')).sort(), ['keep.png']);
  assert.strictEqual(fs.readFileSync(path.join(target, 'images', 'keep.png'), 'utf8'), 'a');
  assert.match(result.stderr, /Has Space\.png/);
  assert.match(result.stdout, /1 wiki pages and 1 images/);
});
