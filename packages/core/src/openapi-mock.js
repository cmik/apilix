'use strict';

// Mock routes from an OpenAPI 3.x / Swagger 2 specification.
// Pure functions, no parser and no I/O: the caller gives the specification already parsed (JSON or YAML).
// The specification is untrusted: only local `$ref` are followed, every walk is bounded in depth and in size,
// property names never become keys of a normal object (no `__proto__` trap), and no regular expression runs on it.

const { resolve: resolveRef } = require('./openapi-refs');

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch'];
const MAX_ROUTES = 2000;
const MAX_DEPTH = 8;
const MAX_NODES = 2000;        // values generated for one body
const MAX_PROPERTIES = 40;     // per object
const MAX_BODY_CHARS = 64 * 1024;
const MAX_TOTAL_CHARS = 4 * 1024 * 1024; // all bodies of one import together

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ─── Values from a schema ────────────────────────────────────────────────────

const FORMATS = {
  'date-time': '2024-01-01T00:00:00Z',
  date: '2024-01-01',
  time: '00:00:00Z',
  email: 'user@example.com',
  uuid: '00000000-0000-4000-8000-000000000000',
  uri: 'https://example.com',
  url: 'https://example.com',
  hostname: 'example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1',
  byte: 'c3RyaW5n',
  password: 'password',
};

/**
 * A number inside the bounds. `exclusiveMinimum` is a number in OpenAPI 3.1 and a boolean next to `minimum` in
 * OpenAPI 3.0 / Swagger 2; both forms are read. An integer is rounded toward the inside of the range.
 */
function clampNumber(schema, base) {
  const whole = schema.type === 'integer';
  const step = whole ? 1 : 0.1;
  let lo = -Infinity;
  let hi = Infinity;
  if (typeof schema.minimum === 'number') lo = schema.exclusiveMinimum === true ? schema.minimum + step : schema.minimum;
  if (typeof schema.exclusiveMinimum === 'number') lo = Math.max(lo, schema.exclusiveMinimum + step);
  if (typeof schema.maximum === 'number') hi = schema.exclusiveMaximum === true ? schema.maximum - step : schema.maximum;
  if (typeof schema.exclusiveMaximum === 'number') hi = Math.min(hi, schema.exclusiveMaximum - step);
  let n = Math.min(Math.max(base, lo), hi);
  if (whole) {
    n = n < lo ? Math.ceil(lo) : n;
    n = Math.floor(n) < lo ? Math.ceil(n) : Math.floor(n);
  }
  return n;
}

function stringFor(schema) {
  const known = typeof schema.format === 'string' && Object.prototype.hasOwnProperty.call(FORMATS, schema.format);
  // A sample of a format is kept whole: padding or cutting it would no longer be a date, an e-mail...
  if (known) return FORMATS[schema.format];
  let s = 'string';
  const min = Number.isInteger(schema.minLength) ? Math.min(schema.minLength, 1000) : 0;
  const max = Number.isInteger(schema.maxLength) ? Math.max(0, Math.min(schema.maxLength, 1000)) : Infinity;
  while (s.length < min) s += 'x';
  if (s.length > max) s = s.slice(0, max);
  return s;
}

/** The schema with its `allOf` parts folded in (properties and required merged; the first value wins elsewhere). */
function merged(spec, schema, seen) {
  const out = { ...schema };
  if (!Array.isArray(schema.allOf)) return out;
  const properties = Object.create(null);
  Object.assign(properties, isObject(schema.properties) ? schema.properties : {});
  let required = Array.isArray(schema.required) ? [...schema.required] : [];
  for (const part of schema.allOf.slice(0, 20)) {
    const p = resolveRef(spec, part);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const m = merged(spec, p, seen);
    seen.delete(p);
    for (const k of Object.keys(isObject(m.properties) ? m.properties : {})) properties[k] = m.properties[k];
    if (Array.isArray(m.required)) required = required.concat(m.required);
    for (const k of ['type', 'items', 'enum', 'format', 'example', 'default']) if (out[k] === undefined && m[k] !== undefined) out[k] = m[k];
  }
  out.properties = properties;
  out.required = required;
  return out;
}

/**
 * An example value for a schema. Deterministic. `ctx.nodes` bounds the whole body, `seen` the references being
 * walked (a loop gives null), `depth` the nesting.
 */
