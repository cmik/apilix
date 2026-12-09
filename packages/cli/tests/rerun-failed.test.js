'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli, usage } = require('../src/index');

// Server whose answer for /flaky can be switched, and that records every path hit.
async function withServer(fn) {
  const state = { hits: [], flakyOk: false };
  const server = http.createServer((req, res) => {
    state.hits.push(req.url);
    const ok = req.url !== '/flaky' || state.flakyOk;
    res.writeHead(ok ? 200 : 500, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, state); }
  finally { await new Promise(r => server.close(r)); }
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-rerun-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const statusTest = [{ listen: 'test', script: { exec: ["apx.test('is 200', () => apx.expect(apx.response.code).to.equal(200));"] } }];

async function writeCollection(dir, base, items) {
  const collection = {
    info: { name: 'Rerun CLI', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: items || [
      { id: 'ok1', name: 'Stable', request: { method: 'GET', url: { raw: `${base}/stable` } }, event: statusTest },
      { id: 'fl1', name: 'Flaky', request: { method: 'GET', url: { raw: `${base}/flaky` } }, event: statusTest },
    ],
  };
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify(collection));
}

async function firstRun(dir, extra = []) {
  const io = makeIo(dir);
  const code = await runCli(['run', 'c.json', '--no-color', '--reporter', 'json', '--out', 'report.json', ...extra], io);
  return code;
}

test('usage documents --rerun-failed', () => {
  assert.match(usage(), /--rerun-failed <report\.json>/);
});

test('--rerun-failed runs only the failed requests and records rerunOf', async () => {
  await withServer(async (base, state) => {
    await withDir(async dir => {
      await writeCollection(dir, base);
      assert.equal(await firstRun(dir), 1);
      const original = JSON.parse(await fs.readFile(path.join(dir, 'report.json'), 'utf8'));
      state.hits.length = 0;
      state.flakyOk = true;

      const io = makeIo(dir);
      const code = await runCli(['run', 'c.json', '--rerun-failed', 'report.json', '--no-color', '--reporter', 'json'], io);

      assert.equal(code, 0);
      assert.deepEqual(state.hits, ['/flaky']);
      const report = JSON.parse(io.out());
      assert.equal(report.summary.requests, 1);
      assert.equal(report.config.rerunOf, original.runId);
      assert.equal(report.iterations[0].results[0].requestId, 'fl1');
    });
  });
});

test('--rerun-failed keeps the exit code 1 when the request still fails', async () => {
  await withServer(async (base, state) => {
    await withDir(async dir => {
      await writeCollection(dir, base);
      await firstRun(dir);
      state.hits.length = 0;
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'report.json', '--no-color'], makeIo(dir)), 1);
      assert.deepEqual(state.hits, ['/flaky']);
    });
  });
});

test('--rerun-failed re-runs the data rows and iteration numbers of the failing iterations only', async () => {
  await withServer(async (base, state) => {
    await withDir(async dir => {
      await writeCollection(dir, base, [
        { id: 'p1', name: 'Per row', request: { method: 'GET', url: { raw: `${base}/{{path}}` } }, event: statusTest },
      ]);
      await fs.writeFile(path.join(dir, 'rows.json'), JSON.stringify([{ path: 'stable' }, { path: 'flaky' }, { path: 'stable' }, { path: 'flaky' }]));
      assert.equal(await firstRun(dir, ['--data', 'rows.json']), 1);
      state.hits.length = 0;
      state.flakyOk = true;

      const io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'report.json', '--no-color', '--reporter', 'json'], io), 0);
      assert.deepEqual(state.hits, ['/flaky', '/flaky']);
      const report = JSON.parse(io.out());
      assert.deepEqual(report.iterations.map(it => it.iteration), [2, 4]);
      assert.deepEqual(report.iterations.map(it => it.dataRow), [{ path: 'flaky' }, { path: 'flaky' }]);
    });
  });
});

