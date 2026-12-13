'use strict';

// What changed between two versions of an OpenAPI 3.x / Swagger 2.0 specification, and what would break a client.
// Pure functions, no Node API and no parser: the caller gives both documents already parsed (JSON or YAML).
//
// The specifications are untrusted: no regular expression (everything scans with indexOf and plain loops), `$ref`s
// are followed only inside the document (`#/...`), cycles and depth are bounded, and the number of operations is capped.

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const MAX_OPERATIONS = 5000;
const MAX_DEPTH = 12;
const MAX_REF_HOPS = 20;
const MAX_CHANGES = 20000;
const SEVERITIES = ['breaking', 'warning', 'info'];

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ─── References ──────────────────────────────────────────────────────────────

/** Follow a local `$ref` ("#/components/schemas/Pet"). Returns undefined for an external or broken reference. */
function followRef(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let node = spec;
  for (const raw of ref.slice(2).split('/')) {
    // JSON pointer escapes; ~1 first would turn "~01" into "/"
    const key = raw.split('~1').join('/').split('~0').join('~');
    if (!isObject(node) && !Array.isArray(node)) return undefined;
    node = node[key];
    if (node === undefined) return undefined;
  }
  return node;
}

/** The object behind a node, following `$ref` up to a few hops (a loop of references gives undefined). */
function resolve(spec, node) {
  let cur = node;
  for (let hops = 0; hops < MAX_REF_HOPS; hops++) {
    if (!isObject(cur)) return undefined;
    if (typeof cur.$ref !== 'string') return cur;
    cur = followRef(spec, cur.$ref);
  }
  return undefined;
}

// ─── Paths and operations ────────────────────────────────────────────────────

/** `/users/{id}` and `/users/{userId}` are the same endpoint: every `{name}` becomes `{}`. */
function normalizePath(path) {
  let out = '';
  let i = 0;
  while (i < path.length) {
    const open = path.indexOf('{', i);
    if (open < 0) { out += path.slice(i); break; }
    const close = path.indexOf('}', open);
    if (close < 0) { out += path.slice(i); break; }
    out += `${path.slice(i, open)}{}`;
    i = close + 1;
  }
  return out;
}

function operationsOf(spec) {
  const ops = new Map();
  for (const [path, rawItem] of Object.entries(isObject(spec.paths) ? spec.paths : {})) {
    if (path.startsWith('x-')) continue;
    const item = resolve(spec, rawItem);
    if (!item) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isObject(op)) continue;
      const key = `${method.toUpperCase()} ${normalizePath(path)}`;
      if (!ops.has(key)) ops.set(key, { method: method.toUpperCase(), path, op, item });
      if (ops.size > MAX_OPERATIONS) throw new Error(`The specification has more than ${MAX_OPERATIONS} operations`);
    }
  }
  return ops;
}

/** Names of the `{placeholders}` of a path template, in order. */
function placeholders(path) {
  const names = [];
  let i = 0;
  for (;;) {
    const open = path.indexOf('{', i);
    if (open < 0) break;
    const close = path.indexOf('}', open);
    if (close < 0) break;
    names.push(path.slice(open + 1, close));
    i = close + 1;
  }
  return names;
}

/** The schema of a parameter: `schema`, or the first media type of `content`, or (Swagger 2) the parameter itself. */
function parameterSchema(spec, p) {
  if (isObject(p.schema) || (p.schema && p.schema.$ref)) return p.schema;
  if (isObject(p.content)) {
    for (const def of Object.values(p.content)) if (isObject(def) && def.schema !== undefined) return def.schema;
    return undefined;
  }
  return p;
}

/**
 * Parameters of an operation (path-level ones overridden by the operation's own), keyed `in:name`. Body is handled apart.
 * A path parameter is keyed by its position in the path, so renaming `{id}` to `{userId}` (in the path and in the
 * parameter) is not a removal plus an addition.
 */
function parametersOf(spec, entry) {
  const names = placeholders(entry.path);
  const out = new Map();
  for (const list of [entry.item.parameters, entry.op.parameters]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const p = resolve(spec, raw);
      if (!p || typeof p.name !== 'string' || typeof p.in !== 'string' || p.in === 'body') continue;
      const position = p.in === 'path' ? names.indexOf(p.name) : -1;
      const key = position >= 0 ? `path:#${position}` : `${p.in}:${p.name}`;
      out.set(key, { name: p.name, in: p.in, required: p.required === true || p.in === 'path', schema: parameterSchema(spec, p) });
    }
  }
  return out;
}

