'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const lr = require('../src/load-runner');

// ─── A simulated clock: time only moves when every task is waiting on a timer ──
function fakeClock() {
  let t = 1_000_000;
  const timers = [];
  const now = () => t;
  const sleep = (ms) => new Promise(res => { timers.push({ at: t + ms, res, seq: timers.length }); });
  async function drive(promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    while (!done) {
      await new Promise(r => setImmediate(r));
      if (done) break;
      if (!timers.length) continue;
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = timers.shift();
      t = Math.max(t, next.at);
      next.res();
    }
    return promise;
  }
  return { now, sleep, drive };
}

const req = (name, url = 'http://localhost:9/x', extra = {}) => ({ id: name, name, request: { method: 'GET', url: { raw: url } }, ...extra });
const payloadOf = (items, profile, extra = {}) => ({ collection: { info: { name: 'c' }, item: items }, environment: {}, collectionVariables: {}, globals: {}, profile, ...extra });

/** A runIteration that answers after `latency` ms of simulated time. */
function fakeIteration(clock, { latency = 100, status = 200, seen } = {}) {
  return async (prepared, { onEvent, runState }) => {
    for (const item of prepared.requests) {
      if (runState.stopped) return;
      if (seen) seen.push(item);
      await clock.sleep(typeof latency === 'function' ? latency(item) : latency);
      const url = item.request.url.raw.replace('{{base}}', 'http://127.0.0.1:3000');
      onEvent('result', { name: item.name, requestId: item.id, method: 'GET', status: typeof status === 'function' ? status(item) : status, responseTime: typeof latency === 'function' ? latency(item) : latency, size: 10, resolvedUrl: url, testResults: [] });
    }
  };
}

async function load(items, profile, opts = {}, extra = {}) {
  const clock = fakeClock();
  const options = { now: clock.now, sleep: clock.sleep, runIteration: fakeIteration(clock, opts.iteration), ...opts.options };
  return clock.drive(lr.runLoad(payloadOf(items, profile, extra), options));
}

// ─── Durations and profiles ─────────────────────────────────────────────────────

test('parseDuration', () => {
  assert.equal(lr.parseDuration('30'), 30000);
  assert.equal(lr.parseDuration('30s'), 30000);
  assert.equal(lr.parseDuration('1500ms'), 1500);
  assert.equal(lr.parseDuration('2m'), 120000);
  assert.equal(lr.parseDuration('1h'), 3600000);
  assert.equal(lr.parseDuration('1.5s'), 1500);
  assert.equal(lr.parseDuration(2500), 2500);
  for (const bad of ['', 'abc', '0', '-5s', '1x', 's', '1 2s', null, undefined, 0.3, 0.49]) assert.throws(() => lr.parseDuration(bad), lr.LoadInputError, String(bad));
});

test('profiles: constant, ramp and steps', () => {
  const c = lr.buildProfile({ type: 'constant', users: 5, duration: '10s' });
  assert.deepEqual([c.durationMs, c.maxUsers, c.usersAt(0), c.usersAt(9999)], [10000, 5, 5, 5]);
  assert.equal(lr.buildProfile({ users: 3, duration: '5s' }).type, 'constant');

  const r = lr.buildProfile({ type: 'ramp', users: 10, ramp: '10s', duration: '20s' });
  assert.equal(r.usersAt(0), 1);
  assert.equal(r.usersAt(5000), 5);
  assert.equal(r.usersAt(10000), 10);
  assert.equal(r.usersAt(19000), 10);

  const s = lr.buildProfile({ type: 'steps', steps: [{ users: 2, duration: '3s' }, { users: 0, duration: '1s' }, { users: 8, duration: '2s' }] });
  assert.equal(s.durationMs, 6000);
  assert.equal(s.maxUsers, 8);
  assert.deepEqual([0, 2999, 3000, 3999, 4000, 5999, 6000].map(t => s.usersAt(t)), [2, 2, 0, 0, 8, 8, 0]);
});

