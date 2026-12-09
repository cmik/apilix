'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { InputError, prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');
const { normalizeBudgets, buildBudgetTest, percentile, evaluateBudgets, BudgetError } = require('../src/budgets');
const { summarizeRun } = require('../src/runner-reporters');

test('normalizeBudgets validates and drops unset limits', () => {
  assert.equal(normalizeBudgets(undefined), undefined);
  assert.equal(normalizeBudgets({}), undefined);
  assert.deepEqual(normalizeBudgets({ maxMs: '250', p95Ms: 100 }), { maxMs: 250, p95Ms: 100 });
  for (const bad of [{ maxMs: 0 }, { maxMs: -5 }, { maxMs: 'abc' }, { p95Ms: 1e9 }, [], 'x']) {
    assert.throws(() => normalizeBudgets(bad), BudgetError, JSON.stringify(bad));
  }
});

test('buildBudgetTest passes, fails, and stays silent without a measured response', () => {
  assert.equal(buildBudgetTest({ responseTime: 50 }, 100).passed, true);
  const slow = buildBudgetTest({ responseTime: 150 }, 100);
  assert.equal(slow.passed, false);
  assert.equal(slow.budget, true);
  assert.equal(slow.synthetic, true);
  assert.match(slow.error, /150 ms exceeds the budget of 100 ms/);
  assert.equal(buildBudgetTest({ responseTime: 50, error: 'ECONNREFUSED' }, 100), null);
  assert.equal(buildBudgetTest({}, 100), null);
  assert.equal(buildBudgetTest({ responseTime: 500 }, undefined), null);
});

test('percentile uses the nearest rank', () => {
  assert.equal(percentile([], 95), undefined);
  assert.equal(percentile([10], 95), 10);
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(hundred, 95), 95);
  assert.equal(percentile([5, 1, 3], 50), 3);
});

test('evaluateBudgets reports max breaches and the p95', () => {
  const iterations = [{ iteration: 1, results: [
    { name: 'A', method: 'GET', responseTime: 10, testResults: [] },
    { name: 'B', method: 'GET', responseTime: 900, testResults: [{ name: 'b', budget: true, passed: false }] },
    { name: 'C', method: 'GET', error: 'boom', testResults: [] },
  ] }];
  const r = evaluateBudgets(iterations, { maxMs: 100, p95Ms: 500 });
  assert.equal(r.maxBreaches.length, 1);
  assert.equal(r.maxBreaches[0].name, 'B');
  assert.equal(r.p95ValueMs, 900);
  assert.equal(r.p95Breached, true);
  assert.equal(evaluateBudgets(iterations, { maxMs: 100 }).p95ValueMs, undefined);
  assert.equal(evaluateBudgets([], { p95Ms: 10 }).p95Breached, false);
});

test('prepareCollectionRun rejects an invalid budget', () => {
  assert.throws(() => prepareCollectionRun({
    collection: { info: { name: 'x' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url: 'http://localhost/' } }] },
    environment: {}, collectionVariables: {}, globals: {}, budgets: { maxMs: -1 },
  }), InputError);
});

test('the runner adds a synthetic budget test to each request and counts failures', async () => {
  const server = http.createServer((req, res) => {
    const delay = req.url === '/slow' ? 600 : 0;
    setTimeout(() => { res.writeHead(200); res.end('ok'); }, delay);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const payload = {
      collection: { info: { name: 'B' }, item: [
        { id: 'f', name: 'Fast', request: { method: 'GET', url: `${base}/fast` } },
        { id: 's', name: 'Slow', request: { method: 'GET', url: `${base}/slow` } },
      ] },
      environment: {}, collectionVariables: {}, globals: {}, budgets: { maxMs: 300 },
    };
    const run = await executePreparedCollectionRun(prepareCollectionRun(payload));
    const [fast, slow] = run.iterations[0].results;
    assert.equal(fast.testResults.find(t => t.budget).passed, true);
    assert.equal(slow.testResults.find(t => t.budget).passed, false);
    const summary = summarizeRun(run.iterations);
    assert.equal(summary.budgetFailed, 1);
    assert.equal(summary.failed, 1);

    const without = await executePreparedCollectionRun(prepareCollectionRun({ ...payload, budgets: undefined }));
    assert.equal(without.iterations[0].results[1].testResults?.some(t => t.budget) ?? false, false);
  } finally {
    await new Promise(r => server.close(r));
  }
});
