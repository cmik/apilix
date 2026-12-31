'use strict';

// `apilix monitor <config>`: runs collections on a schedule, keeps their JSON reports, and sends an alert
// (webhook) when a target starts failing, and another when it recovers. Nothing is sent while a target keeps
// failing, unless `repeatEvery` is set. The configuration, the reports and the report content are untrusted text.

const fs = require('node:fs/promises');
const path = require('node:path');
const yaml = require('js-yaml');
const { parseInterval, checkWebhookUrl, summarizeOutcome, decideAlert, buildPayload, sendWebhook, settleOutcome } = require('@apilix/core/monitor-alerts');

const MAX_TARGETS = 100;
const NAME_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function schemaModeOf(value, label) {
  if (value === undefined) return undefined;
  if (!['off', 'warn', 'strict'].includes(value)) throw new Error(`${label} must be off, warn or strict`);
  return value;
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

function normalizeWebhook(raw, index, env, at = 'alerts') {
  if (!isObject(raw)) throw new Error(`${at}.webhooks[${index}] must be an object`);
  const format = raw.format === undefined ? 'generic' : raw.format;
  if (!['generic', 'slack', 'teams'].includes(format)) throw new Error(`${at}.webhooks[${index}].format must be generic, slack or teams`);
  // A webhook URL is a secret: it can be given by the name of an environment variable instead of in the file.
  let url = str(raw.url, `${at}.webhooks[${index}].url`);
  const urlEnv = str(raw.urlEnv, `${at}.webhooks[${index}].urlEnv`);
  if (url && urlEnv) throw new Error(`${at}.webhooks[${index}]: give url or urlEnv, not both`);
  if (urlEnv) {
    url = env[urlEnv];
    if (!url) throw new Error(`${at}.webhooks[${index}].urlEnv: the environment variable ${urlEnv} is not set`);
  }
  if (!url) throw new Error(`${at}.webhooks[${index}] needs url or urlEnv`);
  const problem = checkWebhookUrl(url);
  if (problem) throw new Error(`${at}.webhooks[${index}]: ${problem}`);
  return { url, format };
}

/** The alert rules of `alerts` (the whole file) or of one target: webhooks, alertAfter, onRecovery, repeatEvery. */
function normalizeAlerts(raw, at, env) {
  const a = raw === undefined ? {} : raw;
  if (!isObject(a)) throw new Error(`${at} must be an object`);
  const hooks = a.webhooks !== undefined ? a.webhooks : (a.webhook !== undefined ? [a.webhook] : []);
  if (!Array.isArray(hooks)) throw new Error(`${at}.webhooks must be a list`);
  const alertAfter = a.alertAfter === undefined ? 1 : a.alertAfter;
  if (!Number.isInteger(alertAfter) || alertAfter < 1 || alertAfter > 100) throw new Error(`${at}.alertAfter must be a whole number between 1 and 100`);
  return {
    webhooks: hooks.map((h, i) => normalizeWebhook(h, i, env, at)),
    alertAfter,
    onRecovery: a.onRecovery !== false,
    repeatEveryMs: a.repeatEvery === undefined ? undefined : parseInterval(a.repeatEvery, `${at}.repeatEvery`),
  };
}

/** A target's "allowDomains" (absent: no check) or "insecureHosts": a list of text. */
function domainList(value, at, name) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(x => typeof x === 'string')) throw new Error(`${at}.${name} must be a list of text`);
  return value;
}

/** "allowScriptSecrets": true, or for a flow the ids of the collections whose scripts may read them. */
function scriptSecrets(value, at, flow) {
  if (!Array.isArray(value)) return value === true;
  if (flow === undefined || !value.every((x) => typeof x === 'string' && x)) throw new Error(`${at}.allowScriptSecrets must be true or false${flow === undefined ? '' : ', or a list of collection ids'}`);
  return value;
}

