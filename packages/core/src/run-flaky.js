'use strict';

// Find the unstable requests and tests across several runs of the same collection.
// Pure functions, no Node API, so the CLI and the client share them.
//
// Input: runs in chronological order (oldest first), each anything with `iterations[].results[]`
// (JSON report, saved run, or a compact history entry, see `compactRun`).
// A request (or a test) is observed once per iteration of each run.

const { isResultFailed } = require('./rerun-select');

const DEFAULT_MIN_RUNS = 3;
const MAX_RUNS = 1000;

const PASS = 'pass';
const FAIL = 'fail';

function legacyKey(result) {
  return `n:${result.name}\u0000${result.method}\u0000${result.url}`;
}

/** Same rule as `run-diff`: ids are used only when every result of every run has one. */
function allHaveIds(runs) {
  return runs.every(run => ((run && run.iterations) || []).every(it => (it.results || []).every(r => !r || !!r.requestId)));
}

/**
 * Classify a chronological list of outcomes ('pass' | 'fail').
 * - stable-pass / stable-fail: always the same
 * - regressed: passed, then fails from some point on (one change)
 * - fixed: failed, then passes from some point on (one change)
 * - flaky: it changes back and forth (two changes or more)
 */
function classifyOutcomes(outcomes) {
  let changes = 0;
  for (let i = 1; i < outcomes.length; i++) if (outcomes[i] !== outcomes[i - 1]) changes++;
  if (changes === 0) return outcomes[0] === FAIL ? 'stable-fail' : 'stable-pass';
  if (changes === 1) return outcomes[outcomes.length - 1] === FAIL ? 'regressed' : 'fixed';
  return 'flaky';
}

function summarizeSeries(series) {
  const outcomes = series.outcomes;
  const failures = outcomes.filter(o => o === FAIL).length;
  let status = classifyOutcomes(outcomes);
  // Green only thanks to a retry: unstable even though no run failed.
  if (status === 'stable-pass' && series.retriedPasses > 0) status = 'flaky';
  return {
    observations: outcomes.length,
    passes: outcomes.length - failures,
    failures,
    retriedPasses: series.retriedPasses,
    failRate: outcomes.length ? failures / outcomes.length : 0,
    lastOutcome: outcomes[outcomes.length - 1],
    status,
  };
}

function emptySeries() {
  return { outcomes: [], retriedPasses: 0 };
}

/**
 * @param {Array<object>} runs  oldest first
 * @param {{ minRuns?: number }} [options]
 * @returns {{ runs: number, minRuns: number, items: object[], summary: object }}
 *  `items` lists every request seen in at least `minRuns` observations, the unstable ones first.
 */
