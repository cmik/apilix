'use strict';

// Compare two runs (live run, saved run or JSON report: anything with `iterations[].results[]`).
// Pure functions, no Node API, so the CLI and the client share them.

const { isResultFailed } = require('./rerun-select');

const DEFAULT_TIME_MIN_MS = 100;
const DEFAULT_TIME_MIN_PCT = 25;

function legacyBase(result) {
  return `n:${result.name}\u0000${result.method}\u0000${result.url}`;
}

/** Every result of every iteration, with the key that identifies the request inside its iteration. */
function indexRun(run, useIds) {
  const map = new Map();
  const order = [];
  for (const iteration of (run && run.iterations) || []) {
    const seen = new Map();
    for (const result of iteration.results || []) {
      const base = useIds ? `i:${result.requestId}` : legacyBase(result);
      const occurrence = seen.get(base) || 0;
      seen.set(base, occurrence + 1);
      const key = `${iteration.iteration}\u0001${base}\u0001${occurrence}`;
      map.set(key, { iteration: iteration.iteration, result });
      order.push(key);
    }
  }
  return { map, order };
}

function allHaveIds(run) {
  const iterations = (run && run.iterations) || [];
  return iterations.every(it => (it.results || []).every(r => !!r.requestId));
}

function side(result) {
  const tests = Array.isArray(result.testResults) ? result.testResults : [];
  return {
    status: result.status,
    error: result.error || undefined,
    failed: isResultFailed(result),
    testsPassed: tests.filter(t => t && t.passed === true).length,
    testsFailed: tests.filter(t => t && t.passed === false).length,
    responseTime: typeof result.responseTime === 'number' ? result.responseTime : undefined,
    size: typeof result.size === 'number' ? result.size : undefined,
  };
}

function testsDiff(baseResult, headResult) {
  const state = (result) => {
    const map = new Map();
    for (const t of (result.testResults || [])) {
      if (t && typeof t.name === 'string') map.set(t.name, t.passed === true ? 'pass' : t.passed === false ? 'fail' : 'skip');
    }
    return map;
  };
  const b = state(baseResult);
  const h = state(headResult);
  const out = { newlyFailing: [], newlyPassing: [], added: [], removed: [] };
  for (const [name, s] of h) {
    if (!b.has(name)) out.added.push(name);
    else if (s === 'fail' && b.get(name) !== 'fail') out.newlyFailing.push(name);
    else if (s === 'pass' && b.get(name) === 'fail') out.newlyPassing.push(name);
  }
  for (const name of b.keys()) if (!h.has(name)) out.removed.push(name);
  return out;
}

function timeChange(base, head, opts) {
  if (base === undefined || head === undefined) return { deltaMs: undefined, deltaPct: undefined, change: null };
  const deltaMs = head - base;
  const deltaPct = base > 0 ? (deltaMs / base) * 100 : (head > 0 ? Infinity : 0);
  const big = Math.abs(deltaMs) >= opts.timeMinMs && Math.abs(deltaPct) >= opts.timeMinPct;
  return { deltaMs, deltaPct: Number.isFinite(deltaPct) ? deltaPct : undefined, change: big ? (deltaMs > 0 ? 'slower' : 'faster') : null };
}

function describe(entry, result) {
  return { iteration: entry.iteration, requestId: result.requestId, name: result.name, method: result.method, url: result.url };
}

function averageTime(run) {
  let sum = 0;
  let n = 0;
  for (const it of (run && run.iterations) || []) {
    for (const r of it.results || []) {
      if (typeof r.responseTime === 'number') { sum += r.responseTime; n++; }
    }
  }
  return n === 0 ? undefined : Math.round(sum / n);
}

/**
 * Compare `base` (the reference run) with `head` (the run being checked).
 *
 * Requests are matched inside the same iteration number, by request id; when one of the runs
 * has results without an id (recorded before ids existed), by name + method + URL for both.
 *
 * options: { timeMinMs = 100, timeMinPct = 25 } — a request counts as slower/faster only when
 * the change is at least both thresholds.
 *
 * Returns { matchedBy, entries, summary }. Each entry has
 * `change`: 'regression' | 'fixed' | 'still-failing' | 'changed' | 'unchanged' | 'added' | 'removed'.
 */
function diffRuns(base, head, options = {}) {
  const opts = {
    timeMinMs: Number.isFinite(options.timeMinMs) ? options.timeMinMs : DEFAULT_TIME_MIN_MS,
    timeMinPct: Number.isFinite(options.timeMinPct) ? options.timeMinPct : DEFAULT_TIME_MIN_PCT,
  };
  const useIds = allHaveIds(base) && allHaveIds(head);
  const b = indexRun(base, useIds);
  const h = indexRun(head, useIds);

  const entries = [];
  for (const key of h.order) {
    const headEntry = h.map.get(key);
    const baseEntry = b.map.get(key);
    if (!baseEntry) {
      entries.push({ ...describe(headEntry, headEntry.result), change: 'added', base: null, head: side(headEntry.result) });
      continue;
    }
    const bs = side(baseEntry.result);
    const hs = side(headEntry.result);
    const tests = testsDiff(baseEntry.result, headEntry.result);
    const time = timeChange(bs.responseTime, hs.responseTime, opts);
    const statusChanged = bs.status !== hs.status;
    const testsChanged = tests.newlyFailing.length + tests.newlyPassing.length + tests.added.length + tests.removed.length > 0;
    let change;
    if (!bs.failed && hs.failed) change = 'regression';
    else if (bs.failed && !hs.failed) change = 'fixed';
    // A request that already failed but now has a test that newly fails is a new failure too.
    else if (bs.failed && hs.failed) change = tests.newlyFailing.length > 0 ? 'regression' : 'still-failing';
    else if (statusChanged || testsChanged) change = 'changed';
    else change = 'unchanged';
    entries.push({
      ...describe(headEntry, headEntry.result),
      change,
      base: bs,
      head: hs,
      statusChanged,
      tests,
      timeDeltaMs: time.deltaMs,
      timeDeltaPct: time.deltaPct,
      timeChange: time.change,
    });
  }
  for (const key of b.order) {
    if (h.map.has(key)) continue;
    const baseEntry = b.map.get(key);
    entries.push({ ...describe(baseEntry, baseEntry.result), change: 'removed', base: side(baseEntry.result), head: null });
  }

  const count = (pred) => entries.filter(pred).length;
  const summary = {
    total: entries.length,
    regressions: count(e => e.change === 'regression'),
    fixed: count(e => e.change === 'fixed'),
    stillFailing: count(e => e.change === 'still-failing'),
    changed: count(e => e.change === 'changed'),
    unchanged: count(e => e.change === 'unchanged'),
    added: count(e => e.change === 'added'),
    removed: count(e => e.change === 'removed'),
    statusChanges: count(e => e.statusChanged === true),
    slower: count(e => e.timeChange === 'slower'),
    faster: count(e => e.timeChange === 'faster'),
    baseAverageMs: averageTime(base),
    headAverageMs: averageTime(head),
  };
  return { matchedBy: useIds ? 'requestId' : 'name', entries, summary };
}

module.exports = { diffRuns, DEFAULT_TIME_MIN_MS, DEFAULT_TIME_MIN_PCT };
