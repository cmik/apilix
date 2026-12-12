'use strict';

// Which operations of an OpenAPI / Swagger specification a collection exercises.
// Pure functions, no Node API and no parser: the caller gives the specification already parsed (JSON or YAML),
// so the CLI and the client share it.

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const MAX_OPERATIONS = 5000;

// ─── Specification ───────────────────────────────────────────────────────────

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Path part of a server URL, `{variables}` replaced by their default ("/v1", "" for the root). */
function serverBasePath(server) {
  if (!isObject(server) || typeof server.url !== 'string') return '';
  let url = server.url;
  const vars = isObject(server.variables) ? server.variables : {};
  url = url.replace(/\{([^}]+)\}/g, (m, name) => (isObject(vars[name]) && vars[name].default !== undefined ? String(vars[name].default) : m));
  const withoutOrigin = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  return normalizeBase(withoutOrigin);
}

function normalizeBase(p) {
  const s = String(p || '').split(/[?#]/)[0].replace(/\/+$/, '');
  return s && s !== '/' ? (s.startsWith('/') ? s : `/${s}`) : '';
}

/** The paths the API is served under: `servers` (OpenAPI 3) or `basePath` (Swagger 2). Always includes "". */
function basePathsOf(spec) {
  const bases = new Set(['']);
  if (Array.isArray(spec.servers)) for (const s of spec.servers) bases.add(serverBasePath(s));
  if (typeof spec.basePath === 'string') bases.add(normalizeBase(spec.basePath));
  return [...bases];
}

function statusKeys(responses) {
  return isObject(responses) ? Object.keys(responses).filter(k => !k.startsWith('x-')).map(k => String(k).toUpperCase()) : [];
}

/** Every operation of the specification, in specification order. */
function listOperations(spec) {
  if (!isObject(spec) || (!spec.openapi && !spec.swagger)) throw new Error('Not a recognised OpenAPI 3.x or Swagger 2.0 specification.');
  const ops = [];
  for (const [path, item] of Object.entries(isObject(spec.paths) ? spec.paths : {})) {
    if (path.startsWith('x-') || !isObject(item)) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isObject(op)) continue;
      ops.push({
        method: method.toUpperCase(),
        path,
        operationId: typeof op.operationId === 'string' ? op.operationId : undefined,
        summary: typeof op.summary === 'string' ? op.summary : undefined,
        tags: Array.isArray(op.tags) ? op.tags.filter(t => typeof t === 'string') : [],
        deprecated: op.deprecated === true,
        documentedStatuses: statusKeys(op.responses),
      });
      if (ops.length > MAX_OPERATIONS) throw new Error(`The specification has more than ${MAX_OPERATIONS} operations`);
    }
  }
  return ops;
}

// ─── Matching a request URL to a path template ───────────────────────────────

const HOST_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;
const VARIABLE = /\{\{[^}]*\}\}/;

/** Segments of the path of a request URL; `null` when there is no URL. A leading `{{host}}` or scheme+host is dropped. */
function requestSegments(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let url = rawUrl.trim().split('#')[0];
  // A "?" inside a variable name is not a query string
  const q = url.replace(/\{\{[^}]*\}\}/g, m => m.replace(/\?/g, '\u0000')).indexOf('?');
  if (q >= 0) url = url.slice(0, q);
  if (HOST_PREFIX.test(url)) url = url.replace(HOST_PREFIX, '');
  else if (/^\{\{[^}]*\}\}(\/|$)/.test(url)) url = url.replace(/^\{\{[^}]*\}\}/, '');
  return url.split('/').filter(Boolean);
}

function templateSegmentRegex(segment) {
  const parts = segment.split(/(\{[^}]*\})/).map(p => (/^\{[^}]*\}$/.test(p) ? '[^/]+' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${parts.join('')}$`);
}

/** A request segment that stands for any value: a `{{variable}}` or a Postman `:param`. */
function isWildcard(segment) {
  return VARIABLE.test(segment) || /^:[A-Za-z_]/.test(segment);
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
    const isParam = /\{[^}]*\}/.test(t);
    if (isWildcard(reqSegs[i])) continue;
    if (!isParam) {
      if (reqSegs[i] !== t) return -1;
      score++;
    } else if (!templateSegmentRegex(t).test(reqSegs[i])) {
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

/** Statuses of the results of a run report, per request id (or name + method + url when there is no id). */
function observedStatuses(report) {
  const byKey = new Map();
  for (const it of (report && report.iterations) || []) {
    for (const r of it.results || []) {
      if (!r || typeof r.status !== 'number') continue;
      const key = r.requestId ? `i:${r.requestId}` : `n:${r.name}\u0000${String(r.method).toUpperCase()}\u0000${r.url}`;
      const m = byKey.get(key) || new Map();
      m.set(r.status, (m.get(r.status) || 0) + 1);
      byKey.set(key, m);
    }
  }
  return byKey;
}

/**
 * @param {object} spec        parsed OpenAPI / Swagger document
 * @param {object} collection  Postman / Apilix collection ({ item: [...] })
 * @param {{ report?: object, ignoreDeprecated?: boolean }} [options]
 *   `report`: the JSON report of a run of the collection, to know which statuses were really returned.
 */
function analyzeCoverage(spec, collection, options = {}) {
  const operations = listOperations(spec);
  const bases = basePathsOf(spec);
  const requests = collectRequests(collection && collection.item);
  const observed = options.report ? observedStatuses(options.report) : null;

  const templates = operations.map(op => bases.map(b => `${b}${op.path}`.split('/').filter(Boolean)));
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
        for (const [status, count] of observed.get(key) || []) {
          exercised.add(status);
          if (!op.documentedStatuses.some(k => k === 'DEFAULT' || statusMatchesKey(status, k))) {
            const u = undocumented.get(`${op.method} ${op.path} ${status}`) || { method: op.method, path: op.path, status, count: 0, requests: new Set() };
            u.count += count;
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