/** Request body: `{ required, content: Map(mediaType -> schema) }`, or undefined when the operation takes none. */
function requestBodyOf(spec, entry) {
  if (isObject(entry.op.requestBody) || (entry.op.requestBody && entry.op.requestBody.$ref)) {
    const body = resolve(spec, entry.op.requestBody);
    if (!body) return undefined;
    const content = new Map();
    for (const [mt, def] of Object.entries(isObject(body.content) ? body.content : {})) content.set(mt, isObject(def) ? def.schema : undefined);
    return { required: body.required === true, content };
  }
  // Swagger 2: a parameter `in: body`
  for (const list of [entry.item.parameters, entry.op.parameters]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const p = resolve(spec, raw);
      if (p && p.in === 'body') return { required: p.required === true, content: new Map([['*', p.schema]]) };
    }
  }
  return undefined;
}

/** Responses: Map(status -> Map(mediaType -> schema)). Statuses are upper-cased ("DEFAULT", "2XX"). */
function responsesOf(spec, entry) {
  const out = new Map();
  for (const [status, raw] of Object.entries(isObject(entry.op.responses) ? entry.op.responses : {})) {
    if (status.startsWith('x-')) continue;
    const res = resolve(spec, raw);
    const content = new Map();
    if (res) {
      if (isObject(res.content)) {
        for (const [mt, def] of Object.entries(res.content)) content.set(mt, isObject(def) ? def.schema : undefined);
      } else if (res.schema !== undefined) {
        content.set('*', res.schema);
      }
    }
    out.set(String(status).toUpperCase(), content);
  }
  return out;
}

const MIN_KEYS = ['minLength', 'minimum', 'minItems'];

function securityNames(spec, op) {
  const list = Array.isArray(op.security) ? op.security : Array.isArray(spec.security) ? spec.security : [];
  const names = new Set();
  for (const req of list) if (isObject(req)) for (const k of Object.keys(req)) names.add(k);
  return [...names].sort();
}

/** Each alternative of the security requirement as text: schemes with their scopes, AND-ed; the list is sorted. */
function securityAlternatives(spec, op) {
  const list = Array.isArray(op.security) ? op.security : Array.isArray(spec.security) ? spec.security : [];
  const out = [];
  for (const req of list) {
    if (!isObject(req)) continue;
    const parts = Object.keys(req).sort().map((name) => {
      const scopes = Array.isArray(req[name]) ? req[name].map(String).sort() : [];
      return scopes.length ? `${name}[${scopes.join(',')}]` : name;
    });
    if (parts.length) out.push(parts.join(' + '));
  }
  return [...new Set(out)].sort();
}

function serverUrls(spec) {
  if (Array.isArray(spec.servers)) return spec.servers.filter(isObject).map(s => String(s.url)).sort();
  return [typeof spec.basePath === 'string' ? spec.basePath : ''];
}

// ─── Schemas ─────────────────────────────────────────────────────────────────

/** A schema with its `$ref` followed and its `allOf` merged: what the comparison needs. */
function flatten(spec, schema, depth = 0, path = new Set()) {
  const s = resolve(spec, schema);
  if (!s || path.has(s)) return undefined; // a schema that contains itself through allOf
  path.add(s);
  const flat = {
    type: s.type, format: s.format, enum: Array.isArray(s.enum) ? s.enum : undefined,
    properties: isObject(s.properties) ? { ...s.properties } : {}, required: Array.isArray(s.required) ? [...s.required] : [],
    items: s.items, nullable: s.nullable === true || (Array.isArray(s.type) && s.type.includes('null')),
    choices: Array.isArray(s.oneOf) ? s.oneOf.length : Array.isArray(s.anyOf) ? s.anyOf.length : 0,
    limits: {}, pattern: typeof s.pattern === 'string' ? s.pattern : undefined,
  };
  for (const k of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) if (typeof s[k] === 'number') flat.limits[k] = s[k];
  if (Array.isArray(s.allOf) && depth < MAX_DEPTH) {
    for (const part of s.allOf) {
      const f = flatten(spec, part, depth + 1, path);
      if (!f) continue;
      Object.assign(flat.properties, f.properties);
      for (const r of f.required) if (!flat.required.includes(r)) flat.required.push(r);
      if (flat.type === undefined) flat.type = f.type;
      if (flat.items === undefined) flat.items = f.items;
      if (flat.enum === undefined) flat.enum = f.enum;
      if (flat.format === undefined) flat.format = f.format;
      if (flat.pattern === undefined) flat.pattern = f.pattern;
      // every branch of an allOf applies: keep the strictest limit
      for (const [k, v] of Object.entries(f.limits)) {
        const cur = flat.limits[k];
        flat.limits[k] = cur === undefined ? v : (MIN_KEYS.includes(k) ? Math.max(cur, v) : Math.min(cur, v));
      }
    }
  }
  path.delete(s);
  if (Array.isArray(flat.type)) flat.type = flat.type.filter(t => t !== 'null').sort().join('|') || undefined;
  return flat;
}

