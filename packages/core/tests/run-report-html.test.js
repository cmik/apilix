'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHtmlReport, redactReport, MAX_BODY_CHARS } = require('../src/run-report-html');

function result(over = {}) {
  return {
    requestId: 'r1', name: 'Login', method: 'POST', protocol: 'http',
    url: 'http://x/login', resolvedUrl: 'http://x/login?api_key=SECRETKEY&page=2',
    requestHeaders: { Authorization: 'Bearer TOPSECRET', Accept: 'application/json' },
    requestBody: '{"username":"bob","password":"hunter2"}',
    status: 200, statusText: 'OK', responseTime: 120, size: 2048,
    headers: { 'set-cookie': 'sid=SESSIONVALUE', 'content-type': 'application/json' },
    body: '{"token":"RESPTOKEN","name":"bob"}',
    testResults: [{ name: 'is ok', passed: true }],
    retryAttempts: 0, warnings: [], scriptLogs: [], preChildRequests: [], testChildRequests: [],
    ...over,
  };
}

function report(results, over = {}) {
  return {
    schemaVersion: 1, tool: 'apilix', version: '1.2.3', runId: 'run-1',
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
    collectionName: 'My API', environmentName: 'staging', stopped: false,
    summary: { requests: results.length, passed: 1, failed: 0, errors: 0, skipped: 0, schemaWarnings: 0, synthetic: 0, budgetFailed: 0 },
    errors: [], config: { iterations: 1, preset: 'smoke' },
    iterations: [{ iteration: 1, dataRow: {}, results }],
    ...over,
  };
}

test('masks credentials everywhere by default', () => {
  const html = buildHtmlReport(report([result({ scriptLogs: ['token=LOGSECRET'], error: 'failed with api_key=ERRSECRET' })]));
  for (const secret of ['TOPSECRET', 'SECRETKEY', 'hunter2', 'SESSIONVALUE', 'RESPTOKEN', 'LOGSECRET', 'ERRSECRET']) {
    assert.ok(!html.includes(secret), `${secret} leaked`);
  }
  assert.match(html, /&lt;redacted&gt;/);
  assert.match(html, /Credentials are masked/);
  assert.match(html, /application\/json/);
});

test('masks structured script logs and iteration data rows', () => {
  const r = report([result({ scriptLogs: [{ level: 'log', args: ['api_key=LOGARG', { password: 'OBJPASS', note: 'token=NESTED' }] }, { message: 'secret=MSG' }] })], {
    iterations: [{ iteration: 1, dataRow: { user: 'alice', password: 'ROWPASS', note: 'token=ROWTOKEN' }, results: [result({ scriptLogs: [{ level: 'log', args: ['api_key=LOGARG', { password: 'OBJPASS', note: 'token=NESTED' }] }, { message: 'secret=MSG' }] })] }],
  });
  const html = buildHtmlReport(r);
  for (const secret of ['LOGARG', 'OBJPASS', 'NESTED', 'MSG', 'ROWPASS', 'ROWTOKEN']) assert.ok(!html.includes(secret), `${secret} leaked`);
  assert.match(html, /user=alice/);
  assert.match(html, /\[log\] api_key=&lt;redacted&gt;/);
  const clear = buildHtmlReport(r, { includeCredentials: true });
  assert.ok(clear.includes('ROWPASS') && clear.includes('LOGARG'));
});

test('masking free text stays fast on adversarial input', () => {
  const evil = `${'a-'.repeat(50000)}=${'"'.repeat(50000)}`;
  const t = Date.now();
  buildHtmlReport(report([result({ error: evil })]));
  assert.ok(Date.now() - t < 2000, 'masking took too long');
});

test('includeCredentials keeps the literal values', () => {
  const html = buildHtmlReport(report([result()]), { includeCredentials: true });
  assert.ok(html.includes('TOPSECRET'));
  assert.ok(html.includes('hunter2'));
  assert.ok(!html.includes('Credentials are masked'));
});

test('redactReport does not modify its input', () => {
  const input = report([result()]);
  const copy = JSON.stringify(input);
  const out = redactReport(input, false);
  assert.equal(JSON.stringify(input), copy);
  assert.notEqual(JSON.stringify(out), copy);
});

test('escapes every dynamic string and never emits script', () => {
  const evil = '<script>alert(1)</script>"\'&';
  const html = buildHtmlReport(report([result({
    name: evil, body: evil, error: evil, warnings: [evil],
    testResults: [{ name: evil, passed: false, error: evil }],
  })], { collectionName: evil, environmentName: evil, errors: [evil] }), { includeCredentials: true });
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'"/);
});

