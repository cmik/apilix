'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withServer(fn) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=SESSIONSECRET' });
    res.end(JSON.stringify({ ok: true, token: 'BODYSECRET' }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(r => server.close(r)); }
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-html-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

async function writeCollection(dir, base) {
  const item = [{
    id: 'r1', name: 'List <things>', request: {
      method: 'GET',
      header: [{ key: 'Authorization', value: 'Bearer CLISECRET' }],
      url: { raw: `${base}/things` },
    },
    event: [{ listen: 'test', script: { exec: ["apx.test('is 200', () => apx.expect(apx.response.code).to.equal(200));"] } }],
  }];
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'Html', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item }));
}

const run = async (dir, extra) => {
  const io = makeIo(dir);
  const code = await runCli(['run', 'c.json', '--no-color', ...extra], io);
  return { code, io };
};

test('--reporter html --out writes a masked, escaped report', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base);
    const { code } = await run(dir, ['--reporter', 'html', '--out', 'r.html']);
    assert.equal(code, 0);
    const html = await fs.readFile(path.join(dir, 'r.html'), 'utf8');
    assert.match(html, /<!DOCTYPE html>/);
    assert.match(html, /List &lt;things&gt;/);
    assert.ok(!html.includes('List <things>'));
    for (const secret of ['CLISECRET', 'SESSIONSECRET', 'BODYSECRET']) assert.ok(!html.includes(secret), `${secret} leaked`);
  }));
});

test('--include-credentials keeps the literal values; --report-theme is applied', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base);
    const { code } = await run(dir, ['--reporter', 'html', '--out', 'r.html', '--include-credentials', '--report-theme', 'light']);
    assert.equal(code, 0);
    const html = await fs.readFile(path.join(dir, 'r.html'), 'utf8');
    assert.ok(html.includes('CLISECRET'));
    assert.match(html, /<body class="light">/);
  }));
});

test('--reporter html without --out prints the report on stdout', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base);
    const { code, io } = await run(dir, ['--reporter', 'html']);
    assert.equal(code, 0);
    assert.match(io.out(), /^<!DOCTYPE html>/);
  }));
});

test('--reporter all writes json, junit and html into --out-dir', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base);
    const { code } = await run(dir, ['--reporter', 'all', '--out-dir', 'out']);
    assert.equal(code, 0);
    for (const f of ['apilix-run.json', 'apilix-run.junit.xml', 'apilix-run.html']) {
      await fs.access(path.join(dir, 'out', f));
    }
  }));
});

test('--reporter all needs --out-dir and does not combine with --out', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'x' }, item: [] }));
    let { code, io } = await run(dir, ['--reporter', 'all']);
    assert.equal(code, 2);
    assert.match(io.err(), /--out-dir option is required when --reporter all/);
    ({ code, io } = await run(dir, ['--reporter', 'all', '--out', 'x.json', '--out-dir', 'o']));
    assert.equal(code, 2);
    assert.match(io.err(), /either --out or --out-dir/);
  });
});

test("the 'both' reporter is gone and the error points to 'all'", async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'x' }, item: [] }));
    const { code, io } = await run(dir, ['--reporter', 'both', '--out-dir', 'out']);
    assert.equal(code, 2);
    assert.match(io.err(), /'both' reporter was removed.*'all'/);
  });
});

test('apilix report builds the html from a json report, and masks by default', async () => {
  await withServer(async (base) => withDir(async (dir) => {
    await writeCollection(dir, base);
    await run(dir, ['--reporter', 'json', '--out', 'r.json']);
    let io = makeIo(dir);
    assert.equal(await runCli(['report', 'r.json', '--out', 'r.html'], io), 0);
    const html = await fs.readFile(path.join(dir, 'r.html'), 'utf8');
    assert.match(html, /<!DOCTYPE html>/);
    assert.ok(!html.includes('CLISECRET'));

    io = makeIo(dir);
    assert.equal(await runCli(['report', 'r.json', '--include-credentials', '--theme', 'auto'], io), 0);
    assert.ok(io.out().includes('CLISECRET'));
    assert.match(io.out(), /<body class="auto">/);
  }));
});

test('apilix report rejects a bad input, a bad theme and overwriting the input', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'bad.json'), '{"nope":1}');
    await fs.writeFile(path.join(dir, 'good.json'), JSON.stringify({ tool: 'apilix', iterations: [] }));
    let io = makeIo(dir);
    assert.equal(await runCli(['report', 'bad.json'], io), 2);
    assert.match(io.err(), /Invalid run report/);
    io = makeIo(dir);
    assert.equal(await runCli(['report', 'good.json', '--theme', 'pink'], io), 2);
    assert.match(io.err(), /Invalid --theme/);
    io = makeIo(dir);
    assert.equal(await runCli(['report', 'good.json', '--out', 'good.json'], io), 2);
    assert.match(io.err(), /refusing to overwrite/);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'good.json'), 'utf8')).tool, 'apilix');
  });
});