function compareSchemas(ctx, oldSchema, newSchema, dir, where, depth = 0, seen = new Map()) {
  if (depth > MAX_DEPTH || oldSchema === undefined || newSchema === undefined) return;
  const o = flatten(ctx.oldSpec, oldSchema);
  const n = flatten(ctx.newSpec, newSchema);
  if (!o || !n) return;

  // A pair of schemas already being compared further up: a recursive definition.
  const resolvedOld = resolve(ctx.oldSpec, oldSchema);
  const resolvedNew = resolve(ctx.newSpec, newSchema);
  const done = seen.get(resolvedOld);
  if (done && done.has(resolvedNew)) return;
  (done || seen.set(resolvedOld, new Set()).get(resolvedOld)).add(resolvedNew);

  const req = dir === 'request';
  if (o.type !== n.type && o.type !== undefined && n.type !== undefined) {
    const widening = (req && o.type === 'integer' && n.type === 'number') || (!req && o.type === 'number' && n.type === 'integer');
    ctx.add(widening ? 'info' : 'breaking', 'type-changed', where, `type changed from ${o.type} to ${n.type}`);
  }
  if (o.format !== n.format && (o.format !== undefined || n.format !== undefined)) {
    ctx.add('warning', 'format-changed', where, `format changed from ${o.format ?? 'none'} to ${n.format ?? 'none'}`);
  }
  if (o.nullable !== n.nullable) {
    if (req && o.nullable) ctx.add('breaking', 'nullable-removed', where, 'null is no longer accepted');
    else if (!req && n.nullable) ctx.add('breaking', 'nullable-added', where, 'the value can now be null');
  }

  if (o.enum || n.enum) {
    const oldValues = (o.enum || []).map(v => JSON.stringify(v));
    const newValues = (n.enum || []).map(v => JSON.stringify(v));
    if (o.enum && !n.enum) {
      ctx.add(req ? 'info' : 'warning', 'enum-removed', where, 'the list of allowed values was removed');
    } else if (!o.enum && n.enum) {
      ctx.add(req ? 'breaking' : 'info', 'enum-added', where, 'the value is now limited to a list');
    } else {
      const removed = oldValues.filter(v => !newValues.includes(v));
      const added = newValues.filter(v => !oldValues.includes(v));
      if (removed.length) ctx.add(req ? 'breaking' : 'info', 'enum-values-removed', where, `${req ? 'no longer accepted' : 'no longer returned'}: ${removed.join(', ')}`);
      if (added.length) ctx.add(req ? 'info' : 'breaking', 'enum-values-added', where, `${req ? 'now accepted' : 'new value a client may not expect'}: ${added.join(', ')}`);
    }
  }

  if (req) {
    for (const key of ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems']) {
      const a = o.limits[key];
      const b = n.limits[key];
      if (b === undefined || a === b) continue;
      const tighter = a === undefined || (MIN_KEYS.includes(key) ? b > a : b < a);
      if (tighter) ctx.add('breaking', 'constraint-tightened', where, `${key} ${a === undefined ? 'added' : `changed from ${a} to`}${a === undefined ? ` (${b})` : ` ${b}`}`);
    }
    if (o.pattern !== n.pattern && n.pattern !== undefined) ctx.add('warning', 'pattern-changed', where, 'the pattern changed');
  }

  if (o.choices !== n.choices && (o.choices || n.choices)) {
    ctx.add('warning', 'choices-changed', where, `oneOf/anyOf went from ${o.choices} to ${n.choices} alternatives`);
  }

  for (const key of Object.keys(o.properties)) {
    const here = `${where}.${key}`;
    if (!(key in n.properties)) {
      ctx.add(req ? 'warning' : 'breaking', req ? 'request-property-removed' : 'response-property-removed', here, req ? 'property removed (clients may still send it)' : 'property removed from the response');
      continue;
    }
    const wasRequired = o.required.includes(key);
    const isRequired = n.required.includes(key);
    if (req && !wasRequired && isRequired) ctx.add('breaking', 'property-became-required', here, 'property is now required');
    else if (req && wasRequired && !isRequired) ctx.add('info', 'property-became-optional', here, 'property is now optional');
    else if (!req && wasRequired && !isRequired) ctx.add('breaking', 'response-property-optional', here, 'property may now be missing from the response');
    else if (!req && !wasRequired && isRequired) ctx.add('info', 'response-property-guaranteed', here, 'property is now always returned');
    compareSchemas(ctx, o.properties[key], n.properties[key], dir, here, depth + 1, seen);
  }
  for (const key of Object.keys(n.properties)) {
    if (key in o.properties) continue;
    const here = `${where}.${key}`;
    if (req && n.required.includes(key)) ctx.add('breaking', 'required-property-added', here, 'new required property in the request');
    else ctx.add('info', req ? 'request-property-added' : 'response-property-added', here, 'property added');
  }

  if (o.items !== undefined && n.items !== undefined) compareSchemas(ctx, o.items, n.items, dir, `${where}[]`, depth + 1, seen);
}

