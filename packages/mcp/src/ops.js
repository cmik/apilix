'use strict';

/**
 * Pure operations on a workspace document (the shape of the app's workspaces/<id>.json): no I/O, no globals.
 * Every operation clones the document, applies one change and returns { doc, changes, sensitive, ... }.
 *
 *  - `changes` says what changed, with names only, never values (it is shown to the agent and logged);
 *  - `sensitive` is true when the change touches a script, a URL, an authentication or a variable: the things
 *    that can make a later run send data somewhere, and that the approval window is meant to show.
 *
 * Secret values are never written here: a variable declared secret keeps the value it has, and a new one starts
 * empty (the operator types it in the app, which encrypts it).
 */

const crypto = require('node:crypto');
const { findNode, listNodes, isFolder } = require('./model');

const MAX_ITEMS = 5000;
const MAX_DEPTH = 20;
const MAX_VARIABLES = 1000;
const PLACEHOLDER = '<redacted>';
const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

class OpError extends Error {
  constructor(message) { super(message); this.code = 'EBADARG'; this.expected = true; }
}

const fail = (m) => { throw new OpError(m); };
const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** Same shape as the app's generateId(): short, unique enough inside one workspace. */
const newId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
const uuid = () => crypto.randomUUID();
const isSecretRow = (r) => !!r && (r.secret === true || r.type === 'secret');

/** An empty workspace document, with every field the app expects. */
function emptyWorkspace() {
  return {
    collections: [], environments: [], activeEnvironmentId: null, databases: [], activeDatabaseId: null,
    collectionVariables: {}, globalVariables: {}, globalVariableMeta: {}, cookieJar: {},
    mockCollections: [], mockRoutes: [], mockPort: 3002, responseSchemas: [],
  };
}

/** Short content hash used to detect that a file changed between a read and a write. */
function revisionOf(doc) {
  return crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 16);
}

function cleanName(value, what) {
  if (typeof value !== 'string') fail(`${what} must be a string`);
  const v = value.trim();
  if (!v || v.length > 200 || /[\u0000-\u001f]/.test(v)) fail(`${what} must be 1 to 200 characters, without control characters`);
  return v;
}

function cleanKey(value, what = 'variable name') {
  if (typeof value !== 'string' || !value || value.length > 200 || /[\u0000-\u001f]/.test(value)) fail(`${what} must be 1 to 200 characters, without control characters`);
  return value;
}

function begin(doc) {
  if (!isPlain(doc)) fail('The workspace document is not an object');
  const d = structuredClone(doc);
  for (const k of ['collections', 'environments']) if (!Array.isArray(d[k])) d[k] = [];
  for (const k of ['collectionVariables', 'globalVariables', 'globalVariableMeta']) if (!isPlain(d[k])) d[k] = {};
  return d;
}

function checkSize(doc) {
  for (const c of doc.collections) {
    let n = 0;
    (function walk(items, depth) {
      if (depth > MAX_DEPTH) fail(`Folders are nested deeper than ${MAX_DEPTH} levels`);
      for (const it of Array.isArray(items) ? items : []) { n += 1; if (n > MAX_ITEMS) fail(`Too many items in one collection (max ${MAX_ITEMS})`); if (Array.isArray(it && it.item)) walk(it.item, depth + 1); }
    }(c.item, 0));
  }
}

// ── collections ───────────────────────────────────────────────────────────────

function collectionAt(doc, index) {
  const c = doc.collections[index];
  if (!c) fail('No such collection in this workspace');
  if (!Array.isArray(c.item)) c.item = [];
  return c;
}

function createCollection(workspace, { name, description }) {
  const doc = begin(workspace);
  const n = cleanName(name, 'name');
  if (doc.collections.some((c) => c.info && c.info.name === n)) fail(`A collection named "${n}" already exists here; edit it instead`);
  doc.collections.push({ _id: newId(), info: { _postman_id: uuid(), name: n, ...(description ? { description: String(description).slice(0, 5000) } : {}), schema: SCHEMA }, item: [], variable: [] });
  return { doc, index: doc.collections.length - 1, changes: [`+ collection "${n}"`], sensitive: false };
}

function deleteCollection(workspace, index) {
  const doc = begin(workspace);
  const c = collectionAt(doc, index);
  doc.collections.splice(index, 1);
  if (c._id) delete doc.collectionVariables[c._id];
  return { doc, changes: [`- collection "${(c.info && c.info.name) || ''}"`], sensitive: false };
}

