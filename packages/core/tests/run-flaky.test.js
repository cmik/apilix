'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeFlakiness, classifyOutcomes, compactRun } = require('../src/run-flaky');
const { diffRuns } = require('../src/run-diff');

const P = 'pass';
const F = 'fail';

function res(id, passed, extra = {}) {
  return {
    requestId: id, name: `Req ${id}`, method: 'GET', url: `http://x/${id}`, status: passed ? 200 : 500, responseTime: 100,
    testResults: [{ name: 'is ok', passed }],
    ...extra,
  };
}
const run = (...results) => ({ iterations: [{ iteration: 1, results }] });

test('classifyOutcomes', () => {
  assert.equal(classifyOutcomes([P, P, P]), 'stable-pass');
  assert.equal(classifyOutcomes([F, F, F]), 'stable-fail');
  assert.equal(classifyOutcomes([P, P, F]), 'regressed');
  assert.equal(classifyOutcomes([P, F, F]), 'regressed');
  assert.equal(classifyOutcomes([F, F, P]), 'fixed');
  assert.equal(classifyOutcomes([P, F, P]), 'flaky');
  assert.equal(classifyOutcomes([F, P, F, P]), 'flaky');
});

test('classifies every request across runs and sorts the unstable ones first', () => {
  const runs = [
    run(res('a', true), res('b', true), res('c', false), res('d', true)),
    run(res('a', true), res('b', false), res('c', false), res('d', false)),
    run(res('a', true), res('b', true), res('c', false), res('d', false)),
  ];
  const out = analyzeFlakiness(runs);
  const status = Object.fromEntries(out.items.map(i => [i.requestId, i.status]));
  assert.deepEqual(status, { a: 'stable-pass', b: 'flaky', c: 'stable-fail', d: 'regressed' });
  assert.deepEqual(out.items.map(i => i.requestId), ['b', 'd', 'c', 'a']);
  assert.deepEqual(out.summary, { requests: 4, flaky: 1, regressed: 1, fixed: 0, stableFail: 1, stablePass: 1, insufficient: 0 });
  const b = out.items[0];
  assert.equal(b.observations, 3);
  assert.equal(b.failures, 1);
  assert.equal(b.lastOutcome, 'pass');
  assert.ok(Math.abs(b.failRate - 1 / 3) < 1e-9);
});

test('a request that only passes after a retry is flaky even if no run failed', () => {
  const runs = [1, 2, 3].map(() => run(res('a', true, { retryAttempts: 1 })));
  const [item] = analyzeFlakiness(runs).items;
  assert.equal(item.status, 'flaky');
  assert.equal(item.retriedPasses, 3);
  assert.equal(item.failures, 0);
});

test('reports the unstable tests inside a request, not the stable ones', () => {
  const t = (name, passed) => ({ name, passed });
  const mk = (flip) => run(res('a', true, { testResults: [t('stable', true), t('wobbly', flip), t('stably bad', false)] }));
  const [item] = analyzeFlakiness([mk(true), mk(false), mk(true)]).items;
  assert.deepEqual(item.tests.map(x => [x.name, x.status]), [['stably bad', 'stable-fail'], ['wobbly', 'flaky']]);
});

test('needs minRuns observations; fewer are counted as insufficient, not classified', () => {
  const out = analyzeFlakiness([run(res('a', true)), run(res('a', false))]);
  assert.equal(out.items.length, 0);
  assert.equal(out.summary.insufficient, 1);
  assert.equal(analyzeFlakiness([run(res('a', true)), run(res('a', false))], { minRuns: 2 }).items.length, 1);
});

test('iterations of one run count as separate observations; skipped results are ignored', () => {
  const r = { iterations: [
    { iteration: 1, results: [res('a', true)] },
    { iteration: 2, results: [res('a', false)] },
    { iteration: 3, results: [res('a', true)] },
    { iteration: 4, results: [res('a', false, { skipped: true })] },
  ] };
  const [item] = analyzeFlakiness([r]).items;
  assert.equal(item.observations, 3);
  assert.equal(item.status, 'flaky');
});

