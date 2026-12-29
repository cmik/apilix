'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInterval, summarizeOutcome, settleOutcome, decideAlert } = require('../src/monitor-alerts');

const alerts = (n = 1, extra = {}) => ({ webhooks: Array.from({ length: n }, (_, i) => ({ url: `https://h${i}.test/x`, format: 'generic' })), alertAfter: 1, onRecovery: true, ...extra });
const fail = summarizeOutcome({ iterations: [{ results: [{ name: 'A', method: 'GET', url: 'https://x/a?k=SECRET', status: 500, testResults: [{ name: 't', passed: false }] }] }] }, 1);
const pass = summarizeOutcome({ iterations: [] }, 0);

function makeFetch(down = new Set()) {
  const calls = [];
  const fetch = async (url, init) => {
    const host = new URL(url).hostname;
    calls.push(`${host} ${JSON.parse(init.body).event}`);
    if (down.has(host)) throw new Error('down');
    return { ok: true, status: 200 };
  };
  return { fetch, calls };
}

test('parseInterval and summarizeOutcome keep their behaviour from the shared module', () => {
  assert.equal(parseInterval('15m'), 900000);
  assert.throws(() => parseInterval('5s'), /between 10s and 7d/);
  assert.equal(fail.status, 'fail');
  assert.ok(!JSON.stringify(fail).includes('SECRET'));
  assert.equal(summarizeOutcome(undefined, 2, 'bad input').status, 'error');
});

test('settleOutcome: one alert per incident, then one on recovery, state carried between runs', async () => {
  const { fetch, calls } = makeFetch();
  const ctx = (now) => ({ name: 'shop', now, alerts: alerts(1), fetch });
  let r = await settleOutcome(undefined, pass, ctx(1)); assert.equal(r.kind, null);
  r = await settleOutcome(r.state, fail, ctx(2)); assert.equal(r.kind, 'failing');
  r = await settleOutcome(r.state, fail, ctx(3)); assert.equal(r.kind, null);
  r = await settleOutcome(r.state, pass, ctx(4)); assert.equal(r.kind, 'recovered');
  assert.deepEqual(calls, ['h0.test failing', 'h0.test recovered']);
  assert.equal(r.state.pending, undefined);
});

test('settleOutcome: a webhook that missed an alert is the only one retried, and the log never shows a URL', async () => {
  const down = new Set(['h1.test']);
  const { fetch, calls } = makeFetch(down);
  const logs = [];
  const ctx = (now) => ({ name: 'shop', now, alerts: alerts(2), fetch, log: l => logs.push(l) });
  let r = await settleOutcome(undefined, fail, ctx(1));
  assert.deepEqual(r.state.pending.hooks, [1]);
  r = await settleOutcome(r.state, fail, ctx(2));
  assert.deepEqual(calls, ['h0.test failing', 'h1.test failing', 'h1.test failing']);
  down.clear();
  r = await settleOutcome(r.state, fail, ctx(3));
  assert.equal(r.state.pending, undefined);
  assert.equal(calls.length, 4);
  assert.ok(logs.length === 2 && logs.every(l => /not delivered to webhook 2/.test(l) && !l.includes('h1.test')));
});

test('settleOutcome: a stale recovery does not hide a new failure; no webhook configured is fine', async () => {
  const down = new Set(['h0.test']);
  const { fetch, calls } = makeFetch(down);
  const ctx = (now) => ({ name: 'shop', now, alerts: alerts(1), fetch });
  let r = await settleOutcome(undefined, fail, { ...ctx(1), fetch: makeFetch().fetch });
  r = await settleOutcome(r.state, pass, ctx(2));            // recovery cannot be delivered
  assert.equal(r.kind, 'recovered');
  down.clear();
  r = await settleOutcome(r.state, fail, ctx(3));
  assert.equal(r.kind, 'failing');
  assert.deepEqual(calls, ['h0.test recovered', 'h0.test failing']);
  const none = await settleOutcome(undefined, fail, { name: 'x', now: 1, alerts: { alertAfter: 1, onRecovery: true }, fetch });
  assert.equal(none.kind, 'failing');
  assert.equal(decideAlert(undefined, fail, { alertAfter: 1, onRecovery: true }, 1).kind, 'failing');
});

test('summarizeOutcome of a flow: its end decides, not a request that went on by its failure path', () => {
  const step = (ok, result, message) => ({ ok, message, result: { name: 'Login', method: 'GET', url: 'https://x/a?k=SECRET', testResults: [], ...result } });
  const steps = [step(false, { status: 503 }), step(true, { status: 200 }), { ok: true, type: 'delay' }];
  assert.deepEqual(summarizeOutcome({ kind: 'flow', message: '', steps }, 0), { status: 'pass', exitCode: 0, requests: 2, failedRequests: 0, failures: [] });
  const bad = summarizeOutcome({ kind: 'flow', message: 'No stock, Bearer abcdefghijklmnop1234', steps: [...steps, step(false, { status: 0, error: 'refused' })] }, 1);
  assert.deepEqual([bad.status, bad.requests, bad.failedRequests, bad.failures.map((f) => [f.request, f.url, f.status, f.error])], ['fail', 3, 2, [['Login', 'https://x/a', 503, undefined], ['Login', 'https://x/a', 0, 'refused']]]);
  assert.match(bad.message, /^No stock/);
  assert.ok(!JSON.stringify(bad).includes('abcdefghijklmnop1234'));
  const quiet = summarizeOutcome({ kind: 'flow', steps: null }, 1);
  assert.equal(quiet.message, 'The flow ended as a failure.');
});
