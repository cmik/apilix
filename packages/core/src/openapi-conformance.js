'use strict';

// Do the responses of a run match the schemas of the OpenAPI / Swagger specification?
// Takes the parsed specification and the JSON report of a run (`apilix run --reporter json`), pairs each result with
// its operation, and validates the response body against the documented schema for that status.
//
// The specification, the report and the bodies are untrusted:
// - the schema is converted to plain JSON Schema from a whitelist of keywords (nothing else is copied),
// - only `#/...` references inside the document are followed, within a size budget,
// - validation goes through schema-guard (time limit in a worker, patterns prone to backtracking refused),
// - error messages never contain a value of the response (see schema-validator).

const { listOperations, requestSegments, matchScore } = require('./openapi-coverage');
const { followRef, resolve } = require('./openapi-refs');
const { validateWithTimeout } = require('./schema-guard');

const MAX_SCHEMA_NODES = 200000;
const MAX_SCHEMA_DEPTH = 64;
const MAX_ERRORS_SHOWN = 10;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** What a `$ref` may point to: a schema object, or (OpenAPI 3.1) a boolean schema. */
const isRefTarget = (v) => isObject(v) || typeof v === 'boolean';

// ─── OpenAPI schema -> JSON Schema ───────────────────────────────────────────

// Keywords copied as they are (their value is data or a scalar).
const PLAIN = new Set(['type', 'enum', 'const', 'minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength', 'pattern',
  'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties']);
// Formats Ajv knows; the others (int32, int64, float, double, byte, binary, password, ...) are only hints.
const FORMATS = new Set(['date-time', 'date', 'time', 'email', 'hostname', 'ipv4', 'ipv6', 'uri', 'uri-reference', 'uuid', 'json-pointer']);
const SCHEMA_KEYS = ['items', 'additionalProperties', 'not', 'contains', 'propertyNames', 'if', 'then', 'else'];
const SCHEMA_LISTS = ['allOf', 'anyOf', 'oneOf'];
const SCHEMA_MAPS = ['properties', 'patternProperties'];

/** Shared state of one conversion: the registry of referenced schemas and the size budget. */
function makeConverter(spec) {
  const siblings31 = typeof spec.openapi === 'string' && !spec.openapi.startsWith('3.0');
  const names = new Map(); // pointer -> registry name
  const registry = [];
  const pending = [];
  let nodes = 0;
  let unresolved = 0;

  function refName(pointer) {
    let name = names.get(pointer);
    if (name === undefined) {
      name = `ref${names.size}`;
      names.set(pointer, name);
      pending.push({ pointer, name });
    }
    return name;
  }

  function convert(node, depth) {
    if (typeof node === 'boolean') return node ? {} : { not: {} }; // 3.1 boolean schemas, as objects
    if (!isObject(node)) return {};
    if (++nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH) throw new Error('The schema is too large or too deeply nested to be checked');
    let refTarget;
    if (typeof node.$ref === 'string') {
      // Only the schemas of the document can be referenced; anything else accepts any value.
      if (!(node.$ref.startsWith('#/') && isRefTarget(followRef(spec, node.$ref)))) { unresolved++; return {}; }
      refTarget = { $ref: refName(node.$ref) };
      // OpenAPI 3.0 ignores what sits next to a $ref; 3.1 applies it.
      if (!siblings31) return refTarget;
    }
    const out = {};
    for (const key of Object.keys(node)) if (PLAIN.has(key)) out[key] = node[key];
    if (typeof node.format === 'string' && FORMATS.has(node.format)) out.format = node.format;
    if (Array.isArray(node.required)) out.required = node.required.filter(r => typeof r === 'string');
    for (const key of SCHEMA_KEYS) {
      if (node[key] === undefined) continue;
      out[key] = Array.isArray(node[key]) ? node[key].map(n => convert(n, depth + 1)) : convert(node[key], depth + 1);
    }
    for (const key of SCHEMA_LISTS) if (Array.isArray(node[key])) out[key] = node[key].map(n => convert(n, depth + 1));
    for (const key of SCHEMA_MAPS) {
      if (!isObject(node[key])) continue;
      out[key] = {};
      for (const k of Object.keys(node[key])) out[key][k] = convert(node[key][k], depth + 1);
    }
    // OpenAPI 3.0: exclusiveMinimum / exclusiveMaximum are booleans next to minimum / maximum
    for (const [excl, bound] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
      if (typeof node[excl] === 'number') out[excl] = node[excl];
      else if (node[excl] === true && typeof node[bound] === 'number') { out[excl] = node[bound]; delete out[bound]; }
    }
    if (out.type === 'file') delete out.type; // Swagger 2
    // nullable (OpenAPI 3.0, Swagger 2 x-nullable): null is allowed besides the type
    if (node.nullable === true || node['x-nullable'] === true) {
      if (typeof out.type === 'string') out.type = [out.type, 'null'];
      else if (Array.isArray(out.type)) { if (!out.type.includes('null')) out.type = [...out.type, 'null']; }
      else return { anyOf: [out, { type: 'null' }] };
      if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
    }
    if (refTarget) {
      if (Object.keys(out).length === 0) return refTarget;
      out.allOf = [...(Array.isArray(out.allOf) ? out.allOf : []), refTarget];
    }
    return out;
  }

  /** Converts a schema and everything it references; returns it with `$ref`s pointing into the registry. */
  function schemaFor(node) {
    const schema = convert(node, 0);
    while (pending.length) {
      const { pointer, name } = pending.shift();
      registry.push({ name, schema: convert(followRef(spec, pointer), 0) }); // a boolean target becomes {} or { not: {} }
    }
    return schema;
  }

  return { schemaFor, registry, get unresolved() { return unresolved; } };
}

