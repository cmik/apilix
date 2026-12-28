'use strict';

/**
 * Load test: N virtual users run the requests of a collection in a loop for a while, following a profile
 * (constant, ramp, steps). Measures throughput, latency percentiles (bounded histogram), errors by status and
 * a per-second series. Guard-rails: default limits (users, duration) that need a confirmation to be exceeded,
 * a confirmation for hosts that are neither local nor private, a circuit breaker on the error rate, a stop.
 *
 * The requests go through the normal collection runner (variables, auth, scripts, tests), one iteration per
 * virtual-user loop with its own copy of the variables. Only HTTP requests are loaded: database requests are
 * left out. The measure is limited by this process itself (Node, one thread): figures are indicative.
 *
 * Pure apart from the injected `now`, `sleep` and `runIteration`: tests drive it with a simulated clock.
 */

const { prepareCollectionRun, executePreparedCollectionRun, InputError } = require('./collection-runner');
const { resolveVariables } = require('./variable-resolver');
const { normalizeBudgets, BudgetError } = require('./budgets');

const DEFAULT_LIMITS = Object.freeze({ users: 50, durationMs: 60000 });
const HARD_LIMITS = Object.freeze({ users: 1000, durationMs: 3600000 });
const MAX_STEPS = 50;
const TICK_MS = 100;
const DRAIN_MS = 10000;
const BREAKER_WINDOW = 50;
const BREAKER_MIN = 20;
const MAX_STATUS_KEYS = 50;
const MAX_REQUEST_KEYS = 200;
const DB_TYPES = ['sql', 'mongodb', 'redis', 'dynamodb', 'database', 'grpc']; // not loaded: a database, or gRPC (not yet)

class LoadInputError extends Error {
  constructor(message) { super(message); this.name = 'LoadInputError'; }
}

/** A guard-rail that needs an explicit confirmation. `code` is 'limits' or 'hosts'; `details` says what exceeds. */
class LoadGuardError extends Error {
  constructor(code, message, details) { super(message); this.name = 'LoadGuardError'; this.code = code; this.details = details; }
}

// ─── Durations and profiles ─────────────────────────────────────────────────────

/** "30" or "30s" (seconds), "1500ms", "2m", "1h" -> milliseconds. Throws LoadInputError. */
function parseDuration(value, label = 'duration') {
  if (typeof value === 'number') { // a number is milliseconds
    if (Number.isFinite(value) && Math.round(value) > 0) return Math.round(value);
    throw new LoadInputError(`Invalid ${label} ${value}: it must be at least 1 ms`);
  }
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  let unit = 1000;
  let digits = text;
  if (text.endsWith('ms')) { unit = 1; digits = text.slice(0, -2); }
  else if (text.endsWith('s')) { digits = text.slice(0, -1); }
  else if (text.endsWith('m')) { unit = 60000; digits = text.slice(0, -1); }
  else if (text.endsWith('h')) { unit = 3600000; digits = text.slice(0, -1); }
  if (digits === '' || !/^\d+(\.\d+)?$/.test(digits)) throw new LoadInputError(`Invalid ${label} "${text}": expected a number with s, ms, m or h (for example 30s)`);
  const ms = Math.round(Number(digits) * unit);
  if (!(ms > 0)) throw new LoadInputError(`Invalid ${label} "${text}": it must be above zero`);
  return ms;
}

function intIn(value, min, max, label) {
  const n = typeof value === 'number' ? value : (/^\d+$/.test(String(value).trim()) ? Number(value) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) throw new LoadInputError(`"${label}" must be a whole number between ${min} and ${max}`);
  return n;
}

function durationIn(value, label) {
  const ms = parseDuration(value, label);
  if (ms > HARD_LIMITS.durationMs) throw new LoadInputError(`"${label}" cannot exceed ${HARD_LIMITS.durationMs / 1000} s`);
  return ms;
}

/**
 * Validate a profile and return `{ type, durationMs, maxUsers, usersAt(tMs) }`.
 *   { type:'constant', users, duration }
 *   { type:'ramp', users, ramp, duration }            from 1 user to `users` over `ramp`, then hold until `duration`
 *   { type:'steps', steps:[{ users, duration }, ...] }
 * `duration` and `ramp` accept a number of milliseconds or a string such as "30s".
 */
