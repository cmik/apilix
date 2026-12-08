'use strict';

/**
 * Operations on the rest of a workspace document: the active environment, the saved response examples of a request,
 * and the response-schema library with its links. Same contract as ops.js (pure; names in `changes`, never values).
 */

const { findNode } = require('./model');
const coreRedact = require('@apilix/core/redact');
const { validateWithTimeout, schemaHasRiskyPattern } = require('@apilix/core/schema-guard');
const { internals } = require('./ops');

const { begin, collectionAt, fail, isPlain, cleanName, newId, maskJsonSecrets, PLACEHOLDER } = internals;

const MAX_EXAMPLES = 20;
const MAX_EXAMPLE_BODY = 100000;
const MAX_SCHEMAS = 200;
const MAX_SCHEMA_CHARS = 100000;
const MAX_LINKS = 20;
const HISTORY_CAP = 10;

// ── active environment ───────────────────────────────────────────────────────

const envKey = (e) => (e && (e._id || e.id)) || null;

/** `index` undefined = no active environment. It decides what the user's next sends use: always sensitive. */
function setActiveEnvironment(workspace, index) {
  const doc = begin(workspace);
  let next = null;
  let name = 'none';
  if (index !== undefined) {
    const env = doc.environments[index];
    if (!env) fail('No such environment in this workspace');
    next = envKey(env);
    if (!next) fail('This environment has no id: it cannot be made active');
    name = `"${env.name}"`;
  }
  const before = doc.environments.find((e) => envKey(e) === doc.activeEnvironmentId);
  if ((doc.activeEnvironmentId || null) === next) return { doc, changes: [`~ active environment: ${name} (no change)`], sensitive: false };
  doc.activeEnvironmentId = next;
  return { doc, changes: [`~ active environment: ${before ? `"${before.name}"` : 'none'} -> ${name}`], sensitive: true };
}

// ── saved response examples ──────────────────────────────────────────────────

function requestAt(collection, ref) {
  let hit;
  try { hit = findNode(collection, ref, { type: 'request' }); } catch (e) { fail(e.message); }
  return hit;
}

/** What an agent may see of the examples of a request: credential headers and keys masked, bodies bounded. */
function publicExamples(item) {
  return (Array.isArray(item.response) ? item.response : []).slice(0, 100).map((r, index) => ({
    index,
    name: String((r && r.name) || ''),
    code: r && r.code,
    statusText: r && r.status,
    headers: (Array.isArray(r && r.header) ? r.header : []).slice(0, 100).filter(isPlain).map((h) => ({
      key: String(h.key), value: coreRedact.isSensitiveHeader(String(h.key)) && h.value ? PLACEHOLDER : String(h.value == null ? '' : h.value).slice(0, 2000),
    })),
    body: typeof (r && r.body) === 'string' ? maskJsonSecrets(r.body.slice(0, MAX_EXAMPLE_BODY)) : '',
  }));
}

function addExample(workspace, index, { ref, name, code, statusText, headers, body }) {
  const doc = begin(workspace);
  const hit = requestAt(collectionAt(doc, index), ref);
  const list = Array.isArray(hit.node.response) ? hit.node.response : [];
  if (list.length >= MAX_EXAMPLES) fail(`This request already has ${MAX_EXAMPLES} examples`);
  const n = cleanName(name, 'name');
  if (!Number.isInteger(code) || code < 100 || code > 599) fail('code must be an HTTP status (100 to 599)');
  if (body !== undefined && (typeof body !== 'string' || body.length > MAX_EXAMPLE_BODY)) fail(`body must be a string of at most ${MAX_EXAMPLE_BODY} characters`);
  const rows = headers === undefined ? [] : headers;
  if (!Array.isArray(rows) || rows.length > 50 || !rows.every((h) => isPlain(h) && typeof h.key === 'string' && h.key)) fail('headers must be a list of at most 50 {key, value}');
  hit.node.response = [...list, {
    id: newId(), name: n, code, status: typeof statusText === 'string' ? statusText.slice(0, 200) : '',
    header: rows.map((h) => ({ key: h.key.slice(0, 200), value: h.value == null ? '' : String(h.value).slice(0, 5000) })),
    body: body || '',
  }];
  return { doc, changes: [`+ example "${n}" (${code}) of request "${hit.node.name}"`], sensitive: false };
}

function deleteExample(workspace, index, { ref, example }) {
  const doc = begin(workspace);
  const hit = requestAt(collectionAt(doc, index), ref);
  const list = Array.isArray(hit.node.response) ? hit.node.response : [];
  if (!Number.isInteger(example) || example < 0 || example >= list.length) fail('No such example: list_examples gives their index');
  const [gone] = list.splice(example, 1);
  if (list.length) hit.node.response = list; else delete hit.node.response;
  return { doc, changes: [`- example "${(gone && gone.name) || ''}" of request "${hit.node.name}"`], sensitive: false };
}

// ── response schemas ─────────────────────────────────────────────────────────

const libraryOf = (doc) => (Array.isArray(doc.responseSchemas) ? doc.responseSchemas : []);
const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function walkLinks(items, visit) {
  for (const it of Array.isArray(items) ? items : []) {
    for (const l of (it && it.request && it.request.apilix && it.request.apilix.schemaLinks) || []) visit(l);
    if (it && it.item) walkLinks(it.item, visit);
  }
}