// ─── Finding the schema of a response ────────────────────────────────────────

function headerValue(headers, name) {
  if (!isObject(headers)) return undefined;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name) {
      const v = headers[k];
      return Array.isArray(v) ? String(v[0]) : typeof v === 'string' ? v : undefined;
    }
  }
  return undefined;
}

/** `application/problem+json; charset=utf-8` -> `application/problem+json`. */
function mediaTypeOf(value) {
  if (typeof value !== 'string') return undefined;
  const cut = value.indexOf(';');
  return (cut < 0 ? value : value.slice(0, cut)).trim().toLowerCase();
}

function isJsonMedia(mt) {
  return mt === 'application/json' || mt.endsWith('+json') || mt === '*/*' || mt === 'application/*' || mt === 'text/json';
}

/** The documented response for a status: exact code, then `2XX`, then `default`. */
function responseFor(spec, responses, status) {
  if (!isObject(responses)) return undefined;
  const keys = Object.keys(responses);
  const find = (wanted) => keys.find(k => String(k).toUpperCase() === wanted);
  const key = find(String(status)) || find(`${String(status)[0]}XX`) || find('DEFAULT');
  return key === undefined ? undefined : resolve(spec, responses[key]);
}

/** The schema documented for this response and the content type received: `{ schema }` or `{ skip: reason }`. */
function documentedSchema(response, contentType) {
  if (isObject(response.content)) {
    const media = Object.keys(response.content);
    const received = mediaTypeOf(contentType);
    let chosen = received ? media.find(m => m.toLowerCase() === received) : undefined;
    if (!chosen) chosen = media.find(m => isJsonMedia(m.toLowerCase()) && response.content[m] && response.content[m].schema !== undefined);
    if (!chosen) return { skip: media.length ? 'no JSON schema documented' : 'no schema documented' };
    const def = response.content[chosen];
    if (!isObject(def) || def.schema === undefined) return { skip: 'no schema documented' };
    if (!isJsonMedia(chosen.toLowerCase())) return { skip: `${chosen} is not checked (only JSON)` };
    return { schema: def.schema };
  }
  if (response.schema !== undefined) return { schema: response.schema };
  return { skip: 'no schema documented' };
}

// ─── Check ───────────────────────────────────────────────────────────────────

/**
 * @param {object} spec    parsed OpenAPI / Swagger document
 * @param {object} report  JSON report of a run (`iterations[].results[]` with `method`, `url`, `status`, `body`, `headers`)
 * @param {{ timeoutMs?: number, deadlineMs?: number }} [options]
 *   `timeoutMs`: limit for one validation. `deadlineMs`: limit for the whole check; what is left when it is over is
 *   reported as not checked (the validation is synchronous, so a server needs this bound).
 */