test('--rerun-failed with no failure exits 0 and runs nothing', async () => {
  await withServer(async (base, state) => {
    await withDir(async dir => {
      await writeCollection(dir, base);
      state.flakyOk = true;
      assert.equal(await firstRun(dir), 0);
      state.hits.length = 0;
      const io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'report.json', '--no-color'], io), 0);
      assert.deepEqual(state.hits, []);
      assert.match(io.err(), /Nothing to re-run/);
    });
  });
});

test('--rerun-failed cannot be combined with --csv, --data or --iterations (exit 2)', async () => {
  await withDir(async dir => {
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'x' }, item: [] }));
    for (const extra of [['--data', 'd.json'], ['--csv', 'd.csv'], ['--iterations', '3']]) {
      const io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'report.json', ...extra], io), 2);
      assert.match(io.err(), /do not combine/);
    }
  });
});

test('--rerun-failed rejects a file that is not an Apilix JSON report (exit 2)', async () => {
  await withServer(async base => {
    await withDir(async dir => {
      await writeCollection(dir, base);
      await fs.writeFile(path.join(dir, 'bad.json'), '{"hello":1}');
      await fs.writeFile(path.join(dir, 'broken.json'), '{nope');
      let io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'bad.json'], io), 2);
      assert.match(io.err(), /JSON report of an Apilix run/);
      io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'broken.json'], io), 2);
      assert.match(io.err(), /not valid JSON/);
      io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'missing.json'], io), 2);
      assert.match(io.err(), /Unable to read/);
    });
  });
});

test('--rerun-failed exits 2 when none of the failures exist in the collection any more', async () => {
  await withServer(async (base) => {
    await withDir(async dir => {
      await writeCollection(dir, base);
      await firstRun(dir);
      await writeCollection(dir, base, [{ id: 'new1', name: 'Brand new', request: { method: 'GET', url: { raw: `${base}/new` } } }]);
      const io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'report.json', '--no-color'], io), 2);
      assert.match(io.err(), /can be found in this collection/);
    });
  });
});

test('--rerun-failed warns about failures that are no longer in the collection and re-runs the others', async () => {
  await withServer(async (base, state) => {
    await withDir(async dir => {
      await writeCollection(dir, base, [
        { id: 'fl1', name: 'Flaky', request: { method: 'GET', url: { raw: `${base}/flaky` } }, event: statusTest },
        { id: 'gone', name: 'Will be deleted', request: { method: 'GET', url: { raw: `${base}/flaky` } }, event: statusTest },
      ]);
      await firstRun(dir);
      await writeCollection(dir, base, [{ id: 'fl1', name: 'Flaky', request: { method: 'GET', url: { raw: `${base}/flaky` } }, event: statusTest }]);
      state.hits.length = 0;
      const io = makeIo(dir);
      await runCli(['run', 'c.json', '--rerun-failed', 'report.json', '--no-color'], io);
      assert.deepEqual(state.hits, ['/flaky']);
      assert.match(io.err(), /Warning: 1 failed request\(s\).*"Will be deleted"/);
    });
  });
});

test('--rerun-failed matches by name, method and URL for a report without request ids', async () => {
  await withServer(async (base, state) => {
    await withDir(async dir => {
      await writeCollection(dir, base);
      await firstRun(dir);
      const report = JSON.parse(await fs.readFile(path.join(dir, 'report.json'), 'utf8'));
      for (const it of report.iterations) for (const r of it.results) delete r.requestId;
      await fs.writeFile(path.join(dir, 'old-report.json'), JSON.stringify(report));
      state.hits.length = 0;
      state.flakyOk = true;
      const io = makeIo(dir);
      assert.equal(await runCli(['run', 'c.json', '--rerun-failed', 'old-report.json', '--no-color'], io), 0);
      assert.deepEqual(state.hits, ['/flaky']);
      assert.match(io.err(), /matched by name, method and URL/);
    });
  });
});
