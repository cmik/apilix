'use strict';

// `apilix monitor <config>`: runs collections on a schedule, keeps their JSON reports, and sends an alert
// (webhook) when a target starts failing, and another when it recovers. Nothing is sent while a target keeps
// failing, unless `repeatEvery` is set. The configuration, the reports and the report content are untrusted text.

const fs = require('node:fs/promises');
const path = require('node:path');
const yaml = require('js-yaml');
const { redactReport } = require('@apilix/core/run-report-html');
const { isResultFailed } = require('@apilix/core/rerun-select');

const MIN_INTERVAL_MS = 10 * 1000;
const MAX_INTERVAL_MS = 7 * 24 * 3600 * 1000;
const MAX_TARGETS = 100;
const MAX_FAILURES_IN_ALERT = 10;
const WEBHOOK_TIMEOUT_MS = 10000;
const NAME_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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

function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function str(value, label, required) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${label} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`${label} must be a text`);
  return value;
}

function normalizeWebhook(raw, index, env) {
  if (!isObject(raw)) throw new Error(`alerts.webhooks[${index}] must be an object`);
  const format = raw.format === undefined ? 'generic' : raw.format;
  if (!['generic', 'slack', 'teams'].includes(format)) throw new Error(`alerts.webhooks[${index}].format must be generic, slack or teams`);
  // A webhook URL is a secret: it can be given by the name of an environment variable instead of in the file.
  let url = str(raw.url, `alerts.webhooks[${index}].url`);
  const urlEnv = str(raw.urlEnv, `alerts.webhooks[${index}].urlEnv`);
  if (url && urlEnv) throw new Error(`alerts.webhooks[${index}]: give url or urlEnv, not both`);
  if (urlEnv) {
    url = env[urlEnv];
    if (!url) throw new Error(`alerts.webhooks[${index}].urlEnv: the environment variable ${urlEnv} is not set`);
  }
  if (!url) throw new Error(`alerts.webhooks[${index}] needs url or urlEnv`);
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`alerts.webhooks[${index}]: the URL is not valid`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new Error(`alerts.webhooks[${index}]: the URL must be https (http is accepted for localhost only)`);
  }
  return { url, format };
}

/**
 * Validate a monitor configuration (JSON or YAML text) and resolve its paths against `baseDir`.
 * @returns {{ outDir: string, keepReports: number, alerts: object, targets: object[] }}
 */
function loadMonitorConfig(text, label, baseDir, env = {}) {
  let raw;
  try {
    const trimmed = String(text).trimStart();
    raw = trimmed.startsWith('{') ? JSON.parse(text) : yaml.load(text);
  } catch (e) {
    throw new Error(`${label} is neither valid JSON nor valid YAML: ${String(e.message).split('\n')[0]}`);
  }
  if (!isObject(raw)) throw new Error(`${label} must be an object with a "targets" list`);
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) throw new Error(`${label}: "targets" must be a non-empty list`);
  if (raw.targets.length > MAX_TARGETS) throw new Error(`${label}: at most ${MAX_TARGETS} targets`);

  const abs = (p) => path.resolve(baseDir, p);
  const names = new Set();
  const targets = raw.targets.map((t, i) => {
    const at = `targets[${i}]`;
    if (!isObject(t)) throw new Error(`${at} must be an object`);
    const name = str(t.name, `${at}.name`, true);
    if (!NAME_OK.test(name)) throw new Error(`${at}.name "${name}": letters, digits, dot, dash and underscore only (it names a folder)`);
    if (names.has(name.toLowerCase())) throw new Error(`${at}.name "${name}" is used twice`);
    names.add(name.toLowerCase());
    const tags = t.tags === undefined ? undefined : (Array.isArray(t.tags) && t.tags.every(x => typeof x === 'string') ? t.tags : null);
    if (tags === null) throw new Error(`${at}.tags must be a list of text`);
    const file = (key) => { const v = str(t[key], `${at}.${key}`); return v === undefined ? undefined : abs(v); };
    return {
      name,
      collection: abs(str(t.collection, `${at}.collection`, true)),
      environment: file('environment'),
      globals: file('globals'),
      collectionVars: file('collectionVars'),
      csv: file('csv'),
      preset: str(t.preset, `${at}.preset`),
      tags,
      everyMs: parseInterval(t.every === undefined ? '15m' : t.every, `${at}.every`),
    };
  });

  const alertsRaw = raw.alerts === undefined ? {} : raw.alerts;
  if (!isObject(alertsRaw)) throw new Error('alerts must be an object');
  const hooks = alertsRaw.webhooks !== undefined ? alertsRaw.webhooks : (alertsRaw.webhook !== undefined ? [alertsRaw.webhook] : []);
  if (!Array.isArray(hooks)) throw new Error('alerts.webhooks must be a list');
  const alertAfter = alertsRaw.alertAfter === undefined ? 1 : alertsRaw.alertAfter;
  if (!Number.isInteger(alertAfter) || alertAfter < 1 || alertAfter > 100) throw new Error('alerts.alertAfter must be a whole number between 1 and 100');
  const keepReports = raw.keepReports === undefined ? 20 : raw.keepReports;
  if (!Number.isInteger(keepReports) || keepReports < 1 || keepReports > 1000) throw new Error('keepReports must be a whole number between 1 and 1000');

  return {
    outDir: abs(str(raw.outDir, 'outDir') || 'monitor-reports'),
    keepReports,
    alerts: {
      webhooks: hooks.map((h, i) => normalizeWebhook(h, i, env)),
      alertAfter,
      onRecovery: alertsRaw.onRecovery !== false,
      repeatEveryMs: alertsRaw.repeatEvery === undefined ? undefined : parseInterval(alertsRaw.repeatEvery, 'alerts.repeatEvery'),
    },
    targets,
  };
}