test('profiles: invalid input is refused with a message', () => {
  const bad = [null, [], { type: 'wave' }, { users: 0, duration: '5s' }, { users: 1.5, duration: '5s' }, { users: 1001, duration: '5s' }, { users: 5, duration: '2h' },
    { type: 'ramp', users: 5, ramp: '30s', duration: '10s' }, { type: 'steps', steps: [] }, { type: 'steps', steps: [{ users: 0, duration: '1s' }] },
    { type: 'steps', steps: Array(51).fill({ users: 1, duration: '1s' }) }, { type: 'steps', steps: [{ users: 1, duration: '1h' }, { users: 1, duration: '1h' }] }];
  for (const spec of bad) assert.throws(() => lr.buildProfile(spec), lr.LoadInputError, JSON.stringify(spec).slice(0, 60));
});

test('default limits: above 50 users or 60 s needs a confirmation', () => {
  assert.equal(lr.exceedsDefaultLimits(lr.buildProfile({ users: 50, duration: '60s' })), null);
  assert.deepEqual(lr.exceedsDefaultLimits(lr.buildProfile({ users: 51, duration: '60s' })), { users: 51 });
  assert.deepEqual(lr.exceedsDefaultLimits(lr.buildProfile({ users: 5, duration: '61s' })), { durationMs: 61000 });
});

// ─── Hosts ──────────────────────────────────────────────────────────────────────

test('classifyHost', () => {
  const kind = lr.classifyHost;
  for (const h of ['localhost', 'api.localhost', '127.0.0.1', '127.9.9.9', '::1', '[::1]'.slice(1, -1), '0.0.0.0', '::ffff:127.0.0.1']) assert.equal(kind(h), 'local', h);
  for (const h of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.45', '169.254.1.1', '100.64.0.1', 'raspiweb2', 'nas.local', 'db.internal', 'printer.lan', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1']) assert.equal(kind(h), 'private', h);
  assert.equal(kind('example.com'), 'public');
  assert.equal(kind('8.8.8.8'), 'public');
  assert.equal(kind('172.32.0.1'), 'public');
  assert.equal(kind('172.15.0.1'), 'public');
  assert.equal(kind('2001:db8::1'), 'public');
  assert.equal(kind('localhost.example.com'), 'public');
  assert.equal(kind(''), 'unknown');
  assert.equal(kind('{{host}}'), 'unknown');
});

test('hostOf reads the host of a URL', () => {
  const h = lr.hostOf;
  assert.equal(h('https://User:pw@Example.COM:8443/a/b?x=1#f'), 'example.com');
  assert.equal(h('http://[::1]:3000/x'), '::1');
  assert.equal(h('localhost:3000/x'), 'localhost');
  assert.equal(h('//api.test/x'), 'api.test');
  assert.equal(h('http://a.test?x=http://evil.test'), 'a.test');
  assert.equal(h('http://a.test#@evil.test'), 'a.test');
  assert.equal(h('{{base}}/users'), '{{base}}');
  assert.equal(h(''), '');
  assert.equal(h(undefined), '');
});

test('declaredHosts resolves variables; an unresolved host is unknown', () => {
  const items = [req('a', '{{base}}/a'), req('b', '{{other}}/b'), req('c', 'http://203.0.113.9/c')];
  const hosts = lr.declaredHosts(items, { base: 'http://127.0.0.1:3000' });
  assert.deepEqual(hosts, [{ host: '127.0.0.1', kind: 'local' }, { host: '{{other}}', kind: 'unknown' }, { host: '203.0.113.9', kind: 'public' }]);
});

// ─── Histogram ──────────────────────────────────────────────────────────────────

test('histogram percentiles are within 2 % and bounded in memory', () => {
  const h = new lr.Histogram();
  for (let i = 1; i <= 1000; i++) h.add(i);
  const near = (v, expected) => assert.ok(Math.abs(v - expected) / expected <= 0.021, `${v} vs ${expected}`);
  near(h.percentile(50), 500);
  near(h.percentile(90), 900);
  near(h.percentile(95), 950);
  near(h.percentile(99), 990);
  assert.equal(h.percentile(100), 1000);
  assert.ok(h.buckets.size < 400);
  const one = new lr.Histogram();
  one.add(123.4);
  assert.equal(one.percentile(50), 123.4);
  assert.equal(one.percentile(99), 123.4);
  assert.equal(new lr.Histogram().percentile(50), undefined);
  assert.deepEqual(new lr.Histogram().summary(), { count: 0 });
  const big = new lr.Histogram();
  for (let i = 0; i < 100000; i++) big.add(1 + (i % 5000));
  assert.ok(big.buckets.size < 500);
});

// ─── The run, on a simulated clock ──────────────────────────────────────────────

