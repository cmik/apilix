'use strict';

/**
 * The workspace file of a git sync folder. The folder mirrors a remote repository, so what is in it is untrusted:
 * only a regular file is read, and writing replaces the entry itself, never what it points to.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE_NAME = 'workspace.json';

/** The folder of a workspace under `repoBase`, or null when the id would lead elsewhere. */
function resolveRepoDir(repoBase, workspaceId) {
  if (typeof workspaceId !== 'string') return null;
  const base = path.resolve(repoBase);
  const dir = path.resolve(base, workspaceId);
  return dir.startsWith(base + path.sep) ? dir : null;
}

function writeWorkspaceFile(repoDir, data) {
  // inside .git when there is one: a leftover of a crash is then never committed
  const gitDir = path.join(repoDir, '.git');
  const tmpDir = fs.lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() ? gitDir : repoDir;
  const tmp = path.join(tmpDir, `.apilix-${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, path.join(repoDir, FILE_NAME)); // replaces a link instead of following it
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** The parsed file, or undefined when there is none. */
function readWorkspaceFile(repoDir) {
  const file = path.join(repoDir, FILE_NAME);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`${FILE_NAME} in the remote repository is not a regular file`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = { resolveRepoDir, writeWorkspaceFile, readWorkspaceFile };