test('falls back on name, method and url when there is no requestId, and follows renames by id', () => {
  const noId = (passed) => run({ name: 'Login', method: 'POST', url: 'http://x/l', testResults: [{ name: 't', passed }] });
  const out = analyzeFlakiness([noId(true), noId(false), noId(true)]);
  assert.equal(out.items[0].status, 'flaky');
  assert.equal(out.items[0].requestId, undefined);

  const renamed = [run(res('a', true)), run(res('a', false, { name: 'Renamed' })), run(res('a', true, { name: 'Renamed' }))];
  const [item] = analyzeFlakiness(renamed).items;
  assert.equal(item.name, 'Renamed');
  assert.equal(item.observations, 3);
});

test('an error counts as a failure', () => {
  const e = run({ requestId: 'a', name: 'A', method: 'GET', url: 'u', error: 'ECONNRESET', testResults: [] });
  const ok = run(res('a', true));
  assert.equal(analyzeFlakiness([ok, e, ok]).items[0].status, 'flaky');
});

test('validates its input', () => {
  assert.throws(() => analyzeFlakiness('x'), /array/);
  assert.throws(() => analyzeFlakiness([], { minRuns: 1 }), /minRuns/);
  assert.throws(() => analyzeFlakiness([], { minRuns: 2.5 }), /minRuns/);
  assert.deepEqual(analyzeFlakiness([]).items, []);
  assert.equal(analyzeFlakiness([null, {}, { iterations: [{}] }]).runs, 3);
});

test('compactRun keeps what the analysis and diffRuns need, and drops bodies, headers and query strings', () => {
  const full = run(res('a', false, {
    body: 'BIG'.repeat(1000), headers: { a: 'b' }, requestHeaders: { Authorization: 'Bearer S' },
    url: 'http://x/a?api_key=SECRET', retryAttempts: 2, error: 'e'.repeat(500),
  }));
  const c = compactRun(full);
  const r = c.iterations[0].results[0];
  assert.equal(r.body, undefined);
  assert.equal(r.requestHeaders, undefined);
  assert.equal(r.url, 'http://x/a');
  assert.equal(r.retryAttempts, 2);
  assert.equal(r.error.length, 200);
  assert.ok(!JSON.stringify(c).includes('SECRET'));
  // same verdicts before and after compaction
  const runs = [run(res('a', true)), run(res('a', false)), run(res('a', true))];
  assert.deepEqual(analyzeFlakiness(runs.map(compactRun)), analyzeFlakiness(runs));
  assert.equal(diffRuns(compactRun(runs[0]), compactRun(runs[1])).summary.regressions, 1);
});

test('mixing reports with and without requestId uses one strategy, so a request is not split in two', () => {
  const legacy = (passed) => ({ name: 'A', method: 'GET', url: 'u', testResults: [{ name: 't', passed }] });
  const withId = (passed) => ({ ...legacy(passed), requestId: 'a' });
  const runs = [run(legacy(true)), run(legacy(false)), run(withId(true))];
  const out = analyzeFlakiness(runs);
  assert.equal(out.summary.insufficient, 0);
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].observations, 3);
  assert.equal(out.items[0].status, 'flaky');
});

test('a request run several times in one iteration is one observation, failed if any execution failed', () => {
  const loop = { iterations: [{ iteration: 1, results: [res('a', true), res('a', false), res('a', true)] }] };
  const out = analyzeFlakiness([loop, run(res('a', false)), run(res('a', false))]);
  const [item] = out.items;
  assert.equal(item.observations, 3);
  assert.equal(item.failures, 3);
  assert.equal(item.status, 'stable-fail');
  // a single iteration can no longer make a request look flaky or reach minRuns on its own
  assert.equal(analyzeFlakiness([loop]).items.length, 0);
  assert.equal(analyzeFlakiness([loop]).summary.insufficient, 1);
});

test('without ids, two distinct requests that look the same stay apart', () => {
  const same = (passed) => ({ name: 'Same', method: 'GET', url: 'u', testResults: [{ name: 't', passed }] });
  const runs = [1, 2, 3].map(() => run(same(true), same(false)));
  const out = analyzeFlakiness(runs);
  assert.deepEqual(out.items.map(i => [i.status, i.observations]).sort(), [['stable-fail', 3], ['stable-pass', 3]]);
});

test('a retry-only pass is still counted once per iteration', () => {
  const r = { iterations: [{ iteration: 1, results: [res('a', true, { retryAttempts: 2 }), res('a', true, { retryAttempts: 1 })] }] };
  const [item] = analyzeFlakiness([r, r, r]).items;
  assert.equal(item.observations, 3);
  assert.equal(item.retriedPasses, 3);
});
