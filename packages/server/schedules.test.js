'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createScheduler, createCoreExecutor, createScheduleRouter, validateSchedule } = require('./schedules');

const collection = { info: { name: 'Shop' }, item: [{ id: 'r1', name: 'Ping', request: { method: 'GET', url: 'http://localhost/ping' } }] };
const sched = (extra = {}) => ({ id: 's1', name: 'Shop health', every: '10s', payload: { collection }, ...extra });
const failing = { iterations: [{ results: [{ name: 'Ping', method: 'GET', url: 'https://x/p?k=SECRET', status: 500, testResults: [{ name: 't', passed: false }] }] }] };

/** A scheduler whose clock and timers are ours, with a controllable `execute`. */
function harness(execute, extra = {}) {
  let t = 1000;
  const timers = [];
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; };
  const scheduler = createScheduler({
    execute, fetch, now: () => t, log: () => {},
    setTimer: (fn, ms) => { const x = { fn, ms, cleared: false }; timers.push(x); return x; },
    clearTimer: (x) => { x.cleared = true; },
    ...extra,
  });
  const live = () => timers.filter(x => !x.cleared);
  const fire = async () => { const x = live().pop(); t += x.ms; x.cleared = true; x.fn(); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
  return { scheduler, calls, timers, live, fire, advance: (ms) => { t += ms; } };
}

describe('validateSchedule', () => {
  const bad = (raw, re) => assert.throws(() => validateSchedule(raw, 0), re);
  it('accepts a complete schedule and normalises it', () => {
    const v = validateSchedule(sched({ alerts: { webhooks: [{ url: 'https://hooks.example/x' }], repeatEvery: '1h' } }), 0);
    assert.equal(v.everyMs, 10000);
    assert.deepEqual(v.alerts.webhooks, [{ url: 'https://hooks.example/x', format: 'generic' }]);
    assert.equal(v.alerts.repeatEveryMs, 3600000);
    assert.equal(v.alerts.onRecovery, true);
  });
  it('rejects bad input with a message naming the field', () => {
    bad(null, /must be an object/);
    bad(sched({ id: '../x' }), /id must be/);
    bad(sched({ name: '  ' }), /name is required/);
    bad(sched({ every: '5s' }), /between 10s and 7d/);
    bad(sched({ payload: {} }), /payload.collection or .*payload.flow is required/);
    bad(sched({ alerts: { webhooks: [{ url: 'http://evil.example/x' }] } }), /must be https/);
    bad(sched({ alerts: { webhooks: [{ url: 'https://a.test', format: 'sms' }] } }), /format must be/);
    bad(sched({ alerts: { alertAfter: 0 } }), /alertAfter/);
    bad(sched({ alerts: { webhooks: Array(6).fill({ url: 'https://a.test' }) } }), /at most 5/);
  });
  it('never puts a webhook URL in an error message', () => {
    try { validateSchedule(sched({ alerts: { webhooks: [{ url: 'http://secret.example/token123' }] } }), 0); assert.fail('should throw'); }
    catch (e) { assert.ok(!/token123|secret\.example/.test(e.message)); }
  });
});

