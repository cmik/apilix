'use strict';

// Alerting for scheduled runs, shared by `apilix monitor` (CLI) and the local server's schedules:
// what a run's outcome is, when it deserves an alert (one per incident, one on recovery), what the alert says,
// and how it is delivered to webhooks (retrying only the destinations that missed it).
// The reports and the state read back from disk are untrusted text. Pure apart from the injected `fetch`.

const { redactReport } = require('./run-report-html');
const { isResultFailed } = require('./rerun-select');

const MIN_INTERVAL_MS = 10 * 1000;
const MAX_INTERVAL_MS = 7 * 24 * 3600 * 1000;
const MAX_FAILURES_IN_ALERT = 10;
const WEBHOOK_TIMEOUT_MS = 10000;

function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

/**
 * A webhook URL is a secret and the app will call it from the user's machine: https only
 * (http is accepted for localhost, to test). Returns an error message, or null when the URL is fine.
 */
function checkWebhookUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return 'the URL is not valid'; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return 'the URL must be https (http is accepted for localhost only)';
  return null;
}

const UNITS = { s: 1000, m: 60 * 1000, h: 3600 * 1000, d: 24 * 3600 * 1000 };

/** "30s", "15m", "2h", "1d" -> milliseconds. */
function parseInterval(value, label = 'interval') {
  const text = String(value === undefined ? '' : value).trim();
  const unit = text.slice(-1);
  const digits = text.slice(0, -1);
  if (!UNITS[unit] || digits.length === 0 || digits.length > 6 || [...digits].some(c => c < '0' || c > '9')) {
    throw new Error(`Invalid ${label} "${text}": expected a number followed by s, m, h or d (for example 15m)`);
  }
  const ms = Number(digits) * UNITS[unit];
  if (ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) throw new Error(`Invalid ${label} "${text}": between 10s and 7d`);
  return ms;
}


function cutUrl(url) {
  const text = String(url || '');
  const q = text.indexOf('?');
  return q < 0 ? text : text.slice(0, q);
}

