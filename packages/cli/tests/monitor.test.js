'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');
const {
  parseInterval, loadMonitorConfig, summarizeOutcome, decideAlert, buildPayload, sendWebhook, runMonitor,
} = require('../src/monitor');

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-monitor-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd, extra = {}) {
  const out = []; const err = [];
  return { cwd, ...extra, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const statusTest = [{ listen: 'test', script: { exec: ["apx.test('is 200', () => apx.expect(apx.response.code).to.equal(200));"] } }];

async function withApi(fn) {
  const state = { status: 200 };
  const server = http.createServer((req, res) => { res.writeHead(state.status); res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, state); }
  finally { await new Promise(r => server.close(r)); }
}

async function setup(dir, base, extraConfig = {}) {
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({
    info: { name: 'C', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [{ id: 'r1', name: 'Health', request: { method: 'GET', url: { raw: `${base}/health?token=SECRET-QUERY` } }, event: statusTest }],
  }));
  await fs.writeFile(path.join(dir, 'monitor.json'), JSON.stringify({
    outDir: 'out',
    targets: [{ name: 'health', collection: 'c.json', every: '10s' }],
    ...extraConfig,
  }));
}

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

// ─── configuration ───────────────────────────────────────────────────────────

test('parseInterval: units, bounds and junk', () => {
  assert.equal(parseInterval('30s'), 30000);
  assert.equal(parseInterval('15m'), 900000);
  assert.equal(parseInterval('2h'), 7200000);
  assert.equal(parseInterval('1d'), 86400000);
  for (const bad of ['', '5s', '8d', '15', 'm', '1.5h', '-5m', '1e3s', ' ', '9'.repeat(7) + 's']) assert.throws(() => parseInterval(bad), /Invalid interval/, bad);
});

test('loadMonitorConfig: JSON or YAML, paths resolved next to the file, defaults', () => {
  const cfg = loadMonitorConfig('targets:\n  - name: api\n    collection: ./c.json\n    environment: env.json\n    tags: [smoke]\n', 'm.yaml', '/base', {});
  assert.equal(cfg.targets[0].collection, path.resolve('/base', 'c.json'));
  assert.equal(cfg.targets[0].environment, path.resolve('/base', 'env.json'));
  assert.equal(cfg.targets[0].everyMs, 900000);
  assert.equal(cfg.outDir, path.resolve('/base', 'monitor-reports'));
  assert.equal(cfg.keepReports, 20);
  assert.deepEqual(cfg.alerts.webhooks, []);
  assert.equal(cfg.alerts.alertAfter, 1);
  assert.equal(cfg.alerts.onRecovery, true);
});

test('loadMonitorConfig: rejects what cannot work, with a message that names the field', () => {
  const t = (c, env) => () => loadMonitorConfig(JSON.stringify(c), 'm.json', '/b', env || {});
  const ok = { name: 'a', collection: 'c.json' };
  assert.throws(() => loadMonitorConfig('{ nope', 'm.json', '/b'), /neither valid JSON nor valid YAML/);
  assert.throws(t({}), /"targets" must be a non-empty list/);
  assert.throws(t({ targets: [{ collection: 'c.json' }] }), /targets\[0\]\.name is required/);
  assert.throws(t({ targets: [{ name: '../x', collection: 'c.json' }] }), /letters, digits/);
  assert.throws(t({ targets: [ok, { ...ok, name: 'A' }] }), /used twice/);
  assert.throws(t({ targets: [{ name: 'a' }] }), /collection is required/);
  assert.throws(t({ targets: [{ ...ok, every: '1s' }] }), /between 10s and 7d/);
  assert.throws(t({ targets: [ok], alerts: { alertAfter: 0 } }), /alertAfter/);
  assert.throws(t({ targets: [ok], alerts: { webhooks: [{ url: 'http://example.com/x' }] } }), /must be https/);
  assert.throws(t({ targets: [ok], alerts: { webhooks: [{ url: 'https://a.test', urlEnv: 'X' }] } }), /not both/);
  assert.throws(t({ targets: [ok], alerts: { webhooks: [{ urlEnv: 'HOOK' }] } }), /HOOK is not set/);
  assert.throws(t({ targets: [ok], alerts: { webhooks: [{ url: 'https://a.test', format: 'sms' }] } }), /generic, slack or teams/);
  // http is fine on localhost, and a URL can come from the environment
  assert.equal(t({ targets: [ok], alerts: { webhooks: [{ url: 'http://127.0.0.1:9/x' }] } })().alerts.webhooks.length, 1);
  assert.equal(t({ targets: [ok], alerts: { webhook: { urlEnv: 'HOOK', format: 'slack' } } }, { HOOK: 'https://hooks.test/s' })().alerts.webhooks[0].url, 'https://hooks.test/s');
});

// ─── outcome and alert decision ──────────────────────────────────────────────

test('summarizeOutcome masks credentials, drops query strings and bounds the lists', () => {
  const results = Array.from({ length: 15 }, (_, i) => ({
    requestId: `r${i}`, name: `Req ${i}`, method: 'GET', url: `https://api.test/x/${i}?api_key=QUERY-SECRET`, status: 500,
    error: 'upstream said api_key=ERR-SECRET', testResults: [{ name: 'is ok', passed: false }],
  }));
  const out = summarizeOutcome({ iterations: [{ iteration: 1, results: [...results, { name: 'fine', method: 'GET', url: 'u', status: 200, testResults: [{ name: 't', passed: true }] }] }] }, 1);
  assert.equal(out.status, 'fail');
  assert.equal(out.requests, 16);
  assert.equal(out.failedRequests, 15);
  assert.equal(out.failures.length, 10);
  const text = JSON.stringify(out);
  assert.ok(!text.includes('QUERY-SECRET') && !text.includes('ERR-SECRET'), text.slice(0, 400));
  assert.equal(out.failures[0].url, 'https://api.test/x/0');
  assert.deepEqual(out.failures[0].failedTests, ['is ok']);
});

test('summarizeOutcome: exit codes map to pass, fail (also budget) and error', () => {
  assert.equal(summarizeOutcome({ iterations: [] }, 0).status, 'pass');
  assert.equal(summarizeOutcome({ iterations: [] }, 3).status, 'fail');
  assert.match(summarizeOutcome({ iterations: [] }, 3).message, /budget/);
  const e = summarizeOutcome(undefined, 2, 'Unable to read collection');
  assert.equal(e.status, 'error');
  assert.equal(e.message, 'Unable to read collection');
});

test('decideAlert: one alert per failure, none while it keeps failing, one on recovery', () => {
  const rules = { alertAfter: 1, onRecovery: true };
  const fail = { status: 'fail' }; const pass = { status: 'pass' };
  let s; let d;
  d = decideAlert(undefined, pass, rules, 1); assert.equal(d.kind, null); s = d.state;
  d = decideAlert(s, fail, rules, 2); assert.equal(d.kind, 'failing'); s = d.state;
  d = decideAlert(s, fail, rules, 3); assert.equal(d.kind, null); s = d.state;
  d = decideAlert(s, { status: 'error' }, rules, 4); assert.equal(d.kind, null, 'a fail turning into an error is not a new incident'); s = d.state;
  assert.equal(s.consecutive, 3);
  assert.equal(s.since, 2);
  d = decideAlert(s, pass, rules, 5); assert.equal(d.kind, 'recovered'); s = d.state;
  d = decideAlert(s, pass, rules, 6); assert.equal(d.kind, null);
});

test('decideAlert: alertAfter waits for consecutive failures, a blip is silent; first-ever failure alerts', () => {
  const rules = { alertAfter: 3, onRecovery: true };
  const fail = { status: 'fail' }; const pass = { status: 'pass' };
  let d = decideAlert(undefined, fail, rules, 1); assert.equal(d.kind, null);
  d = decideAlert(d.state, fail, rules, 2); assert.equal(d.kind, null);
  d = decideAlert(d.state, pass, rules, 3); assert.equal(d.kind, null, 'never alerted, so no recovery message');
  d = decideAlert(d.state, fail, rules, 4); d = decideAlert(d.state, fail, rules, 5);
  d = decideAlert(d.state, fail, rules, 6); assert.equal(d.kind, 'failing');
  assert.equal(decideAlert(undefined, fail, { alertAfter: 1, onRecovery: true }, 1).kind, 'failing');
});

test('decideAlert: repeatEvery reminds, onRecovery:false stays quiet', () => {
  const rules = { alertAfter: 1, onRecovery: false, repeatEveryMs: 1000 };
  let d = decideAlert(undefined, { status: 'fail' }, rules, 0);
  d = decideAlert(d.state, { status: 'fail' }, rules, 500); assert.equal(d.kind, null);
  d = decideAlert(d.state, { status: 'fail' }, rules, 1000); assert.equal(d.kind, 'still-failing');
  d = decideAlert(d.state, { status: 'pass' }, rules, 1100); assert.equal(d.kind, null);
});

// ─── payloads and delivery ───────────────────────────────────────────────────

const event = (kind = 'failing') => ({
  kind, target: 'health', at: Date.UTC(2026, 0, 2), consecutive: 2, failingSince: Date.UTC(2026, 0, 1),
  outcome: { status: 'fail', requests: 3, failedRequests: 1, failures: [{ request: 'Health', method: 'GET', url: 'https://x/h', status: 503, failedTests: ['is 200'] }] },
});

test('payload formats', () => {
  const g = buildPayload('generic', event());
  assert.equal(g.event, 'failing');
  assert.equal(g.failedRequests, 1);
  assert.match(g.text, /health is failing/);
  assert.match(g.text, /GET https:\/\/x\/h \(Health\) — 503; failed: is 200/);
  assert.deepEqual(Object.keys(buildPayload('slack', event())), ['text']);
  assert.equal(buildPayload('teams', event('recovered')).summary, 'health is back to normal');
  assert.match(buildPayload('slack', event('recovered')).text, /failing since 2026-01-01/);
});

test('sendWebhook: success, HTTP error and network error, never leaking the URL', async () => {
  const hook = { url: 'https://hooks.test/SECRET-TOKEN', format: 'generic' };
  assert.deepEqual(await sendWebhook(hook, event(), async () => ({ ok: true, status: 200 })), { ok: true });
  assert.deepEqual(await sendWebhook(hook, event(), async () => ({ ok: false, status: 502 })), { ok: false, error: 'HTTP 502' });
  const r = await sendWebhook(hook, event(), async () => { throw new Error('connect ECONNREFUSED https://hooks.test/SECRET-TOKEN'); });
  assert.deepEqual(r, { ok: false, error: 'request failed' });
});

// ─── end to end ──────────────────────────────────────────────────────────────

test('monitor --once: pass exits 0 and keeps the report and the state', async () => {
  await withApi(async (base) => withDir(async (dir) => {
    await setup(dir, base);
    const io = makeIo(dir);
    assert.equal(await runCli(['monitor', 'monitor.json', '--once'], io), 0);
    const reports = (await fs.readdir(path.join(dir, 'out', 'health'))).filter(n => n.endsWith('.json'));
    assert.equal(reports.length, 1);
    const state = await readJson(path.join(dir, 'out', 'monitor-state.json'));
    assert.equal(state.targets.health.status, 'pass');
    assert.match(io.err(), /health: pass/);
  }));
});

test('monitor --once: a failure alerts once, stays quiet while failing, then reports the recovery', async () => {
  await withApi(async (base, api) => withDir(async (dir) => {
    await setup(dir, base, { alerts: { webhooks: [{ url: 'http://127.0.0.1:9/hook', format: 'generic' }] } });
    const sent = [];
    const fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
    const once = () => runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { fetch }));

    assert.equal(await once(), 0); assert.equal(sent.length, 0);
    api.status = 500;
    assert.equal(await once(), 1); assert.equal(sent.length, 1);
    assert.equal(sent[0].event, 'failing');
    assert.equal(sent[0].failures[0].url, `${base}/health`, 'the query string with the token is not sent');
    assert.ok(!JSON.stringify(sent[0]).includes('SECRET-QUERY'));
    assert.equal(await once(), 1); assert.equal(sent.length, 1, 'still failing: no second alert');
    api.status = 200;
    assert.equal(await once(), 0); assert.equal(sent.length, 2);
    assert.equal(sent[1].event, 'recovered');
    assert.equal(await once(), 0); assert.equal(sent.length, 2);
  }));
});