function buildProfile(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new LoadInputError('"profile" must be an object');
  const type = spec.type === undefined ? 'constant' : spec.type;
  if (type === 'constant') {
    const users = intIn(spec.users, 1, HARD_LIMITS.users, 'users');
    const durationMs = durationIn(spec.duration, 'duration');
    return { type, durationMs, maxUsers: users, usersAt: () => users };
  }
  if (type === 'ramp') {
    const users = intIn(spec.users, 1, HARD_LIMITS.users, 'users');
    const durationMs = durationIn(spec.duration, 'duration');
    const rampMs = durationIn(spec.ramp, 'ramp');
    if (rampMs > durationMs) throw new LoadInputError('"ramp" cannot be longer than "duration"');
    return { type, durationMs, maxUsers: users, rampMs, usersAt: (t) => Math.max(1, Math.min(users, 1 + Math.floor((users - 1) * Math.max(0, t) / rampMs))) };
  }
  if (type === 'steps') {
    if (!Array.isArray(spec.steps) || spec.steps.length === 0 || spec.steps.length > MAX_STEPS) throw new LoadInputError(`"steps" must be a list of 1 to ${MAX_STEPS} steps`);
    const steps = spec.steps.map((s, i) => {
      if (!s || typeof s !== 'object') throw new LoadInputError(`steps[${i}] must be an object`);
      return { users: intIn(s.users, 0, HARD_LIMITS.users, `steps[${i}].users`), durationMs: durationIn(s.duration, `steps[${i}].duration`) };
    });
    const durationMs = steps.reduce((sum, s) => sum + s.durationMs, 0);
    if (durationMs > HARD_LIMITS.durationMs) throw new LoadInputError(`The steps add up to more than ${HARD_LIMITS.durationMs / 1000} s`);
    const maxUsers = Math.max(...steps.map(s => s.users));
    if (maxUsers < 1) throw new LoadInputError('At least one step needs a user');
    return { type, durationMs, maxUsers, steps, usersAt: (t) => { let at = 0; for (const s of steps) { at += s.durationMs; if (t < at) return s.users; } return 0; } };
  }
  throw new LoadInputError(`Unknown profile type "${type}": expected constant, ramp or steps`);
}

/** What exceeds the default limits, or null: above this a confirmation is needed. */
function exceedsDefaultLimits(profile) {
  const over = {};
  if (profile.maxUsers > DEFAULT_LIMITS.users) over.users = profile.maxUsers;
  if (profile.durationMs > DEFAULT_LIMITS.durationMs) over.durationMs = profile.durationMs;
  return Object.keys(over).length ? over : null;
}

// ─── Target hosts ───────────────────────────────────────────────────────────────