// ── folders and requests ─────────────────────────────────────────────────────

/** Items array of a parent: the collection root, or a folder given by ref/path. */
function parentItems(collection, parentRef) {
  if (parentRef === undefined || parentRef === null || parentRef === '') return { items: collection.item, path: '', node: null, pos: [] };
  let hit;
  try { hit = findNode(collection, parentRef, { type: 'folder' }); } catch (e) { fail(e.message); }
  return { items: hit.node.item, path: hit.path, node: hit.node, pos: hit.pos };
}

const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function eventsOf(item) { return Array.isArray(item.event) ? item.event : (item.event = []); }

function setScript(item, listen, source) {
  const events = eventsOf(item).filter((e) => !(e && e.listen === listen));
  if (source !== '') events.push({ listen, script: { type: 'text/javascript', exec: String(source).split('\n') } });
  if (events.length) item.event = events; else delete item.event;
}

const AUTH_PARTS = {
  bearer: (a) => [{ key: 'token', value: a.token == null ? '' : String(a.token), type: 'string' }],
  basic: (a) => [{ key: 'username', value: a.username == null ? '' : String(a.username), type: 'string' }, { key: 'password', value: a.password == null ? '' : String(a.password), type: 'string' }],
  apikey: (a) => [{ key: 'key', value: a.key == null ? '' : String(a.key), type: 'string' }, { key: 'value', value: a.value == null ? '' : String(a.value), type: 'string' }, { key: 'in', value: a.in === 'query' ? 'query' : 'header', type: 'string' }],
};

function applyAuth(req, auth) {
  if (!isPlain(auth)) fail('auth must be an object');
  if (auth.type === 'none' || auth.type === 'inherit') { if (auth.type === 'none') req.auth = { type: 'noauth' }; else delete req.auth; return; }
  if (!AUTH_PARTS[auth.type]) fail('auth.type must be none, inherit, bearer, basic or apikey');
  req.auth = { type: auth.type, [auth.type]: AUTH_PARTS[auth.type](auth) };
}

const CREDENTIAL_HEADERS = /^(authorization|proxy-authorization|cookie|x-api-key|x-auth-token)$/i;

/**
 * Apply a request spec onto an item. Only the fields present are touched; the rest (saved examples, the app's own
 * extensions) is kept. Returns the list of touched areas and whether any is sensitive.
 */
function applyRequestSpec(item, spec) {
  if (!isPlain(spec)) fail('request must be an object');
  const req = item.request = isPlain(item.request) ? item.request : { method: 'GET', header: [], url: { raw: '' } };
  const touched = [];
  let sensitive = false;
  const touch = (area, isSensitive = false) => { touched.push(area); if (isSensitive) sensitive = true; };

  if (spec.method !== undefined) {
    const m = String(spec.method).toUpperCase();
    if (!/^[A-Z]{1,15}$/.test(m)) fail('method must be an HTTP method name');
    req.method = m; touch('method');
  }
  if (spec.url !== undefined) {
    if (typeof spec.url !== 'string' || spec.url.length > 8000) fail('url must be a string of at most 8000 characters');
    req.url = { raw: spec.url, variable: [] }; touch('url', true);
  }
  if (spec.headers !== undefined) {
    if (!Array.isArray(spec.headers) || spec.headers.length > 100) fail('headers must be a list of at most 100 {key, value}');
    req.header = spec.headers.map((h) => {
      if (!isPlain(h) || typeof h.key !== 'string' || !h.key || h.key.length > 200) fail('every header needs a non-empty key');
      return { key: h.key, value: h.value == null ? '' : String(h.value).slice(0, 20000), ...(h.disabled ? { disabled: true } : {}) };
    });
    touch('headers', req.header.some((h) => CREDENTIAL_HEADERS.test(h.key)));
  }
  if (spec.body !== undefined) {
    if (spec.body === null) delete req.body;
    else if (isPlain(spec.body) && spec.body.mode === 'raw') {
      if (typeof spec.body.raw !== 'string' || spec.body.raw.length > 2000000) fail('body.raw must be a string');
      req.body = { mode: 'raw', raw: spec.body.raw, options: { raw: { language: ['json', 'text', 'xml', 'html', 'javascript'].includes(spec.body.language) ? spec.body.language : 'json' } } };
    } else if (isPlain(spec.body) && spec.body.mode === 'urlencoded') {
      if (!Array.isArray(spec.body.fields) || spec.body.fields.length > 200) fail('body.fields must be a list of {key, value}');
      req.body = { mode: 'urlencoded', urlencoded: spec.body.fields.map((f) => ({ key: String(f.key), value: f.value == null ? '' : String(f.value) })) };
    } else fail('body must be null, { mode: "raw", raw } or { mode: "urlencoded", fields }');
    touch('body');
  }
  if (spec.auth !== undefined) { applyAuth(req, spec.auth); touch('auth', true); }
  if (spec.description !== undefined) { req.description = String(spec.description).slice(0, 20000); touch('description'); }
  if (spec.scripts !== undefined) {
    if (!isPlain(spec.scripts)) fail('scripts must be { prerequest?, test? }');
    for (const [key, listen] of [['prerequest', 'prerequest'], ['test', 'test']]) {
      if (spec.scripts[key] === undefined) continue;
      if (typeof spec.scripts[key] !== 'string' || spec.scripts[key].length > 200000) fail(`scripts.${key} must be a string`);
      setScript(item, listen, spec.scripts[key]); touch(`${key} script`, true);
    }
  }
  return { touched, sensitive };
}