test('constant load: users loop for the duration and the totals add up', async () => {
  const report = await load([req('a')], { users: 3, duration: '10s' });
  assert.equal(report.stopReason, 'completed');
  assert.ok(report.totals.requests >= 285 && report.totals.requests <= 300, String(report.totals.requests));
  assert.equal(report.totals.errors, 0);
  assert.deepEqual(Object.keys(report.statuses), ['200']);
  assert.equal(report.statuses['200'], report.totals.requests);
  assert.equal(report.latency.p50, 100);
  assert.equal(report.latency.max, 100);
  assert.equal(report.totals.bytes, report.totals.requests * 10);
  assert.ok(Math.abs(report.totals.requestsPerSecond - 30) <= 1.5);
  assert.equal(report.byRequest.length, 1);
  assert.equal(report.byRequest[0].count, report.totals.requests);
  assert.ok(report.series.length >= 10);
  assert.ok(report.series.slice(1, 9).every(s => s.users === 3 && s.requests >= 25));
});

test('ramp: the number of users climbs, then holds', async () => {
  const report = await load([req('a')], { type: 'ramp', users: 5, ramp: '8s', duration: '12s' });
  const users = report.series.map(s => s.users);
  assert.equal(users[0], 1);
  assert.ok(users.every((u, i) => i === 0 || u >= users[i - 1] - 1), users.join());
  assert.equal(Math.max(...users), 5);
  assert.equal(users[users.length - 2], 5);
});

test('steps: users follow each step, including a pause', async () => {
  const report = await load([req('a')], { type: 'steps', steps: [{ users: 2, duration: '3s' }, { users: 0, duration: '2s' }, { users: 4, duration: '3s' }] });
  const at = (sec) => report.series.find(s => s.t === sec);
  assert.equal(at(1).users, 2);
  assert.equal(at(4).requests, 0, 'the pause sends nothing');
  assert.equal(at(4).users, 0);
  assert.equal(at(6).users, 4);
  assert.ok(at(6).requests > at(1).requests);
});

test('errors are counted by status, with the error rate and a series', async () => {
  const report = await load([req('ok'), req('bad')], { users: 2, duration: '5s' }, { iteration: { status: (item) => item.name === 'bad' ? 503 : 200 } }, { abortErrorRatePct: 0 });
  assert.equal(report.stopReason, 'completed');
  assert.ok(report.statuses['503'] > 0 && report.statuses['200'] > 0);
  assert.equal(report.totals.errors, report.statuses['503']);
  assert.ok(Math.abs(report.totals.errorRatePct - 50) <= 2);
  const bad = report.byRequest.find(r => r.name === 'bad');
  assert.equal(bad.errors, bad.count);
  assert.ok(report.series.every(s => s.errors <= s.requests));
});

test('circuit breaker: stops a run whose recent requests mostly fail', async () => {
  const report = await load([req('a')], { users: 5, duration: '30s' }, { iteration: { status: 500 } });
  assert.equal(report.stopReason, 'circuit-breaker');
  assert.ok(report.durationMs < 5000, String(report.durationMs));
  assert.ok(report.totals.requests >= 20 && report.totals.requests < 100);
});

test('circuit breaker: off with 0, and a healthy run is never stopped', async () => {
  const off = await load([req('a')], { users: 2, duration: '5s' }, { iteration: { status: 500 } }, { abortErrorRatePct: 0 });
  assert.equal(off.stopReason, 'completed');
  assert.ok(off.durationMs >= 5000);
  const mixed = await load([req('a'), req('b')], { users: 2, duration: '5s' }, { iteration: { status: (i) => i.name === 'b' ? 500 : 200 } }, { abortErrorRatePct: 60 });
  assert.equal(mixed.stopReason, 'completed');
  await assert.rejects(load([req('a')], { users: 1, duration: '1s' }, {}, { abortErrorRatePct: 101 }), lr.LoadInputError);
});

test('a request with no response counts as an error under "ERR"', async () => {
  const clock = fakeClock();
  const runIteration = async (_p, { onEvent, runState }) => { if (runState.stopped) return; await clock.sleep(50); onEvent('result', { name: 'a', method: 'GET', error: 'ECONNREFUSED', resolvedUrl: 'http://localhost:9/x', testResults: [] }); };
  const report = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '2s' }, { abortErrorRatePct: 0 }), { now: clock.now, sleep: clock.sleep, runIteration }));
  assert.ok(report.statuses.ERR > 0);
  assert.equal(report.totals.errors, report.totals.requests);
  assert.equal(report.latency.count, 0, 'no latency without a response');
});

