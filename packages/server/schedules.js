'use strict';

/**
 * Schedules run by the local server while the app is open.
 *
 * The client is the source of truth: it sends the whole list (`PUT /api/schedules`) each time a schedule or the
 * collection it runs changes, and the server only keeps what it needs to run them: the timers, the alert state
 * and the last results, in memory. After a restart the client sends the list again.
 *
 *   PUT  /api/schedules            { schedules: [...] }   replace the list      -> { schedules: [status] }
 *   GET  /api/schedules                                    status of each        -> { schedules: [status] }
 *   POST /api/schedules/:id/run                            run it now            -> 202 { started: true }
 *                                                           (403 it calls the AI and another machine asks, 404 unknown, 409 already running, 429 too many runs at once)
 *
 * A schedule: { id, name, every: "15m", enabled, payload, allowAi, alerts }.
 *   `payload`: what `POST /api/run` takes (collection, environment, globals, presets already applied, ...), or what
 *   `POST /api/flow/run` takes when it has a `flow`.
 *   `allowAi`: true when the AI blocks of its flow may call the AI. Only this machine can say so: it holds the key.
 *   `alerts`:  { webhooks: [{ url, format }], alertAfter, onRecovery, repeatEvery }.
 * Webhook URLs are secrets: they are never returned, logged or put in an error.
 */

const express = require('express');
const { parseInterval, checkWebhookUrl, summarizeOutcome, settleOutcome } = require('@apilix/core/monitor-alerts');
const { summarizeRun } = require('@apilix/core/runner-reporters');
const { flowPayloadProblem, prepareFlow } = require('./flow-routes');
const { isLocal } = require('./ai-routes');
const { evaluateBudgets, normalizeBudgets } = require('@apilix/core/budgets');

const MAX_SCHEDULES = 20;
const MAX_NAME = 80;
const MAX_WEBHOOKS = 5;
const HISTORY = 20;
const MAX_TIMER_MS = 2 ** 31 - 1;
const BUSY_RETRY_MS = 5000;

class ScheduleInputError extends Error {}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function validId(id) {
  if (typeof id !== 'string' || id.length < 1 || id.length > 64) return false;
  return [...id].every(c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-' || c === '_');
}

/** A clean schedule from raw input, or a ScheduleInputError naming the field. */
function validateSchedule(raw, index) {
  const at = `schedules[${index}]`;
  if (!isObject(raw)) throw new ScheduleInputError(`${at} must be an object`);
  if (!validId(raw.id)) throw new ScheduleInputError(`${at}.id must be 1 to 64 letters, digits, - or _`);
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_NAME) : '';
  if (!name) throw new ScheduleInputError(`${at}.name is required`);
  let everyMs;
  try { everyMs = parseInterval(raw.every, `${at}.every`); } catch (e) { throw new ScheduleInputError(e.message); }
  if (!isObject(raw.payload) || (!isObject(raw.payload.collection) && !isObject(raw.payload.flow))) throw new ScheduleInputError(`${at}.payload.collection or ${at}.payload.flow is required`);
  if (raw.payload.flow !== undefined) {
    if (raw.payload.collection !== undefined) throw new ScheduleInputError(`${at}.payload has a collection and a flow: only one can be run`);
    const problem = flowPayloadProblem(raw.payload);
    if (problem) throw new ScheduleInputError(`${at}.payload.${problem}`);
  }

  const a = raw.alerts === undefined ? {} : raw.alerts;
  if (!isObject(a)) throw new ScheduleInputError(`${at}.alerts must be an object`);
  const hooks = a.webhooks === undefined ? [] : a.webhooks;
  if (!Array.isArray(hooks) || hooks.length > MAX_WEBHOOKS) throw new ScheduleInputError(`${at}.alerts.webhooks must be a list of at most ${MAX_WEBHOOKS}`);
  const webhooks = hooks.map((h, i) => {
    if (!isObject(h) || typeof h.url !== 'string') throw new ScheduleInputError(`${at}.alerts.webhooks[${i}].url is required`);
    const format = h.format === undefined ? 'generic' : h.format;
    if (!['generic', 'slack', 'teams'].includes(format)) throw new ScheduleInputError(`${at}.alerts.webhooks[${i}].format must be generic, slack or teams`);
    const problem = checkWebhookUrl(h.url);
    if (problem) throw new ScheduleInputError(`${at}.alerts.webhooks[${i}]: ${problem}`);
    return { url: h.url, format };
  });
  const alertAfter = a.alertAfter === undefined ? 1 : a.alertAfter;
  if (!Number.isInteger(alertAfter) || alertAfter < 1 || alertAfter > 100) throw new ScheduleInputError(`${at}.alerts.alertAfter must be a whole number between 1 and 100`);
  let repeatEveryMs;
  if (a.repeatEvery !== undefined) {
    try { repeatEveryMs = parseInterval(a.repeatEvery, `${at}.alerts.repeatEvery`); } catch (e) { throw new ScheduleInputError(e.message); }
  }
  return {
    id: raw.id,
    name,
    everyMs,
    enabled: raw.enabled !== false,
    payload: raw.payload,
    allowAi: raw.allowAi === true,
    alerts: { webhooks, alertAfter, onRecovery: a.onRecovery !== false, repeatEveryMs },
  };
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

/**
 * @param {object} deps
 *   execute(payload, { runState, allowAi }) -> Promise<{ exitCode: number, report?: object, message?: string, stopped?: boolean }>
 *     `stopped`: cut before its end, it says nothing about what it watches: no result, no alert
 *   fetch, now(), setTimer/clearTimer, log(line), maxConcurrent
 */
function createScheduler(deps) {
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const log = deps.log || (() => {});
  const maxConcurrent = deps.maxConcurrent || 2;
  const entries = new Map();
  let active = 0;
  let stopped = false;

  function arm(entry, delay) {
    if (entry.timer) { clearTimer(entry.timer); entry.timer = null; }
    if (stopped || !entry.config.enabled) return;
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, delay === undefined ? entry.nextAt - now() : delay));
    entry.timer = setTimer(() => { entry.timer = null; tick(entry); }, wait);
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  function tick(entry) {
    if (stopped || entries.get(entry.config.id) !== entry || !entry.config.enabled) return;
    if (entry.running || active >= maxConcurrent) { arm(entry, BUSY_RETRY_MS); return; }
    void run(entry, false);
  }