test('shows the verdict, the summary cards and the filter counts', () => {
  const ok = buildHtmlReport(report([result()]));
  assert.match(ok, /<h1>My API <span class="badge passed">passed/);

  const failing = result({ name: 'Broken', status: 500, testResults: [{ name: 'is ok', passed: false, error: 'Status 500' }] });
  const retried = result({ name: 'Flaky', retryAttempts: 2 });
  const skipped = result({ name: 'Skipped', skipped: true, testResults: [] });
  const budget = result({ name: 'Slow', responseTime: 5000, testResults: [{ name: 'Budget: response time <= 100 ms', passed: false, budget: true, synthetic: true, error: 'over' }] });
  const html = buildHtmlReport(report([failing, retried, skipped, budget], { summary: { requests: 4, passed: 2, failed: 2, errors: 0, skipped: 1, budgetFailed: 1 } }));
  assert.match(html, /<h1>My API <span class="badge failed">failed/);
  assert.match(html, /Failed \(2\)/);
  assert.match(html, /Retried \(1\)/);
  assert.match(html, /Over budget \(1\)/);
  assert.match(html, /Skipped \(1\)/);
  assert.match(html, /retried ×2/);
  assert.match(html, /class="req is-failed/);
});

test('renders budgets, run errors, data rows and child requests', () => {
  const full = buildHtmlReport({
    ...report([result({ testChildRequests: [{ name: 'Child', method: 'GET', result: { status: 201, responseTime: 10, testResults: [{ name: 'c', passed: true }] } }] })]),
    errors: ['boom'],
    budgets: { maxMs: 100, p95Ms: 200, p95ValueMs: 250, p95Breached: true, maxBreaches: [{ iteration: 1, name: 'Login', method: 'POST', responseTime: 300 }] },
    iterations: [{ iteration: 2, dataRow: { name: 'Alice' }, results: [result({ testChildRequests: [{ name: 'Child', method: 'GET', result: { status: 201, responseTime: 10, testResults: [{ name: 'c', passed: true }] } }] })] }],
  });
  assert.match(full, /Run errors/);
  assert.match(full, /boom/);
  assert.match(full, /Performance budgets/);
  assert.match(full, /p95 200 ms: measured 250 ms/);
  assert.match(full, /Iteration 2 · data: name=Alice/);
  assert.match(full, /Child requests \(1\)/);
});

test('shows the requests a child request launched in turn, and counts them all', () => {
  const leaf = { name: 'Loop', method: 'GET', result: { status: 200, responseTime: 1, testResults: [{ name: 'depth leaf', passed: false, error: 'stop' }] } };
  const mid = { name: 'Loop', method: 'GET', result: { status: 200, responseTime: 2, testResults: [], testChildRequests: [leaf] } };
  const top = { name: 'Loop', method: 'GET', result: { status: 200, responseTime: 3, testResults: [], preChildRequests: [mid] } };
  const html = buildHtmlReport(report([result({ testChildRequests: [top] })]), { includeCredentials: true });
  assert.match(html, /Child requests \(3\)/);
  assert.match(html, /depth leaf/);
  assert.equal((html.match(/<ul class="children">/g) || []).length, 3);
  // the masking keeps the nested levels
  const masked = buildHtmlReport(report([result({ testChildRequests: [top] })]));
  assert.match(masked, /Child requests \(3\)/);
});

test('cuts very long bodies and says so', () => {
  const html = buildHtmlReport(report([result({ body: 'x'.repeat(MAX_BODY_CHARS + 500) })]), { includeCredentials: true });
  assert.match(html, new RegExp(`Cut after ${MAX_BODY_CHARS} of ${MAX_BODY_CHARS + 500} characters`));
  assert.ok(!html.includes('x'.repeat(MAX_BODY_CHARS + 1)));
});

test('handles an empty or malformed report without throwing', () => {
  assert.match(buildHtmlReport(report([], { iterations: [] })), /No request was run/);
  assert.match(buildHtmlReport({}), /<!DOCTYPE html>/);
  assert.match(buildHtmlReport(null), /<!DOCTYPE html>/);
});

test('theme option and determinism', () => {
  const r = report([result()]);
  assert.match(buildHtmlReport(r, { theme: 'light' }), /<body class="light">/);
  assert.match(buildHtmlReport(r, { theme: 'auto' }), /<body class="auto">/);
  assert.match(buildHtmlReport(r, { theme: 'nope' }), /<body class="dark">/);
  assert.equal(buildHtmlReport(r), buildHtmlReport(r));
});

test('adds the unstable requests when an analysis is given, and only then', () => {
  const r = report([result()]);
  const flaky = {
    runs: 6, minRuns: 3,
    items: [
      { name: 'Login <x>', method: 'POST', status: 'flaky', failures: 2, observations: 6, failRate: 1 / 3, retriedPasses: 1, tests: [{ name: 'is ok', failures: 2, observations: 6, failRate: 1 / 3 }] },
      { name: 'Stable', method: 'GET', status: 'stable-pass', failures: 0, observations: 6, failRate: 0, retriedPasses: 0, tests: [] },
    ],
  };
  const html = buildHtmlReport(r, { flaky });
  assert.match(html, /Unstable requests over 6 runs/);
  assert.match(html, /Login &lt;x&gt;/);
  assert.match(html, /failed 2\/6 \(33%\)/);
  assert.match(html, /passed only after a retry 1×/);
  assert.ok(!html.includes('>Stable<'));
  assert.ok(!buildHtmlReport(r).includes('Unstable requests'));
  assert.ok(!buildHtmlReport(r, { flaky: { ...flaky, runs: 2 } }).includes('Unstable requests'), 'not enough runs');
  assert.match(buildHtmlReport(r, { flaky: { ...flaky, items: [] } }), /No unstable request/);
});