// ─── Outcome of one run ──────────────────────────────────────────────────────

function cutUrl(url) {
  const text = String(url || '');
  const q = text.indexOf('?');
  return q < 0 ? text : text.slice(0, q);
}

function clip(text, n) {
  const s = String(text === undefined || text === null ? '' : text);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** The line of `apilix run`'s stderr that says what went wrong ("Error: ..."), else its first line. */
function firstError(stderr) {
  const lines = String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean);
  const hit = lines.find(l => l.startsWith('Error:'));
  return hit ? hit.slice('Error:'.length).trim() : lines[0];
}

/**
 * What the alert says about a run. The report is masked first (credentials in messages, URLs, bodies),
 * query strings are dropped, and every text is clipped.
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
  const safe = redactReport(report, false);
  for (const it of Array.isArray(safe.iterations) ? safe.iterations : []) {
    for (const r of Array.isArray(it.results) ? it.results : []) {
      if (!isObject(r)) continue;
      out.requests++;
      if (!isResultFailed(r)) continue;
      out.failedRequests++;
      if (out.failures.length >= MAX_FAILURES_IN_ALERT) continue;
      const tests = (Array.isArray(r.testResults) ? r.testResults : []).filter(t => isObject(t) && t.passed === false);
      out.failures.push({
        request: clip(r.name, 120),
        method: clip(r.method, 10),
        url: clip(cutUrl(r.url), 200),
        status: typeof r.status === 'number' ? r.status : undefined,
        ...(r.error ? { error: clip(r.error, 200) } : {}),
        ...(tests.length ? { failedTests: tests.slice(0, 5).map(t => clip(t.name, 120)) } : {}),
      });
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

// ─── State and reports on disk ───────────────────────────────────────────────

async function readState(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    return isObject(parsed) && isObject(parsed.targets) ? parsed : { targets: {} };
  } catch {
    return { targets: {} };
  }
}

async function writeState(file, state) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

async function pruneReports(dir, keep) {
  const files = (await fs.readdir(dir)).filter(n => n.endsWith('.json')).sort();
  for (const name of files.slice(0, Math.max(0, files.length - keep))) await fs.rm(path.join(dir, name), { force: true });
}

const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * Run one target once: run it, keep its report, decide and send the alert, update the state.
 * @param {object} deps
 *   runRun(argv): Promise<{ exitCode, stderr }>   runs `apilix run`
 *   fetch, now(), log(line)
 */