  async function run(entry, manual) {
    const config = entry.config;
    const runState = { paused: false, stopped: false };
    entry.running = true;
    entry.runState = runState;
    active++;
    const started = now();
    let exitCode; let report; let message; let cut;
    try {
      ({ exitCode, report, message, stopped: cut } = await deps.execute(config.payload, { runState, allowAi: config.allowAi }));
    } catch (e) {
      exitCode = 2;
      message = e && e.message ? String(e.message).slice(0, 300) : 'The run failed';
    }
    const finished = now();
    try {
      if (cut) return;
      const outcome = summarizeOutcome(report, exitCode, message);
      const { state, kind } = await settleOutcome(entry.state, outcome, {
        name: config.name, now: started, alerts: config.alerts, fetch: deps.fetch, log,
      });
      entry.state = state;
      entry.history.unshift({
        at: started, durationMs: Math.max(0, finished - started), manual, status: outcome.status,
        requests: outcome.requests, failedRequests: outcome.failedRequests,
        ...(outcome.message ? { message: outcome.message } : {}),
        ...(outcome.failures.length ? { failures: outcome.failures } : {}),
        ...(kind ? { alert: kind } : {}),
      });
      entry.history.length = Math.min(entry.history.length, HISTORY);
    } finally {
      entry.running = false;
      entry.runState = null;
      active--;
      if (entries.get(config.id) === entry && !stopped) {
        if (!manual) entry.nextAt = now() + entry.config.everyMs;
        arm(entry);
      }
    }
  }

  function statusOf(entry) {
    const c = entry.config;
    const s = entry.state || {};
    return {
      id: c.id,
      name: c.name,
      enabled: c.enabled,
      everyMs: c.everyMs,
      running: entry.running,
      nextRunAt: c.enabled ? entry.nextAt : null,
      webhooks: c.alerts.webhooks.map(h => ({ format: h.format, host: hostOf(h.url) })),
      alertState: { status: s.status || 'unknown', consecutive: s.consecutive || 0, since: s.since || null, alerting: s.alerted === true, undelivered: !!s.pending },
      history: entry.history,
    };
  }

  return {
    /** Replace the list. Throws ScheduleInputError before changing anything when an entry is invalid. `mayAllowAi`: does this machine ask? */
    sync(list, { mayAllowAi = false } = {}) {
      if (!Array.isArray(list)) throw new ScheduleInputError('schedules must be a list');
      if (list.length > MAX_SCHEDULES) throw new ScheduleInputError(`At most ${MAX_SCHEDULES} schedules`);
      const clean = list.map(validateSchedule).map((c) => (c.allowAi && !mayAllowAi ? { ...c, allowAi: 'remote' } : c));
      const seen = new Set();
      for (const c of clean) {
        if (seen.has(c.id)) throw new ScheduleInputError(`The id "${c.id}" is used twice`);
        seen.add(c.id);
      }
      if (stopped) return [];
      for (const [id, entry] of entries) {
        if (seen.has(id)) continue;
        if (entry.timer) clearTimer(entry.timer);
        if (entry.runState) entry.runState.stopped = true;
        entries.delete(id);
      }
      for (const config of clean) {
        const entry = entries.get(config.id);
        if (!entry) {
          const created = { config, nextAt: now() + config.everyMs, timer: null, running: false, runState: null, state: undefined, history: [] };
          entries.set(config.id, created);
          arm(created);
          continue;
        }
        const reschedule = entry.config.everyMs !== config.everyMs || (!entry.config.enabled && config.enabled);
        entry.config = config;
        if (reschedule) entry.nextAt = now() + config.everyMs;
        arm(entry);
      }
      return this.status();
    },

    status() {
      return [...entries.values()].map(statusOf);
    },

    /**
     * Starts a run now (it does not move the next scheduled run), within the same cap as the timers.
     * `mayCallAi`: does this machine ask? Otherwise one that calls the AI is not started: it spends the key.
     * @returns {'started'|'unknown'|'running'|'busy'|'refused'}
     */
    runNow(id, { mayCallAi = true } = {}) {
      const entry = entries.get(id);
      if (!entry || stopped) return 'unknown';
      if (entry.config.allowAi === true && !mayCallAi) return 'refused';
      if (entry.running) return 'running';
      if (active >= maxConcurrent) return 'busy';
      void run(entry, true);
      return 'started';
    },

    stop() {
      stopped = true;
      for (const entry of entries.values()) {
        if (entry.timer) clearTimer(entry.timer);
        if (entry.runState) entry.runState.stopped = true;
      }
    },
  };
}