describe('scheduler', () => {
  it('runs when the timer fires, re-arms, and keeps a history without webhook URLs', async () => {
    const h = harness(async () => ({ exitCode: 0, report: { iterations: [] } }));
    h.scheduler.sync([sched({ alerts: { webhooks: [{ url: 'https://hooks.example/SECRETPATH' }] } })]);
    assert.equal(h.live().length, 1);
    assert.equal(h.live()[0].ms, 10000);
    await h.fire();
    const [s] = h.scheduler.status();
    assert.equal(s.history.length, 1);
    assert.equal(s.history[0].status, 'pass');
    assert.equal(h.live().length, 1, 'armed again');
    assert.ok(!JSON.stringify(h.scheduler.status()).includes('SECRETPATH'));
    assert.deepEqual(s.webhooks, [{ format: 'generic', host: 'hooks.example' }]);
  });

  it('alerts once when it starts failing, then on recovery', async () => {
    let code = 1;
    const h = harness(async () => ({ exitCode: code, report: code ? failing : { iterations: [] } }));
    h.scheduler.sync([sched({ alerts: { webhooks: [{ url: 'https://hooks.example/x' }] } })]);
    await h.fire(); await h.fire();
    assert.equal(h.calls.length, 1);
    assert.ok(!JSON.stringify(h.calls[0].body).includes('SECRET'), 'query string is dropped');
    code = 0; await h.fire();
    assert.equal(h.calls.length, 2);
    assert.equal(h.scheduler.status()[0].alertState.status, 'pass');
  });

  it('a run that throws is an error outcome, not a crash', async () => {
    const h = harness(async () => { throw new Error('boom'); });
    h.scheduler.sync([sched()]);
    await h.fire();
    const [s] = h.scheduler.status();
    assert.equal(s.history[0].status, 'error');
    assert.equal(s.history[0].message, 'boom');
    assert.equal(h.live().length, 1);
  });

  it('keeps alert state and history when the list is sent again; an edit of the schedule does not reset it', async () => {
    const h = harness(async () => ({ exitCode: 1, report: failing }));
    h.scheduler.sync([sched()]);
    await h.fire();
    h.scheduler.sync([sched({ name: 'Renamed' })]);
    const [s] = h.scheduler.status();
    assert.equal(s.name, 'Renamed');
    assert.equal(s.history.length, 1);
    assert.equal(s.alertState.status, 'fail');
  });

  it('changing the interval re-arms with the new one; disabling stops the timer; removing forgets it', () => {
    const h = harness(async () => ({ exitCode: 0 }));
    h.scheduler.sync([sched()]);
    h.scheduler.sync([sched({ every: '1m' })]);
    assert.equal(h.live().length, 1);
    assert.equal(h.live()[0].ms, 60000);
    h.scheduler.sync([sched({ every: '1m', enabled: false })]);
    assert.equal(h.live().length, 0);
    assert.equal(h.scheduler.status()[0].nextRunAt, null);
    h.scheduler.sync([]);
    assert.equal(h.scheduler.status().length, 0);
  });

  it('removing a schedule that is running stops its run', async () => {
    let seen;
    let release;
    const h = harness((_p, { runState }) => { seen = runState; return new Promise(r => { release = r; }); });
    h.scheduler.sync([sched()]);
    assert.equal(h.scheduler.runNow('s1'), 'started');
    h.scheduler.sync([]);
    assert.equal(seen.stopped, true);
    release({ exitCode: 0 });
    await new Promise(r => setImmediate(r));
    assert.equal(h.live().length, 0, 'a removed schedule is not re-armed');
  });

  it('runNow refuses an unknown or running schedule, and does not move the next scheduled run', async () => {
    let release;
    const h = harness(() => new Promise(r => { release = r; }));
    h.scheduler.sync([sched()]);
    const next = h.scheduler.status()[0].nextRunAt;
    assert.equal(h.scheduler.runNow('nope'), 'unknown');
    assert.equal(h.scheduler.runNow('s1'), 'started');
    assert.equal(h.scheduler.runNow('s1'), 'running');
    h.advance(3000);
    release({ exitCode: 0 });
    await new Promise(r => setImmediate(r));
    const [s] = h.scheduler.status();
    assert.equal(s.history[0].manual, true);
    assert.equal(s.nextRunAt, next);
  });

  it('only runs maxConcurrent schedules at once; the others try again shortly', async () => {
    let active = 0; let peak = 0; const releases = [];
    const h = harness(() => { active++; peak = Math.max(peak, active); return new Promise(r => releases.push(() => { active--; r({ exitCode: 0 }); })); }, { maxConcurrent: 1 });
    h.scheduler.sync([sched({ id: 'a' }), sched({ id: 'b', name: 'B' })]);
    const timers = h.live();
    timers.forEach(x => { x.cleared = true; x.fn(); });
    await new Promise(r => setImmediate(r));
    assert.equal(peak, 1);
    assert.ok(h.live().some(x => x.ms === 5000), 'the second one is retried in 5 s');
    releases.forEach(r => r());
  });

  it('manual runs obey the concurrency cap too', async () => {
    const releases = [];
    const h = harness(() => new Promise(r => releases.push(() => r({ exitCode: 0 }))), { maxConcurrent: 2 });
    h.scheduler.sync(['a', 'b', 'c'].map(id => sched({ id, name: id })));
    assert.deepEqual(['a', 'b', 'c'].map(id => h.scheduler.runNow(id)), ['started', 'started', 'busy']);
    releases[0]();
    await new Promise(r => setImmediate(r));
    assert.equal(h.scheduler.runNow('c'), 'started');
    releases.forEach(r => r());
  });

  it('refuses the whole list when one entry is invalid, and changes nothing', () => {
    const h = harness(async () => ({ exitCode: 0 }));
    h.scheduler.sync([sched()]);
    assert.throws(() => h.scheduler.sync([sched({ id: 'ok2' }), sched({ id: 'x', every: 'soon' })]), /every/);
    assert.deepEqual(h.scheduler.status().map(s => s.id), ['s1']);
    assert.throws(() => h.scheduler.sync([sched(), sched()]), /used twice/);
  });

  it('stop() clears timers and ends running runs', () => {
    const h = harness(async () => ({ exitCode: 0 }));
    h.scheduler.sync([sched()]);
    h.scheduler.stop();
    assert.equal(h.live().length, 0);
    assert.deepEqual(h.scheduler.sync([sched()]), []);
  });
});

