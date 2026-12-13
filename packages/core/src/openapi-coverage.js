'use strict';

// Which operations of an OpenAPI / Swagger specification a collection exercises.
// Pure functions, no Node API and no parser: the caller gives the specification already parsed (JSON or YAML),
// so the CLI and the client share it.

const { resolve: resolveRef } = require('./openapi-refs');

const HOST_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const MAX_OPERATIONS = 5000;

// ─── Specification ───────────────────────────────────────────────────────────

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// The specification and the collection are untrusted text: everything below scans with indexOf and plain loops
// (linear time) rather than with regular expressions that could backtrack.

/** `{name}` groups of a string: [start, end] of each, end being the index of the closing brace. */
function braceGroups(text, open = '{', close = '}') {
  const groups = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf(open, i);
    if (start < 0) break;
    const end = text.indexOf(close, start + open.length);
    if (end < 0) break;
    groups.push([start, end + close.length - 1]);
    i = end + close.length;
  }
  return groups;
}

/** Replace each `{name}` by `fn(name, whole)`. */
function replaceBraces(text, fn) {
  let out = '';
  let last = 0;
  for (const [start, end] of braceGroups(text)) {
    out += text.slice(last, start) + fn(text.slice(start + 1, end), text.slice(start, end + 1));
    last = end + 1;
  }
  return out + text.slice(last);
}

const hasBraceGroup = (text) => braceGroups(text).length > 0;
const hasVariable = (text) => braceGroups(text, '{{', '}}').length > 0;

/** Remove `scheme://host[:port]` from the start of a URL. */
function stripOrigin(url) {
  const m = HOST_PREFIX.exec(url);
  if (!m) return url;
  const slash = url.indexOf('/', m[0].length);
  return slash < 0 ? '' : url.slice(slash);
}

/** Path part of a server URL, `{variables}` replaced by their default ("/v1", "" for the root). */
function serverBasePath(server) {
  if (!isObject(server) || typeof server.url !== 'string') return '';
  const vars = isObject(server.variables) ? server.variables : {};
  const url = replaceBraces(server.url, (name, whole) => (isObject(vars[name]) && vars[name].default !== undefined ? String(vars[name].default) : whole));
  return normalizeBase(stripOrigin(url));
}

function cutAt(text, chars) {
  let end = text.length;
  for (const c of chars) {
    const i = text.indexOf(c);
    if (i >= 0 && i < end) end = i;
  }
  return text.slice(0, end);
}

function normalizeBase(p) {
  let s = cutAt(String(p || ''), ['?', '#']);
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s ? (s.startsWith('/') ? s : `/${s}`) : '';
}

/** The paths the API is served under: `servers` (OpenAPI 3) or `basePath` (Swagger 2). Always includes "". */
function basePathsOf(spec) {
  const bases = new Set(['']);
  if (Array.isArray(spec.servers)) for (const s of spec.servers) bases.add(serverBasePath(s));
  if (typeof spec.basePath === 'string') bases.add(normalizeBase(spec.basePath));
  return [...bases];
}

/** The base paths of an operation: its own `servers`, else its path item's, else the specification's. */
function effectiveBases(spec, item, op) {
  for (const owner of [op, item]) {
    if (Array.isArray(owner.servers) && owner.servers.length > 0) {
      return [...new Set(owner.servers.map(serverBasePath))];
    }
  }
  return basePathsOf(spec);
}

function statusKeys(responses) {
  return isObject(responses) ? Object.keys(responses).filter(k => !k.startsWith('x-')).map(k => String(k).toUpperCase()) : [];
}

/** Every operation of the specification, in specification order. */
function listOperations(spec) {
  if (!isObject(spec) || (!spec.openapi && !spec.swagger)) throw new Error('Not a recognised OpenAPI 3.x or Swagger 2.0 specification.');
  const ops = [];
  for (const [path, rawItem] of Object.entries(isObject(spec.paths) ? spec.paths : {})) {
    if (path.startsWith('x-')) continue;
    const item = resolveRef(spec, rawItem); // a Path Item may be a $ref to another one of the document
    if (!item) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isObject(op)) continue;
      const entry = {
        method: method.toUpperCase(),
        path,
        operationId: typeof op.operationId === 'string' ? op.operationId : undefined,
        summary: typeof op.summary === 'string' ? op.summary : undefined,
        tags: Array.isArray(op.tags) ? op.tags.filter(t => typeof t === 'string') : [],
        deprecated: op.deprecated === true,
        documentedStatuses: statusKeys(op.responses),
      };
      // Internal (not enumerable, so not in the result): where the operation is served.
      Object.defineProperty(entry, 'bases', { value: effectiveBases(spec, item, op) });
      ops.push(entry);
      if (ops.length > MAX_OPERATIONS) throw new Error(`The specification has more than ${MAX_OPERATIONS} operations`);
    }
  }
  return ops;
}

// ─── Matching a request URL to a path template ───────────────────────────────