// ─── The run itself ──────────────────────────────────────────────────────────

/**
 * An `execute` for the scheduler built on the core runner. Exit codes as `apilix run`: 0 passed, 1 failures or
 * errors, 3 only a performance budget exceeded, 2 the run could not be prepared.
 */
function createCoreExecutor({ prepareCollectionRun, executePreparedCollectionRun, executePreparedFlowRun, databaseFns, prepareDatabases, loadDataSource, flowAi }) {
  async function executeFlow(payload, { runState, allowAi }) {
    let prepared;
    try { prepared = prepareFlow(payload, databaseFns || (() => ({})), allowAi === true && flowAi ? flowAi() : { aiUnavailable: allowAi === 'remote' ? 'Only the computer that runs the Apilix server can allow it: open the schedules there' : 'This schedule is not allowed to: allow it in the schedule, or use a saved answer in this block' }); } catch (e) {
      return { exitCode: 2, message: e && e.message ? String(e.message).slice(0, 300) : 'The flow could not be prepared' };
    }
    // an alert and the history name the requests that failed
    const run = await executePreparedFlowRun(prepared, { runState, hideAsked: true });
    return { exitCode: run.status === 'passed' ? 0 : 1, stopped: run.status === 'stopped', report: { kind: 'flow', ...run } };
  }

  return async function execute(payload, { runState, allowAi }) {
    if (payload.flow) return executeFlow(payload, { runState, allowAi });
    let prepared;
    try {
      const copy = { ...payload };
      if (prepareDatabases) prepareDatabases(copy);
      // a data set read from a database connection is read again at every run
      const jsonRows = copy.dataSource && loadDataSource ? await loadDataSource(copy) : undefined;
      prepared = prepareCollectionRun(copy, { jsonRows });
    } catch (e) {
      return { exitCode: 2, message: e && e.message ? String(e.message).slice(0, 300) : 'The run could not be prepared' };
    }
    if (prepared.requests.length === 0) return { exitCode: 2, message: 'The schedule has no request to run' };
    const run = await executePreparedCollectionRun(prepared, { runState });
    const summary = summarizeRun(run.iterations);
    const runErrors = Array.isArray(run.errors) ? run.errors : [];
    let p95Breached = false;
    const budgets = (() => { try { return normalizeBudgets(payload.budgets); } catch { return undefined; } })();
    if (budgets && budgets.p95Ms) p95Breached = evaluateBudgets(run.iterations, budgets).p95Breached === true;
    const otherFailures = summary.failed - summary.budgetFailed > 0 || summary.errors > 0 || runErrors.length > 0;
    let exitCode = 0;
    if (otherFailures) exitCode = 1;
    else if (summary.budgetFailed > 0 || p95Breached) exitCode = 3;
    return { exitCode, report: { iterations: run.iterations, errors: runErrors } };
  };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

function createScheduleRouter(scheduler) {
  const router = express.Router();
  router.get('/', (_req, res) => res.json({ schedules: scheduler.status() }));
  router.put('/', (req, res) => {
    try {
      res.json({ schedules: scheduler.sync(req.body && req.body.schedules, { mayAllowAi: isLocal(req) }) });
    } catch (e) {
      if (e instanceof ScheduleInputError) return res.status(400).json({ error: e.message });
      throw e;
    }
  });
  router.post('/:id/run', (req, res) => {
    const result = scheduler.runNow(req.params.id, { mayCallAi: isLocal(req) });
    if (result === 'refused') return res.status(403).json({ error: 'This schedule calls the AI: only the computer that runs the Apilix server can start it' });
    if (result === 'unknown') return res.status(404).json({ error: 'Unknown schedule' });
    if (result === 'running') return res.status(409).json({ error: 'This schedule is already running' });
    if (result === 'busy') return res.status(429).json({ error: 'Too many runs at once, try again in a few seconds' });
    res.status(202).json({ started: true });
  });
  return router;
}

module.exports = { createScheduler, createCoreExecutor, createScheduleRouter, validateSchedule, ScheduleInputError, MAX_SCHEDULES };