function ipv4Parts(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (p === '' || p.length > 3) return null;
    for (let i = 0; i < p.length; i++) { const c = p.charCodeAt(i); if (c < 48 || c > 57) return null; }
    const n = Number(p);
    if (n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isNumberLike(host) {
  const body = host.startsWith('0x') ? host.slice(2) : host;
  if (body === '') return false;
  const hex = host.startsWith('0x');
  for (let i = 0; i < body.length; i++) {
    const k = body.charCodeAt(i);
    const digit = k >= 48 && k <= 57;
    const hexDigit = (k >= 97 && k <= 102);
    if (!(digit || (hex && hexDigit))) return false;
  }
  return true;
}

/** 'local' (this machine), 'private' (own network), 'public', or 'unknown' (still has an unresolved variable). */
function classifyHost(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (host === '' || host.includes('{{')) return 'unknown';
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === 'localhost' || host.endsWith('.localhost')) return 'local';
  if (host.includes(':')) { // IPv6
    if (host.startsWith('::ffff:') && host.includes('.')) return classifyHost(host.slice(7));
    if (host === '::1' || host === '::') return 'local';
    const first = host.split(':')[0];
    if (first.length >= 2 && (first.startsWith('fc') || first.startsWith('fd'))) return 'private';
    if (first.startsWith('fe8') || first.startsWith('fe9') || first.startsWith('fea') || first.startsWith('feb')) return 'private';
    return 'public';
  }
  const ip = ipv4Parts(host);
  if (ip) {
    const [a, b] = ip;
    if (a === 127 || a === 0) return 'local';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return 'private';
    return 'public';
  }
  // 134744072 or 0x08080808 is an IPv4 address written in one number: not a name on the own network
  if (isNumberLike(host)) return 'public';
  if (!host.includes('.')) return 'private'; // a single-label name is resolved on the own network
  for (const suffix of ['.local', '.internal', '.lan', '.home.arpa', '.intranet']) if (host.endsWith(suffix)) return 'private';
  return 'public';
}

/** The host of a URL, lower-cased, without credentials and port. '' when there is none. Linear scan. */
function hostOf(url) {
  let rest = String(url || '').trim();
  const scheme = rest.indexOf('://');
  if (scheme > 0 && scheme <= 12) rest = rest.slice(scheme + 3);
  else if (rest.startsWith('//')) rest = rest.slice(2);
  let end = rest.length;
  // a backslash ends the authority too: browsers and many servers read it as a slash
  for (let i = 0; i < rest.length; i++) { const c = rest[i]; if (c === '/' || c === '?' || c === '#' || c === '\\') { end = i; break; } }
  rest = rest.slice(0, end);
  const at = rest.lastIndexOf('@');
  if (at >= 0) rest = rest.slice(at + 1);
  if (rest.startsWith('[')) { const close = rest.indexOf(']'); return (close > 0 ? rest.slice(1, close) : rest).toLowerCase(); }
  const colon = rest.lastIndexOf(':');
  if (colon > 0 && rest.indexOf('{{') === -1) rest = rest.slice(0, colon);
  return rest.toLowerCase();
}

function isHttpRequest(item) {
  const req = item && item.request;
  if (!req || typeof req !== 'object') return false;
  if (DB_TYPES.includes(req.requestType)) return false;
  if (req.sql || req.mongodb || req.database) return false;
  return !['MYSQL', 'POSTGRESQL', 'MONGO'].includes(req.method);
}

function variableMap(payload, firstRow) {
  const fromList = (list) => {
    const out = {};
    for (const v of Array.isArray(list) ? list : []) if (v && typeof v.key === 'string' && v.disabled !== true) out[v.key] = v.value;
    return out;
  };
  return { ...fromList(payload.collection && payload.collection.variable), ...(payload.globals || {}), ...(payload.collectionVariables || {}), ...(payload.environment || {}), ...(firstRow || {}) };
}

/** Hosts the requests declare, each with its kind. A URL whose host is not known before running is 'unknown'. */
function declaredHosts(requests, vars) {
  const seen = new Map();
  for (const item of requests) {
    const raw = typeof item.request.url === 'string' ? item.request.url : (item.request.url && item.request.url.raw) || '';
    const host = hostOf(resolveVariables(raw, vars));
    const key = host === '' ? '(unknown)' : host;
    if (!seen.has(key)) seen.set(key, host === '' ? 'unknown' : classifyHost(host));
  }
  return [...seen].map(([host, kind]) => ({ host, kind }));
}

/**
 * The items to load: a folder (id, name or "A/B" path) or one request (id or name). null when nothing matches,
 * and the first match wins. With neither, all the items.
 */
function selectItems(items, { folder, request } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (folder === undefined && request === undefined) return list;
  const walk = (nodes, path, wantFolder) => {
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue;
      const here = [...path, n.name];
      if (wantFolder && Array.isArray(n.item) && (n.id === folder || n.name === folder || here.join('/') === folder)) return n.item;
      if (!wantFolder && !Array.isArray(n.item) && n.request && (n.id === request || n.name === request)) return [n];
      if (Array.isArray(n.item)) { const found = walk(n.item, here, wantFolder); if (found) return found; }
    }
    return null;
  };
  return walk(list, [], folder !== undefined);
}

// ─── Metrics ────────────────────────────────────────────────────────────────────

const GROWTH = 1.02; // each bucket is 2 % wider than the previous one: a percentile is within 2 % of the exact value
const LOG_GROWTH = Math.log(GROWTH);