/** Index of the first `?` that is not inside a `{{variable}}`, or -1. */
function queryStart(url) {
  let i = 0;
  while (i < url.length) {
    if (url.startsWith('{{', i)) {
      const end = url.indexOf('}}', i + 2);
      if (end < 0) return url.indexOf('?', i);
      i = end + 2;
    } else if (url[i] === '?') {
      return i;
    } else {
      i++;
    }
  }
  return -1;
}

/** Segments of the path of a request URL; `null` when there is no URL. A leading `{{host}}` or scheme+host is dropped. */
function requestSegments(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let url = cutAt(rawUrl.trim(), ['#']);
  const q = queryStart(url);
  if (q >= 0) url = url.slice(0, q);
  if (HOST_PREFIX.test(url)) {
    url = stripOrigin(url);
  } else if (url.startsWith('{{')) {
    const end = url.indexOf('}}');
    if (end >= 0 && (end + 2 === url.length || url[end + 2] === '/')) url = url.slice(end + 2);
  }
  return url.split('/').filter(Boolean);
}

/**
 * Does a request segment fit a template segment such as `{name}.json`? Each `{...}` stands for one or more
 * characters. No regular expression: the fixed parts are looked for in order, earliest first (which leaves the
 * most room for what follows), so the cost stays proportional to the lengths.
 */
function segmentFits(template, text) {
  const groups = braceGroups(template);
  if (groups.length === 0) return template === text;
  const lits = [];
  let last = 0;
  for (const [start, end] of groups) { lits.push(template.slice(last, start)); last = end + 1; }
  lits.push(template.slice(last));

  if (!text.startsWith(lits[0])) return false;
  let pos = lits[0].length;
  for (let k = 1; k < groups.length; k++) {
    if (lits[k] === '') { pos += 1; continue; } // two parameters in a row: one character each at least
    const at = text.indexOf(lits[k], pos + 1);
    if (at < 0) return false;
    pos = at + lits[k].length;
  }
  const tail = lits[groups.length];
  return text.length - pos >= 1 + tail.length && text.endsWith(tail);
}

/** A request segment that stands for any value: a `{{variable}}` or a Postman `:param`. */
function isWildcard(segment) {
  return hasVariable(segment) || /^:[A-Za-z_]/.test(segment);
}

/**
 * How well a request path fits a path template: -1 when it does not, else the number of segments that matched a
 * fixed part of the template (more fixed segments = more specific, so `/users/me` beats `/users/{id}`).
 */
function matchScore(reqSegs, templateSegs) {
  if (reqSegs.length !== templateSegs.length) return -1;
  let score = 0;
  for (let i = 0; i < reqSegs.length; i++) {
    const t = templateSegs[i];
    const isParam = hasBraceGroup(t);
    if (isWildcard(reqSegs[i])) continue;
    if (!isParam) {
      if (reqSegs[i] !== t) return -1;
      score++;
    } else if (!segmentFits(t, reqSegs[i])) {
      return -1;
    }
  }
  return score;
}

// ─── Collection ──────────────────────────────────────────────────────────────

/** HTTP requests of a collection tree, with the text of their test scripts and the codes of their saved examples. */
function collectRequests(items, out = []) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!isObject(item)) continue;
    if (Array.isArray(item.item)) { collectRequests(item.item, out); continue; }
    const req = item.request;
    if (!isObject(req) || typeof req.method !== 'string') continue;
    const url = typeof req.url === 'string' ? req.url : isObject(req.url) ? req.url.raw : undefined;
    if (typeof url !== 'string') continue;
    const tests = [];
    for (const ev of Array.isArray(item.event) ? item.event : []) {
      if (isObject(ev) && ev.listen === 'test' && isObject(ev.script)) {
        tests.push(Array.isArray(ev.script.exec) ? ev.script.exec.join('\n') : String(ev.script.exec || ''));
      }
    }
    const exampleCodes = (Array.isArray(item.response) ? item.response : [])
      .map(r => (isObject(r) ? Number(r.code) : NaN)).filter(n => Number.isInteger(n) && n >= 100 && n <= 599);
    out.push({ id: item.id, name: item.name || '', method: req.method.toUpperCase(), url, tests: tests.join('\n'), exampleCodes });
  }
  return out;
}

/** Status codes mentioned in a test script. A heuristic: a script that checks `404` is taken to test it. */
function codesInScript(text) {
  const codes = new Set();
  for (const m of String(text).matchAll(/(?<![\w.])([1-5]\d\d)(?![\w])/g)) codes.add(Number(m[1]));
  return codes;
}

function statusMatchesKey(status, key) {
  if (key === 'DEFAULT') return false;
  if (/^[1-5]XX$/.test(key)) return Math.floor(status / 100) === Number(key[0]);
  return String(status) === key;
}

// ─── Analysis ────────────────────────────────────────────────────────────────