function compareContent(ctx, oldContent, newContent, dir, where) {
  for (const [mt, schema] of oldContent) {
    if (!newContent.has(mt)) {
      ctx.add('breaking', `${dir}-media-type-removed`, `${where} (${mt})`, `media type ${mt} is no longer ${dir === 'request' ? 'accepted' : 'returned'}`);
      continue;
    }
    compareSchemas(ctx, schema, newContent.get(mt), dir, `${where} (${mt})`);
  }
  for (const mt of newContent.keys()) {
    if (!oldContent.has(mt)) ctx.add('info', `${dir}-media-type-added`, `${where} (${mt})`, `media type ${mt} added`);
  }
}

// ─── Comparison ──────────────────────────────────────────────────────────────

const isSuccess = (status) => status.length > 0 && status[0] === '2';

function compareOperation(ctx, oldEntry, newEntry) {
  const add = (severity, code, location, message) => ctx.addFor(newEntry, severity, code, location, message);

  if (newEntry.op.deprecated === true && oldEntry.op.deprecated !== true) add('warning', 'operation-deprecated', 'operation', 'the operation is now deprecated');
  if (newEntry.op.deprecated !== true && oldEntry.op.deprecated === true) add('info', 'operation-undeprecated', 'operation', 'the operation is no longer deprecated');

  const oldSec = securityNames(ctx.oldSpec, oldEntry.op);
  const newSec = securityNames(ctx.newSpec, newEntry.op);
  if (!oldSec.length && newSec.length) add('breaking', 'security-added', 'security', `now requires ${newSec.join(', ')}`);
  else if (oldSec.length && !newSec.length) add('info', 'security-removed', 'security', 'no longer requires authentication');
  else {
    const oldAlt = securityAlternatives(ctx.oldSpec, oldEntry.op);
    const newAlt = securityAlternatives(ctx.newSpec, newEntry.op);
    const gone = oldAlt.filter(a => !newAlt.includes(a));
    const fresh = newAlt.filter(a => !oldAlt.includes(a));
    if (gone.length) add('warning', 'security-changed', 'security', `no longer accepted: ${gone.join(' | ')}${fresh.length ? `; now accepted: ${fresh.join(' | ')}` : ''}`);
    else if (fresh.length) add('info', 'security-alternative-added', 'security', `now also accepted: ${fresh.join(' | ')}`);
  }

  // Parameters
  const oldParams = parametersOf(ctx.oldSpec, oldEntry);
  const newParams = parametersOf(ctx.newSpec, newEntry);
  for (const [key, p] of oldParams) {
    const q = newParams.get(key);
    const label = `parameter ${p.in}:${p.name}`;
    if (!q) { add('warning', 'parameter-removed', label, 'parameter removed (clients may still send it)'); continue; }
    if (!p.required && q.required) add('breaking', 'parameter-became-required', label, 'parameter is now required');
    else if (p.required && !q.required) add('info', 'parameter-became-optional', label, 'parameter is now optional');
    compareSchemas(ctx.scoped(newEntry), p.schema, q.schema, 'request', label);
  }
  for (const [key, q] of newParams) {
    if (oldParams.has(key)) continue;
    add(q.required ? 'breaking' : 'info', q.required ? 'required-parameter-added' : 'parameter-added', `parameter ${q.in}:${q.name}`, q.required ? 'new required parameter' : 'new optional parameter');
  }

  // Request body
  const oldBody = requestBodyOf(ctx.oldSpec, oldEntry);
  const newBody = requestBodyOf(ctx.newSpec, newEntry);
  if (!oldBody && newBody) add(newBody.required ? 'breaking' : 'info', newBody.required ? 'required-request-body-added' : 'request-body-added', 'request body', newBody.required ? 'a request body is now required' : 'an optional request body was added');
  else if (oldBody && !newBody) add('warning', 'request-body-removed', 'request body', 'the operation no longer takes a request body');
  else if (oldBody && newBody) {
    if (!oldBody.required && newBody.required) add('breaking', 'request-body-became-required', 'request body', 'the request body is now required');
    compareContent(ctx.scoped(newEntry), oldBody.content, newBody.content, 'request', 'request body');
  }

  // Responses
  const oldRes = responsesOf(ctx.oldSpec, oldEntry);
  const newRes = responsesOf(ctx.newSpec, newEntry);
  for (const [status, content] of oldRes) {
    const label = `response ${status}`;
    if (!newRes.has(status)) {
      add(isSuccess(status) ? 'breaking' : 'info', isSuccess(status) ? 'success-response-removed' : 'response-removed', label, isSuccess(status) ? 'a success response is no longer documented' : 'response no longer documented');
      continue;
    }
    compareContent(ctx.scoped(newEntry), content, newRes.get(status), 'response', label);
  }
  for (const status of newRes.keys()) {
    if (!oldRes.has(status)) add('info', 'response-added', `response ${status}`, 'response added');
  }
}