class Histogram {
  constructor() { this.buckets = new Map(); this.count = 0; this.sum = 0; this.min = Infinity; this.max = 0; }
  add(ms) {
    const v = Math.max(0, Number(ms) || 0);
    const b = v <= 1 ? 0 : Math.ceil(Math.log(v) / LOG_GROWTH);
    this.buckets.set(b, (this.buckets.get(b) || 0) + 1);
    this.count++; this.sum += v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }
  percentile(p) {
    if (this.count === 0) return undefined;
    const rank = Math.max(1, Math.ceil((p / 100) * this.count));
    let seen = 0;
    for (const b of [...this.buckets.keys()].sort((x, y) => x - y)) {
      seen += this.buckets.get(b);
      if (seen >= rank) return Math.min(this.max, Math.max(this.min, b === 0 ? 1 : Math.pow(GROWTH, b)));
    }
    return this.max;
  }
  summary() {
    if (this.count === 0) return { count: 0 };
    const r = (x) => Math.round(x * 10) / 10;
    return { count: this.count, min: r(this.min), mean: r(this.sum / this.count), p50: r(this.percentile(50)), p90: r(this.percentile(90)), p95: r(this.percentile(95)), p99: r(this.percentile(99)), max: r(this.max) };
  }
}

class LoadMetrics {
  constructor() {
    this.overall = new Histogram();
    this.requests = 0; this.errors = 0; this.assertionFailures = 0; this.bytes = 0;
    this.statuses = new Map();
    this.byRequest = new Map();
    this.series = [];
    this.recent = [];
    this._second = 0; this._hist = new Histogram(); this._secErrors = 0; this._secRequests = 0; this._users = 0;
  }
  _closeSecond(partial = false) {
    if (this.series.length < HARD_LIMITS.durationMs / 1000 + 2) {
      const h = this._hist;
      this.series.push({ t: this._second, users: this._users, requests: this._secRequests, errors: this._secErrors, avgMs: h.count ? Math.round(h.sum / h.count * 10) / 10 : 0, p95Ms: h.count ? Math.round(h.percentile(95) * 10) / 10 : 0, maxMs: h.count ? Math.round(h.max * 10) / 10 : 0, ...(partial ? { partial: true } : {}) });
    }
    this._hist = new Histogram(); this._secErrors = 0; this._secRequests = 0;
  }
  _advance(tMs) {
    const sec = Math.floor(Math.max(0, tMs) / 1000);
    while (this._second < sec) { this._closeSecond(); this._second++; }
  }
  setUsers(tMs, users) { this._advance(tMs); this._users = users; }
  /** { tMs, key, name, method, status, ms, bytes, error, assertionFailed } */
  record(r) {
    this._advance(r.tMs);
    this.requests++; this._secRequests++;
    if (r.error) { this.errors++; this._secErrors++; }
    if (r.assertionFailed) this.assertionFailures++;
    if (typeof r.bytes === 'number') this.bytes += r.bytes;
    const statusKey = r.noResponse ? 'ERR' : String(r.status);
    const bucket = this.statuses.has(statusKey) || this.statuses.size < MAX_STATUS_KEYS ? statusKey : 'other';
    this.statuses.set(bucket, (this.statuses.get(bucket) || 0) + 1);
    let entry = this.byRequest.get(r.key);
    if (!entry && this.byRequest.size < MAX_REQUEST_KEYS) { entry = { name: r.name, method: r.method, hist: new Histogram(), count: 0, errors: 0 }; this.byRequest.set(r.key, entry); }
    if (entry) { entry.count++; if (r.error) entry.errors++; }
    if (!r.noResponse && typeof r.ms === 'number') {
      this.overall.add(r.ms); this._hist.add(r.ms);
      if (entry) entry.hist.add(r.ms);
    }
    this.recent.push(r.error ? 1 : 0);
    if (this.recent.length > BREAKER_WINDOW) this.recent.shift();
  }
  /** Error rate (0..1) of the last requests, or null while there are too few. */
  recentErrorRate() {
    if (this.recent.length < BREAKER_MIN) return null;
    return this.recent.reduce((a, b) => a + b, 0) / this.recent.length;
  }
  snapshot(tMs) {
    const last = this.series.length ? this.series[this.series.length - 1] : null;
    return { elapsedMs: Math.round(tMs), users: this._users, requests: this.requests, errors: this.errors, p95Ms: this.overall.count ? Math.round(this.overall.percentile(95)) : 0, last };
  }
  /** The last second is only partly elapsed: it is kept, marked `partial`, and charts leave it out. */
  finish(tMs) { this._advance(tMs); this._closeSecond(true); }
}