test('monitor: a webhook that fails is retried on the next run and never printed', async () => {
  await withApi(async (base, api) => withDir(async (dir) => {
    await setup(dir, base, { alerts: { webhooks: [{ url: 'https://hooks.test/SECRET-TOKEN' }] } });
    api.status = 500;
    let up = false; let calls = 0;
    const fetch = async () => { calls++; if (!up) throw new Error('down https://hooks.test/SECRET-TOKEN'); return { ok: true, status: 200 }; };
    const io1 = makeIo(dir, { fetch });
    assert.equal(await runCli(['monitor', 'monitor.json', '--once'], io1), 1);
    assert.match(io1.err(), /not delivered/);
    assert.ok(!io1.err().includes('SECRET-TOKEN'));
    up = true;
    await runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { fetch }));
    assert.equal(calls, 2, 'the alert was sent again once the webhook was back');
  }));
});

test('monitor: an unusable collection is an error, reported once, not a crash', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'monitor.json'), JSON.stringify({
      outDir: 'out', targets: [{ name: 'broken', collection: 'missing.json' }], alerts: { webhooks: [{ url: 'http://127.0.0.1:9/h' }] },
    }));
    const sent = [];
    const fetch = async (u, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
    assert.equal(await runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { fetch })), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 'error');
    assert.match(sent[0].message, /collection/i);
  });
});

