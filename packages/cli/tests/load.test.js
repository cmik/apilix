'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');
const { parseSteps, formatLoadSummary } = require('../src/load');

async function withServer(fn) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const slow = req.url.startsWith('/slow');
    setTimeout(() => { res.writeHead(req.url.startsWith('/broken') ? 500 : 200); res.end('{}'); }, slow ? 150 : 0);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, hits); }
  finally { await new Promise(r => server.close(r)); }
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-load-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, load: { noSignals: true }, out: () => out.join(''), err: () => err.join('') };
}

async function writeCollection(dir, urls, extra = {}) {
  const item = urls.map((u, i) => ({ id: `r${i}`, name: u.replace(/[^a-z]/gi, ''), request: { method: 'GET', url: { raw: u } } }));
  const folder = { id: 'fold', name: 'Folder', item: [{ id: 'inner', name: 'Inner', request: { method: 'GET', url: { raw: urls[0] + 'inner' } } }] };
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'Load', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [...item, folder], ...extra }));
}

const load = async (dir, args) => {
  const io = makeIo(dir);
  const code = await runCli(['load', 'c.json', '--no-progress', ...args], io);
  return { code, io };
};

test('parseSteps', () => {
  assert.deepEqual(parseSteps('10:20s, 50:30s'), [{ users: '10', duration: '20s' }, { users: '50', duration: '30s' }]);
  for (const bad of ['', ',', '10', ':20s', '10:', 'a b']) assert.throws(() => parseSteps(bad), Error, bad);
});

test('load: runs, prints a summary and exits 0', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/a`, `${base}/b`]);
    const { code, io } = await load(dir, ['--users', '2', '--duration', '1s']);
    assert.equal(code, 0, io.err());
    assert.ok(hits.length >= 4);
    assert.match(io.out(), /Load test: constant, up to 2 user\(s\)/);
    assert.match(io.out(), /latency\s+p50 .* p95 .* p99/);
    assert.match(io.out(), /status\s+200: \d+/);
    assert.ok(!io.err().includes('Load test:'), 'the summary is on stdout, so it can be redirected');
  }));
});

test('load: json and html reports, to a file and to a directory', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/a`]);
    let r = await load(dir, ['--users', '1', '--duration', '1s', '--reporter', 'json', '--out', 'r.json']);
    assert.equal(r.code, 0);
    const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8'));
    assert.equal(report.stopReason, 'completed');
    assert.equal(report.totals.errors, 0);
    assert.ok(report.series.length >= 1);
    assert.ok(!JSON.stringify(report).includes('/a"'), 'no URL path in the report');

    r = await load(dir, ['--users', '1', '--duration', '1s', '--reporter', 'html']);
    assert.match(r.io.out(), /^<!doctype html>/);
    assert.match(r.io.out(), /Load test/);

    r = await load(dir, ['--users', '1', '--duration', '1s', '--reporter', 'all', '--out-dir', 'o']);
    assert.equal(r.code, 0);
    assert.ok((await fs.readdir(path.join(dir, 'o'))).sort().join() === 'load-report.html,load-report.json');
  }));
});

test('load: reporter and output options are checked', async () => {
  await withDir(async (dir) => {
    await writeCollection(dir, ['http://127.0.0.1:1/a']);
    for (const args of [['--reporter', 'xml'], ['--reporter', 'all'], ['--reporter', 'json', '--out', 'a', '--out-dir', 'b'], ['--out', 'x'], ['--folder', 'a', '--request', 'b'], ['--steps', '1:1s', '--ramp', '1s'], ['--steps', '1:1s', '--users', '5'], ['--steps', '1:1s', '--duration', '5s'], ['--steps', 'nope'], ['--users', '0'], ['--duration', 'abc'], ['--folder', 'Missing'], ['--request', 'Missing'], ['--abort-error-rate', '500'], ['--max-error-rate', 'x'], ['--report-theme', 'neon']]) {
      const io = makeIo(dir);
      await assert.rejects(runCli(['load', 'c.json', '--no-progress', '--duration', '1s', ...args], io).then(code => { if (code !== 0) throw new Error(`exit ${code}`); }), Error, args.join(' '));
    }
  });
});