function upsertRequest(workspace, index, { parent, ref, request }) {
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  const spec = isPlain(request) ? request : fail('request must be an object');
  let item;
  let created = false;
  let where;
  if (ref) {
    let hit;
    try { hit = findNode(col, ref, { type: 'request' }); } catch (e) { fail(e.message); }
    item = hit.node; where = hit.path;
    if (spec.name !== undefined) item.name = cleanName(spec.name, 'request.name');
  } else {
    const name = cleanName(spec.name, 'request.name');
    const { items, path } = parentItems(col, parent);
    item = items.find((it) => it && !isFolder(it) && sameName(it.name, name));
    where = path ? `${path}/${name}` : name;
    if (!item) {
      item = { id: newId(), name, request: { method: 'GET', header: [], url: { raw: '', variable: [] } } };
      items.push(item); created = true;
    }
  }
  const { touched, sensitive } = applyRequestSpec(item, spec);
  if (created && !touched.length) touched.push('empty request');
  checkSize(doc);
  const changes = [`${created ? '+' : '~'} request "${where}"${touched.length ? `: ${touched.join(', ')}` : ''}`];
  return { doc, ref: item.id, created, changes, sensitive };
}

function upsertFolder(workspace, index, { parent, ref, name, description }) {
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  let folder;
  let created = false;
  let where;
  if (ref) {
    let hit;
    try { hit = findNode(col, ref, { type: 'folder' }); } catch (e) { fail(e.message); }
    folder = hit.node; where = hit.path;
    if (name !== undefined) folder.name = cleanName(name, 'name');
  } else {
    const n = cleanName(name, 'name');
    const { items, path } = parentItems(col, parent);
    folder = items.find((it) => it && isFolder(it) && sameName(it.name, n));
    where = path ? `${path}/${n}` : n;
    if (!folder) { folder = { id: newId(), name: n, item: [] }; items.push(folder); created = true; }
  }
  if (description !== undefined) folder.description = String(description).slice(0, 20000);
  checkSize(doc);
  return { doc, ref: folder.id, created, changes: [`${created ? '+' : '~'} folder "${where}"`], sensitive: false };
}

function moveItem(workspace, index, { ref, toParent, position }) {
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  let hit;
  try { hit = findNode(col, ref); } catch (e) { fail(e.message); }
  const dest = parentItems(col, toParent);
  if (isFolder(hit.node) && dest.node && (dest.node === hit.node || listNodes({ item: hit.node.item }).some((n) => n.node === dest.node))) fail('A folder cannot be moved into itself or into one of its own folders');
  if (dest.items.some((it) => it !== hit.node && it && isFolder(it) === isFolder(hit.node) && sameName(it.name, hit.node.name))) fail(`"${hit.node.name}" already exists in the destination`);
  // detach from the current parent, then insert
  const holder = hit.pos.length === 1 ? col.item : findNode(col, `@${hit.pos.slice(0, -1).join('/')}`, { type: 'folder' }).node.item;
  holder.splice(holder.indexOf(hit.node), 1);
  const at = Number.isInteger(position) ? Math.max(0, Math.min(position, dest.items.length)) : dest.items.length;
  dest.items.splice(at, 0, hit.node);
  checkSize(doc);
  return { doc, changes: [`~ moved "${hit.path}" to ${dest.path ? `"${dest.path}"` : 'the collection root'}`], sensitive: false };
}