function errorRatePct(report) {
  return report.totals.requests === 0 ? 0 : Math.round((report.totals.errors / report.totals.requests) * 10000) / 100;
}

/** Judge a report against `{ maxMs?, p95Ms?, maxErrorRatePct? }` (see budgets.js for the two times). */
function evaluateLoadThresholds(report, thresholds) {
  const t = thresholds || {};
  const breached = [];
  if (report.totals.requests > 0 && report.latency.count === 0) {
    // Nothing answered: a latency limit cannot be met by having nothing to measure.
    if (t.p95Ms !== undefined) breached.push({ metric: 'p95', limit: t.p95Ms, value: null, message: `No request got a response, so the p95 latency limit of ${t.p95Ms} ms cannot be met` });
    if (t.maxMs !== undefined) breached.push({ metric: 'max', limit: t.maxMs, value: null, message: `No request got a response, so the maximum latency limit of ${t.maxMs} ms cannot be met` });
  }
  if (t.p95Ms !== undefined && report.latency.p95 !== undefined && report.latency.p95 > t.p95Ms) breached.push({ metric: 'p95', limit: t.p95Ms, value: report.latency.p95, message: `p95 latency ${report.latency.p95} ms is above the ${t.p95Ms} ms limit` });
  if (t.maxMs !== undefined && report.latency.max !== undefined && report.latency.max > t.maxMs) breached.push({ metric: 'max', limit: t.maxMs, value: report.latency.max, message: `Maximum latency ${report.latency.max} ms is above the ${t.maxMs} ms limit` });
  if (t.maxErrorRatePct !== undefined && report.totals.errorRatePct > t.maxErrorRatePct) breached.push({ metric: 'errorRate', limit: t.maxErrorRatePct, value: report.totals.errorRatePct, message: `Error rate ${report.totals.errorRatePct} % is above the ${t.maxErrorRatePct} % limit` });
  return { ...t, breached, passed: breached.length === 0 };
}

function normalizeThresholds(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw new LoadInputError('"thresholds" must be an object');
  let budgets;
  try { budgets = normalizeBudgets({ maxMs: input.maxMs, p95Ms: input.p95Ms }); } catch (e) { if (e instanceof BudgetError) throw new LoadInputError(e.message); throw e; }
  const out = { ...(budgets || {}) };
  if (input.maxErrorRatePct !== undefined && input.maxErrorRatePct !== null && input.maxErrorRatePct !== '') {
    const n = Number(input.maxErrorRatePct);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new LoadInputError('"maxErrorRatePct" must be a percentage between 0 and 100');
    out.maxErrorRatePct = n;
  }
  return Object.keys(out).length ? out : undefined;
}

// ─── The run ────────────────────────────────────────────────────────────────────

function stripScripts(item) {
  return { ...item, event: [], apilix: item.apilix ? { ...item.apilix, assertions: [] } : item.apilix };
}

/**
 * Run a load test. `payload` is a collection-run payload (collection, environment, collectionVariables, globals, ...)
 * plus:
 *   profile        see buildProfile
 *   thresholds?    { maxMs?, p95Ms?, maxErrorRatePct? }
 *   abortErrorRatePct?  circuit breaker on the last 50 requests (default 50, 0 = off)
 *   noScripts?     run without scripts, assertions and schema checks: measures the server, not the sandbox
 * `options`: { confirmLarge, confirmHosts, signal, onReady(info), onProgress(snapshot), csvText, jsonRows, now, sleep, runIteration }
 * Throws LoadInputError (bad input) or LoadGuardError (a confirmation is needed). Resolves to the report.
 */