test('stop signal ends the run early and says so', async () => {
  const clock = fakeClock();
  const ctl = new AbortController();
  // the stop comes from inside the simulated time (a real timer could fire after the whole run is done)
  const onProgress = (s) => { if (s.elapsedMs >= 3000) ctl.abort(); };
  const report = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 2, duration: '60s' }), { now: clock.now, sleep: clock.sleep, runIteration: fakeIteration(clock), signal: ctl.signal, onProgress }));
  assert.equal(report.stopReason, 'stopped');
  assert.ok(report.durationMs >= 3000 && report.durationMs < 10000, String(report.durationMs));
  assert.ok(report.totals.requests > 0);
  const already = new AbortController();
  already.abort();
  const none = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '10s' }), { now: clock.now, sleep: clock.sleep, runIteration: fakeIteration(clock), signal: already.signal }));
  assert.equal(none.stopReason, 'stopped');
  assert.equal(none.totals.requests, 0);
});

test('progress: one snapshot per second', async () => {
  const snaps = [];
  await load([req('a')], { users: 1, duration: '4s' }, { options: { onProgress: (s) => snaps.push(s) } });
  assert.ok(snaps.length >= 4 && snaps.length <= 5, String(snaps.length));
  assert.ok(snaps.every((s, i) => i === 0 || s.requests >= snaps[i - 1].requests));
  assert.equal(snaps[0].users, 1);
  // a listener that throws does not stop the load
  const report = await load([req('a')], { users: 1, duration: '2s' }, { options: { onProgress: () => { throw new Error('x'); } } });
  assert.equal(report.stopReason, 'completed');
});

test('data rows are shared out between iterations', async () => {
  const rows = [];
  const clock = fakeClock();
  const runIteration = async (prepared, { onEvent, runState }) => { if (runState.stopped) return; rows.push(prepared.dataRows[0].user); await clock.sleep(100); onEvent('result', { name: 'a', method: 'GET', status: 200, responseTime: 100, resolvedUrl: 'http://localhost:9/x', testResults: [] }); };
  await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '1s' }), { now: clock.now, sleep: clock.sleep, runIteration, jsonRows: [{ user: 'a' }, { user: 'b' }, { user: 'c' }] }));
  assert.deepEqual(rows.slice(0, 7), ['a', 'b', 'c', 'a', 'b', 'c', 'a']);
});

// ─── Guard-rails ────────────────────────────────────────────────────────────────

test('guard: more than the default limits needs a confirmation, and says what is over', async () => {
  await assert.rejects(load([req('a')], { users: 51, duration: '5s' }), (e) => e instanceof lr.LoadGuardError && e.code === 'limits' && e.details.over.users === 51);
  await assert.rejects(load([req('a')], { users: 2, duration: '2m' }), (e) => e.code === 'limits' && e.details.over.durationMs === 120000);
  const ok = await load([req('a')], { users: 51, duration: '2s' }, { options: { confirmLarge: true } });
  assert.equal(ok.profile.maxUsers, 51);
});

test('guard: a host that is neither local nor private needs a confirmation', async () => {
  await assert.rejects(load([req('a', 'https://api.example.com/x')], { users: 1, duration: '1s' }), (e) => e.code === 'hosts' && e.details.hosts[0].host === 'api.example.com');
  await assert.rejects(load([req('a', '{{unset}}/x')], { users: 1, duration: '1s' }), (e) => e.code === 'hosts' && e.details.hosts[0].kind === 'unknown');
  for (const url of ['http://localhost:3000/x', 'http://192.168.0.45/x', 'http://10.0.0.5/x', 'http://nas.local/x', 'http://[::1]:1/x']) {
    const r = await load([req('a', url)], { users: 1, duration: '1s' });
    assert.equal(r.stopReason, 'completed', url);
  }
  const confirmed = await load([req('a', 'https://api.example.com/x')], { users: 1, duration: '1s' }, { options: { confirmHosts: true } });
  assert.equal(confirmed.hosts[0].kind, 'public');
});

