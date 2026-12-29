'use strict';

// Declarative assertions: checks stored on a request (`item.apilix.assertions`) instead of a script, so they can be
// built from a form, suggested by AI, and read by people who do not write code. They run after the request and
// produce ordinary test results (`{ name, passed, error }`, plus `assertion: true`), so reports, retries, bail,
// flaky detection and exit codes treat them like script tests.
//
// Pure functions, no Node API, no regular expression applied to the response or to user text: the client shares them.
// The collection and the response are untrusted.

const { FORMATS } = require('./schema-rules');
const { xmlToObject, looksLikeXml } = require('./xml-object');

const MAX_ASSERTIONS = 100;
const MAX_TEXT = 2000;
const MAX_PATH = 300;
const MAX_SHOWN = 80;
const MAX_FORMAT_TEST_CHARS = 1000;

const TYPES = ['status', 'header', 'json', 'body', 'time'];
const OPS = {
  status: ['equals', 'not-equals', 'in', 'class'],
  header: ['exists', 'not-exists', 'equals', 'not-equals', 'contains', 'starts-with'],
  json: ['exists', 'not-exists', 'equals', 'not-equals', 'contains', 'not-contains', 'gt', 'gte', 'lt', 'lte', 'type', 'length-equals', 'length-gt', 'length-lt', 'format'],
  body: ['contains', 'not-contains', 'equals', 'is-json', 'is-empty', 'not-empty'],
  time: ['lt', 'lte'],
};
const VALUELESS = new Set(['exists', 'not-exists', 'is-json', 'is-empty', 'not-empty']);
const JSON_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'null'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function text(value, max) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return undefined;
  return String(value).slice(0, max);
}

// ─── Reading and cleaning ────────────────────────────────────────────────────

/** Clean one raw assertion (unknown input). Returns null when it cannot be used. */
function sanitizeAssertion(raw) {
  if (!isObject(raw)) return null;
  const type = TYPES.includes(raw.type) ? raw.type : null;
  if (!type) return null;
  const op = OPS[type].includes(raw.op) ? raw.op : null;
  if (!op) return null;
  const out = { type, op };
  if (typeof raw.id === 'string' && raw.id) out.id = raw.id.slice(0, 80);
  if (raw.enabled === false) out.enabled = false;
  if (type === 'header') {
    const name = text(raw.name, 200);
    if (!name || !name.trim()) return null;
    out.name = name.trim();
  }
  if (type === 'json') {
    const p = text(raw.path, MAX_PATH);
    if (p === undefined || parsePath(p) === null) return null;
    out.path = p.trim();
  }
  if (!VALUELESS.has(op)) {
    const v = raw.value;
    if (type === 'status' && op === 'in') {
      const list = Array.isArray(v) ? v : String(v === undefined ? '' : v).split(',');
      const codes = [...new Set(list.map(x => (typeof x === 'number' ? x : Number(String(x).trim()))).filter(n => Number.isInteger(n) && n >= 100 && n <= 599))];
      if (codes.length === 0) return null;
      out.value = codes.slice(0, 20);
    } else {
      const t = text(Array.isArray(v) ? undefined : v, MAX_TEXT);
      if (t === undefined) return null;
      out.value = t;
    }
  }
  return out;
}

/** Clean a list of raw assertions: unusable entries are dropped, the list is capped. */
function sanitizeAssertions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw) {
    const a = sanitizeAssertion(r);
    if (a) out.push(a);
    if (out.length >= MAX_ASSERTIONS) break;
  }
  return out;
}

/** The assertions of an item (`item.apilix.assertions`), cleaned. */
function readAssertions(item) {
  const ext = item && typeof item === 'object' ? item.apilix : null;
  return ext && typeof ext === 'object' ? sanitizeAssertions(ext.assertions) : [];
}

// ─── JSON path ───────────────────────────────────────────────────────────────

/**
 * Steps of a path like `data.items[0].id`, `$.a["b c"]` or `[0].x`; null when it is not a valid path.
 * Steps are property names (strings) or array indexes (numbers). Scanned by hand: no regular expression.
 */
