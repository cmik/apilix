'use strict';

/**
 * `--app-data`: read the desktop app's own data folder, read-only. Same interface as createWorkspaces(),
 * but nothing is scanned: only workspaces.json and the workspaces/<id>.json of the exposed workspaces are
 * opened (never snapshots, history, sync or AI settings). Reads go through the same safe reader.
 */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaces, WorkspaceError, classify } = require('./workspace');

const MANIFEST = 'workspaces.json';
const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const ENTITY_ID_RE = /^([A-Za-z0-9_-]{1,100})\.json#(\d{1,6})$/;
const RETRY_DELAY_MS = 200;
const NOT_FOUND = 'Not found in the app data';

/** Electron userData folder of the app. Computed from the home directory only: no environment variable is read. */
function defaultAppDataDir(platform = process.platform, home = os.homedir()) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Apilix');
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'Apilix');
  return path.join(home, '.config', 'Apilix');
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Collection variables and globals the app keeps beside the collections, at workspace level. */
function scopeOf(doc, collection) {
  const own = isPlainObject(doc.collectionVariables) && typeof collection._id === 'string'
    && Object.prototype.hasOwnProperty.call(doc.collectionVariables, collection._id)
    ? doc.collectionVariables[collection._id] : null;
  const meta = isPlainObject(doc.globalVariableMeta) ? doc.globalVariableMeta : {};
  const globals = isPlainObject(doc.globalVariables) ? doc.globalVariables : {};
  return {
    collectionVariables: Object.fromEntries(Object.entries(isPlainObject(own) ? own : {}).map(([k, v]) => [k, v == null ? '' : String(v)])),
    globalRows: Object.entries(globals).map(([key, v]) => ({ key, value: v == null ? '' : String(v), secret: !!(meta[key] && meta[key].secret === true) })),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.dir the app data folder
 * @param {number} opts.maxFileBytes
 * @param {string[]} [opts.only] workspace names or ids to expose (default: all)
 * @param {boolean} [opts.activeOnly] expose only the workspace that is active now
 */
async function createAppDataWorkspaces({ dir, maxFileBytes, only = [], activeOnly = false }) {
  const reader = await createWorkspaces({ roots: [dir], maxFileBytes });
  const cache = new Map(); // relative path -> { mtimeMs, size, doc }
  const real = reader.rootPaths[0];

  /** Parsed JSON of a file, cached by mtime/size. One retry: the app may be writing it. */
  async function readDoc(rel) {
    for (let attempt = 0; ; attempt++) {
      try {
        const st = await fs.stat(path.join(real, ...rel.split('/')));
        const hit = cache.get(rel);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.doc;
        const { doc } = await reader.readJsonSafe(rel);
        cache.set(rel, { mtimeMs: st.mtimeMs, size: st.size, doc });
        return doc;
      } catch (e) {
        if (attempt >= 1) throw new WorkspaceError(`Unable to read ${rel} (missing, too large, or being written)`, 'ENOTFOUND');
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }

  async function manifest() {
    const doc = await readDoc(MANIFEST);
    const list = doc && Array.isArray(doc.workspaces) ? doc.workspaces : [];
    return {
      activeId: doc && doc.activeWorkspaceId,
      workspaces: list
        .filter((w) => w && typeof w.id === 'string' && WORKSPACE_ID_RE.test(w.id))
        .map((w) => ({ id: w.id, name: String(w.name || w.id).slice(0, 200) })),
    };
  }

  // The selection is fixed at start: changing the active workspace in the app needs a restart.
  const first = await manifest().catch(() => { throw new WorkspaceError(`No readable ${MANIFEST} in the app data folder: ${dir}`); });
  let allowed = null; // null = every workspace, including ones created later
  if (activeOnly) {
    const active = first.workspaces.find((w) => w.id === first.activeId);
    if (!active) throw new WorkspaceError('--app-data-active-only: the manifest names no active workspace');
    allowed = new Set([active.id]);
  } else if (only.length) {
    allowed = new Set(only.map((wanted) => {
      const byId = first.workspaces.find((w) => w.id === wanted);
      if (byId) return byId.id;
      const byName = first.workspaces.filter((w) => w.name === wanted);
      if (byName.length === 1) return byName[0].id;
      throw new WorkspaceError(byName.length
        ? `--app-data-workspace "${wanted}": ${byName.length} workspaces have this name; use the id (${byName.map((w) => w.id).join(', ')})`
        : `--app-data-workspace "${wanted}": no such workspace (available: ${first.workspaces.map((w) => w.name).join(', ')})`);
    }));
  }

  async function exposed() {
    const m = await manifest();
    return m.workspaces.filter((w) => !allowed || allowed.has(w.id));
  }

  const relOf = (id) => `workspaces/${id}.json`;

  function entry(kind, ws, doc, c) {
    const rel = `${ws.id}.json`;
    const out = {
      kind, rel, sub: c.sub, id: `${rel}#${c.sub}`, value: c.value, workspaceId: ws.id, workspaceName: ws.name,
      name: String((kind === 'collection' ? c.value.info.name : c.value.name) || rel).slice(0, 200),
    };
    if (kind === 'collection') out.scope = scopeOf(doc, c.value);
    return out;
  }

  // entries are cached per parsed document, so unchanged files yield the same objects on every call
  const built = new WeakMap();
  function entriesOf(ws, doc) {
    const hit = built.get(doc);
    if (hit && hit.name === ws.name) return hit;
    const classes = classify(doc);
    const value = {
      name: ws.name,
      collections: classes.collections.filter((c) => c.sub !== null).map((c) => entry('collection', ws, doc, c)),
      environments: classes.environments.filter((e) => e.sub !== null).map((e) => entry('environment', ws, doc, e)),
    };
    built.set(doc, value);
    return value;
  }

  async function index() {
    const collections = [];
    const environments = [];
    const unreadable = [];
    for (const ws of await exposed()) {
      try {
        const found = entriesOf(ws, await readDoc(relOf(ws.id)));
        collections.push(...found.collections);
        environments.push(...found.environments);
      } catch {
        unreadable.push(ws.name);
      }
    }
    return { collections, environments, skippedLarge: 0, scanTruncated: false, unreadableWorkspaces: unreadable };
  }

  async function load(kind, id) {
    const m = typeof id === 'string' ? ENTITY_ID_RE.exec(id) : null;
    const ws = m ? (await exposed()).find((w) => w.id === m[1]) : null;
    if (!ws) throw new WorkspaceError(NOT_FOUND, 'ENOTFOUND');
    const found = entriesOf(ws, await readDoc(relOf(ws.id)));
    const hit = (kind === 'collection' ? found.collections : found.environments).find((e) => e.sub === m[2]);
    if (!hit) throw new WorkspaceError(`No ${kind} found with that id`, 'ENOTFOUND');
    return hit;
  }

  return {
    labels: ['app-data'],
    rootPaths: [real],
    multi: false,
    warnings: [],
    index,
    loadCollection: (id) => load('collection', id),
    loadEnvironment: (id) => load('environment', id),
    writeJsonAtomic: async () => { throw new WorkspaceError('The app data is read-only', 'EBADPATH'); },
    cleanupTmpSync() {},
    exposed,
  };
}

module.exports = { createAppDataWorkspaces, defaultAppDataDir };