/** The inputs of a flow: `{ name: value }`. */
function flowInputs(value, at) {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`${at} must be an object of names and values`);
  return Object.fromEntries(Object.entries(value).map(([name, v]) => {
    // YAML and JSON change some numbers when they read them (01234, long ids): the value would not be the one written
    if (typeof v !== 'string') throw new Error(`${at}.${name} must be a text: put it in quotes`);
    return [name, v];
  }));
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
    const flow = str(t.flow, `${at}.flow`);
    if (flow !== undefined) {
      for (const key of ['collection', 'collectionVars', 'csv', 'preset', 'tags']) if (t[key] !== undefined) throw new Error(`${at}.${key} is for a collection: this target runs a flow`);
    } else for (const key of ['workspace', 'inputs', 'allowAi', 'aiShapeOnly']) if (t[key] !== undefined) throw new Error(`${at}.${key} is for a flow: name it in "flow"`);
    for (const key of ['allowAi', 'aiShapeOnly']) if (t[key] !== undefined && typeof t[key] !== 'boolean') throw new Error(`${at}.${key} must be true or false`);
    return {
      name,
      ...(flow === undefined
        ? { collection: abs(str(t.collection, `${at}.collection`, true)) }
        : { flow, workspace: abs(str(t.workspace, `${at}.workspace`, true)), inputs: flowInputs(t.inputs, `${at}.inputs`), allowAi: t.allowAi === true, aiShapeOnly: t.aiShapeOnly === true }),
      environment: file('environment'),
      globals: file('globals'),
      collectionVars: file('collectionVars'),
      csv: file('csv'),
      preset: str(t.preset, `${at}.preset`),
      allowScriptSecrets: scriptSecrets(t.allowScriptSecrets, at, flow),
      allowDomains: domainList(t.allowDomains, at, 'allowDomains'),
      sslVerification: t.sslVerification !== false,
      caCert: file('caCert'),
      insecureHosts: domainList(t.insecureHosts, at, 'insecureHosts'),
      schemaMode: schemaModeOf(t.schemaMode, `${at}.schemaMode`),
      tags,
      everyMs: parseInterval(t.every === undefined ? '15m' : t.every, `${at}.every`),
      // rules of its own replace the common ones (they are not merged)
      alerts: t.alerts === undefined ? undefined : normalizeAlerts(t.alerts, `${at}.alerts`, env),
    };
  });

  const alerts = normalizeAlerts(raw.alerts, 'alerts', env);
  const keepReports = raw.keepReports === undefined ? 20 : raw.keepReports;
  if (!Number.isInteger(keepReports) || keepReports < 1 || keepReports > 1000) throw new Error('keepReports must be a whole number between 1 and 1000');

  return {
    outDir: abs(str(raw.outDir, 'outDir') || 'monitor-reports'),
    keepReports,
    alerts,
    targets,
  };
}

// ─── Outcome of one run ──────────────────────────────────────────────────────

/** The line of `apilix run`'s stderr that says what went wrong ("Error: ..."), else its first line. */
function firstError(stderr) {
  const lines = String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean);
  const hit = lines.find(l => l.startsWith('Error:'));
  return hit ? hit.slice('Error:'.length).trim() : lines[0];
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
 *   runRun(argv): Promise<{ exitCode, stderr }>   runs `apilix run` or `apilix flow run`
 *   fetch, now(), log(line)
 */
async function monitorTarget(config, target, state, deps) {
  const now = deps.now();
  const dir = path.join(config.outDir, target.name);
  await fs.mkdir(dir, { recursive: true });
  const reportFile = path.join(dir, `${stamp(now)}.json`);

  const argv = [...(target.flow === undefined ? ['run', target.collection] : ['flow', 'run', target.workspace, `--flow=${target.flow}`]), '--reporter', 'json', '--out', reportFile, '--no-color'];
  if (target.flow !== undefined) argv.push('--hide-secret-inputs', ...(target.allowAi ? [] : ['--no-ai']), ...(target.aiShapeOnly ? ['--ai-shape-only'] : []));
  for (const [input, value] of Object.entries(target.inputs || {})) argv.push(`--var=${input}=${value}`);
  if (target.environment) argv.push('-e', target.environment);
  if (target.globals) argv.push('--globals', target.globals);
  if (target.collectionVars) argv.push('--collection-vars', target.collectionVars);
  if (target.csv) argv.push('--csv', target.csv);
  if (target.preset) argv.push('--preset', target.preset);
  if (Array.isArray(target.allowScriptSecrets)) for (const id of target.allowScriptSecrets) argv.push(`--allow-script-secrets-of=${id}`);
  else if (target.allowScriptSecrets) argv.push('--allow-script-secrets');
  // an empty list allows nothing: the reserved name below is no domain anyone can call
  if (target.allowDomains) for (const domain of (target.allowDomains.length ? target.allowDomains : ['nothing.invalid'])) argv.push('--allow-domain', domain);
  if (target.sslVerification === false) argv.push('--no-ssl-verification');
  if (target.caCert) argv.push('--ca-cert', target.caCert);
  for (const host of target.insecureHosts || []) argv.push('--insecure-host', host);
  if (target.schemaMode) argv.push('--schema-mode', target.schemaMode);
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
  await pruneReports(dir, config.keepReports);
  if (isObject(report) && report.kind === 'flow' && report.status === 'stopped') {
    // cut by Ctrl+C or SIGTERM: it says nothing about what it watches
    deps.log(`${target.name}: stopped`);
    return { status: 'stopped' };
  }
  const outcome = summarizeOutcome(report, exitCode, firstError(stderr));

  const before = state.targets[target.name];
  const { state: next, kind } = await settleOutcome(before, outcome, { name: target.name, now, alerts: target.alerts || config.alerts, fetch: deps.fetch, log: deps.log });
  state.targets[target.name] = { ...next, lastReport: path.relative(config.outDir, reportFile) };
  deps.log(`${target.name}: ${outcome.status}${outcome.status === 'fail' ? ` (${outcome.failedRequests}/${outcome.requests} request(s) failed)` : ''}${kind ? `, alert: ${kind}` : ''}`);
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
