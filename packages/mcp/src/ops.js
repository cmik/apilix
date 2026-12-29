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
const coreRedact = require('@apilix/core/redact');
const { looksEncrypted } = require('@apilix/core/stored-secrets');

const MAX_ITEMS = 5000;
const MAX_DEPTH = 20;
const MAX_VARIABLES = 1000;
const PLACEHOLDER = '<redacted>';
const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

class OpError extends Error {
  constructor(message) { super(message); this.code = 'EBADARG'; this.expected = true; }
}

const MAX_BATCH = 25; // one approval window must stay readable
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
    mockCollections: [], mockRoutes: [], mockPort: 3002, responseSchemas: [], flows: [],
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

/** OAuth 2 client credentials: the token address and client are set here, the secret stays a {{variable}} the operator defines. */
function oauth2Config(a) {
  const text = (v, what, max = 2000) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) fail(`auth.${what} must be a non-empty string`);
    return v;
  };
  if (a.grantType !== undefined && a.grantType !== 'client_credentials') fail('auth.grantType must be client_credentials (other grants need the user to sign in: set them up in the app)');
  const clientSecret = text(a.clientSecret, 'clientSecret', 400);
  if (!VAR_REF.test(clientSecret)) fail('auth.clientSecret must be a {{variable}} reference: the operator types the secret in the app');
  const scopes = a.scopes === undefined ? [] : a.scopes;
  if (!Array.isArray(scopes) || scopes.length > 50 || scopes.some((s) => typeof s !== 'string' || !s || s.length > 200)) fail('auth.scopes must be a list of at most 50 strings');
  return { grantType: 'client_credentials', tokenUrl: text(a.tokenUrl, 'tokenUrl'), clientId: text(a.clientId, 'clientId', 400), clientSecret, scopes };
}

function applyAuth(req, auth) {
  if (!isPlain(auth)) fail('auth must be an object');
  if (auth.type === 'oauth2') { req.auth = { type: 'oauth2', oauth2: oauth2Config(auth) }; return; }
  if (auth.type === 'none' || auth.type === 'inherit') { if (auth.type === 'none') req.auth = { type: 'noauth' }; else delete req.auth; return; }
  if (!AUTH_PARTS[auth.type]) fail('auth.type must be none, inherit, bearer, basic, apikey or oauth2');
  req.auth = { type: auth.type, [auth.type]: AUTH_PARTS[auth.type](auth) };
}

// same notion of "credential header" as the redactor (x-access-token, api-key, set-cookie...)
const CREDENTIAL_HEADERS = { test: (name) => coreRedact.isSensitiveHeader(name) };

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
    } else if (isPlain(spec.body) && spec.body.mode === 'formdata') {
      if (!Array.isArray(spec.body.fields) || spec.body.fields.length > 200) fail('body.fields must be a list of {key, value}');
      if (spec.body.fields.some((f) => !isPlain(f) || typeof f.key !== 'string' || !f.key)) fail('every body field needs a non-empty key');
      if (spec.body.fields.some((f) => f.type === 'file' || f.src !== undefined)) fail('file fields cannot be set through MCP: only text fields');
      req.body = { mode: 'formdata', formdata: spec.body.fields.map((f) => ({ key: f.key, value: f.value == null ? '' : String(f.value), type: 'text', ...(f.disabled ? { disabled: true } : {}) })) };
    } else if (isPlain(spec.body) && spec.body.mode === 'graphql') {
      const { query, variables } = spec.body;
      if (typeof query !== 'string' || query.length > 2000000) fail('body.query must be a string');
      if (variables !== undefined && (typeof variables !== 'string' || variables.length > 2000000)) fail('body.variables must be a JSON string');
      if (variables) { try { JSON.parse(variables); } catch { fail('body.variables is not valid JSON (the run would drop it silently)'); } }
      req.body = { mode: 'graphql', graphql: { query, ...(variables ? { variables } : {}) } };
    } else if (isPlain(spec.body) && spec.body.mode === 'file') {
      // the content travels in the request, as the engine sends it: a path to a local file is never accepted
      const b64 = spec.body.base64;
      const decoded = typeof b64 === 'string' && b64.length <= 1400000 ? Buffer.from(b64, 'base64') : null;
      if (!decoded || decoded.length > 1048576 || decoded.toString('base64') !== b64) fail('body.base64 must be base64 text of at most 1 MB of content (a local file path is not accepted)');
      req.body = { mode: 'file', raw: b64 };
    } else fail('body must be null, { mode: "raw", raw }, { mode: "urlencoded", fields }, { mode: "formdata", fields }, { mode: "graphql", query, variables? } or { mode: "file", base64 }');
    touch('body');
  }
  if (spec.auth !== undefined) { applyAuth(req, spec.auth); touch('auth', true); }
  if (spec.description !== undefined) { req.description = String(spec.description).slice(0, 20000); touch('description'); }
  if (spec.scripts !== undefined) applyScripts(item, spec.scripts, (area) => touch(area, true));
  return { touched, sensitive };
}