function analyzeFlakiness(runs, options = {}) {
  if (!Array.isArray(runs)) throw new Error('"runs" must be an array of runs');
  if (runs.length > MAX_RUNS) throw new Error(`At most ${MAX_RUNS} runs can be analysed at once`);
  const minRuns = options.minRuns === undefined ? DEFAULT_MIN_RUNS : Number(options.minRuns);
  if (!Number.isInteger(minRuns) || minRuns < 2 || minRuns > MAX_RUNS) {
    throw new Error(`"minRuns" must be an integer between 2 and ${MAX_RUNS}`);
  }

  // One matching strategy for the whole input: mixing reports with and without ids would split a request in two.
  const useIds = allHaveIds(runs);
  const requests = new Map(); // key -> { meta, series, tests: Map<name, series> }
  for (const run of runs) {
    for (const iteration of (run && run.iterations) || []) {
      // What this iteration says about each request. A request run several times in an iteration
      // (setNextRequest loops) is one observation, failed if any execution failed. Without ids, two
      // results that look the same are told apart by their position, like `run-diff` does.
      const seen = new Map();
      const here = new Map(); // key -> { result, failed, retriedPass, tests: Map<name, failed> }
      for (const result of iteration.results || []) {
        if (!result || result.skipped === true) continue;
        let key;
        if (useIds) {
          key = `i:${result.requestId}`;
        } else {
          const base = legacyKey(result);
          const occurrence = seen.get(base) || 0;
          seen.set(base, occurrence + 1);
          key = `${base}\u0001${occurrence}`;
        }
        let o = here.get(key);
        if (!o) { o = { result, failed: false, retriedPass: false, tests: new Map() }; here.set(key, o); }
        o.result = result;
        if (isResultFailed(result)) o.failed = true;
        else if ((Number(result.retryAttempts) || 0) > 0) o.retriedPass = true;
        for (const test of Array.isArray(result.testResults) ? result.testResults : []) {
          if (!test || typeof test.name !== 'string' || test.skipped === true) continue;
          if (test.passed !== true && test.passed !== false) continue;
          o.tests.set(test.name, o.tests.get(test.name) === true || test.passed === false);
        }
      }

      for (const [key, o] of here) {
        const result = o.result;
        let entry = requests.get(key);
        if (!entry) {
          entry = { requestId: result.requestId, name: result.name, method: result.method, url: result.url, series: emptySeries(), tests: new Map() };
          requests.set(key, entry);
        }
        // The most recent name and url win (a request may be renamed between runs).
        entry.name = result.name;
        entry.method = result.method;
        entry.url = result.url;

        entry.series.outcomes.push(o.failed ? FAIL : PASS);
        if (!o.failed && o.retriedPass) entry.series.retriedPasses++;
        for (const [name, failed] of o.tests) {
          let series = entry.tests.get(name);
          if (!series) { series = emptySeries(); entry.tests.set(name, series); }
          series.outcomes.push(failed ? FAIL : PASS);
        }
      }
    }
  }

  const items = [];
  let insufficient = 0;
  for (const entry of requests.values()) {
    if (entry.series.outcomes.length < minRuns) { insufficient++; continue; }
    const base = summarizeSeries(entry.series);
    const tests = [];
    for (const [name, series] of entry.tests) {
      if (series.outcomes.length < minRuns) continue;
      const t = summarizeSeries(series);
      if (t.status !== 'stable-pass') tests.push({ name, ...t });
    }
    tests.sort((a, b) => b.failRate - a.failRate || a.name.localeCompare(b.name));
    items.push({
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      name: entry.name, method: entry.method, url: entry.url, ...base, tests,
    });
  }

  const order = { flaky: 0, regressed: 1, fixed: 2, 'stable-fail': 3, 'stable-pass': 4 };
  items.sort((a, b) => order[a.status] - order[b.status] || b.failRate - a.failRate || String(a.name).localeCompare(String(b.name)));

  const count = (status) => items.filter(i => i.status === status).length;
  return {
    runs: runs.length,
    minRuns,
    items,
    summary: {
      requests: items.length,
      flaky: count('flaky'),
      regressed: count('regressed'),
      fixed: count('fixed'),
      stableFail: count('stable-fail'),
      stablePass: count('stable-pass'),
      insufficient,
    },
  };
}

/**
 * A run reduced to what the analysis (and `diffRuns`) need: no bodies, no headers. Small enough to keep
 * dozens of them. Accepts a live run, a saved run or a JSON report.
 */
function compactRun(run) {
  const iterations = [];
  for (const iteration of (run && run.iterations) || []) {
    const results = [];
    for (const r of iteration.results || []) {
      if (!r) continue;
      results.push({
        ...(r.requestId ? { requestId: r.requestId } : {}),
        name: r.name,
        method: r.method,
        url: typeof r.url === 'string' ? r.url.split('?')[0] : r.url,
        status: r.status,
        responseTime: r.responseTime,
        ...(r.error ? { error: String(r.error).slice(0, 200) } : {}),
        ...(r.skipped ? { skipped: true } : {}),
        ...((Number(r.retryAttempts) || 0) > 0 ? { retryAttempts: Number(r.retryAttempts) } : {}),
        testResults: (Array.isArray(r.testResults) ? r.testResults : [])
          .filter(t => t && typeof t.name === 'string')
          .map(t => ({ name: t.name.slice(0, 200), passed: t.passed, ...(t.skipped ? { skipped: true } : {}) })),
      });
    }
    iterations.push({ iteration: iteration.iteration, results });
  }
  return { iterations };
}

module.exports = { analyzeFlakiness, classifyOutcomes, compactRun, DEFAULT_MIN_RUNS, MAX_RUNS };
