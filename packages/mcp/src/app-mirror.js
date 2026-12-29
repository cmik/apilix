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
const { createRedactor } = require('./redact');
const canMask = createRedactor().canMask;
const isSecretRow = (r) => !!r && (r.secret === true || r.type === 'secret');

const safeName = (name) => String(name || 'workspace').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').replace(/[. ]+$/, '').slice(0, 60) || 'workspace';

async function createAppMirror({ dataDir, maxFileBytes, log = () => {}, call = channel.call, hello = null }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-mcp-app-'));
  const dir = path.join(tmp, 'app');
  fs.mkdirSync(dir, { mode: 0o700 });
  const files = await createWorkspaces({ roots: [dir], maxFileBytes, explicit: true });

  // Calls run concurrently, and each one refreshes the copy before reading it. A read must never see the file being
  // replaced (it fails with "File changed while opening"), so reads and writes of the copy take turns.
  const queue = () => {
    let last = Promise.resolve();
    return (task) => { const run = last.then(task, task); last = run.catch(() => {}); return run; };
  };
  const onFile = queue();
  const oneRefresh = queue(); // an older answer of the app must not overwrite a newer one
  const guarded = (name) => (...args) => onFile(() => files[name](...args));
  const provider = { ...files, ...Object.fromEntries(['index', 'workspaceFiles', 'loadCollection', 'loadEnvironment', 'readJsonSafe', 'readWorkspaceFile'].map((n) => [n, guarded(n)])) };
  let written = null; // text of the copy on disk: an unchanged workspace is not rewritten
  let current = null; // { id, name, rel }
  let known = [];     // every workspace of the app: { id, name, active, type }

  // The app learns which rights this server runs with (Settings > Agent). Sent again after any failed exchange:
  // the app may have started later, or been revoked and re-enabled.
  let helloSent = false;
  const refresh = () => oneRefresh(readFromApp);
  async function readFromApp() {
    let list;
    try { list = await call(dataDir, 'workspace.list', {}); } catch (e) { helloSent = false; throw e; }
    if (hello && !helloSent) { helloSent = true; call(dataDir, 'agent.hello', hello).catch(() => { helloSent = false; }); }
    supplied = null; // the secrets are fetched again after any change
    known = Array.isArray(list) ? list : [];
    const active = known.find((w) => w.active);
    if (!active) throw new WorkspaceError('The Apilix app has no open workspace.', 'EAPPCLOSED');
    const { doc, name } = await call(dataDir, 'workspace.read', { workspaceId: active.id });
    const rel = `${safeName(name || active.name)}.workspace.json`;
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    if (!current || current.rel !== rel || text !== written) {
      await onFile(async () => {
        if (current && current.rel !== rel) await files.deleteWorkspaceFile(current.rel).catch(() => {});
        await files.writeJsonAtomic('app', rel, text, { overwrite: true, workspaceFile: true });
        written = text;
      });
    }
    current = { id: active.id, name: name || active.name, rel };
    return current;
  }

  async function apply({ baseRevision, doc, changes, sensitive, approval, tool, approvalTimeoutMs, basis }) {
    if (!current) await refresh();
    await call(dataDir, 'workspace.apply', { workspaceId: current.id, baseRevision, doc, changes, sensitive, approval, tool, approvalTimeoutMs, basis });
    await refresh();
    const f = await provider.readWorkspaceFile(current.rel).catch(() => null);
    // an app that does not know the flows takes the rest and says that all went well
    if (Array.isArray(doc.flows) && doc.flows.length > 0 && f && !Array.isArray(f.doc.flows)) throw new WorkspaceError('The Apilix app that is open is too old to keep flows: nothing was saved. The user must update it', 'EUNSUPPORTED');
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

  /** What the agent did, for the app's journal. Never awaited and never fatal: logging must not slow or break a tool. */
  const logAction = (entry) => { Promise.resolve(call(dataDir, 'agent.log', entry, { timeoutMs: 3000 })).catch(() => {}); };

  // ── secret values, for running requests only ────────────────────────────────────────────────────────────────
  // The copy the app hands out holds a placeholder instead of every secret value. To run a request the server needs
  // the real ones: the app gives them (only when the user allowed it in Settings > Agent), they live in this
  // process's memory, are never written (not even to the mirror), and are registered with the redactor so that no
  // answer to the agent can carry them. Without them a secret is left undefined and reported as undecryptable.
  let supplied = null; // fetched once per refresh, on first use
  const secretsNow = async () => {
    if (!supplied) {
      // An error (no answer, another workspace open) is NOT "not shared": the run fails and says why.
      const r = current ? await call(dataDir, 'workspace.secrets', { workspaceId: current.id }) : null;
      supplied = r && r.shared === true ? limit(r) : { shared: false, environments: {}, collections: {}, globals: {} };
    }
    return supplied;
  };
  // A secret that cannot be recognised when it comes back (too short, a common word) is not used: it would reach
  // the request but could never be masked in the answer. Names are logged, never values.
  const limit = (r) => {
    const keep = (table, owner) => {
      const out = {};
      for (const [k, v] of Object.entries(table || {})) {
        if (typeof v === 'string' && canMask(v)) out[k] = v;
        else log(`warning: secret "${String(k).slice(0, 60)}"${owner ? ` of ${owner}` : ''} is too short or too common to be masked: not used for runs`);
      }
      return out;
    };
    const group = (t, label) => Object.fromEntries(Object.entries(t || {}).map(([id, vals]) => [id, keep(vals, label)]));
    return { shared: true, environments: group(r.environments, 'an environment'), collections: group(r.collections, 'a collection'), globals: keep(r.globals, 'the globals') };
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
      return { ...entry, value: { ...v, values: fill(v.values, sup.environments[v._id ?? v.id]) } };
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
      // the secret ones are also listed as flagged rows so the redactor treats them as hard secrets
      const collectionVariableRows = Object.entries(collectionVariables).filter(([k]) => secretKeys.has(k)).map(([key, value]) => ({ key, value, secret: true }));
      return { ...entry, value: { ...col, variable: fill(col && col.variable, own) }, scope: { collectionVariables, globalRows, collectionVariableRows } };
    },
  };

  function cleanupTmpSync() {
    try { provider.cleanupTmpSync(); } catch { /* nothing to clean */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return { get provider() { return { ...provider, ...withRealSecrets }; }, get raw() { return provider; }, refresh, apply, act, log: logAction, entries, resolveId, get current() { return current; }, cleanupTmpSync, dir };
}

module.exports = { createAppMirror, safeName };