function parsePath(input) {
  let s = String(input).trim();
  if (s === '' || s === '$') return s === '$' ? [] : null;
  if (s[0] === '$') s = s.slice(1);
  const steps = [];
  let i = 0;
  let first = true;
  while (i < s.length) {
    const c = s[i];
    if (c === '.') {
      i++;
    } else if (c !== '[' && !first) {
      return null;
    }
    if (s[i] === '[') {
      const close = s.indexOf(']', i);
      if (close < 0) return null;
      const inner = s.slice(i + 1, close).trim();
      i = close + 1;
      if (inner.length >= 2 && (inner[0] === '"' || inner[0] === "'") && inner[inner.length - 1] === inner[0]) {
        steps.push(inner.slice(1, -1));
      } else if (inner !== '' && [...inner].every(ch => ch >= '0' && ch <= '9') && inner.length <= 9) {
        steps.push(Number(inner));
      } else {
        return null;
      }
    } else {
      let j = i;
      while (j < s.length && s[j] !== '.' && s[j] !== '[') j++;
      const name = s.slice(i, j);
      if (name === '') return null;
      steps.push(name);
      i = j;
    }
    first = false;
    if (steps.length > 30) return null;
  }
  return steps;
}

/** @returns {{ found: boolean, value?: any }} */
function readPath(data, steps) {
  let cur = data;
  for (const step of steps) {
    if (typeof step === 'number') {
      if (!Array.isArray(cur) || step >= cur.length) return { found: false };
      cur = cur[step];
    } else {
      if (!isObject(cur) || FORBIDDEN_KEYS.has(step) || !own(cur, step)) return { found: false };
      cur = cur[step];
    }
  }
  return { found: true, value: cur };
}

// ─── Evaluation ──────────────────────────────────────────────────────────────

function shown(value) {
  let s;
  if (typeof value === 'string') s = JSON.stringify(value);
  else { try { s = JSON.stringify(value); } catch { s = String(value); } }
  if (s === undefined) s = String(value);
  return s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** Does a JSON value equal the expected text? Primitives compare as text; objects and arrays as JSON. */
function sameValue(actual, expected) {
  if (typeof actual === 'string') return actual === expected;
  if (actual === null) return expected === 'null';
  if (typeof actual === 'number' || typeof actual === 'boolean') return String(actual) === expected.trim();
  try { return canon(actual) === canon(JSON.parse(expected)); } catch { return false; }
}

function num(expected) {
  const n = Number(String(expected).trim());
  return String(expected).trim() !== '' && Number.isFinite(n) ? n : null;
}

/** A human name, also the test name: stable from one run to the next (it is what flaky detection tracks). */
function describeAssertion(a) {
  const v = a.value;
  const q = (x) => JSON.stringify(String(x));
  switch (a.type) {
    case 'status':
      if (a.op === 'equals') return `Status is ${v}`;
      if (a.op === 'not-equals') return `Status is not ${v}`;
      if (a.op === 'in') return `Status is one of ${[].concat(v).join(', ')}`;
      return `Status is ${v}`;
    case 'time':
      return `Response time ${a.op === 'lt' ? 'under' : 'at most'} ${v} ms`;
    case 'header': {
      const n = `Header ${a.name}`;
      const words = { exists: 'exists', 'not-exists': 'is absent', equals: `equals ${q(v)}`, 'not-equals': `is not ${q(v)}`, contains: `contains ${q(v)}`, 'starts-with': `starts with ${q(v)}` };
      return `${n} ${words[a.op]}`;
    }
    case 'body': {
      const words = { contains: `contains ${q(v)}`, 'not-contains': `does not contain ${q(v)}`, equals: `equals ${q(v)}`, 'is-json': 'is JSON', 'is-empty': 'is empty', 'not-empty': 'is not empty' };
      return `Body ${words[a.op]}`;
    }
    default: {
      const n = `JSON ${a.path}`;
      const words = {
        exists: 'exists', 'not-exists': 'is absent', equals: `equals ${q(v)}`, 'not-equals': `is not ${q(v)}`,
        contains: `contains ${q(v)}`, 'not-contains': `does not contain ${q(v)}`,
        gt: `> ${v}`, gte: `>= ${v}`, lt: `< ${v}`, lte: `<= ${v}`,
        type: `is a ${v}`, 'length-equals': `has length ${v}`, 'length-gt': `has length > ${v}`, 'length-lt': `has length < ${v}`,
        format: `is ${v}`,
      };
      return `${n} ${words[a.op]}`;
    }
  }
}

const pass = (name) => ({ name, passed: true, error: null, assertion: true });
const fail = (name, error) => ({ name, passed: false, error, assertion: true });

function evalStatus(a, res, name, resolve) {
  const s = res.status;
  if (!Number.isInteger(s)) return fail(name, 'The response has no status');
  let ok;
  if (a.op === 'equals') ok = String(s) === resolve(a.value).trim();
  else if (a.op === 'not-equals') ok = String(s) !== resolve(a.value).trim();
  else if (a.op === 'in') ok = [].concat(a.value).map(Number).includes(s);
  else {
    const klass = String(a.value).trim().toLowerCase();
    ok = klass.length === 3 && klass.slice(1) === 'xx' && String(Math.floor(s / 100)) === klass[0];
  }
  return ok ? pass(name) : fail(name, `Got status ${s}`);
}

function evalTime(a, res, name, resolve) {
  const limit = num(resolve(a.value));
  if (limit === null) return fail(name, `"${resolve(a.value)}" is not a number`);
  if (typeof res.responseTime !== 'number') return fail(name, 'The response time is not known');
  const ok = a.op === 'lt' ? res.responseTime < limit : res.responseTime <= limit;
  return ok ? pass(name) : fail(name, `Took ${Math.round(res.responseTime)} ms`);
}

function headerValue(headers, wanted) {
  if (!isObject(headers)) return undefined;
  const lower = wanted.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key];
      return Array.isArray(v) ? v.join(', ') : (v === undefined || v === null ? '' : String(v));
    }
  }
  return undefined;
}