function publicSchemas(doc) {
  const links = {};
  for (const c of Array.isArray(doc.collections) ? doc.collections : []) walkLinks(c.item, (l) => { links[l.schemaId] = (links[l.schemaId] || 0) + 1; });
  return libraryOf(doc).slice(0, MAX_SCHEMAS).map((s) => ({ id: s.id, name: s.name, description: s.description || '', version: s.version || 1, linkedRequests: links[s.id] || 0, schema: s.schema }));
}

function depthOf(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 40) return depth;
  return Object.values(v).reduce((d, x) => Math.max(d, depthOf(x, depth + 1)), depth);
}

function checkSchema(schema, library) {
  if (!isPlain(schema)) fail('schema must be a JSON Schema object');
  if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS || depthOf(schema) > 40) fail('schema is too large or nested too deeply');
  const registry = library.filter((s) => s && typeof s.name === 'string' && s.schema).map((s) => ({ name: s.name, schema: s.schema }));
  // a slow regular expression would stall every later check, in the app too
  if (schemaHasRiskyPattern(schema, registry)) fail('schema holds a regular expression that could take very long to check: simplify its "pattern"');
  const res = validateWithTimeout(schema, {}, { schemas: registry });
  if (res.schemaError) fail(`schema is not a valid JSON Schema: ${String(res.schemaError).slice(0, 200)}`);
}

/** Create (no `id`) or edit a schema of the library. Editing one can weaken an existing check: sensitive. */
function upsertSchema(workspace, { id, name, description, schema }) {
  const doc = begin(workspace);
  const library = libraryOf(doc);
  const now = new Date().toISOString();
  const current = id === undefined ? null : library.find((s) => s.id === id);
  if (id !== undefined && !current) fail('No such schema: list_schemas gives the ids');
  const n = name === undefined ? (current && current.name) : cleanName(name, 'name');
  if (!n || n.length > 100) fail('A schema needs a name of at most 100 characters');
  if (library.some((s) => s !== current && sameName(s.name, n))) fail(`A schema named "${n}" already exists; edit it with its id`);
  if (schema !== undefined) checkSchema(schema, library);
  const text = description === undefined ? undefined : String(description).slice(0, 2000);

  if (!current) {
    if (schema === undefined) fail('schema is required to create one');
    if (library.length >= MAX_SCHEMAS) fail(`The library already has ${MAX_SCHEMAS} schemas`);
    const created = { id: newId(), name: n, ...(text ? { description: text } : {}), schema, version: 1, source: 'manual', createdAt: now, updatedAt: now };
    doc.responseSchemas = [...library, created];
    return { doc, id: created.id, created: true, changes: [`+ response schema "${n}"`], sensitive: false };
  }
  const contentChanged = schema !== undefined && JSON.stringify(schema) !== JSON.stringify(current.schema);
  const renamed = n !== current.name;
  const next = { ...current, name: n, ...(text !== undefined ? { description: text } : {}), updatedAt: now };
  if (contentChanged) {
    // same versioning as the app (utils/responseSchemas.ts)
    next.schema = schema;
    next.version = (current.version || 1) + 1;
    next.history = [{ version: current.version || 1, schema: current.schema, updatedAt: current.updatedAt || now }, ...(current.history || [])].slice(0, HISTORY_CAP);
  }
  doc.responseSchemas = library.map((s) => (s === current ? next : s));
  const what = [contentChanged && 'schema', renamed && 'name', text !== undefined && 'description'].filter(Boolean);
  return { doc, id: current.id, created: false, changes: [`~ response schema "${n}": ${what.join(', ') || 'no change'}`], sensitive: contentChanged || renamed };
}

const MATCH_RE = /^([1-5][0-9]{2}|[1-5]xx|default)$/i;

/** Replace the schema checks of one request (an empty list removes them). */
function setRequestSchemas(workspace, index, { ref, links }) {
  const doc = begin(workspace);
  const hit = requestAt(collectionAt(doc, index), ref);
  const library = libraryOf(doc);
  if (!Array.isArray(links) || links.length > MAX_LINKS) fail(`links must be a list of at most ${MAX_LINKS} {schema, match}`);
  const seen = new Set();
  const next = links.map((l) => {
    if (!isPlain(l) || typeof l.match !== 'string' || !MATCH_RE.test(l.match)) fail('every link needs a `match`: a status ("200"), a class ("2xx") or "default"');
    const match = l.match.toLowerCase();
    if (seen.has(match)) fail(`Two links for "${match}"`);
    seen.add(match);
    const entry = library.find((s) => s.id === l.schema) || library.find((s) => sameName(s.name, l.schema));
    if (!entry) fail('Unknown schema: list_schemas gives the ids and names');
    if (l.mode !== undefined && !['off', 'warn', 'strict'].includes(l.mode)) fail('mode must be off, warn or strict');
    return { schemaId: entry.id, match, ...(l.mode ? { mode: l.mode } : {}) };
  });
  const req = hit.node.request;
  const before = (req.apilix && req.apilix.schemaLinks) || [];
  const apilix = { ...(req.apilix || {}) };
  if (next.length) apilix.schemaLinks = next; else delete apilix.schemaLinks;
  if (Object.keys(apilix).length) req.apilix = apilix; else delete req.apilix;
  const changed = JSON.stringify(before) !== JSON.stringify(next);
  return { doc, changes: [`~ request "${hit.node.name}": ${next.length} response schema check(s)${changed ? '' : ' (no change)'}`], sensitive: changed && before.length > 0 };
}

module.exports = { setActiveEnvironment, publicExamples, addExample, deleteExample, publicSchemas, upsertSchema, setRequestSchemas, MAX_EXAMPLES };