test('monitor: keepReports prunes old reports; usage errors exit 2', async () => {
  await withApi(async (base) => withDir(async (dir) => {
    await setup(dir, base, { keepReports: 2 });
    const clock = { t: Date.UTC(2026, 0, 1) };
    const hooks = { now: () => (clock.t += 5000) };
    for (let i = 0; i < 4; i++) await runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { monitor: hooks }));
    assert.equal((await fs.readdir(path.join(dir, 'out', 'health'))).length, 2);
    const io = makeIo(dir);
    assert.equal(await runCli(['monitor', 'nope.json', '--once'], io), 2);
    assert.match(io.err(), /monitor configuration/);
  }));
});

test('runMonitor loop: each target runs on its own interval until told to stop', async () => {
  await withDir(async (dir) => {
    const config = {
      outDir: dir, keepReports: 5, alerts: { webhooks: [], alertAfter: 1, onRecovery: true },
      targets: [{ name: 'fast', collection: 'c', everyMs: 10000 }, { name: 'slow', collection: 'c', everyMs: 30000 }],
    };
    let t = 0; const ran = []; let sleeps = 0;
    const deps = {
      now: () => t,
      sleep: async (ms) => { sleeps++; t += ms; },
      fetch: async () => ({ ok: true }),
      log: () => {},
      runRun: async (argv) => {
        ran.push(`${argv[1] === 'c' ? 'x' : argv[1]}@${t}`);
        await fs.writeFile(argv[argv.indexOf('--out') + 1], JSON.stringify({ iterations: [] }));
        return { exitCode: 0, stderr: '' };
      },
    };
    await runMonitor(config, deps, { shouldStop: () => t >= 60000 });
    assert.equal(ran.filter(r => r.startsWith('x')).length, ran.length);
    const state = await readJson(path.join(dir, 'monitor-state.json'));
    assert.ok(state.targets.fast && state.targets.slow);
    // fast: 0,10,20,...; slow: 0,30,60 -> over 60s the fast one ran about twice as much as three times the slow one
    assert.ok(ran.length >= 8 && ran.length <= 10, `ran ${ran.length} times`);
    assert.ok(sleeps > 0);
  });
});