describe('createCoreExecutor', () => {
  const core = require('@apilix/core');
  const execute = createCoreExecutor({ prepareCollectionRun: core.prepareCollectionRun, executePreparedCollectionRun: core.executePreparedCollectionRun });

  function withTarget(status, fn) {
    const srv = http.createServer((_q, r) => { r.statusCode = status; r.end('{"ok":true}'); });
    return new Promise((resolve, reject) => srv.listen(0, '127.0.0.1', async () => {
      try { resolve(await fn(`http://127.0.0.1:${srv.address().port}`)); } catch (e) { reject(e); } finally { srv.close(); }
    }));
  }
  const payload = (url, tests = true) => ({
    collection: { info: { name: 'C' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url }, event: tests ? [{ listen: 'test', script: { exec: ["apx.test('is 200', () => apx.expect(apx.response.code).to.equal(200));"] } }] : [] }] },
  });

  it('exit 0 when the tests pass, 1 when one fails', async () => {
    await withTarget(200, async (base) => assert.equal((await execute(payload(base), { runState: {} })).exitCode, 0));
    await withTarget(500, async (base) => {
      const r = await execute(payload(base), { runState: {} });
      assert.equal(r.exitCode, 1);
      assert.equal(r.report.iterations[0].results.length, 1);
    });
  });

  it('exit 2 with a message when the run cannot be prepared', async () => {
    const r = await execute({ collection: { info: { name: 'C' }, item: [] } }, { runState: {} });
    assert.equal(r.exitCode, 2);
    assert.ok(r.message);
  });
});