function valueFor(spec, rawSchema, ctx, depth, seen) {
  if (ctx.nodes++ > MAX_NODES || depth > MAX_DEPTH) return null;
  const schema = resolveRef(spec, rawSchema);
  if (!schema) return null;
  if (seen.has(schema)) return null;
  seen.add(schema);
  try {
    if (schema.example !== undefined) return schema.example;
    if (schema.default !== undefined) return schema.default;
    if (schema.const !== undefined) return schema.const;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
    const s = merged(spec, schema, seen);
    for (const key of ['oneOf', 'anyOf']) {
      if (Array.isArray(s[key]) && s[key].length > 0) return valueFor(spec, s[key][0], ctx, depth + 1, seen);
    }
    const type = Array.isArray(s.type) ? s.type.find(t => t !== 'null') : s.type;
    if (type === 'object' || (!type && isObject(s.properties))) {
      const out = Object.create(null);
      let count = 0;
      for (const [name, sub] of Object.entries(isObject(s.properties) ? s.properties : {})) {
        if (++count > MAX_PROPERTIES) break;
        out[name] = valueFor(spec, sub, ctx, depth + 1, seen);
      }
      return out;
    }
    if (type === 'array') {
      const n = Math.max(1, Math.min(Number.isInteger(s.minItems) ? s.minItems : 1, 3));
      const items = [];
      for (let i = 0; i < n; i++) items.push(valueFor(spec, s.items, ctx, depth + 1, seen));
      return items;
    }
    if (type === 'string') return stringFor(s);
    if (type === 'integer') return clampNumber(s, 0);
    if (type === 'number') return clampNumber(s, 0);
    if (type === 'boolean') return true;
    if (type === 'null') return null;
    return null;
  } finally {
    seen.delete(schema);
  }
}

// ─── Responses ───────────────────────────────────────────────────────────────

function isJsonMime(mime) {
  const m = String(mime).toLowerCase().split(';')[0].trim();
  return m === 'application/json' || m.endsWith('+json') || m === 'text/json';
}

function firstExample(spec, media) {
  if (media.example !== undefined) return { value: media.example };
  if (isObject(media.examples)) {
    for (const key of Object.keys(media.examples)) {
      const ex = resolveRef(spec, media.examples[key]);
      if (ex && ex.value !== undefined) return { value: ex.value };
      break;
    }
  }
  return null;
}

// A value taken from the file (an example) can be a small YAML document whose aliases expand to a huge tree once
// written out. It is measured before it is serialised, counting every visit, and given up past the limits.
const MAX_EXAMPLE_NODES = 5000;
const MAX_EXAMPLE_DEPTH = 30;
function fitsLimits(value) {
  let nodes = 0;
  const walk = (v, depth) => {
    if (++nodes > MAX_EXAMPLE_NODES || depth > MAX_EXAMPLE_DEPTH) return false;
    if (Array.isArray(v)) return v.every(x => walk(x, depth + 1));
    if (isObject(v)) return Object.keys(v).every(k => walk(v[k], depth + 1));
    return true;
  };
  return walk(value, 0);
}

/** The body of one response: { mime, body } (body '' when there is nothing to show). */
function responseBody(spec, response, swagger2, produces) {
  let mime = '';
  let media = null;
  if (swagger2) {
    const examples = isObject(response.examples) ? response.examples : {};
    mime = Object.keys(examples).find(isJsonMime) || (Array.isArray(produces) ? produces.find(isJsonMime) : '') || 'application/json';
    if (examples[mime] !== undefined) media = { example: examples[mime] };
    else if (response.schema) media = { schema: response.schema };
  } else {
    const content = isObject(response.content) ? response.content : {};
    const keys = Object.keys(content);
    mime = keys.find(isJsonMime) || keys[0] || '';
    media = mime ? (resolveRef(spec, content[mime]) || null) : null;
  }
  if (!media) return { mime, body: '' };
  const example = firstExample(spec, media);
  let value;
  if (example) value = example.value;
  else if (media.schema && isJsonMime(mime || 'application/json')) value = valueFor(spec, media.schema, { nodes: 0 }, 0, new Set());
  else return { mime, body: '' };
  if (!isJsonMime(mime || 'application/json')) {
    // Only text can be given as is under another media type; an object would be JSON under a wrong label.
    return { mime, body: typeof value === 'string' ? value.slice(0, MAX_BODY_CHARS) : '' };
  }
  if (!fitsLimits(value)) return { mime, body: '', tooBig: true };
  let text;
  try { text = JSON.stringify(value, null, 2); } catch { text = ''; }
  return { mime: mime || 'application/json', body: typeof text === 'string' ? text : '' };
}

// ─── Paths ───────────────────────────────────────────────────────────────────

/** `/pets/{id}` -> `/pets/:id`. Scans for braces, no regular expression. */
function toMockPath(path) {
  let out = '';
  let i = 0;
  while (i < path.length) {
    const open = path.indexOf('{', i);
    if (open < 0) { out += path.slice(i); break; }
    const close = path.indexOf('}', open + 1);
    if (close < 0) { out += path.slice(i); break; }
    out += `${path.slice(i, open)}:${path.slice(open + 1, close).trim()}`;
    i = close + 1;
  }
  return out;
}

/** The path part of the first server (`servers[0].url`, or Swagger 2 `basePath`), '' when none. */
function basePath(spec) {
  let raw = '';
  if (typeof spec.basePath === 'string') raw = spec.basePath;
  else if (Array.isArray(spec.servers) && isObject(spec.servers[0]) && typeof spec.servers[0].url === 'string') {
    const url = spec.servers[0].url;
    const scheme = url.indexOf('://');
    if (scheme >= 0) {
      const slash = url.indexOf('/', scheme + 3);
      raw = slash < 0 ? '' : url.slice(slash);
    } else if (url.startsWith('/')) raw = url;
  }
  raw = raw.split('?')[0];
  while (raw.endsWith('/')) raw = raw.slice(0, -1);
  return raw.startsWith('/') ? toMockPath(raw) : '';
}

