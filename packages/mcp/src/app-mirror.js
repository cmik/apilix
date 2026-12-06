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

const { PLACEHOLDER } = ops;
const isSecretRow = (r) => !!r && (r.secret === true || r.type === 'secret');

const safeName = (name) => String(name || 'workspace').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').replace(/[. ]+$/, '').slice(0, 60) || 'workspace';

async function createAppMirror({ dataDir, maxFileBytes, log = () => {}, call = channel.call }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-mcp-app-'));
  const dir = path.join(tmp, 'app');
  fs.mkdirSync(dir, { mode: 0o700 });
  let provider = await createWorkspaces({ roots: [dir], maxFileBytes, explicit: true });
  let current = null; // { id, name, rel }
  let known = [];     // every workspace of the app: { id, name, active, type }

  async function refresh() {
    const list = await call(dataDir, 'workspace.list', {});
    supplied = null; // the secrets are fetched again after any change
    known = Array.isArray(list) ? list : [];
    const active = known.find((w) => w.active);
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

  /** Every workspace of the app. The open one is addressed by its file id (what the content tools take), the others as `app:<id>`. */
  const entries = () => known.map((w) => ({ ...w, safeName: safeName(w.name), fileId: current && w.id === current.id ? current.rel : `app:${w.id}` }));

  /** Id the agent gave -> app workspace id (never a path). */
  function resolveId(id) {
    const hit = entries().find((w) => w.fileId === id);
    if (!hit) throw new WorkspaceError(`Unknown workspace "${String(id).slice(0, 80)}": list_workspaces gives the ids`, 'ENOTFOUND');
    return hit;
  }

  const act = (method, params) => call(dataDir, method, params);

  // ── secret values, for running requests only ────────────────────────────────────────────────────────────────
  // The copy the app hands out holds a placeholder instead of every secret value. To run a request the server needs
  // the real ones: the app gives them (only when the user allowed it in Settings > Agent), they live in this
  // process's memory, are never written (not even to the mirror), and are registered with the redactor so that no
  // answer to the agent can carry them. Without them a secret is left undefined and reported as undecryptable.
  let supplied = null; // fetched once per refresh, on first use
  const secretsNow = async () => {
    if (!supplied) {
      const r = current ? await call(dataDir, 'workspace.secrets', { workspaceId: current.id }).catch(() => null) : null;
      supplied = r && r.shared === true ? r : { shared: false, environments: {}, collections: {}, globals: {} };
    }
    return supplied;
  };
  const real = (table, key) => (table && typeof table[key] === 'string' ? table[key] : null);
  /** Rows of a secret-carrying list with their real values, or flagged undecryptable (value left empty). */
  const fill = (rows, table) => (Array.isArray(rows) ? rows.map((row) => {
    if (!row || !isSecretRow(row) || row.value !== PLACEHOLDER) return row;
    const v = real(table, row.key);
    return v !== null ? { ...row, value: v } : { ...row, value: '', undecryptable: true };
  }) : rows);

  const withRealSecrets = {
    async loadEnvironment(id, o) {
      const entry = await provider.loadEnvironment(id);
      if (!(o && o.withSecrets === true)) return entry;
      const sup = await secretsNow();
      const v = entry.value;
      if (!v || !Array.isArray(v.values)) return entry;
      return { ...entry, value: { ...v, values: fill(v.values, sup.environments[v.id]) } };
    },
    async loadCollection(id, o) {
      const entry = await provider.loadCollection(id);
      if (!(o && o.withSecrets === true)) return entry;
      const sup = await secretsNow();
      const col = entry.value;
      const f = current ? await provider.readWorkspaceFile(current.rel).catch(() => null) : null;
      const doc = (f && f.doc) || {};
      const own = sup.collections[col && col._id] || {};
      const secretKeys = new Set((Array.isArray(col && col.variable) ? col.variable : []).filter(isSecretRow).map((r) => r.key));
      const stored = (doc.collectionVariables && col && doc.collectionVariables[col._id]) || {};
      const collectionVariables = {};
      for (const [k, v] of Object.entries(stored)) {
        if (typeof v !== 'string') continue;
        collectionVariables[k] = v === PLACEHOLDER || secretKeys.has(k) ? (real(own, k) ?? '') : v;
      }
      const meta = doc.globalVariableMeta || {};
      const globalRows = Object.entries(doc.globalVariables || {}).filter(([, v]) => typeof v === 'string').map(([key, value]) => {
        const row = { key, value, ...(meta[key] && meta[key].secret ? { secret: true } : {}) };
        return fill([row], sup.globals)[0];
      });
      return { ...entry, value: { ...col, variable: fill(col && col.variable, own) }, scope: { collectionVariables, globalRows } };
    },
  };

  /** The exact path of the app's socket: the only local socket the host guard lets through. */
  const socketPath = () => { try { return channel.readInfo(dataDir).socketPath; } catch { return null; } };

  function cleanupTmpSync() {
    try { provider.cleanupTmpSync(); } catch { /* nothing to clean */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return { get provider() { return { ...provider, ...withRealSecrets }; }, get raw() { return provider; }, refresh, apply, act, entries, resolveId, socketPath, get current() { return current; }, cleanupTmpSync, dir };
}

module.exports = { createAppMirror, safeName };