function checkConformance(spec, report, options = {}) {
  const operations = listOperations(spec);
  const templates = operations.map(op => op.bases.map(b => `${b}${op.path}`.split('/').filter(Boolean)));
  const converter = makeConverter(spec);
  const schemaCache = new Map(); // schema node of the specification -> converted schema, or { error }

  const entries = [];
  const skippedBy = new Map();
  const skip = (reason, base) => { skippedBy.set(reason, (skippedBy.get(reason) || 0) + 1); entries.push({ ...base, skipped: reason }); };

  const jobs = [];
  for (const it of (report && report.iterations) || []) {
    for (const r of (it && it.results) || []) {
      if (!r || typeof r.status !== 'number') continue;
      const method = String(r.method || '').toUpperCase();
      const base = { ...(r.requestId ? { requestId: r.requestId } : {}), name: String(r.name || ''), method, url: typeof r.url === 'string' ? r.url : '', status: r.status };
      const segs = requestSegments(base.url);
      let best = null;
      if (segs) {
        operations.forEach((op, i) => {
          if (op.method !== method) return;
          for (const t of templates[i]) {
            const score = matchScore(segs, t);
            if (score >= 0 && (!best || score > best.score)) best = { index: i, score };
          }
        });
      }
      if (!best) { skip('no operation matches the request', base); continue; }
      const op = operations[best.index];
      const withOp = { ...base, path: op.path };
      const item = isObject(spec.paths) ? resolve(spec, spec.paths[op.path]) : undefined;
      const rawOp = isObject(item) ? item[op.method.toLowerCase()] : undefined;
      const response = responseFor(spec, rawOp && rawOp.responses, r.status);
      if (!response) { skip('status not documented', withOp); continue; }
      const found = documentedSchema(response, headerValue(r.headers, 'content-type'));
      if (found.skip) { skip(found.skip, withOp); continue; }
      const body = typeof r.body === 'string' ? r.body : '';
      if (body.trim() === '') { skip('empty body', withOp); continue; }
      jobs.push({ base: withOp, opIndex: best.index, schemaNode: found.schema, body });
    }
  }

  // Phase 1: convert every schema (the registry must be complete before the first validation).
  for (const job of jobs) {
    if (!schemaCache.has(job.schemaNode)) {
      try { schemaCache.set(job.schemaNode, { schema: converter.schemaFor(job.schemaNode) }); } catch (e) { schemaCache.set(job.schemaNode, { error: String(e && e.message || e).slice(0, 200) }); }
    }
  }

  // Phase 2: validate.
  const registry = converter.registry;
  const deadline = Number.isFinite(options.deadlineMs) ? Date.now() + options.deadlineMs : Infinity;
  for (const job of jobs) {
    if (Date.now() > deadline) { skip('the time limit for the whole check was reached', job.base); continue; }
    const converted = schemaCache.get(job.schemaNode);
    if (converted.error) { skip(converted.error, job.base); continue; }
    let data;
    try { data = JSON.parse(job.body); } catch {
      entries.push({ ...job.base, valid: false, errors: [{ path: '', message: 'the body is not valid JSON' }] });
      continue;
    }
    const res = validateWithTimeout(converted.schema, data, { schemas: registry, allErrors: true, timeoutMs: options.timeoutMs });
    if (res.timedOut || res.unsafePattern) { skip(res.timedOut ? 'the check timed out' : 'the schema has a pattern that is too risky to run', job.base); continue; }
    if (res.schemaError) { skip(`the schema is not usable (${String(res.schemaError).slice(0, 120)})`, job.base); continue; }
    entries.push(res.valid
      ? { ...job.base, valid: true, errors: [] }
      : { ...job.base, valid: false, errors: res.errors.slice(0, MAX_ERRORS_SHOWN).map(e => ({ path: e.path, message: e.message })), ...(res.errors.length > MAX_ERRORS_SHOWN || res.truncated ? { moreErrors: true } : {}) });
  }

  const checked = entries.filter(e => e.valid !== undefined);
  const violations = checked.filter(e => !e.valid);
  return {
    spec: {
      title: isObject(spec.info) ? spec.info.title : undefined,
      version: isObject(spec.info) ? spec.info.version : undefined,
      format: spec.openapi ? `OpenAPI ${spec.openapi}` : `Swagger ${spec.swagger}`,
    },
    entries,
    violations,
    summary: {
      results: entries.length,
      checked: checked.length,
      conforming: checked.length - violations.length,
      violating: violations.length,
      skipped: entries.length - checked.length,
      skippedReasons: Object.fromEntries([...skippedBy].sort((a, b) => b[1] - a[1])),
      unresolvedReferences: converter.unresolved,
    },
  };
}

module.exports = { checkConformance };