async function monitorTarget(config, target, state, deps) {
  const now = deps.now();
  const dir = path.join(config.outDir, target.name);
  await fs.mkdir(dir, { recursive: true });
  const reportFile = path.join(dir, `${stamp(now)}.json`);

  const argv = ['run', target.collection, '--reporter', 'json', '--out', reportFile, '--no-color'];
  if (target.environment) argv.push('-e', target.environment);
  if (target.globals) argv.push('--globals', target.globals);
  if (target.collectionVars) argv.push('--collection-vars', target.collectionVars);
  if (target.csv) argv.push('--csv', target.csv);
  if (target.preset) argv.push('--preset', target.preset);
  if (target.tags && target.tags.length) argv.push('--tag', target.tags.join(','));

  let exitCode; let stderr = '';
  try {
    ({ exitCode, stderr } = await deps.runRun(argv));
  } catch (e) {
    exitCode = 2;
    stderr = e && e.message ? e.message : 'The run failed';
  }

  let report;
  if (exitCode !== 2) {
    try { report = JSON.parse(await fs.readFile(reportFile, 'utf8')); } catch { exitCode = 2; stderr = stderr || 'The report of the run could not be read'; }
  }
  const outcome = summarizeOutcome(report, exitCode, firstError(stderr));
  await pruneReports(dir, config.keepReports);

  const before = state.targets[target.name];
  const decision = decideAlert(before, outcome, config.alerts, now);
  const hooks = config.alerts.webhooks;
  let pending = readPending(before && before.pending, hooks.length);
  const deliver = async (event, indexes) => {
    const results = await Promise.all(indexes.map(i => sendWebhook(hooks[i], event, deps.fetch)));
    const failed = [];
    results.forEach((r, k) => {
      if (r.ok) return;
      failed.push(indexes[k]);
      deps.log(`Warning: alert for "${target.name}" not delivered to webhook ${indexes[k] + 1} (${r.error})`);
    });
    return failed;
  };
  if (decision.kind && hooks.length > 0) {
    // A new alert supersedes an older one that was not delivered everywhere.
    const event = { kind: decision.kind, target: target.name, at: now, outcome, consecutive: decision.state.consecutive, failingSince: before && before.since };
    const failed = await deliver(event, hooks.map((h, i) => i));
    pending = failed.length > 0 ? { event, hooks: failed } : undefined;
  } else if (pending) {
    // Only the destinations that missed it are tried again.
    const failed = await deliver(pending.event, pending.hooks);
    pending = failed.length > 0 ? { event: pending.event, hooks: failed } : undefined;
  }
  const next = { ...decision.state };
  delete next.pending;
  if (pending) next.pending = pending;
  state.targets[target.name] = { ...next, lastReport: path.relative(config.outDir, reportFile) };
  deps.log(`${target.name}: ${outcome.status}${outcome.status === 'fail' ? ` (${outcome.failedRequests}/${outcome.requests} request(s) failed)` : ''}${decision.kind ? `, alert: ${decision.kind}` : ''}`);
  return outcome;
}

/**
 * Run the targets: once each (`once`), or forever, each on its own interval, until `shouldStop()`.
 * @returns {Promise<{ failing: string[] }>} names of the targets whose last run did not pass
 */
async function runMonitor(config, deps, options = {}) {
  await fs.mkdir(config.outDir, { recursive: true });
  const stateFile = path.join(config.outDir, 'monitor-state.json');
  const state = await readState(stateFile);
  const due = new Map(config.targets.map(t => [t.name, 0]));
  const last = new Map();

  for (;;) {
    for (const target of config.targets) {
      if (options.shouldStop && options.shouldStop()) break;
      if (!options.once && deps.now() < due.get(target.name)) continue;
      last.set(target.name, await monitorTarget(config, target, state, deps));
      due.set(target.name, deps.now() + target.everyMs);
      await writeState(stateFile, state);
    }
    if (options.once || (options.shouldStop && options.shouldStop())) break;
    const wait = Math.max(250, Math.min(...config.targets.map(t => due.get(t.name))) - deps.now());
    await deps.sleep(Math.min(wait, 30000));
    if (options.shouldStop && options.shouldStop()) break;
  }
  return { failing: [...last].filter(([, o]) => o.status !== 'pass').map(([n]) => n) };
}

module.exports = {
  parseInterval,
  loadMonitorConfig,
  summarizeOutcome,
  decideAlert,
  buildPayload,
  sendWebhook,
  monitorTarget,
  runMonitor,
};
