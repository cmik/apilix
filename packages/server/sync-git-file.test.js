'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveRepoDir, writeWorkspaceFile, readWorkspaceFile } = require('./sync-git-file');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the folder of a workspace stays under the sync folder', () => {
  const base = path.resolve('/data/workspaces');
  assert.equal(resolveRepoDir(base, 'w1'), path.join(base, 'w1'));
  for (const id of ['..', '../x', '../workspaces-other', '.', '', '/etc', undefined, {}]) assert.equal(resolveRepoDir(base, id), null);
});

test('writes and reads the file, leaves nothing else behind', (t) => {
  const repo = tempDir(t);
  assert.equal(readWorkspaceFile(repo), undefined);
  writeWorkspaceFile(repo, { a: 1 });
  writeWorkspaceFile(repo, { a: 2 });
  assert.deepEqual(readWorkspaceFile(repo), { a: 2 });
  assert.deepEqual(fs.readdirSync(repo), ['workspace.json']);
});

test('a link is replaced when writing and refused when reading', { skip: process.platform === 'win32' }, (t) => {
  const repo = tempDir(t);
  const outside = path.join(tempDir(t), 'mine.json');
  fs.writeFileSync(outside, '{"mine":true}');
  fs.symlinkSync(outside, path.join(repo, 'workspace.json'));
  assert.throws(() => readWorkspaceFile(repo), /not a regular file/);
  writeWorkspaceFile(repo, { a: 1 });
  assert.equal(fs.readFileSync(outside, 'utf8'), '{"mine":true}');
  assert.deepEqual(readWorkspaceFile(repo), { a: 1 });
});

test('a failed write leaves no temporary file', (t) => {
  const repo = tempDir(t);
  fs.mkdirSync(path.join(repo, 'workspace.json'));
  assert.throws(() => writeWorkspaceFile(repo, {}));
  assert.deepEqual(fs.readdirSync(repo), ['workspace.json']);
});