describe('/api/schedules', () => {
  async function withApi(fn) {
    const h = harness(async () => ({ exitCode: 0, report: { iterations: [] } }));
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use('/api/schedules', createScheduleRouter(h.scheduler));
    app.use((err, _q, res, _n) => res.status(500).json({ error: err.message }));
    const srv = http.createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}/api/schedules`;
    try { await fn(base, h); } finally { srv.close(); }
  }
  const call = async (url, method, body) => {
    const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };

  it('PUT replaces the list, GET reads it, POST runs now', async () => {
    await withApi(async (base, h) => {
      let r = await call(base, 'PUT', { schedules: [sched()] });
      assert.equal(r.status, 200);
      assert.equal(r.body.schedules[0].id, 's1');
      r = await call(base, 'GET');
      assert.equal(r.body.schedules.length, 1);
      r = await call(`${base}/s1/run`, 'POST');
      assert.equal(r.status, 202);
      await new Promise(x => setImmediate(x)); await new Promise(x => setImmediate(x));
      assert.equal(h.scheduler.status()[0].history.length, 1);
      r = await call(`${base}/nope/run`, 'POST');
      assert.equal(r.status, 404);
    });
  });

  it('answers 400 for an invalid list, without echoing a webhook URL', async () => {
    await withApi(async (base) => {
      const r = await call(base, 'PUT', { schedules: [sched({ alerts: { webhooks: [{ url: 'http://leak.example/tok' }] } })] });
      assert.equal(r.status, 400);
      assert.ok(!/leak\.example|tok/.test(r.body.error.replace('webhooks', '')));
      assert.equal((await call(base, 'PUT', {})).status, 400);
    });
  });

  describe('with a data source', () => {
    const core = require('@apilix/core');
    const execute = createCoreExecutor({ prepareCollectionRun: core.prepareCollectionRun, executePreparedCollectionRun: core.executePreparedCollectionRun });
    const seen = [];
    const withSource = (loadDataSource) => createCoreExecutor({ prepareCollectionRun: core.prepareCollectionRun, executePreparedCollectionRun: core.executePreparedCollectionRun, loadDataSource });
    const target = (base) => ({ collection: { info: { name: 'C' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url: `${base}/u/{{id}}` } }] }, dataSource: { type: 'database', connectionId: 'db', mode: 'query', sql: 'x' } });

    it('reads the rows again at every run and runs one iteration per row', async () => {
      let reads = 0;
      const exec = withSource(async () => { reads++; return [{ id: '1' }, { id: '2' }, { id: '3' }]; });
      await new Promise((resolve, reject) => {
        const srv = http.createServer((q, r) => { seen.push(q.url); r.end('{}'); });
        srv.listen(0, '127.0.0.1', async () => {
          try {
            const base = `http://127.0.0.1:${srv.address().port}`;
            const a = await exec(target(base), { runState: {} });
            const b = await exec(target(base), { runState: {} });
            assert.equal(a.exitCode, 0);
            assert.equal(a.report.iterations.length, 3);
            assert.equal(b.report.iterations.length, 3);
            assert.equal(reads, 2);
            assert.deepEqual(seen.slice(0, 3), ['/u/1', '/u/2', '/u/3']);
            resolve();
          } catch (e) { reject(e); } finally { srv.close(); }
        });
      });
    });

    it('exit 2 with the reason when the rows cannot be read', async () => {
      const exec = withSource(async () => { throw new Error('connection refused'); });
      const r = await exec(target('http://127.0.0.1:1'), { runState: {} });
      assert.equal(r.exitCode, 2);
      assert.match(r.message, /connection refused/);
    });

    it('ignores a dataSource when the executor cannot load one', async () => {
      const r = await execute({ ...target('http://127.0.0.1:1') }, { runState: {} });
      assert.notEqual(r.exitCode, undefined);
    });
  });
});