function clip(text, n) {
  const s = String(text === undefined || text === null ? '' : text);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/**
 * The run of a flow. A request that fails and goes on by its failure path is not a failure of the flow: only the end of
 * the flow decides. When it failed, its last failed requests are named, with the reason the flow gives.
 */
function summarizeFlow(out, report) {
  const sent = (Array.isArray(report.steps) ? report.steps : []).filter(s => isObject(s) && isObject(s.result));
  out.requests = sent.length;
  if (out.status === 'pass') return out;
  const failed = sent.filter(s => s.ok === false);
  out.failedRequests = failed.length;
  const safe = redactReport({
    iterations: [{ results: failed.slice(-MAX_FAILURES_IN_ALERT).map(s => s.result) }],
    errors: [typeof report.message === 'string' ? report.message : ''],
  }, false);
  out.failures = safe.iterations[0].results.map(failureOf);
  out.message = clip(safe.errors[0], 300) || 'The flow ended as a failure.';
  return out;
}

/** One failed request, as an alert shows it. The report was masked already. */
function failureOf(r) {
  const tests = (Array.isArray(r.testResults) ? r.testResults : []).filter(t => isObject(t) && t.passed === false);
  return {
    request: clip(r.name, 120),
    method: clip(r.method, 10),
    url: clip(cutUrl(r.url), 200),
    status: typeof r.status === 'number' ? r.status : undefined,
    ...(r.error ? { error: clip(r.error, 200) } : {}),
    ...(tests.length ? { failedTests: tests.slice(0, 5).map(t => clip(t.name, 120)) } : {}),
  };
}

/**
 * What the alert says about a run. The report is masked first (credentials in messages, URLs, bodies),
 * query strings are dropped, and every text is clipped.
 * @param {object} report    of a collection run, or of a flow (`kind: 'flow'`)
 * @param {number} exitCode  exit code of `apilix run`: 0 passed, 1 failures, 2 unusable input, 3 budget exceeded
 */
function summarizeOutcome(report, exitCode, errorText) {
  const status = exitCode === 0 ? 'pass' : (exitCode === 1 || exitCode === 3) ? 'fail' : 'error';
  const out = { status, exitCode, requests: 0, failedRequests: 0, failures: [] };
  if (status === 'error') {
    out.message = clip(errorText || `apilix run exited with code ${exitCode}`, 300);
    return out;
  }
  if (!isObject(report)) return out;
  if (report.kind === 'flow') return summarizeFlow(out, report);
  const safe = redactReport(report, false);
  for (const it of Array.isArray(safe.iterations) ? safe.iterations : []) {
    for (const r of Array.isArray(it.results) ? it.results : []) {
      if (!isObject(r)) continue;
      out.requests++;
      if (!isResultFailed(r)) continue;
      out.failedRequests++;
      if (out.failures.length >= MAX_FAILURES_IN_ALERT) continue;
      out.failures.push(failureOf(r));
    }
  }
  if (status === 'fail' && out.failedRequests === 0) {
    const first = Array.isArray(safe.errors) && safe.errors.length > 0 ? safe.errors[0] : undefined;
    out.message = first ? clip(first, 300) : (exitCode === 3 ? 'A performance budget was exceeded.' : 'The run reported a failure.');
  }
  return out;
}

// ─── Alert decision ──────────────────────────────────────────────────────────

/**
 * @param {object|undefined} prev   state of the target after the previous run
 * @returns {{ kind: null|'failing'|'still-failing'|'recovered', state: object }}
 *  `state` is what to keep if the alert is delivered, or when there is none to send.
 */
function decideAlert(prev, outcome, rules, now) {
  const p = prev || { status: 'unknown', consecutive: 0, alerted: false };
  const bad = outcome.status !== 'pass';
  const base = { status: outcome.status, lastRunAt: now };
  if (bad) {
    const consecutive = (p.status !== 'pass' && p.status !== 'unknown' ? p.consecutive : 0) + 1;
    const since = p.status !== 'pass' && p.status !== 'unknown' ? p.since : now;
    const state = { ...p, ...base, consecutive, since };
    if (!p.alerted && consecutive >= rules.alertAfter) return { kind: 'failing', state: { ...state, alerted: true, lastAlertAt: now } };
    if (p.alerted && rules.repeatEveryMs && now - (p.lastAlertAt || 0) >= rules.repeatEveryMs) {
      return { kind: 'still-failing', state: { ...state, lastAlertAt: now } };
    }
    return { kind: null, state };
  }
  const state = { ...p, ...base, consecutive: 0, since: now, alerted: false };
  if (p.alerted && rules.onRecovery) return { kind: 'recovered', state: { ...state, lastAlertAt: now } };
  return { kind: null, state };
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

const HEADLINE = {
  failing: (e) => `${e.target} is failing`,
  'still-failing': (e) => `${e.target} is still failing`,
  recovered: (e) => `${e.target} is back to normal`,
};

function messageText(event) {
  const o = event.outcome;
  const lines = [HEADLINE[event.kind](event)];
  if (event.kind === 'recovered') {
    lines.push(`It was failing since ${new Date(event.failingSince).toISOString()}.`);
  } else if (o.status === 'error') {
    lines.push(`The run could not be done: ${o.message}`);
  } else {
    lines.push(`${o.failedRequests} of ${o.requests} request(s) failed (${event.consecutive} run(s) in a row).`);
    if (o.message) lines.push(o.message);
    for (const f of o.failures) {
      const bits = [f.status !== undefined ? String(f.status) : null, f.error, f.failedTests ? `failed: ${f.failedTests.join(', ')}` : null].filter(Boolean);
      lines.push(`- ${f.method} ${f.url} (${f.request})${bits.length ? ` — ${bits.join('; ')}` : ''}`);
    }
    if (o.failedRequests > o.failures.length) lines.push(`… and ${o.failedRequests - o.failures.length} more.`);
  }
  return lines.join('\n');
}

function buildPayload(format, event) {
  const text = messageText(event);
  if (format === 'slack') return { text };
  if (format === 'teams') return { '@type': 'MessageCard', '@context': 'http://schema.org/extensions', summary: HEADLINE[event.kind](event), text: text.split('\n').join('\n\n') };
  return {
    schemaVersion: 1,
    tool: 'apilix',
    kind: 'monitor',
    event: event.kind,
    target: event.target,
    status: event.outcome.status,
    at: new Date(event.at).toISOString(),
    consecutiveFailures: event.consecutive,
    ...(event.failingSince ? { failingSince: new Date(event.failingSince).toISOString() } : {}),
    requests: event.outcome.requests,
    failedRequests: event.outcome.failedRequests,
    failures: event.outcome.failures,
    ...(event.outcome.message ? { message: event.outcome.message } : {}),
    text,
  };
}

/** An undelivered alert read back from the state file (untrusted): the event and the webhooks that still need it. */
function readPending(raw, hookCount) {
  if (!isObject(raw) || !isObject(raw.event) || !HEADLINE[raw.event.kind] || !isObject(raw.event.outcome) || !Array.isArray(raw.hooks)) return undefined;
  const e = raw.event;
  if (typeof e.target !== 'string' || !Number.isFinite(e.at) || !Array.isArray(e.outcome.failures)) return undefined;
  const hooks = [...new Set(raw.hooks.filter(i => Number.isInteger(i) && i >= 0 && i < hookCount))];
  return hooks.length > 0 ? { event: e, hooks } : undefined;
}

/** @returns {Promise<{ ok: boolean, error?: string }>} never throws, never reports the URL (it is a secret) */
async function sendWebhook(hook, event, fetchImpl) {
  try {
    const res = await fetchImpl(hook.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildPayload(hook.format, event)),
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'request failed' };
  }
}


/**
 * One run of a target has finished: decide the alert, deliver it, and return the state to keep.
 * @param {object|undefined} before  state kept after the previous run of this target
 * @param {object} outcome           from `summarizeOutcome`
 * @param {{ name: string, now: number, alerts: object, fetch: Function, log?: Function }} ctx
 *   `alerts`: `{ webhooks: [{ url, format }], alertAfter, onRecovery, repeatEveryMs }`
 * @returns {Promise<{ state: object, kind: string|null }>}
 */
async function settleOutcome(before, outcome, ctx) {
  const log = ctx.log || (() => {});
  const decision = decideAlert(before, outcome, ctx.alerts, ctx.now);
  const hooks = ctx.alerts.webhooks || [];
  let pending = readPending(before && before.pending, hooks.length);
  const deliver = async (event, indexes) => {
    const results = await Promise.all(indexes.map(i => sendWebhook(hooks[i], event, ctx.fetch)));
    const failed = [];
    results.forEach((r, k) => {
      if (r.ok) return;
      failed.push(indexes[k]);
      log(`Warning: alert for "${ctx.name}" not delivered to webhook ${indexes[k] + 1} (${r.error})`);
    });
    return failed;
  };
  if (decision.kind && hooks.length > 0) {
    // A new alert supersedes an older one that was not delivered everywhere.
    const event = { kind: decision.kind, target: ctx.name, at: ctx.now, outcome, consecutive: decision.state.consecutive, failingSince: before && before.since };
    const failed = await deliver(event, hooks.map((h, i) => i));
    pending = failed.length > 0 ? { event, hooks: failed } : undefined;
  } else if (pending) {
    // Only the destinations that missed it are tried again.
    const failed = await deliver(pending.event, pending.hooks);
    pending = failed.length > 0 ? { event: pending.event, hooks: failed } : undefined;
  }
  const state = { ...decision.state };
  delete state.pending;
  if (pending) state.pending = pending;
  return { state, kind: decision.kind };
}

module.exports = {
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,
  parseInterval,
  checkWebhookUrl,
  summarizeOutcome,
  decideAlert,
  buildPayload,
  sendWebhook,
  settleOutcome,
};