test('guard: a variable that resolves to a public host is caught before anything is sent', async () => {
  const seen = [];
  await assert.rejects(load([req('a', '{{base}}/x')], { users: 1, duration: '1s' }, { iteration: { seen } }, { environment: { base: 'https://prod.example.com' } }), (e) => e.code === 'hosts');
  assert.equal(seen.length, 0);
  const local = await load([req('a', '{{base}}/x')], { users: 1, duration: '1s' }, {}, { environment: { base: 'http://127.0.0.1:3000' } });
  assert.equal(local.stopReason, 'completed');
});

test('guard: a request that ends up on a host nobody confirmed (a script, a redirect) stops the load', async () => {
  const clock = fakeClock();
  let n = 0;
  const runIteration = async (_p, { onEvent, runState }) => {
    if (runState.stopped) return;
    await clock.sleep(50);
    onEvent('result', { name: 'a', method: 'GET', status: 200, responseTime: 50, resolvedUrl: n++ < 3 ? 'http://localhost:9/x' : 'https://elsewhere.example.org/x', testResults: [] });
  };
  const report = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '30s' }), { now: clock.now, sleep: clock.sleep, runIteration }));
  assert.equal(report.stopReason, 'unconfirmed-host');
  assert.ok(report.totals.requests <= 6);
});

test('database requests are left out; a collection with none to load is refused', async () => {
  const db = { id: 'd', name: 'DB', request: { method: 'GET', requestType: 'sql', url: { raw: 'x' }, sql: { query: 'select 1' } } };
  const seen = [];
  const report = await load([req('a'), db], { users: 1, duration: '1s' }, { iteration: { seen } });
  assert.deepEqual([...new Set(seen.map(i => i.name))], ['a']);
  assert.match(report.warnings[0], /Left out.*DB/);
  await assert.rejects(load([db], { users: 1, duration: '1s' }), /no HTTP request/);
  await assert.rejects(lr.runLoad({ collection: { item: [req('a')] }, profile: { users: 1, duration: '1s' }, thresholds: { p95Ms: -1 } }), lr.LoadInputError);
  await assert.rejects(lr.runLoad({ profile: { users: 1, duration: '1s' } }), lr.LoadInputError);
});

test('noScripts strips scripts and assertions from what is run', async () => {
  const seen = [];
  const item = req('a', 'http://localhost:9/x', { event: [{ listen: 'prerequest', script: { exec: ['x'] } }], apilix: { assertions: [{ type: 'status', op: 'equals', value: 200 }] } });
  const report = await load([item], { users: 1, duration: '1s' }, { iteration: { seen } }, { noScripts: true });
  assert.deepEqual(seen[0].event, []);
  assert.deepEqual(seen[0].apilix.assertions, []);
  assert.ok(report.warnings.some(w => /off/.test(w)));
  const withScripts = [];
  await load([item], { users: 1, duration: '1s' }, { iteration: { seen: withScripts } });
  assert.ok(withScripts[0].event.length > 0);
});

// ─── Thresholds ─────────────────────────────────────────────────────────────────

test('thresholds: p95, max and error rate are judged on the report', async () => {
  const slow = (item) => item.name === 'slow' ? 900 : 100;
  const report = await load([req('fast'), req('slow')], { users: 2, duration: '6s' }, { iteration: { latency: slow, status: (i) => i.name === 'slow' ? 500 : 200 } }, { abortErrorRatePct: 0, thresholds: { p95Ms: 500, maxMs: 800, maxErrorRatePct: 10 } });
  assert.equal(report.thresholds.passed, false);
  assert.deepEqual(report.thresholds.breached.map(b => b.metric).sort(), ['errorRate', 'max', 'p95']);
  const fine = await load([req('a')], { users: 1, duration: '3s' }, {}, { thresholds: { p95Ms: 200, maxErrorRatePct: 1 } });
  assert.equal(fine.thresholds.passed, true);
  assert.equal(lr.normalizeThresholds(undefined), undefined);
  assert.equal(lr.normalizeThresholds({}), undefined);
  assert.throws(() => lr.normalizeThresholds({ maxErrorRatePct: 120 }), lr.LoadInputError);
  assert.throws(() => lr.normalizeThresholds({ p95Ms: 'abc' }), lr.LoadInputError);
});

// ─── With the real engine and a real server ─────────────────────────────────────

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(r => server.close(r)); }
}