function applyScripts(node, scripts, touch) {
  if (!isPlain(scripts)) fail('scripts must be { prerequest?, test? }');
  for (const listen of ['prerequest', 'test']) {
    if (scripts[listen] === undefined) continue;
    if (typeof scripts[listen] !== 'string' || scripts[listen].length > 200000) fail(`scripts.${listen} must be a string`);
    setScript(node, listen, scripts[listen]); touch(`${listen} script`);
  }
}

/** Scripts and authentication of a collection or folder: every request below inherits them, so always sensitive. */
function applyShared(node, { auth, scripts }) {
  const touched = [];
  if (auth !== undefined) {
    const had = !!node.auth && node.auth.type !== 'noauth';
    applyAuth(node, auth);
    touched.push(had ? 'auth (replaces the existing one)' : 'auth');
  }
  if (scripts !== undefined) {
    // the agent cannot read these: say when it overwrites one
    const before = new Set((node.event || []).filter((e) => String([].concat((e && e.script && e.script.exec) || []).join('')).trim()).map((e) => `${e.listen} script`));
    applyScripts(node, scripts, (area) => touched.push(before.has(area) ? `${area} (replaces the existing one)` : area));
  }
  return touched;
}

/** Several requests of one collection in one change: all are applied, or none. */
function upsertRequests(workspace, index, { requests }) {
  if (!Array.isArray(requests) || requests.length === 0 || requests.length > MAX_BATCH) fail(`requests must list 1 to ${MAX_BATCH} entries`);
  let doc = workspace;
  let sensitive = false;
  const changes = [];
  const results = [];
  requests.forEach((entry, i) => {
    let one;
    try { one = upsertRequest(doc, index, isPlain(entry) ? entry : {}); } catch (e) {
      if (e instanceof OpError) fail(`requests[${i}]: ${e.message}. Nothing was changed`);
      throw e;
    }
    const same = results.findIndex((r) => r.ref === one.ref);
    if (same >= 0) fail(`requests[${i}] targets the same request as requests[${same}]. Nothing was changed`);
    doc = one.doc;
    sensitive = sensitive || one.sensitive;
    changes.push(...one.changes);
    results.push({ ref: one.ref, created: one.created });
  });
  return { doc, results, changes, sensitive };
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

function upsertFolder(workspace, index, { parent, ref, name, description, auth, scripts }) {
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
  const touched = applyShared(folder, { auth, scripts });
  checkSize(doc);
  return { doc, ref: folder.id, created, changes: [`${created ? '+' : '~'} folder "${where}"${touched.length ? `: ${touched.join(', ')}` : ''}`], sensitive: touched.length > 0 };
}

/** What an item placed under these ancestors inherits: authentication (the nearest one), scripts and variables. */
function inheritedContext(doc, collection, folders) {
  const chain = [collection, ...folders];
  // "noauth" (which the app writes when settings are saved) has the same effect as no authentication at all
  const nearest = [...chain].reverse().map((n) => n.auth).find(Boolean);
  const auth = nearest && nearest.type !== 'noauth' ? nearest : null;
  const scripts = chain.flatMap((n) => (Array.isArray(n.event) ? n.event : []).map((e) => [e && e.listen, e && e.script && e.script.exec])).filter(([, exec]) => String(exec || '').trim() !== '');
  return JSON.stringify([auth, scripts, collection.variable || [], (doc.collectionVariables || {})[collection._id] || {}]);
}

/** The folders above the position `pos` of a collection, outermost first. */
function foldersAt(collection, pos) {
  const out = [];
  let items = collection.item;
  for (const i of pos) { out.push(items[i]); items = items[i].item; }
  return out;
}

const holderOf = (collection, hit) => (hit.pos.length === 1 ? collection.item : foldersAt(collection, hit.pos.slice(0, -1)).at(-1).item);

function moveItem(workspace, index, { ref, toIndex, toParent, position }) {
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  const target = toIndex === undefined || toIndex === index ? col : collectionAt(doc, toIndex);
  let hit;
  try { hit = findNode(col, ref); } catch (e) { fail(e.message); }
  const dest = parentItems(target, toParent);
  if (target === col && isFolder(hit.node) && dest.node && (dest.node === hit.node || listNodes({ item: hit.node.item }).some((n) => n.node === dest.node))) fail('A folder cannot be moved into itself or into one of its own folders');
  if (dest.items.some((it) => it !== hit.node && it && isFolder(it) === isFolder(hit.node) && sameName(it.name, hit.node.name))) fail(`"${hit.node.name}" already exists in the destination`);
  const before = inheritedContext(doc, col, foldersAt(col, hit.pos.slice(0, -1)));
  const after = inheritedContext(doc, target, dest.node ? foldersAt(target, dest.pos) : []);
  // detach from the current parent, then insert
  const holder = holderOf(col, hit);
  holder.splice(holder.indexOf(hit.node), 1);
  const at = Number.isInteger(position) ? Math.max(0, Math.min(position, dest.items.length)) : dest.items.length;
  dest.items.splice(at, 0, hit.node);
  checkSize(doc);
  const where = `${target === col ? '' : `collection "${(target.info && target.info.name) || ''}", `}${dest.path ? `"${dest.path}"` : 'the collection root'}`;
  // moving under other authentication, scripts or variables changes what the request sends and runs
  return { doc, changes: [`~ moved "${hit.path}" to ${where}`], sensitive: before !== after };
}

/** Copy a folder or request. The copy gets new ids and, if the name is taken in the destination, a "copy" suffix. */
function copyItem(workspace, index, { ref, toIndex, toParent, name }) {
  const doc = begin(workspace);
  const col = collectionAt(doc, index);
  const target = toIndex === undefined || toIndex === index ? col : collectionAt(doc, toIndex);
  let hit;
  try { hit = findNode(col, ref); } catch (e) { fail(e.message); }
  const dest = parentItems(target, toParent);
  const copy = structuredClone(hit.node);
  (function renew(node) { node.id = newId(); if (Array.isArray(node.item)) node.item.forEach(renew); }(copy));
  const taken = (n) => dest.items.some((it) => it && isFolder(it) === isFolder(copy) && sameName(it.name, n));
  if (name !== undefined) {
    copy.name = cleanName(name, 'name');
    if (taken(copy.name)) fail(`"${copy.name}" already exists in the destination`);
  } else if (taken(copy.name)) {
    let k = 1;
    const candidate = () => `${hit.node.name} copy${k > 1 ? ` ${k}` : ''}`;
    while (taken(candidate())) k += 1;
    copy.name = candidate();
  }
  dest.items.push(copy);
  checkSize(doc);
  const path = dest.path ? `${dest.path}/${copy.name}` : copy.name;
  const where = target === col ? '' : ` in collection "${(target.info && target.info.name) || ''}"`;
  return { doc, ref: copy.id, changes: [`+ ${isFolder(copy) ? 'folder' : 'request'} "${path}"${where} (copy of "${hit.path}")`], sensitive: true };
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

function updateCollection(workspace, index, { newName, description, auth, scripts }) {
  const doc = begin(workspace);
  const c = collectionAt(doc, index);
  if (newName === undefined && description === undefined && auth === undefined && scripts === undefined) fail('Give at least one of newName, description, auth or scripts');
  const old = (c.info && c.info.name) || '';
  const changes = [];
  if (newName !== undefined) {
    const n = cleanName(newName, 'newName');
    if (n !== old) {
      if (doc.collections.some((x) => x !== c && x.info && x.info.name === n)) fail(`A collection named "${n}" already exists here`);
      c.info = { ...(c.info || {}), name: n };
      changes.push(`~ collection "${old}" renamed to "${n}"`);
    }
  }
  if (description !== undefined) {
    const info = { ...(c.info || {}) };
    if (description === '') delete info.description; else info.description = String(description).slice(0, 20000);
    c.info = info;
    changes.push(`~ collection "${(c.info && c.info.name) || old}": description`);
  }
  const touched = applyShared(c, { auth, scripts });
  if (touched.length) changes.push(`~ collection "${(c.info && c.info.name) || old}": ${touched.join(', ')}`);
  if (!changes.length) changes.push(`~ collection "${old}" (no change)`);
  return { doc, changes, sensitive: touched.length > 0 };
}

// ── database connections ──────────────────────────────────────────────────────
// Secrets are never read or written: a password is only a {{variable}} reference, the operator types real ones in the
// app. Any change to a connection can redirect queries (and what they carry) elsewhere, so it is always sensitive.

const DB_TYPES = ['mysql', 'postgres', 'mongodb'];
const VAR_REF = /^\{\{[^{}]{1,200}\}\}$/;

/** What an agent may see of a connection: where it points, never credentials. */
function publicDatabase(c) {
  const out = { id: c._id, name: c.name, type: c.type, ssl: c.ssl === true };
  for (const k of ['host', 'port', 'database', 'sslMode', 'connectionTimeout', 'queryTimeout', 'maxConnections']) if (c[k] !== undefined) out[k] = c[k];
  // encrypted by the app, with a key this process does not have
  if (looksEncrypted(c.connectionUri)) out.connectionUri = '(set, hidden)';
  else if (typeof c.connectionUri === 'string') out.connectionUri = c.connectionUri.replace(/^([a-z+]+:\/\/).*@/i, '$1<credentials>@');
  if (c.password) out.password = VAR_REF.test(String(c.password)) ? String(c.password) : '(set, hidden)';
  return out;
}

function checkMongoUri(uri) {
  if (typeof uri !== 'string' || uri.length > 2000 || !/^mongodb(\+srv)?:\/\//i.test(uri) || /\s/.test(uri)) fail('connectionUri must be a mongodb:// or mongodb+srv:// URI without spaces');
  const m = /^mongodb(?:\+srv)?:\/\/(.*)@/i.exec(uri); // credentials end at the last "@" (same span the client masks)
  if (m && m[1].includes(':') && !VAR_REF.test(m[1].slice(m[1].indexOf(':') + 1))) fail('connectionUri must not hold a literal password: use user:{{variable}}@host and let the operator define the variable (or type the connection in the app)');
  return uri;
}

function upsertDatabase(workspace, spec) {
  const doc = begin(workspace);
  if (!Array.isArray(doc.databases)) doc.databases = [];
  const s = spec || {};
  let conn = s.id ? doc.databases.find((d) => d._id === s.id) : null;
  if (s.id && !conn) fail('No such database connection in this workspace');
  const created = !conn;
  const changes = [];
  if (created) {
    const name = cleanName(s.name, 'name');
    if (!DB_TYPES.includes(s.type)) fail(`type must be one of ${DB_TYPES.join(', ')}`);
    if (doc.databases.some((d) => d.name === name)) fail(`A database connection named "${name}" already exists here; pass its id to edit it`);
    conn = s.type === 'mongodb'
      ? { _id: newId(), name, type: 'mongodb', ssl: false, connectionUri: '', createdAt: new Date().toISOString() }
      : { _id: newId(), name, type: s.type, ssl: false, host: '', port: s.type === 'mysql' ? 3306 : 5432, username: '', password: '', database: '', createdAt: new Date().toISOString() };
    doc.databases.push(conn);
    changes.push(`+ database "${name}" (${s.type})`);
  } else if (s.type !== undefined && s.type !== conn.type) fail('The type of a connection cannot be changed; create another one');
  if (!created && !DB_TYPES.includes(conn.type)) fail(`Connections of type "${conn.type}" are edited in the app`);
  const touched = [];
  const setIf = (key, value, check) => { if (value !== undefined) { conn[key] = check(value); touched.push(key); } };
  if (!created && s.name !== undefined) setIf('name', s.name, (v) => { const n = cleanName(v, 'name'); if (doc.databases.some((d) => d !== conn && d.name === n)) fail(`A database connection named "${n}" already exists here`); return n; });
  if (conn.type === 'mongodb') {
    if (s.host !== undefined || s.port !== undefined || s.username !== undefined || s.password !== undefined) fail('A MongoDB connection is described by connectionUri and database');
    setIf('connectionUri', s.connectionUri, checkMongoUri);
    setIf('database', s.database, (v) => { if (typeof v !== 'string' || v.length > 200) fail('database must be a string'); return v; });
  } else {
    if (s.connectionUri !== undefined) fail('connectionUri is for MongoDB connections');
    setIf('host', s.host, (v) => { if (typeof v !== 'string' || !v || v.length > 253 || /\s/.test(v)) fail('host must be a host name (or a {{variable}}) without spaces'); return v; });
    setIf('port', s.port, (v) => { if (!Number.isInteger(v) || v < 1 || v > 65535) fail('port must be an integer from 1 to 65535'); return v; });
    setIf('username', s.username, (v) => { if (typeof v !== 'string' || v.length > 200) fail('username must be a string'); return v; });
    setIf('database', s.database, (v) => { if (typeof v !== 'string' || v.length > 200) fail('database must be a string'); return v; });
    setIf('sslMode', s.sslMode, (v) => { if (!['require', 'prefer', 'disable'].includes(v)) fail('sslMode must be require, prefer or disable'); return v; });
    if (s.password !== undefined) {
      if (s.password !== '' && !VAR_REF.test(String(s.password))) fail('a database password is typed by the operator in the app: pass a {{variable}} reference (or nothing)');
      conn.password = s.password; touched.push('password');
    }
  }
  setIf('ssl', s.ssl, (v) => { if (typeof v !== 'boolean') fail('ssl must be true or false'); return v; });
  for (const k of ['connectionTimeout', 'queryTimeout']) setIf(k, s[k], (v) => { if (!Number.isInteger(v) || v < 100 || v > 600000) fail(`${k} must be an integer in ms (100 to 600000)`); return v; });
  setIf('maxConnections', s.maxConnections, (v) => { if (!Number.isInteger(v) || v < 1 || v > 50) fail('maxConnections must be an integer from 1 to 50'); return v; });
  if (!created) changes.push(touched.length ? `~ database "${conn.name}": ${touched.join(', ')}` : `~ database "${conn.name}" (no change)`);
  return { doc, id: conn._id, created, changes, sensitive: true };
}

function deleteDatabase(workspace, id) {
  const doc = begin(workspace);
  const i = (doc.databases || []).findIndex((d) => d._id === id);
  if (i < 0) fail('No such database connection in this workspace');
  const [c] = doc.databases.splice(i, 1);
  if (doc.activeDatabaseId === c._id) doc.activeDatabaseId = null;
  return { doc, changes: [`- database "${c.name}"`], sensitive: true };
}

// ── mocks ────────────────────────────────────────────────────────────────────

const MOCK_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', '*'];

/** A JSON body: string values under a sensitive key (token, password...) are masked; anything else is kept as is. */
function maskJsonSecrets(text) {
  let data;
  try { data = JSON.parse(text); } catch { return text; }
  const walk = (v, depth) => {
    if (depth > 20 || !v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' && x && coreRedact.isSensitiveKey(k) ? PLACEHOLDER : walk(x, depth + 1)]));
  };
  return JSON.stringify(walk(data, 0), null, 2);
}

function publicMocks(doc) {
  return {
    collections: (doc.mockCollections || []).map((c) => ({ id: c.id, name: c.name, enabled: c.enabled !== false, description: c.description || '' })),
    routes: (doc.mockRoutes || []).map((r) => ({
      id: r.id, collection: r.collectionId, enabled: r.enabled !== false, type: r.type || 'http', method: r.method, path: r.path,
      status: r.statusCode, delayMs: r.delay || 0, description: r.description || '',
      headers: (r.responseHeaders || []).map((h) => ({ key: h.key, value: typeof h.key === 'string' && coreRedact.isSensitiveHeader(h.key) && h.value ? PLACEHOLDER : h.value })),
      body: typeof r.responseBody === 'string' ? maskJsonSecrets(r.responseBody.slice(0, 20000)) : '',
      hasScript: typeof r.script === 'string' && r.script.trim() !== '', rules: (r.rules || []).length,
    })),
    port: doc.mockPort,
  };
}

function upsertMockCollection(workspace, spec) {
  const doc = begin(workspace);
  if (!Array.isArray(doc.mockCollections)) doc.mockCollections = [];
  const s = spec || {};
  let c = s.id ? doc.mockCollections.find((x) => x.id === s.id) : null;
  if (s.id && !c) fail('No such mock collection in this workspace');
  const created = !c;
  const changes = [];
  if (created) {
    const name = cleanName(s.name, 'name');
    if (doc.mockCollections.some((x) => x.name === name)) fail(`A mock collection named "${name}" already exists here`);
    c = { id: newId(), name, enabled: true, description: '' };
    doc.mockCollections.push(c);
    changes.push(`+ mock collection "${name}"`);
  } else if (s.name !== undefined) {
    const n = cleanName(s.name, 'name');
    if (doc.mockCollections.some((x) => x !== c && x.name === n)) fail(`A mock collection named "${n}" already exists here`);
    if (n !== c.name) { changes.push(`~ mock collection "${c.name}" renamed to "${n}"`); c.name = n; }
  }
  if (s.enabled !== undefined) { if (typeof s.enabled !== 'boolean') fail('enabled must be true or false'); c.enabled = s.enabled; if (!created) changes.push(`~ mock collection "${c.name}": ${s.enabled ? 'enabled' : 'disabled'}`); }
  if (s.description !== undefined) { c.description = String(s.description).slice(0, 2000); if (!created) changes.push(`~ mock collection "${c.name}": description`); }
  if (!changes.length) changes.push(`~ mock collection "${c.name}" (no change)`);
  return { doc, id: c.id, created, changes, sensitive: false };
}

/** Create (no `id`) or update a mock HTTP route. Rules, chaos and websocket handlers of an existing route are kept as they are. */
function upsertMockRoute(workspace, spec) {
  const doc = begin(workspace);
  if (!Array.isArray(doc.mockRoutes)) doc.mockRoutes = [];
  const s = spec || {};
  let r = s.id ? doc.mockRoutes.find((x) => x.id === s.id) : null;
  if (s.id && !r) fail('No such mock route in this workspace');
  const created = !r;
  if (created) {
    if (s.method === undefined || s.path === undefined) fail('method and path are required to create a route');
    r = { id: newId(), enabled: true, type: 'http', method: 'GET', path: '/', statusCode: 200, responseHeaders: [], responseBody: '', delay: 0, description: '' };
    doc.mockRoutes.push(r);
  } else if ((r.type || 'http') !== 'http') fail('WebSocket routes are edited in the app');
  const touched = [];
  const set = (key, value, check) => { if (value !== undefined) { r[key] = check(value); touched.push(key === 'statusCode' ? 'status' : key === 'responseBody' ? 'body' : key === 'responseHeaders' ? 'headers' : key); } };
  set('method', s.method, (v) => { const m = String(v).toUpperCase(); if (!MOCK_METHODS.includes(m)) fail(`method must be one of ${MOCK_METHODS.join(', ')}`); return m; });
  set('path', s.path, (v) => { if (typeof v !== 'string' || !v.startsWith('/') || v.length > 500 || /\s/.test(v)) fail('path must start with "/" and have no spaces (up to 500 characters)'); return v; });
  set('statusCode', s.statusCode, (v) => { if (!Number.isInteger(v) || v < 100 || v > 599) fail('statusCode must be an integer from 100 to 599'); return v; });
  set('delay', s.delay, (v) => { if (!Number.isInteger(v) || v < 0 || v > 60000) fail('delay must be an integer in ms (0 to 60000)'); return v; });
  set('responseBody', s.responseBody, (v) => { if (typeof v !== 'string' || v.length > 1048576) fail('responseBody must be a string of at most 1 MiB'); return v; });
  set('description', s.description, (v) => String(v).slice(0, 2000));
  set('enabled', s.enabled, (v) => { if (typeof v !== 'boolean') fail('enabled must be true or false'); return v; });
  set('responseHeaders', s.responseHeaders, (v) => {
    if (!Array.isArray(v) || v.length > 50) fail('responseHeaders must be a list of at most 50 { key, value }');
    return v.map((h) => { if (!isPlain(h) || typeof h.key !== 'string' || !h.key || typeof h.value !== 'string') fail('each header needs a key and a value (strings)'); return { key: h.key.slice(0, 200), value: h.value.slice(0, 5000) }; });
  });
  let sensitive = false;
  if (s.script !== undefined) {
    if (typeof s.script !== 'string' || s.script.length > 100000) fail('script must be a string of at most 100000 characters');
    if (s.script !== (r.script || '')) { r.script = s.script; touched.push('script'); sensitive = true; }
  }
  if (s.collection !== undefined) {
    if (s.collection === '' || s.collection === null) { delete r.collectionId; touched.push('collection'); } else {
      const col = (doc.mockCollections || []).find((c) => c.id === s.collection || c.name === s.collection);
      if (!col) fail('No such mock collection in this workspace');
      r.collectionId = col.id; touched.push('collection');
    }
  }
  const label = `${r.method} ${r.path}`;
  const changes = [created ? `+ mock route ${label}` : (touched.length ? `~ mock route ${label}: ${touched.join(', ')}` : `~ mock route ${label} (no change)`)];
  if (created && touched.includes('script')) changes[0] += ' (with a script)';
  return { doc, id: r.id, created, changes, sensitive };
}

function deleteMock(workspace, { routeId, collectionId }) {
  if ((routeId ? 1 : 0) + (collectionId ? 1 : 0) !== 1) fail('Give exactly one of routeId or collectionId');
  const doc = begin(workspace);
  if (routeId) {
    const i = (doc.mockRoutes || []).findIndex((x) => x.id === routeId);
    if (i < 0) fail('No such mock route in this workspace');
    const [r] = doc.mockRoutes.splice(i, 1);
    return { doc, changes: [`- mock route ${r.method} ${r.path}`], sensitive: false };
  }
  const i = (doc.mockCollections || []).findIndex((x) => x.id === collectionId);
  if (i < 0) fail('No such mock collection in this workspace');
  const [c] = doc.mockCollections.splice(i, 1);
  const before = (doc.mockRoutes || []).length;
  doc.mockRoutes = (doc.mockRoutes || []).filter((x) => x.collectionId !== c.id);
  return { doc, changes: [`- mock collection "${c.name}" (${before - doc.mockRoutes.length} route(s))`], sensitive: false };
}

module.exports = {
  // shared with content-ops.js
  internals: { begin, collectionAt, fail, isPlain, cleanName, newId, maskJsonSecrets, PLACEHOLDER },
  OpError, emptyWorkspace, revisionOf, PLACEHOLDER,
  createCollection, deleteCollection, upsertFolder, upsertRequest, upsertRequests, MAX_BATCH, moveItem, copyItem, deleteItem,
  setCollectionVariables, upsertEnvironment, deleteEnvironment, setGlobals,
  updateCollection, publicDatabase, upsertDatabase, deleteDatabase, publicMocks, upsertMockCollection, upsertMockRoute, deleteMock,
};