function evalHeader(a, res, name, resolve) {
  const actual = headerValue(res.headers, a.name);
  if (a.op === 'exists') return actual !== undefined ? pass(name) : fail(name, 'The header is missing');
  if (a.op === 'not-exists') return actual === undefined ? pass(name) : fail(name, 'The header is present');
  const expected = resolve(a.value);
  if (actual === undefined) return fail(name, 'The header is missing');
  const ok = a.op === 'equals' ? actual === expected
    : a.op === 'not-equals' ? actual !== expected
      : a.op === 'contains' ? actual.includes(expected)
        : actual.startsWith(expected);
  return ok ? pass(name) : fail(name, `Got ${shown(actual)}`);
}

function evalBody(a, res, name, resolve) {
  const body = typeof res.body === 'string' ? res.body : '';
  if (a.op === 'is-empty') return body.trim() === '' ? pass(name) : fail(name, `The body has ${body.length} characters`);
  if (a.op === 'not-empty') return body.trim() !== '' ? pass(name) : fail(name, 'The body is empty');
  if (a.op === 'is-json') {
    try { JSON.parse(body); return pass(name); } catch { return fail(name, 'The body is not valid JSON'); }
  }
  const expected = resolve(a.value);
  const ok = a.op === 'contains' ? body.includes(expected)
    : a.op === 'not-contains' ? !body.includes(expected)
      : body === expected;
  return ok ? pass(name) : fail(name, a.op === 'equals' ? `The body has ${body.length} characters` : (a.op === 'contains' ? 'The text was not found' : 'The text was found'));
}

