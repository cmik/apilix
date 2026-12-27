'use strict';

// Files saved by an older version hold the credentials of the databases and of the sync in plain text, and only the
// open workspace is saved again. Encrypt them in every file, once. It runs in the main process, one file at a time and
// without waiting between reading and writing a file, so that a save made by the window meanwhile is never undone.

const fs = require('fs');
const path = require('path');
const { writeFileAtomicSync } = require('./atomic-write');

const MARKER = 'stored-secrets.json';

function jsonFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => path.join(dir, e.name));
  } catch { return []; }
}

function subfolders(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch { return []; }
}

/** Every file that can hold credentials, with the way to find them in it. */
function targets(dataDir, { syncConfigSlots, workspaceSlots }) {
  const workspaces = path.join(dataDir, 'workspaces');
  const inData = (doc) => workspaceSlots(doc && doc.data);
  return [
    { file: path.join(dataDir, 'sync-config.json'), slots: (doc) => Object.values(doc || {}).flatMap((entry) => syncConfigSlots(entry && entry.config)) },
    ...jsonFiles(workspaces).map((file) => ({ file, slots: workspaceSlots })),
    ...subfolders(workspaces).flatMap((dir) => jsonFiles(path.join(dir, 'snapshots'))).map((file) => ({ file, slots: inData })),
    ...jsonFiles(path.join(dataDir, 'workspaces-trash')).map((file) => ({ file, slots: inData })),
  ];
}

/**
 * Encrypts the plain credentials found in the files changed since the last complete pass.
 * `encrypt` returns the encrypted text, or null when this computer cannot encrypt: the files then stay as they are.
 * @returns {Promise<{ files: number, failed: number, damaged: number, available: boolean }>}
 */
async function protectStoredSecrets({ dataDir, core, encrypt, pause = () => new Promise((r) => setImmediate(r)) }) {
  const startedAt = Date.now();
  const marker = path.join(dataDir, MARKER);
  let since = 0;
  try { since = Number(JSON.parse(fs.readFileSync(marker, 'utf8')).checkedAt) || 0; } catch { /* first time */ }
  const result = { files: 0, failed: 0, damaged: 0, available: true };
  for (const { file, slots } of targets(dataDir, core)) {
    await pause();
    try {
      let stat;
      try { stat = fs.lstatSync(file); } catch { continue; }
      if (!stat.isFile() || Math.max(stat.mtimeMs, stat.ctimeMs) < since) continue; // ctime: a file put back from a system backup keeps its old mtime
      let doc;
      const text = fs.readFileSync(file, 'utf8');
      try { doc = JSON.parse(text); } catch { result.damaged += 1; continue; } // nothing to do until it changes
      const plain = slots(doc).filter((s) => !core.looksEncrypted(s.value));
      if (plain.length === 0) continue;
      for (const s of plain) {
        const encrypted = encrypt(s.value);
        if (!encrypted) return { ...result, available: false };
        s.set(encrypted);
      }
      writeFileAtomicSync(file, JSON.stringify(doc, null, 2));
      result.files += 1;
    } catch {
      result.failed += 1; // e.g. locked: tried again next time
    }
  }
  // a small margin: the clock of the file system can be a little behind
  if (result.failed === 0) writeFileAtomicSync(marker, JSON.stringify({ checkedAt: startedAt - 5000 }));
  return result;
}

module.exports = { protectStoredSecrets };