test('real engine: virtual users load a local server, each iteration with its own variables', async () => {
  const seenN = [];
  let hits = 0;
  await withServer((q, res) => { hits++; seenN.push(new URL(q.url, 'http://x').searchParams.get('n')); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, async (base) => {
    const item = req('count', `${base}/x?n={{n}}`, { event: [{ listen: 'prerequest', script: { exec: ["const n = Number(apx.environment.get('n') || 0) + 1; apx.environment.set('n', String(n));"] } }] });
    const report = await lr.runLoad(payloadOf([item], { users: 3, duration: '1s' }, { environment: {} }), {});
    assert.equal(report.stopReason, 'completed');
    assert.equal(report.totals.requests, hits);
    assert.ok(hits >= 3, String(hits));
    assert.equal(report.statuses['200'], hits);
    assert.ok(seenN.every(n => n === '1'), `every iteration starts from a clean copy: ${[...new Set(seenN)]}`);
    assert.ok(report.latency.p50 >= 0 && report.latency.p95 >= report.latency.p50);
  });
});

test('real engine: a stop during the run ends it and keeps what was measured', async () => {
  await withServer((_q, res) => { res.end('ok'); }, async (base) => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 300);
    const t0 = Date.now();
    const report = await lr.runLoad(payloadOf([req('a', `${base}/x`)], { users: 2, duration: '30s' }), { signal: ctl.signal });
    assert.equal(report.stopReason, 'stopped');
    assert.ok(Date.now() - t0 < 5000);
    assert.ok(report.totals.requests > 0);
  });
});

// ─── The HTML report ────────────────────────────────────────────────────────────

test('HTML report: figures, charts, thresholds; names are escaped; no script', async () => {
  const { buildLoadReportHtml, lineChartSvg, downsample } = require('../src/load-report-html');
  const report = await load([req('<img src=x onerror=alert(1)>')], { users: 2, duration: '5s' }, { iteration: { latency: 120, status: 200 } }, { thresholds: { p95Ms: 50 } });
  const html = buildLoadReportHtml(report, { theme: 'light' });
  assert.match(html, /<body class="light">/);
  assert.match(html, /Load test <span class="badge failed">failed<\/span>/);
  assert.match(html, /p95 latency 12\d(\.\d)? ms is above the 50 ms limit/);
  assert.equal((html.match(/<svg /g) || []).length, 3);
  assert.ok(!html.includes('<img src=x'), 'a request name is escaped');
  assert.match(html, /&lt;img src=x onerror/);
  assert.ok(!/<script/i.test(html));
  assert.match(html, /Content-Security-Policy/);
  assert.match(buildLoadReportHtml({ ...report, thresholds: undefined }, { theme: 'nope' }), /<body class="dark">[\s\S]*badge passed/);
  assert.equal(lineChartSvg([], [{ key: 'p95Ms', label: 'x' }]), '');
  const long = Array.from({ length: 5000 }, (_, i) => ({ t: i, users: 1, requests: 1, errors: 0, avgMs: 1, p95Ms: i === 2500 ? 999 : 1, maxMs: 1 }));
  const small = downsample(long);
  assert.ok(small.length <= 600);
  assert.ok(small.some(p => p.p95Ms === 999), 'a spike survives the downsampling');
  assert.match(buildLoadReportHtml({ ...report, stopReason: 'circuit-breaker' }), /Stopped by the circuit breaker/);
});

test('review: host spellings that hide a public address are not "private"', () => {
  for (const h of ['134744072', '0x08080808', '2130706433x']) {
    assert.equal(lr.classifyHost(h), h === '2130706433x' ? 'private' : 'public', h);
  }
  assert.equal(lr.classifyHost('raspiweb2'), 'private');
  assert.equal(lr.hostOf('http://evil.com\\@localhost/'), 'evil.com');
  assert.equal(lr.classifyHost(lr.hostOf('http://evil.com\\@localhost/')), 'public');
  assert.equal(lr.hostOf('http://good.test\\x@y/'), 'good.test');
});

test('review: a latency threshold is breached when nothing answered', async () => {
  const clock = fakeClock();
  const runIteration = async (_p, { onEvent, runState }) => { if (runState.stopped) return; await clock.sleep(50); onEvent('result', { name: 'a', method: 'GET', error: 'ECONNREFUSED', resolvedUrl: 'http://localhost:9/x', testResults: [] }); };
  const report = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '2s' }, { abortErrorRatePct: 0, thresholds: { p95Ms: 500, maxMs: 900 } }), { now: clock.now, sleep: clock.sleep, runIteration }));
  assert.equal(report.thresholds.passed, false);
  assert.deepEqual(report.thresholds.breached.map(b => b.metric), ['p95', 'max']);
  assert.match(report.thresholds.breached[0].message, /No request got a response/);
});

