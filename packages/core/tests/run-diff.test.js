'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { diffRuns } = require('../src/run-diff');

const r = (requestId, name, over = {}) => ({
  requestId, name, method: 'GET', url: `http://x/${name}`, status: 200, responseTime: 100, size: 10,
  testResults: [{ name: 'is ok', passed: true }], ...over,
});
const run = (...iterations) => ({ iterations: iterations.map((results, i) => ({ iteration: i + 1, dataRow: {}, results })) });
const by = (diff, name) => diff.entries.find(e => e.name === name);

test('classifies regression, fixed, still failing, changed and unchanged', () => {
  const base = run([
    r('a', 'A'),
    r('b', 'B', { testResults: [{ name: 'is ok', passed: false }] }),
    r('c', 'C', { testResults: [{ name: 'is ok', passed: false }] }),
    r('d', 'D'),
    r('e', 'E'),
  ]);
  const head = run([
    r('a', 'A', { status: 500, testResults: [{ name: 'is ok', passed: false }] }),
    r('b', 'B'),
    r('c', 'C', { testResults: [{ name: 'is ok', passed: false }] }),
    r('d', 'D', { status: 201 }),
    r('e', 'E'),
  ]);
  const diff = diffRuns(base, head);
  assert.equal(by(diff, 'A').change, 'regression');
  assert.equal(by(diff, 'B').change, 'fixed');
  assert.equal(by(diff, 'C').change, 'still-failing');
  assert.equal(by(diff, 'D').change, 'changed');
  assert.equal(by(diff, 'D').statusChanged, true);
  assert.equal(by(diff, 'E').change, 'unchanged');
  assert.deepEqual(
    [diff.summary.regressions, diff.summary.fixed, diff.summary.stillFailing, diff.summary.changed, diff.summary.unchanged],
    [1, 1, 1, 1, 1],
  );
  assert.equal(diff.matchedBy, 'requestId');
});

test('an error counts as a failure', () => {
  const diff = diffRuns(run([r('a', 'A')]), run([r('a', 'A', { error: 'ECONNREFUSED', status: undefined })]));
  assert.equal(by(diff, 'A').change, 'regression');
  assert.equal(by(diff, 'A').head.error, 'ECONNREFUSED');
});

test('lists tests that now fail, now pass, were added or removed', () => {
  const base = run([r('a', 'A', { testResults: [{ name: 't1', passed: true }, { name: 't2', passed: false }, { name: 'old', passed: true }] })]);
  const head = run([r('a', 'A', { testResults: [{ name: 't1', passed: false }, { name: 't2', passed: true }, { name: 'new', passed: true }] })]);
  const e = by(diffRuns(base, head), 'A');
  assert.deepEqual(e.tests, { newlyFailing: ['t1'], newlyPassing: ['t2'], added: ['new'], removed: ['old'] });
  assert.equal(e.change, 'regression');
});

test('reports added and removed requests', () => {
  const diff = diffRuns(run([r('a', 'A'), r('b', 'B')]), run([r('a', 'A'), r('c', 'C')]));
  assert.equal(by(diff, 'C').change, 'added');
  assert.equal(by(diff, 'B').change, 'removed');
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.removed, 1);
});

test('matches inside the same iteration number only', () => {
  const base = run([r('a', 'A')], [r('a', 'A')]);
  const head = run([r('a', 'A')]);
  const diff = diffRuns(base, head);
  assert.equal(diff.summary.removed, 1);
  assert.equal(diff.entries.find(e => e.change === 'removed').iteration, 2);
});

test('the same request run twice in an iteration is matched by occurrence', () => {
  const base = run([r('a', 'A'), r('a', 'A', { status: 200 })]);
  const head = run([r('a', 'A'), r('a', 'A', { status: 500, testResults: [{ name: 'is ok', passed: false }] })]);
  const diff = diffRuns(base, head);
  assert.deepEqual(diff.entries.map(e => e.change), ['unchanged', 'regression']);
});

test('time changes need both the absolute and the relative threshold', () => {
  const base = run([r('a', 'A', { responseTime: 1000 }), r('b', 'B', { responseTime: 10 }), r('c', 'C', { responseTime: 1000 }), r('d', 'D', { responseTime: 400 })]);
  const head = run([r('a', 'A', { responseTime: 1500 }), r('b', 'B', { responseTime: 60 }), r('c', 'C', { responseTime: 1050 }), r('d', 'D', { responseTime: 200 })]);
  const diff = diffRuns(base, head);
  assert.equal(by(diff, 'A').timeChange, 'slower');
  assert.equal(by(diff, 'A').timeDeltaMs, 500);
  assert.equal(by(diff, 'B').timeChange, null);   // +50 ms is under 100 ms, even though +500 %
  assert.equal(by(diff, 'C').timeChange, null);   // +5 % is under 25 %
  assert.equal(by(diff, 'D').timeChange, 'faster');
  assert.equal(diff.summary.slower, 1);
  assert.equal(diff.summary.faster, 1);
  const strict = diffRuns(base, head, { timeMinMs: 10, timeMinPct: 1 });
  assert.equal(by(strict, 'C').timeChange, 'slower');
});

test('falls back to name, method and URL when a run has no request ids', () => {
  const noId = (name, over) => r(undefined, name, over);
  const diff = diffRuns(run([noId('A')]), run([r('a', 'A', { testResults: [{ name: 'is ok', passed: false }] })]));
  assert.equal(diff.matchedBy, 'name');
  assert.equal(by(diff, 'A').change, 'regression');
});

test('handles empty and missing runs', () => {
  const diff = diffRuns({ iterations: [] }, undefined);
  assert.equal(diff.summary.total, 0);
  assert.equal(diff.summary.baseAverageMs, undefined);
});