test('load: more than the default limits is refused (exit 2) until --allow-large', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/a`]);
    let r = await load(dir, ['--users', '51', '--duration', '1s']);
    assert.equal(r.code, 2);
    assert.match(r.io.err(), /above the default limits of 50 users and 60 s/);
    assert.match(r.io.err(), /--allow-large/);
    assert.equal(hits.length, 0, 'nothing was sent');
    r = await load(dir, ['--users', '2', '--duration', '61s']);
    assert.equal(r.code, 2);
    assert.equal(hits.length, 0);
    r = await load(dir, ['--users', '51', '--duration', '1s', '--allow-large']);
    assert.equal(r.code, 0, r.io.err());
  }));
});

test('load: a public host is refused (exit 2) until --i-own-this-target, and nothing is sent', async () => {
  await withDir(async (dir) => {
    await writeCollection(dir, ['http://203.0.113.50:9/a']);
    const r = await load(dir, ['--users', '1', '--duration', '1s']);
    assert.equal(r.code, 2);
    assert.match(r.io.err(), /neither local nor on a private network/);
    assert.match(r.io.err(), /--i-own-this-target/);
    assert.match(r.io.err(), /203\.0\.113\.50/);
  });
});

test('load: thresholds give exit code 3; the circuit breaker gives 1', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/slow`]);
    let r = await load(dir, ['--users', '2', '--duration', '1s', '--budget-p95-ms', '50']);
    assert.equal(r.code, 3);
    assert.match(r.io.out(), /p95 latency .* is above the 50 ms limit/);
    r = await load(dir, ['--users', '2', '--duration', '1s', '--budget-p95-ms', '5000', '--max-error-rate', '1']);
    assert.equal(r.code, 0);

    await writeCollection(dir, [`${base}/broken`]);
    r = await load(dir, ['--users', '2', '--duration', '5s']);
    assert.equal(r.code, 1);
    assert.match(r.io.out(), /circuit breaker/);
    r = await load(dir, ['--users', '2', '--duration', '1s', '--abort-error-rate', '0', '--max-error-rate', '10']);
    assert.equal(r.code, 3);
  }));
});

test('load: --folder and --request choose what is loaded', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/a`, `${base}/b`]);
    let r = await load(dir, ['--users', '1', '--duration', '1s', '--folder', 'Folder']);
    assert.equal(r.code, 0, r.io.err());
    assert.ok(hits.length > 0 && hits.every(u => u === '/ainner'), [...new Set(hits)].join());
    hits.length = 0;
    r = await load(dir, ['--users', '1', '--duration', '1s', '--request', 'r1']);
    assert.ok(hits.length > 0 && hits.every(u => u === '/b'), [...new Set(hits)].join());
  }));
});

test('load: --no-scripts leaves scripts out of the run', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/a`]);
    const file = path.join(dir, 'c.json');
    const coll = JSON.parse(await fs.readFile(file, 'utf8'));
    coll.item[0].request.url.raw = `${base}/a?s={{s}}`;
    coll.item[0].event = [{ listen: 'prerequest', script: { exec: ["apx.environment.set('s', '1');"] } }];
    await fs.writeFile(file, JSON.stringify(coll));
    let r = await load(dir, ['--users', '1', '--duration', '1s', '--request', 'r0']);
    assert.ok(hits.some(u => u.includes('s=1')), 'the script ran: ' + [...new Set(hits)].join());
    hits.length = 0;
    r = await load(dir, ['--users', '1', '--duration', '1s', '--request', 'r0', '--no-scripts']);
    assert.equal(r.code, 0);
    assert.ok(hits.length > 0 && hits.every(u => !u.includes('s=1')), 'no script: ' + [...new Set(hits)].join());
    assert.match(r.io.out(), /Scripts, assertions and schema checks were off/);
  }));
});

test('load: variables come from the environment file', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, ['{{base}}/envvar']);
    await fs.writeFile(path.join(dir, 'e.json'), JSON.stringify({ name: 'e', values: [{ key: 'base', value: base, enabled: true }] }));
    const r = await load(dir, ['--users', '1', '--duration', '1s', '--request', 'r0', '-e', 'e.json']);
    assert.equal(r.code, 0, r.io.err());
    assert.ok(hits.length > 0 && hits.every(u => u === '/envvar'));
  }));
});

test('formatLoadSummary shows each part of a report', () => {
  const text = formatLoadSummary({
    durationMs: 5000, profile: { type: 'ramp', maxUsers: 9 }, stopReason: 'circuit-breaker',
    totals: { requests: 10, errors: 6, errorRatePct: 60, assertionFailures: 2, bytes: 100, requestsPerSecond: 2 },
    latency: { count: 4, p50: 10, p90: 20, p95: 30, p99: 40, max: 50 }, statuses: { 200: 4, 500: 6 },
    byRequest: [{ name: 'a', method: 'GET', count: 5, errors: 3, latency: { p50: 1 } }, { name: 'b', method: 'POST', count: 5, errors: 3, latency: {} }],
    warnings: ['w1'], thresholds: { passed: false, breached: [{ message: 'too slow' }] },
  });
  for (const part of ['ramp, up to 9 user(s)', '60 %', 'failed tests  2', 'p95 30 ms', '200: 4   500: 6', 'GET a', 'POST b', '! w1', 'circuit breaker', '✗ too slow', 'indicative']) assert.ok(text.includes(part), part);
});

test('load: with a file reporter the summary stays on stderr and stdout is the report', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, [`${base}/a`]);
    const r = await load(dir, ['--users', '1', '--duration', '1s', '--reporter', 'json']);
    assert.match(r.io.err(), /Load test: constant/);
    assert.equal(JSON.parse(r.io.out()).stopReason, 'completed');
  }));
});

test('load: a dead target fails a latency threshold instead of passing it', async () => {
  await withDir(async (dir) => {
    await writeCollection(dir, ['http://127.0.0.1:1/a']);
    const r = await load(dir, ['--users', '1', '--duration', '1s', '--budget-p95-ms', '500', '--abort-error-rate', '0']);
    assert.equal(r.code, 3);
    assert.match(r.io.out(), /No request got a response/);
  });
});