describe('a schedule that runs a flow', () => {
  const core = require('@apilix/core');
  const execute = createCoreExecutor({ executePreparedFlowRun: core.executePreparedFlowRun });
  const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
  const flow = (end = 'success') => ({ id: 'f', name: 'F', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'who', value: 'ada' }] }), n('a', 'request', { collectionId: 'c', requestId: 'r', name: 'A' }), n('e', 'end', { status: end, message: 'the end' })], edges: [{ id: '1', from: 's', out: 'next', to: 'a' }, { id: '2', from: 'a', out: 'success', to: 'e' }] });
  const payload = (url, end) => ({ flow: flow(end), collections: [{ _id: 'c', info: { name: 'C' }, item: [{ id: 'r', name: 'A', request: { method: 'GET', url: { raw: `${url}/{{who}}` } } }] }], inputs: { who: 'bob' } });

  it('is checked before it is kept', () => {
    const at = (p) => () => validateSchedule({ id: 's', name: 'S', every: '1m', payload: p }, 0);
    assert.doesNotThrow(at(payload('http://x')));
    assert.throws(at({ ...payload('http://x'), collection }), /only one can be run/);
    assert.throws(at({ ...payload('http://x'), secretKeys: 'token' }), /payload\.secretKeys must be/);
    assert.throws(at({}), /collection or .*flow is required/);
  });

  it('does not call the AI, but uses a saved answer', async () => {
    const execute = createCoreExecutor({ executePreparedFlowRun: core.executePreparedFlowRun });
    const f = (data) => ({ id: 'f', name: 'F', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'k', prompt: 'x', ...data })], edges: [{ id: '1', from: 's', out: 'next', to: 'i' }] });
    const live = await execute({ flow: f({}), collections: [] }, { runState: {} });
    assert.equal(live.exitCode, 2);
    assert.match(live.message, /This schedule is not allowed to/);
    assert.equal((await execute({ flow: f({ mode: 'saved', saved: 'yes' }), collections: [] }, { runState: {} })).exitCode, 0);
  });

  it('calls the AI when the schedule allows it, as the settings are at each run', async () => {
    let ai = { aiFn: async () => ({ answer: 'bug', model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, sent: {} }) };
    const execute = createCoreExecutor({ executePreparedFlowRun: core.executePreparedFlowRun, flowAi: () => ai });
    const p = { flow: { id: 'f', name: 'F', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'k', prompt: 'x' })], edges: [{ id: '1', from: 's', out: 'next', to: 'i' }] }, collections: [] };
    const allowed = await execute(p, { runState: {}, allowAi: true });
    assert.deepEqual([allowed.exitCode, allowed.report.ai.calls], [0, 1]);
    assert.equal((await execute({ ...p, allowAi: true }, { runState: {} })).exitCode, 2); // the payload does not decide
    ai = { aiUnavailable: 'It is off' };
    assert.match((await execute(p, { runState: {}, allowAi: true })).message, /It is off/);
    // only the machine that holds the key can allow it
    const seen = [];
    const h = harness(async (_payload, options) => { seen.push(options.allowAi); return { exitCode: 0 }; });
    for (const mayAllowAi of [true, false]) {
      h.scheduler.sync([sched({ allowAi: true })], { mayAllowAi });
      h.scheduler.runNow('s1');
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(seen, [true, 'remote']);
    assert.match((await execute(p, { runState: {}, allowAi: 'remote' })).message, /Only the computer that runs/);
    // nor may another one start it
    h.scheduler.sync([sched({ allowAi: true })], { mayAllowAi: true });
    assert.equal(h.scheduler.runNow('s1', { mayCallAi: false }), 'refused');
    assert.equal(seen.length, 2);
    h.scheduler.sync([sched()]);
    assert.equal(h.scheduler.runNow('s1', { mayCallAi: false }), 'started');
    h.scheduler.stop();
  });

  it('passes or fails as the flow does, with its inputs', async () => {
    const hits = [];
    const srv = http.createServer((q, r) => { hits.push(q.url); r.end('{}'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${srv.address().port}`;
      assert.equal((await execute(payload(base), { runState: {} })).exitCode, 0);
      const bad = await execute(payload(base, 'failure'), { runState: {} });
      assert.deepEqual([bad.exitCode, bad.stopped, bad.report.kind, bad.report.message], [1, false, 'flow', 'the end']);
      assert.deepEqual(hits, ['/bob', '/bob']);
      const lost = await execute({ ...payload(base), collections: [] }, { runState: {} });
      assert.equal(lost.exitCode, 2);
      assert.match(lost.message, /no longer exists/);
      assert.equal((await execute(payload(base), { runState: { stopped: true } })).stopped, true);
    } finally { srv.closeAllConnections(); srv.close(); }
  });

  it('what an input with the name of a secret was given is not in the failed requests an alert names', async () => {
    const { summarizeOutcome } = require('@apilix/core/monitor-alerts');
    const p = JSON.parse(JSON.stringify(payload('http://127.0.0.1:1')).replaceAll('who', 'password'));
    p.inputs.password = 'hunter22';
    p.collections[0].item[0].name = 'Sign in';
    const out = await execute(p, { runState: {} });
    const outcome = summarizeOutcome(out.report, out.exitCode, out.message);
    assert.deepEqual([outcome.status, outcome.failures.length, outcome.failures[0].request], ['fail', 1, 'Sign in']);
    assert.ok(outcome.failures[0].url.startsWith('http://127.0.0.1:1/'));
    assert.ok(!JSON.stringify(outcome).includes('hunter22'), JSON.stringify(outcome));
  });

  it('a run cut before its end leaves no result and sends no alert', async () => {
    const h = harness(async () => ({ exitCode: 1, stopped: true, report: { kind: 'flow' } }));
    h.scheduler.sync([sched({ alerts: { webhooks: [{ url: 'https://hooks.example/x' }] } })]);
    await h.fire();
    const [status] = h.scheduler.status();
    assert.deepEqual([status.history, status.running, status.alertState.status, h.calls], [[], false, 'unknown', []]);
    assert.equal(h.live().length, 1); // and the next one is planned
  });
});