/**
 * @param {object} oldSpec  parsed OpenAPI / Swagger document (before)
 * @param {object} newSpec  parsed OpenAPI / Swagger document (after)
 * @returns {{ old: object, new: object, changes: Array, summary: object }}
 *   changes: `{ severity: 'breaking'|'warning'|'info', code, method?, path?, location?, message }`, breaking first.
 */
function diffSpecs(oldSpec, newSpec) {
  for (const [label, s] of [['old', oldSpec], ['new', newSpec]]) {
    if (!isObject(s) || (!s.openapi && !s.swagger)) throw new Error(`The ${label} document is not a recognised OpenAPI 3.x or Swagger 2.0 specification.`);
  }
  const changes = [];
  const push = (change) => {
    if (changes.length >= MAX_CHANGES) throw new Error(`More than ${MAX_CHANGES} differences: the two documents are too different to compare`);
    changes.push(change);
  };
  const ctx = {
    oldSpec,
    newSpec,
    addFor: (entry, severity, code, location, message) => push({ severity, code, method: entry.method, path: entry.path, location, message }),
    scoped(entry) {
      return { ...ctx, add: (severity, code, location, message) => ctx.addFor(entry, severity, code, location, message) };
    },
  };

  const oldOps = operationsOf(oldSpec);
  const newOps = operationsOf(newSpec);
  for (const [key, entry] of oldOps) {
    if (!newOps.has(key)) push({ severity: 'breaking', code: 'operation-removed', method: entry.method, path: entry.path, location: 'operation', message: 'the operation was removed' });
  }
  for (const [key, entry] of newOps) {
    const before = oldOps.get(key);
    if (!before) { push({ severity: 'info', code: 'operation-added', method: entry.method, path: entry.path, location: 'operation', message: 'the operation was added' }); continue; }
    if (before.path !== entry.path) push({ severity: 'info', code: 'path-parameter-renamed', method: entry.method, path: entry.path, location: 'operation', message: `path written ${before.path} before` });
    compareOperation(ctx, before, entry);
  }

  if (serverUrls(oldSpec).join('|') !== serverUrls(newSpec).join('|')) {
    push({ severity: 'warning', code: 'servers-changed', location: 'servers', message: `from ${serverUrls(oldSpec).join(', ') || 'none'} to ${serverUrls(newSpec).join(', ') || 'none'}` });
  }

  changes.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const count = (s) => changes.filter(c => c.severity === s).length;
  const describe = (s) => ({
    title: isObject(s.info) ? s.info.title : undefined,
    version: isObject(s.info) ? s.info.version : undefined,
    format: s.openapi ? `OpenAPI ${s.openapi}` : `Swagger ${s.swagger}`,
  });
  return {
    old: describe(oldSpec),
    new: describe(newSpec),
    changes,
    summary: { breaking: count('breaking'), warning: count('warning'), info: count('info'), total: changes.length, operationsOld: oldOps.size, operationsNew: newOps.size },
  };
}

module.exports = { diffSpecs, normalizePath, MAX_OPERATIONS };
