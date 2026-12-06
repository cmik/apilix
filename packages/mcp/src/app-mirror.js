'use strict';

/**
 * `--app`: the workspace open in the Apilix app, seen as a workspace FILE so that the tools of workspace-tools.js work
 * on it unchanged. The file lives in a private temporary folder and holds the copy the app hands out (secret values
 * already replaced by a placeholder). It is refreshed from the app before every call; changes are never written to it
 * by the tools but sent back to the app, which asks the user when needed, takes a snapshot and applies them.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaces, WorkspaceError } = require('./workspace');
const channel = require('./app-channel');
const ops = require('./ops');

const safeName = (name) => String(name || 'workspace').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').replace(/[. ]+$/, '').slice(0, 60) || 'workspace';

async function createAppMirror({ dataDir, maxFileBytes, log = () => {}, call = channel.call }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-mcp-app-'));
  const dir = path.join(tmp, 'app');
  fs.mkdirSync(dir, { mode: 0o700 });
  let provider = await createWorkspaces({ roots: [dir], maxFileBytes, explicit: true });
  let current = null; // { id, name, rel }

  async function refresh() {
    const list = await call(dataDir, 'workspace.list', {});
    const active = (list || []).find((w) => w.active);
    if (!active) throw new WorkspaceError('The Apilix app has no open workspace.', 'EAPPCLOSED');
    const { doc, name } = await call(dataDir, 'workspace.read', { workspaceId: active.id });
    const rel = `${safeName(name || active.name)}.workspace.json`;
    if (current && current.rel !== rel) await provider.deleteWorkspaceFile(current.rel).catch(() => {});
    await provider.writeJsonAtomic('app', rel, `${JSON.stringify(doc, null, 2)}\n`, { overwrite: true, workspaceFile: true });
    current = { id: active.id, name: name || active.name, rel };
    return current;
  }

  async function apply({ baseRevision, doc, changes, sensitive, approval, tool, approvalTimeoutMs, basis }) {
    if (!current) await refresh();
    await call(dataDir, 'workspace.apply', { workspaceId: current.id, baseRevision, doc, changes, sensitive, approval, tool, approvalTimeoutMs, basis });
    await refresh();
    const f = await provider.readWorkspaceFile(current.rel).catch(() => null);
    return { revision: f ? ops.revisionOf(f.doc) : undefined };
  }

  function cleanupTmpSync() {
    try { provider.cleanupTmpSync(); } catch { /* nothing to clean */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return { get provider() { return provider; }, refresh, apply, cleanupTmpSync, dir };
}

module.exports = { createAppMirror };