function deleteItem(workspace, index, { ref }) {
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  let hit;
  try { hit = findNode(col, ref); } catch (e) { fail(e.message); }
  const holder = hit.pos.length === 1 ? col.item : findNode(col, `@${hit.pos.slice(0, -1).join('/')}`, { type: 'folder' }).node.item;
  holder.splice(holder.indexOf(hit.node), 1);
  return { doc, changes: [`- ${isFolder(hit.node) ? 'folder' : 'request'} "${hit.path}"`], sensitive: false };
}

// ── variables ────────────────────────────────────────────────────────────────

function checkSetUnset(set, unset, max = MAX_VARIABLES) {
  if (set !== undefined && !Array.isArray(set)) fail('set must be a list');
  if (unset !== undefined && (!Array.isArray(unset) || unset.some((k) => typeof k !== 'string'))) fail('unset must be a list of names');
  if ((set || []).length + (unset || []).length > max) fail(`At most ${max} variables per call`);
}

/**
 * Apply `set` rows onto a list of {key, value, ...}. Secret rows never receive a value from here.
 * @param {Array} rows existing rows (mutated)
 * @param {Array} set [{ key, value?, secret?, enabled? }]
 */
function applyRows(rows, set, label, changes) {
  for (const entry of set || []) {
    if (!isPlain(entry)) fail('every entry of set must be an object');
    const key = cleanKey(entry.key);
    const hasValue = entry.value !== undefined && entry.value !== PLACEHOLDER;
    if (hasValue && typeof entry.value !== 'string' && typeof entry.value !== 'number' && typeof entry.value !== 'boolean') fail(`${label} "${key}": value must be a string`);
    const row = rows.find((r) => r && r.key === key);
    if (row) {
      if (isSecretRow(row)) {
        if (entry.secret === false) fail(`${label} "${key}" is secret: the flag cannot be cleared through MCP`);
        if (hasValue) fail(`${label} "${key}" is secret: its value is typed by the operator in the app, not set through MCP`);
      } else if (entry.secret === true && hasValue) {
        fail(`${label} "${key}": a secret value is typed by the operator in the app, not set through MCP`);
      }
      if (hasValue && !isSecretRow(row)) row.value = String(entry.value).slice(0, 100000);
      if (entry.secret === true) row.secret = true;
      if (entry.enabled !== undefined) row.enabled = entry.enabled !== false;
      changes.push(`~ ${label} "${key}"`);
    } else {
      if (entry.secret === true && hasValue) fail(`${label} "${key}": a secret value is typed by the operator in the app, not set through MCP`);
      rows.push({ key, value: entry.secret === true ? '' : (hasValue ? String(entry.value).slice(0, 100000) : ''), enabled: entry.enabled !== false, ...(entry.secret === true ? { secret: true } : {}) });
      changes.push(`+ ${label} "${key}"${entry.secret === true ? ' (secret, empty: set its value in the app)' : ''}`);
    }
  }
}

function applyUnset(rows, unset, label, changes) {
  for (const key of unset || []) {
    const i = rows.findIndex((r) => r && r.key === key);
    if (i < 0) continue;
    if (isSecretRow(rows[i])) fail(`${label} "${key}" is secret: it cannot be removed through MCP`);
    rows.splice(i, 1);
    changes.push(`- ${label} "${key}"`);
  }
}

function setCollectionVariables(workspace, index, { set, unset }) {
  checkSetUnset(set, unset);
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  if (!Array.isArray(col.variable)) col.variable = [];
  const changes = [];
  const rows = col.variable.map((v) => (v && v.type === 'secret' ? { ...v, secret: true } : v));
  applyRows(rows, set, `collection variable (${(col.info && col.info.name) || ''})`, changes);
  applyUnset(rows, unset, `collection variable (${(col.info && col.info.name) || ''})`, changes);
  col.variable = rows.map((r) => {
    const { secret, enabled, ...rest } = r;
    const secretRow = secret === true || r.type === 'secret';
    return { ...rest, type: secretRow ? 'secret' : (r.type || 'string'), ...(enabled === false ? { disabled: true } : {}) };
  });
  return { doc, changes, sensitive: true };
}

