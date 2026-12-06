'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']); // Windows: the target is briefly held open by a reader
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Write a file so that a reader (the MCP server, a backup, a second window) sees either the old content or the new
 * one, never half of it: the data goes to a temporary file next to the target, then replaces it with a rename.
 * Creates the parent folders. The temporary file is removed on failure.
 */
function writeFileAtomicSync(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!RETRY_CODES.has(err.code) || attempt >= 5) throw err;
        sleepSync(20 * (attempt + 1));
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

module.exports = { writeFileAtomicSync };