async function runLoad(payload, options = {}) {
  if (!payload || typeof payload !== 'object') throw new LoadInputError('A payload is required');
  const profile = buildProfile(payload.profile);
  const thresholds = normalizeThresholds(payload.thresholds);
  let abortRate = 0.5;
  if (payload.abortErrorRatePct !== undefined && payload.abortErrorRatePct !== null && payload.abortErrorRatePct !== '') {
    const n = Number(payload.abortErrorRatePct);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new LoadInputError('"abortErrorRatePct" must be a percentage between 0 and 100');
    abortRate = n / 100;
  }
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => {
    let timer;
    const p = new Promise(resolve => { timer = setTimeout(resolve, ms); });
    p.cancel = () => clearTimeout(timer);
    return p;
  });
  const runIteration = options.runIteration || executePreparedCollectionRun;

  let prepared;
  try {
    prepared = prepareCollectionRun({ ...payload, iterations: 1, schemaMode: payload.noScripts ? 'off' : payload.schemaMode, budgets: undefined }, { csvText: options.csvText, jsonRows: options.jsonRows });
  } catch (e) {
    if (e instanceof InputError) throw new LoadInputError(e.message);
    throw e;
  }
  const httpRequests = prepared.requests.filter(isHttpRequest);
  const skippedRequests = prepared.requests.filter(r => !isHttpRequest(r)).map(r => r.name);
  if (httpRequests.length === 0) throw new LoadInputError('There is no HTTP request to load in this collection');
  const requests = payload.noScripts ? httpRequests.map(stripScripts) : httpRequests;

  const over = exceedsDefaultLimits(profile);
  if (over && options.confirmLarge !== true) {
    throw new LoadGuardError('limits', `This load (${profile.maxUsers} users for ${Math.round(profile.durationMs / 1000)} s) is above the default limits of ${DEFAULT_LIMITS.users} users and ${DEFAULT_LIMITS.durationMs / 1000} s: it needs an explicit confirmation`, { over, defaults: DEFAULT_LIMITS });
  }
  const hosts = declaredHosts(requests, variableMap(payload, prepared.dataRows[0]));
  const outside = hosts.filter(h => h.kind === 'public' || h.kind === 'unknown');
  if (outside.length && options.confirmHosts !== true) {
    throw new LoadGuardError('hosts', `The load targets ${outside.map(h => h.host).join(', ')}, which ${outside.length === 1 ? 'is' : 'are'} neither local nor on a private network: confirm that you own or may test ${outside.length === 1 ? 'it' : 'them'}`, { hosts: outside });
  }
  const allowedHosts = new Set(hosts.map(h => h.host));
  // The input and the guard-rails are settled: the caller can now tell its user that the load starts.
  if (typeof options.onReady === 'function') options.onReady({ hosts, profile: { type: profile.type, maxUsers: profile.maxUsers, plannedDurationMs: profile.durationMs } });

  const metrics = new LoadMetrics();
  const runState = { paused: false, stopped: false };
  let stopReason = 'completed';
  const stop = (reason) => { if (!runState.stopped) { runState.stopped = true; stopReason = reason; } };
  if (options.signal) {
    if (options.signal.aborted) stop('stopped');
    else options.signal.addEventListener('abort', () => stop('stopped'), { once: true });
  }
  const start = now();
  const elapsed = () => now() - start;
  const rows = prepared.dataRows;
  let nextRow = 0;
  const warnings = skippedRequests.length ? [`Left out, not an HTTP request: ${skippedRequests.join(', ')}`] : [];
  if (payload.noScripts) warnings.push('Scripts, assertions and schema checks were off');

  const untrusted = new Map(); // servers whose certificate was refused: every request to them failed
  let finished = false; // a request that answers after the report was built is not counted
  const onEvent = (event, data) => {
    if (finished || event !== 'result' || !data || data.skipped) return;
    const tMs = elapsed();
    for (const { host, reason } of data.untrustedHosts || []) if (untrusted.size < 20) untrusted.set(host, reason);
    const status = data.status;
    const noResponse = !!data.error || typeof status !== 'number';
    const failedTest = (data.testResults || []).some(t => t && t.passed === false && !t.budget);
    metrics.record({
      tMs,
      key: data.requestId || `${data.method} ${data.name}`,
      name: data.name, method: data.method, status, noResponse,
      ms: data.responseTime, bytes: data.size,
      error: noResponse || status >= 400,
      assertionFailed: failedTest,
    });
    if (options.confirmHosts !== true) {
      // the URL first sent and the last hop of a redirect: both must be on a confirmed host
      for (const url of [data.initialUrl, data.resolvedUrl]) {
        if (!url) continue;
        const host = hostOf(url);
        const kind = classifyHost(host);
        if (!allowedHosts.has(host) && kind !== 'local' && kind !== 'private') stop('unconfirmed-host');
      }
    }
    if (abortRate > 0) {
      const rate = metrics.recentErrorRate();
      if (rate !== null && rate >= abortRate) stop('circuit-breaker');
    }
  };

  const vus = new Map();
  const oneIteration = async () => {
    const row = rows[nextRow++ % rows.length];
    await runIteration({ ...prepared, requests, dataRows: [row] }, { onEvent, collectIterations: false, collectResults: false, runState });
  };
  const spawn = (id) => {
    const loop = (async () => {
      try {
        while (!runState.stopped && elapsed() < profile.durationMs && id < profile.usersAt(elapsed())) {
          const before = now();
          await oneIteration();
          if (now() === before) await sleep(10); // nothing took time (everything skipped): do not spin
        }
      } catch (e) {
        warnings.push(`A virtual user stopped: ${String(e && e.message || e).slice(0, 200)}`);
        stop('error');
      } finally { vus.delete(id); }
    })();
    vus.set(id, loop);
  };

  let lastProgress = -1;
  while (!runState.stopped && elapsed() < profile.durationMs) {
    const t = elapsed();
    const target = profile.usersAt(t);
    for (let id = 0; id < target; id++) if (!vus.has(id)) spawn(id);
    metrics.setUsers(t, vus.size);
    const sec = Math.floor(t / 1000);
    if (options.onProgress && sec !== lastProgress) { lastProgress = sec; try { options.onProgress(metrics.snapshot(t)); } catch (_) { /* a broken listener must not stop the load */ } }
    await sleep(TICK_MS);
  }
  runState.stopped = true;
  const drainTimer = sleep(DRAIN_MS);
  const drained = await Promise.race([Promise.all([...vus.values()]).then(() => true), drainTimer.then(() => false)]);
  if (typeof drainTimer.cancel === 'function') drainTimer.cancel();
  if (!drained) warnings.push(`Some requests were still running ${DRAIN_MS / 1000} s after the end and were left out`);
  const durationMs = Math.min(elapsed(), profile.durationMs + DRAIN_MS);
  metrics.finish(durationMs);
  finished = true;

  const seconds = Math.max(1, durationMs / 1000);
  const report = {
    version: 1,
    startedAt: new Date(start).toISOString(),
    durationMs: Math.round(durationMs),
    profile: { type: profile.type, maxUsers: profile.maxUsers, plannedDurationMs: profile.durationMs, ...(profile.rampMs ? { rampMs: profile.rampMs } : {}), ...(profile.steps ? { steps: profile.steps } : {}) },
    stopReason,
    hosts,
    totals: { requests: metrics.requests, errors: metrics.errors, errorRatePct: 0, assertionFailures: metrics.assertionFailures, bytes: metrics.bytes, requestsPerSecond: Math.round((metrics.requests / seconds) * 10) / 10 },
    latency: metrics.overall.summary(),
    statuses: Object.fromEntries([...metrics.statuses].sort((a, b) => a[0] < b[0] ? -1 : 1)),
    byRequest: [...metrics.byRequest.values()].map(e => ({ name: e.name, method: e.method, count: e.count, errors: e.errors, latency: e.hist.summary() })),
    series: metrics.series.slice(),
    warnings,
    ...(untrusted.size ? { untrustedHosts: [...untrusted].map(([host, reason]) => ({ host, reason })) } : {}),
  };
  report.totals.errorRatePct = errorRatePct(report);
  if (thresholds) report.thresholds = evaluateLoadThresholds(report, thresholds);
  return report;
}

module.exports = {
  DEFAULT_LIMITS, HARD_LIMITS, LoadInputError, LoadGuardError,
  parseDuration, buildProfile, exceedsDefaultLimits,
  classifyHost, hostOf, declaredHosts, isHttpRequest, selectItems,
  Histogram, LoadMetrics, evaluateLoadThresholds, normalizeThresholds, runLoad,
};