test('with several webhooks, only the ones that missed an alert get it again', async () => {
  await withApi(async (base, api) => withDir(async (dir) => {
    await setup(dir, base, { alerts: { webhooks: [{ url: 'https://one.test/h' }, { url: 'https://two.test/h' }] } });
    api.status = 500;
    const calls = []; let twoUp = false;
    const fetch = async (url, init) => {
      const host = new URL(url).hostname;
      calls.push(`${host} ${JSON.parse(init.body).event}`);
      if (host === 'two.test' && !twoUp) throw new Error('down');
      return { ok: true, status: 200 };
    };
    const once = () => runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { fetch }));
    await once();
    assert.deepEqual(calls, ['one.test failing', 'two.test failing']);
    await once(); // still failing, one.test already has it
    assert.deepEqual(calls.slice(2), ['two.test failing']);
    twoUp = true;
    await once();
    assert.deepEqual(calls.slice(3), ['two.test failing']);
    await once();
    assert.equal(calls.length, 4, 'delivered everywhere: nothing more is sent');
  }));
});

test('a new failure is announced even when the previous recovery was never delivered', async () => {
  await withApi(async (base, api) => withDir(async (dir) => {
    await setup(dir, base, { alerts: { webhooks: [{ url: 'https://hooks.test/h' }] } });
    const events = []; let up = true;
    const fetch = async (url, init) => { const e = JSON.parse(init.body).event; if (!up) throw new Error('down'); events.push(e); return { ok: true, status: 200 }; };
    const once = () => runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { fetch }));
    api.status = 500; await once();
    assert.deepEqual(events, ['failing']);
    api.status = 200; up = false; await once(); // recovery cannot be delivered
    api.status = 500; up = true; await once();   // a new incident starts
    assert.deepEqual(events, ['failing', 'failing'], 'the new incident is announced; the stale recovery is dropped');
    api.status = 200; await once();
    assert.deepEqual(events, ['failing', 'failing', 'recovered']);
  }));
});

test('a damaged state file does not break the monitor', async () => {
  await withApi(async (base) => withDir(async (dir) => {
    await setup(dir, base, { alerts: { webhooks: [{ url: 'https://hooks.test/h' }] } });
    await fs.mkdir(path.join(dir, 'out'), { recursive: true });
    await fs.writeFile(path.join(dir, 'out', 'monitor-state.json'), JSON.stringify({ targets: { health: { status: 'pass', pending: { event: { kind: 'nope' }, hooks: [0, 99, 'x'] } } } }));
    const fetch = async () => { throw new Error('should not be called'); };
    assert.equal(await runCli(['monitor', 'monitor.json', '--once'], makeIo(dir, { fetch })), 0);
  }));
});