/** Results of a run report, per request id (or name + method + url when there is no id). */
function observedStatuses(report) {
  const byKey = new Map();
  for (const it of (report && report.iterations) || []) {
    for (const r of it.results || []) {
      if (!r || typeof r.status !== 'number') continue;
      const key = r.requestId ? `i:${r.requestId}` : `n:${r.name}\u0000${String(r.method).toUpperCase()}\u0000${r.url}`;
      const list = byKey.get(key) || [];
      list.push({ status: r.status, method: String(r.method || '').toUpperCase(), url: typeof r.url === 'string' ? r.url : '' });
      byKey.set(key, list);
    }
  }
  return byKey;
}

/**
 * Whether a run result really hit the operation. A request keeps its id when its method or URL is edited,
 * so a result found by id is only evidence if its method and URL still fit the operation.
 */
function resultHitsOperation(result, op, templates) {
  if (result.method !== op.method) return false;
  const segs = requestSegments(result.url);
  return !!segs && templates.some(t => matchScore(segs, t) >= 0);
}

/**
 * @param {object} spec        parsed OpenAPI / Swagger document
 * @param {object} collection  Postman / Apilix collection ({ item: [...] })
 * @param {{ report?: object, ignoreDeprecated?: boolean }} [options]
 *   `report`: the JSON report of a run of the collection, to know which statuses were really returned.
 */
function analyzeCoverage(spec, collection, options = {}) {
  const operations = listOperations(spec);
  const requests = collectRequests(collection && collection.item);
  const observed = options.report ? observedStatuses(options.report) : null;

  const templates = operations.map(op => op.bases.map(b => `${b}${op.path}`.split('/').filter(Boolean)));
  const matchedBy = operations.map(() => []);
  const unmatchedRequests = [];

  for (const req of requests) {
    const segs = requestSegments(req.url);
    let best = null;
    if (segs) {
      operations.forEach((op, i) => {
        if (op.method !== req.method) return;
        for (const t of templates[i]) {
          const score = matchScore(segs, t);
          if (score >= 0 && (!best || score > best.score)) best = { index: i, score };
        }
      });
    }
    if (best) matchedBy[best.index].push(req);
    else unmatchedRequests.push({ ...(req.id ? { id: req.id } : {}), name: req.name, method: req.method, url: req.url });
  }

  const undocumented = new Map();
  const result = operations.map((op, i) => {
    const matched = matchedBy[i];
    const tested = new Set();
    const exercised = new Set();
    for (const req of matched) {
      for (const c of codesInScript(req.tests)) tested.add(c);
      for (const c of req.exampleCodes) tested.add(c);
      if (observed) {
        const key = req.id ? `i:${req.id}` : `n:${req.name}\u0000${req.method}\u0000${req.url}`;
        for (const hit of observed.get(key) || []) {
          if (!resultHitsOperation(hit, op, templates[i])) continue;
          const status = hit.status;
          exercised.add(status);
          if (!op.documentedStatuses.some(k => k === 'DEFAULT' || statusMatchesKey(status, k))) {
            const u = undocumented.get(`${op.method} ${op.path} ${status}`) || { method: op.method, path: op.path, status, count: 0, requests: new Set() };
            u.count += 1;
            u.requests.add(req.name);
            undocumented.set(`${op.method} ${op.path} ${status}`, u);
          }
        }
      }
    }
    const covered = matched.length > 0;
    const documented = op.documentedStatuses.filter(k => k !== 'DEFAULT');
    const isTested = (k) => [...tested, ...exercised].some(s => statusMatchesKey(s, k));
    return {
      ...op,
      covered,
      requests: matched.map(r => ({ ...(r.id ? { id: r.id } : {}), name: r.name })),
      testedStatuses: documented.filter(isTested),
      untestedStatuses: covered ? documented.filter(k => !isTested(k)) : [],
    };
  });

  const counted = options.ignoreDeprecated ? result.filter(o => !o.deprecated) : result;
  const coveredCount = counted.filter(o => o.covered).length;
  const responsesDocumented = counted.reduce((n, o) => n + o.documentedStatuses.filter(k => k !== 'DEFAULT').length, 0);
  const responsesTested = counted.reduce((n, o) => n + o.testedStatuses.length, 0);

  return {
    spec: {
      title: isObject(spec.info) ? spec.info.title : undefined,
      version: isObject(spec.info) ? spec.info.version : undefined,
      format: spec.openapi ? `OpenAPI ${spec.openapi}` : `Swagger ${spec.swagger}`,
    },
    operations: result,
    unmatchedRequests,
    undocumentedResponses: [...undocumented.values()]
      .map(u => ({ method: u.method, path: u.path, status: u.status, count: u.count, requests: [...u.requests] })),
    summary: {
      operations: counted.length,
      covered: coveredCount,
      uncovered: counted.length - coveredCount,
      coveragePct: counted.length === 0 ? 100 : Math.round((coveredCount / counted.length) * 1000) / 10,
      responsesDocumented,
      responsesTested,
      unmatchedRequests: unmatchedRequests.length,
      undocumentedResponses: undocumented.size,
      ignoredDeprecated: options.ignoreDeprecated ? result.length - counted.length : 0,
    },
  };
}

module.exports = { analyzeCoverage, listOperations, requestSegments, matchScore, codesInScript, MAX_OPERATIONS };