test('review: a redirect or a script that lands on an unconfirmed host stops the load, by the first URL and the last', async () => {
  for (const data of [{ initialUrl: 'https://elsewhere.example.org/a', resolvedUrl: 'http://localhost:9/x' }, { initialUrl: 'http://localhost:9/x', resolvedUrl: 'https://elsewhere.example.org/a' }]) {
    const clock = fakeClock();
    const runIteration = async (_p, { onEvent, runState }) => { if (runState.stopped) return; await clock.sleep(50); onEvent('result', { name: 'a', method: 'GET', status: 200, responseTime: 50, testResults: [], ...data }); };
    const report = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '30s' }), { now: clock.now, sleep: clock.sleep, runIteration }));
    assert.equal(report.stopReason, 'unconfirmed-host');
  }
});

test('review: a request that answers after the report was built changes nothing', async () => {
  const clock = fakeClock();
  let late;
  const runIteration = async (_p, { onEvent, runState }) => {
    if (runState.stopped) return;
    await clock.sleep(50);
    onEvent('result', { name: 'a', method: 'GET', status: 200, responseTime: 50, resolvedUrl: 'http://localhost:9/x', testResults: [] });
    // a second request that hangs far beyond the drain window
    await clock.sleep(10 * 60 * 1000);
    late = () => onEvent('result', { name: 'a', method: 'GET', status: 200, responseTime: 50, resolvedUrl: 'http://localhost:9/x', testResults: [] });
    late();
  };
  const report = await clock.drive(lr.runLoad(payloadOf([req('a')], { users: 1, duration: '2s' }), { now: clock.now, sleep: clock.sleep, runIteration }));
  const before = JSON.stringify(report);
  assert.ok(report.warnings.some(w => /still running/.test(w)));
  await clock.drive((async () => { for (let i = 0; i < 5; i++) await clock.sleep(200000); })());
  assert.equal(JSON.stringify(report), before, 'the report does not move');
});

test('review: the real timer of the drain wait does not keep the process alive', async () => {
  await withServer((_q, res) => res.end('ok'), async (base) => {
    const t0 = Date.now();
    await lr.runLoad(payloadOf([req('a', `${base}/x`)], { users: 1, duration: '1s' }), {});
    assert.ok(Date.now() - t0 < 5000);
  });
});

test('onReady is called once the input and the guard-rails are settled, never for a refusal', async () => {
  const ready = [];
  await load([req('a')], { users: 2, duration: '1s' }, { options: { onReady: (info) => ready.push(info) } });
  assert.equal(ready.length, 1);
  assert.equal(ready[0].profile.maxUsers, 2);
  assert.deepEqual(ready[0].hosts, [{ host: 'localhost', kind: 'local' }]);
  const refused = [];
  await assert.rejects(load([req('a')], { users: 51, duration: '1s' }, { options: { onReady: (i) => refused.push(i) } }), lr.LoadGuardError);
  await assert.rejects(load([req('a')], { users: 0, duration: '1s' }, { options: { onReady: (i) => refused.push(i) } }), lr.LoadInputError);
  assert.equal(refused.length, 0);
});

test('the last, partly elapsed second is marked and left out of the curves', async () => {
  const { lineChartSvg } = require('../src/load-report-html');
  const report = await load([req('a')], { users: 2, duration: '3s' });
  const last = report.series[report.series.length - 1];
  assert.equal(last.partial, true);
  assert.ok(report.series.slice(0, -1).every(p => !p.partial));
  const lines = [{ key: 'requests', label: 'r' }];
  const full = lineChartSvg(report.series, lines);
  const without = lineChartSvg(report.series.slice(0, -1), lines);
  assert.equal(full, without, 'the partial point is not drawn');
  assert.equal(lineChartSvg([{ t: 0, users: 1, requests: 1, errors: 0, avgMs: 1, p95Ms: 1, maxMs: 1 }, { t: 1, users: 1, requests: 1, errors: 0, avgMs: 1, p95Ms: 1, maxMs: 1, partial: true }], lines), '');
});