// ─── alerts of one target ────────────────────────────────────────────────────

test('loadMonitorConfig: a target may have alert rules of its own, which replace the common ones', () => {
  const env = { HOOK_A: 'https://hooks.example.com/a' };
  const cfg = loadMonitorConfig(JSON.stringify({
    alerts: { webhooks: [{ url: 'https://hooks.example.com/common' }], alertAfter: 3 },
    targets: [
      { name: 'a', collection: 'a.json', alerts: { webhooks: [{ urlEnv: 'HOOK_A', format: 'slack' }], alertAfter: 2, onRecovery: false, repeatEvery: '6h' } },
      { name: 'b', collection: 'b.json' },
    ],
  }), 'm.json', '/base', env);
  assert.deepEqual(cfg.targets[0].alerts, { webhooks: [{ url: 'https://hooks.example.com/a', format: 'slack' }], alertAfter: 2, onRecovery: false, repeatEveryMs: 21600000 });
  assert.equal(cfg.targets[1].alerts, undefined);
  assert.equal(cfg.alerts.alertAfter, 3);
  const bad = (alerts, re) => assert.throws(() => loadMonitorConfig(JSON.stringify({ targets: [{ name: 'a', collection: 'a.json', alerts }] }), 'm.json', '/base', {}), re);
  bad({ webhooks: [{ urlEnv: 'NOPE' }] }, /targets\[0\]\.alerts\.webhooks\[0\]\.urlEnv: the environment variable NOPE is not set/);
  bad({ alertAfter: 0 }, /targets\[0\]\.alerts\.alertAfter/);
  bad('x', /targets\[0\]\.alerts must be an object/);
});

test('monitor: a target alerts its own webhook, not the common one', async () => {
  await withDir(async (dir) => {
    await withApi(async (base, api) => {
      api.status = 500;
      const got = { own: 0, common: 0 };
      const hook = (key) => http.createServer((req, res) => { got[key]++; req.resume(); res.writeHead(200); res.end(); });
      const own = hook('own'); const common = hook('common');
      await Promise.all([own, common].map(s => new Promise(r => s.listen(0, '127.0.0.1', r))));
      try {
        await setup(dir, base, {
          alerts: { webhooks: [{ url: `http://127.0.0.1:${common.address().port}/h` }] },
          targets: [{ name: 'health', collection: 'c.json', every: '10s', alerts: { webhooks: [{ url: `http://127.0.0.1:${own.address().port}/h` }] } }],
        });
        const io = makeIo(dir);
        await runCli(['monitor', 'monitor.json', '--once'], io);
        assert.deepEqual(got, { own: 1, common: 0 });
      } finally {
        await Promise.all([own, common].map(s => new Promise(r => s.close(r))));
      }
    });
  });
});

test('monitor: a target\'s schemaMode is passed to the run and checked', () => {
  const cfg = loadMonitorConfig(JSON.stringify({ targets: [{ name: 'a', collection: 'a.json', schemaMode: 'strict' }, { name: 'b', collection: 'b.json' }] }), 'm.json', '/base', {});
  assert.equal(cfg.targets[0].schemaMode, 'strict');
  assert.equal(cfg.targets[1].schemaMode, undefined);
  assert.throws(() => loadMonitorConfig(JSON.stringify({ targets: [{ name: 'a', collection: 'a.json', schemaMode: 'loud' }] }), 'm.json', '/base', {}), /targets\[0\]\.schemaMode must be off, warn or strict/);
});

test('monitor: schemaMode reaches `apilix run`', async () => {
  await withDir(async (dir) => {
    await withApi(async (base) => {
      await setup(dir, base, { targets: [{ name: 'health', collection: 'c.json', every: '10s', schemaMode: 'off' }] });
      const seen = [];
      const cfg = loadMonitorConfig(await fs.readFile(path.join(dir, 'monitor.json'), 'utf8'), 'monitor.json', dir, {});
      cfg.outDir = path.join(dir, 'out');
      await runMonitor(cfg, { now: Date.now, sleep: async () => {}, fetch: async () => ({ ok: true }), log: () => {}, runRun: async (argv) => { seen.push(argv); return { exitCode: 2, stderr: 'stop' }; } }, { once: true });
      assert.ok(seen[0].join(' ').includes('--schema-mode off'));
    });
  });
});