function evalJson(a, res, name, resolve, cache) {
  if (cache.data === undefined) {
    const body = typeof res.body === 'string' ? res.body : '';
    try { cache.data = { value: JSON.parse(body) }; } catch {
      // An XML response is read as the object it converts to (same conversion, same limits as the schema check).
      const xml = looksLikeXml(body) ? xmlToObject(body) : null;
      cache.data = xml && xml.ok ? { value: xml.data } : { error: true, xml: !!xml };
    }
  }
  if (cache.data.error) return fail(name, cache.data.xml ? 'The body is not valid XML' : 'The body is not valid JSON');
  const steps = parsePath(a.path);
  if (steps === null) return fail(name, `"${a.path}" is not a valid path`);
  const hit = readPath(cache.data.value, steps);
  if (a.op === 'exists') return hit.found ? pass(name) : fail(name, 'The path was not found');
  if (a.op === 'not-exists') return hit.found ? fail(name, 'The path exists') : pass(name);
  if (!hit.found) return fail(name, 'The path was not found');
  const v = hit.value;
  const expected = resolve(a.value);

  switch (a.op) {
    case 'equals': return sameValue(v, expected) ? pass(name) : fail(name, `Got ${shown(v)}`);
    case 'not-equals': return sameValue(v, expected) ? fail(name, `It equals ${shown(v)}`) : pass(name);
    case 'contains':
    case 'not-contains': {
      let has;
      if (typeof v === 'string') has = v.includes(expected);
      else if (Array.isArray(v)) has = v.some(x => sameValue(x, expected));
      else return fail(name, `A ${typeOf(v)} cannot be searched`);
      return has === (a.op === 'contains') ? pass(name) : fail(name, a.op === 'contains' ? 'It was not found' : 'It was found');
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const limit = num(expected);
      if (limit === null) return fail(name, `"${expected}" is not a number`);
      if (typeof v !== 'number') return fail(name, `Got a ${typeOf(v)}, not a number`);
      const ok = a.op === 'gt' ? v > limit : a.op === 'gte' ? v >= limit : a.op === 'lt' ? v < limit : v <= limit;
      return ok ? pass(name) : fail(name, `Got ${v}`);
    }
    case 'type': {
      const want = String(expected).trim().toLowerCase();
      if (!JSON_TYPES.includes(want)) return fail(name, `"${expected}" is not a JSON type`);
      return typeOf(v) === want ? pass(name) : fail(name, `Got a ${typeOf(v)}`);
    }
    case 'length-equals': case 'length-gt': case 'length-lt': {
      const limit = num(expected);
      if (limit === null) return fail(name, `"${expected}" is not a number`);
      const len = typeof v === 'string' || Array.isArray(v) ? v.length : (isObject(v) ? Object.keys(v).length : null);
      if (len === null) return fail(name, `A ${typeOf(v)} has no length`);
      const ok = a.op === 'length-equals' ? len === limit : a.op === 'length-gt' ? len > limit : len < limit;
      return ok ? pass(name) : fail(name, `The length is ${len}`);
    }
    default: { // format
      const f = FORMATS.find(x => x.name === String(expected).trim().toLowerCase());
      if (!f) return fail(name, `"${expected}" is not a known format (${FORMATS.map(x => x.name).join(', ')})`);
      if (typeof v !== 'string') return fail(name, `Got a ${typeOf(v)}, not a string`);
      return v.length <= MAX_FORMAT_TEST_CHARS && f.re.test(v) ? pass(name) : fail(name, `It is not ${f.label}`);
    }
  }
}

/**
 * Evaluate assertions against a response.
 * @param {object[]} assertions  raw or clean (they are cleaned again: collections are untrusted)
 * @param {{ status?: number, headers?: object, body?: string, responseTime?: number }} response
 * @param {{ resolve?: (text: string) => string }} [options]  resolves `{{variables}}` in expected values
 * @returns {Array<{ name: string, passed: boolean, error: string|null, assertion: true }>}
 */
function evaluateAssertions(assertions, response, options = {}) {
  const resolve = typeof options.resolve === 'function' ? (t) => String(options.resolve(String(t))) : (t) => String(t);
  const res = response && typeof response === 'object' ? response : {};
  const cache = {};
  const out = [];
  for (const a of sanitizeAssertions(assertions)) {
    if (a.enabled === false) continue;
    const name = describeAssertion(a);
    try {
      if (a.type === 'status') out.push(evalStatus(a, res, name, resolve));
      else if (a.type === 'time') out.push(evalTime(a, res, name, resolve));
      else if (a.type === 'header') out.push(evalHeader(a, res, name, resolve));
      else if (a.type === 'body') out.push(evalBody(a, res, name, resolve));
      else out.push(evalJson(a, res, name, resolve, cache));
    } catch (e) {
      out.push(fail(name, `The assertion could not be checked: ${String(e && e.message).slice(0, 120)}`));
    }
  }
  return out;
}

module.exports = {
  MAX_ASSERTIONS,
  TYPES,
  OPS,
  sanitizeAssertion,
  sanitizeAssertions,
  readAssertions,
  describeAssertion,
  evaluateAssertions,
  parsePath,
  readPath,
};