function environmentAt(doc, index) {
  const e = doc.environments[index];
  if (!e) fail('No such environment in this workspace');
  if (!Array.isArray(e.values)) e.values = [];
  return e;
}

/** Create (no `index`) or update an environment. Update merges by variable name. */
function upsertEnvironment(workspace, { index, name, set, unset }) {
  checkSetUnset(set, unset);
  const doc = begin(workspace);
  const changes = [];
  let env;
  let created = false;
  if (Number.isInteger(index)) {
    env = environmentAt(doc, index);
    if (name !== undefined) { const n = cleanName(name, 'name'); if (n !== env.name) { if (doc.environments.some((e) => e !== env && e.name === n)) fail(`An environment named "${n}" already exists here`); changes.push(`~ environment "${env.name}" renamed to "${n}"`); env.name = n; } }
  } else {
    const n = cleanName(name, 'name');
    env = doc.environments.find((e) => e.name === n);
    if (!env) {
      env = { id: uuid(), name: n, values: [], _postman_variable_scope: 'environment', _id: newId() };
      doc.environments.push(env); created = true; changes.push(`+ environment "${n}"`);
    }
  }
  applyRows(env.values, set, `environment "${env.name}" variable`, changes);
  applyUnset(env.values, unset, `environment "${env.name}" variable`, changes);
  if (!changes.length) changes.push(`~ environment "${env.name}" (no change)`);
  return { doc, index: doc.environments.indexOf(env), created, changes, sensitive: true };
}

function deleteEnvironment(workspace, index) {
  const doc = begin(workspace);
  const env = environmentAt(doc, index);
  if (env.values.some(isSecretRow)) fail(`Environment "${env.name}" holds secret variables: delete it in the app (their values cannot be recovered through MCP)`);
  doc.environments.splice(index, 1);
  if (doc.activeEnvironmentId && doc.activeEnvironmentId === (env._id || env.id)) doc.activeEnvironmentId = null;
  return { doc, changes: [`- environment "${env.name}"`], sensitive: false };
}

function setGlobals(workspace, { set, unset, secrets }) {
  if (set !== undefined && !isPlain(set)) fail('set must be an object { name: value }');
  checkSetUnset(undefined, unset);
  if (secrets !== undefined && (!Array.isArray(secrets) || secrets.some((k) => typeof k !== 'string'))) fail('secrets must be a list of names');
  if (Object.keys(set || {}).length + (unset || []).length + (secrets || []).length > MAX_VARIABLES) fail(`At most ${MAX_VARIABLES} variables per call`);
  const doc = begin(workspace);
  const changes = [];
  const meta = doc.globalVariableMeta;
  const isSecret = (k) => !!(meta[k] && meta[k].secret);
  for (const [rawKey, value] of Object.entries(set || {})) {
    const key = cleanKey(rawKey);
    if (isSecret(key)) fail(`global "${key}" is secret: its value is typed by the operator in the app, not set through MCP`);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') fail(`global "${key}": value must be a string`);
    changes.push(`${Object.prototype.hasOwnProperty.call(doc.globalVariables, key) ? '~' : '+'} global "${key}"`);
    doc.globalVariables[key] = String(value).slice(0, 100000);
  }
  for (const key of secrets || []) {
    cleanKey(key);
    if (Object.prototype.hasOwnProperty.call(set || {}, key)) fail(`global "${key}": declare it secret without a value`);
    if (!Object.prototype.hasOwnProperty.call(doc.globalVariables, key)) doc.globalVariables[key] = '';
    meta[key] = { ...(meta[key] || {}), secret: true };
    changes.push(`~ global "${key}" declared secret`);
  }
  for (const key of unset || []) {
    if (!Object.prototype.hasOwnProperty.call(doc.globalVariables, key)) continue;
    if (isSecret(key)) fail(`global "${key}" is secret: it cannot be removed through MCP`);
    delete doc.globalVariables[key]; delete meta[key];
    changes.push(`- global "${key}"`);
  }
  if (!changes.length) changes.push('~ globals (no change)');
  return { doc, changes, sensitive: true };
}

module.exports = {
  OpError, emptyWorkspace, revisionOf, PLACEHOLDER,
  createCollection, deleteCollection, upsertFolder, upsertRequest, moveItem, deleteItem,
  setCollectionVariables, upsertEnvironment, deleteEnvironment, setGlobals,
};