/** A segment may be a plain text or a whole `{name}`: the mock matches a parameter only when it is the whole segment. */
function unsupportedSegment(rawPath) {
  for (const seg of rawPath.split('/')) {
    if (!seg.includes('{') && !seg.includes('}')) continue;
    const whole = seg.startsWith('{') && seg.endsWith('}') && seg.indexOf('{', 1) < 0 && seg.indexOf('}') === seg.length - 1;
    if (!whole) return seg;
  }
  return null;
}

function codeNumber(code) {
  const n = Number(code);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * Mock routes for every operation of a specification.
 *
 * Per operation, the lowest 2xx response is the live route. Other responses become routes that are switched off
 * (`includeErrors`, on by default), so a test can switch one on to see the error path.
 *
 * @param {object} spec  parsed OpenAPI 3.x or Swagger 2 document
 * @param {{ includeErrors?: boolean, useServerPath?: boolean, maxRoutes?: number }} [opts]
 * @returns {{ routes: Array<{ enabled: boolean, method: string, path: string, statusCode: number,
 *   responseHeaders: Array<{key:string,value:string}>, responseBody: string, delay: number, description: string }>,
 *   warnings: string[], truncated: boolean }}
 */
function buildMockRoutes(spec, opts = {}) {
  const warnings = [];
  const routes = [];
  if (!isObject(spec) || !isObject(spec.paths)) return { routes, warnings: ['No "paths" found: not an OpenAPI or Swagger document'], truncated: false };
  const swagger2 = typeof spec.swagger === 'string';
  const includeErrors = opts.includeErrors !== false;
  const limit = Math.max(1, Math.min(Number.isInteger(opts.maxRoutes) ? opts.maxRoutes : MAX_ROUTES, MAX_ROUTES));
  const prefix = opts.useServerPath === false ? '' : basePath(spec);
  let truncated = false;
  let budget = MAX_TOTAL_CHARS;
  let tooBigCount = 0;

  outer:
  for (const [rawPath, pathItemRaw] of Object.entries(spec.paths)) {
    const pathItem = resolveRef(spec, pathItemRaw);
    if (!pathItem || !rawPath.startsWith('/')) continue;
    const bad = unsupportedSegment(rawPath);
    if (bad) {
      warnings.push(`${rawPath} was skipped: the mock cannot match "${bad.slice(0, 60)}" (a parameter must be a whole path segment)`);
      continue;
    }
    const path = `${prefix}${toMockPath(rawPath)}` || '/';
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!isObject(op)) continue;
      const responses = isObject(op.responses) ? op.responses : {};
      const codes = Object.keys(responses)
        .map(key => ({ key, code: key === 'default' ? null : codeNumber(key) }))
        .filter(c => c.key === 'default' || c.code !== null)
        .sort((a, b) => (a.code ?? 999) - (b.code ?? 999));
      const live = codes.find(c => c.code !== null && c.code >= 200 && c.code < 300)
        || codes.find(c => c.key === 'default')
        || null;
      const produces = op.produces || spec.produces;
      const title = typeof op.summary === 'string' && op.summary ? op.summary : (typeof op.operationId === 'string' ? op.operationId : '');
      // No 2xx and no default (nothing documented, or only errors): the operation still gets a live route.
      const list = [live || { key: '200', code: 200, empty: true }];
      if (includeErrors) for (const c of codes) if (c !== live && c.code !== null && c.code >= 300) list.push(c);
      for (const c of list) {
        if (routes.length >= limit) { truncated = true; break outer; }
        const response = c.empty ? {} : (resolveRef(spec, responses[c.key]) || {});
        let { mime, body, tooBig } = responseBody(spec, response, swagger2, produces);
        if (tooBig) tooBigCount++;
        if (body.length > MAX_BODY_CHARS || body.length > budget) { if (body) tooBigCount++; body = ''; }
        budget -= body.length;
        routes.push({
          enabled: c === live || c.empty === true,
          method: method.toUpperCase(),
          path,
          statusCode: c.code ?? 200,
          responseHeaders: mime && body ? [{ key: 'Content-Type', value: mime }] : [],
          responseBody: body,
          delay: 0,
          description: `${title || `${method.toUpperCase()} ${rawPath}`}${c === live || c.empty ? '' : ` (${c.key})`}`,
        });
      }
    }
  }
  if (truncated) warnings.push(`Only the first ${limit} routes were created`);
  if (tooBigCount > 0) warnings.push(`${tooBigCount} response ${tooBigCount === 1 ? 'body was' : 'bodies were'} left empty because ${tooBigCount === 1 ? 'it is' : 'they are'} too large`);
  // The mock tries a templated route before a literal one that comes after it, so literal paths go first and the
  // templates with the fewest parameters next (`/pets/search` before `/pets/:id`). The sort is stable.
  const params = (r) => (r.path.match(/:/g) || []).length;
  routes.sort((a, b) => params(a) - params(b));
  return { routes, warnings, truncated };
}

module.exports = { buildMockRoutes, toMockPath, valueFor, MAX_ROUTES };
