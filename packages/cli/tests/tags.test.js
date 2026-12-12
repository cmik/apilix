'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function withServer(fn) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, hits); }
  finally { await new Promise(r => server.close(r)); }
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-tags-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function makeIo(cwd) {
  const out = []; const err = [];
  return { cwd, stdout: { write: c => out.push(String(c)) }, stderr: { write: c => err.push(String(c)) }, out: () => out.join(''), err: () => err.join('') };
}

const req = (id, base, tags, withId = true) => ({
  ...(withId ? { id } : {}), name: id.toUpperCase(),
  request: { method: 'GET', url: { raw: `${base}/${id}` } },
  ...(tags ? { apilix: { tags } } : {}),
});

async function writeCollection(dir, base, { presets, noIds = false } = {}) {
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({
    info: { name: 'Tags', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [
      req('a', base, ['smoke'], !noIds),
      { name: 'Orders', apilix: { tags: ['orders'] }, item: [req('b', base, ['smoke'], !noIds), req('c', base, ['slow'], !noIds)] },
      req('d', base, undefined, !noIds),
    ],
    ...(presets ? { apilix: { presets } } : {}),
  }));
}

const run = async (dir, extra) => {
  const io = makeIo(dir);
  const code = await runCli(['run', 'c.json', '--no-color', '--reporter', 'json', '--out', 'r.json', ...extra], io);
  const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8').catch(() => 'null'));
  return { code, io, report };
};

test('--tag runs the requests with one of the tags, folder tags included, in tree order', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base);
    const { code, report } = await run(dir, ['--tag', 'Smoke', '--tag', 'nope']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/a', '/b']);
    assert.deepEqual(report.config.tags, ['smoke', 'nope']);
    assert.deepEqual(report.config.excludeTags, []);

    hits.length = 0;
    assert.equal((await run(dir, ['--tag', 'orders'])).code, 0);
    assert.deepEqual(hits, ['/b', '/c']);
  }));
});

test('--exclude-tag drops matching requests, alone or with --tag', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base);
    assert.equal((await run(dir, ['--exclude-tag', 'slow,smoke'])).code, 0);
    assert.deepEqual(hits, ['/d']);
    hits.length = 0;
    assert.equal((await run(dir, ['--tag', 'orders', '--exclude-tag', 'slow'])).code, 0);
    assert.deepEqual(hits, ['/b']);
  }));
});

test('tags filter a preset, keeping the preset order', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, { presets: [{ id: 'p1', name: 'P', requestIds: ['d', 'b', 'a'] }] });
    const { code, report } = await run(dir, ['--preset', 'P', '--tag', 'smoke']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/b', '/a']);
    assert.equal(report.config.preset, 'P');
  }));
});

test('requests without an id are filtered too', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base, { noIds: true });
    assert.equal((await run(dir, ['--tag', 'slow'])).code, 0);
    assert.deepEqual(hits, ['/c']);
  }));
});

test('usage errors exit 2: invalid tag, no match, combined with --rerun-failed', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writeCollection(dir, base);
    let r = await run(dir, ['--tag', 'two words']);
    assert.equal(r.code, 2);
    assert.match(r.io.err(), /Invalid tag: "two words"/);
    r = await run(dir, ['--tag', 'missing']);
    assert.equal(r.code, 2);
    assert.match(r.io.err(), /No request matches --tag missing/);
    await fs.writeFile(path.join(dir, 'old.json'), '{}');
    r = await run(dir, ['--tag', 'smoke', '--rerun-failed', 'old.json']);
    assert.equal(r.code, 2);
    assert.match(r.io.err(), /cannot be combined/);
    assert.deepEqual(hits, []);
  }));
});

test('with a preset, a request without an id outside the selection does not run', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({
      info: { name: 'Tags' },
      item: [req('a', base, ['smoke']), req('b', base, ['smoke']), req('noid', base, ['smoke'], false)],
      apilix: { presets: [{ id: 'p1', name: 'P', requestIds: ['b', 'a'] }] },
    }));
    const { code } = await run(dir, ['--preset', 'P', '--tag', 'smoke']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/b', '/a']);
  }));
});

async function writePresetCollection(dir, base, presets) {
  await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({
    info: { name: 'Tags' },
    item: [
      req('a', base, ['smoke']),
      { name: 'Orders', apilix: { tags: ['orders'] }, item: [req('b', base, ['smoke']), req('c', base, ['slow'])] },
      req('d', base),
    ],
    apilix: { presets },
  }));
}

test('a preset with tags runs the matching requests, without requestIds', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writePresetCollection(dir, base, [{ id: 'p1', name: 'Smoke', tags: ['smoke'], excludeTags: ['orders'] }]);
    const { code, report } = await run(dir, ['--preset', 'smoke']);
    assert.equal(code, 0);
    assert.deepEqual(hits, ['/a']);
    assert.equal(report.config.preset, 'Smoke');
    assert.deepEqual(report.config.tags, ['smoke']);
    assert.deepEqual(report.config.excludeTags, ['orders']);
  }));
});

test('a preset with tags and requestIds keeps the requestIds order, narrowed by the tags', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writePresetCollection(dir, base, [{ id: 'p1', name: 'P', requestIds: ['d', 'b', 'a'], tags: ['smoke'] }]);
    assert.equal((await run(dir, ['--preset', 'P'])).code, 0);
    assert.deepEqual(hits, ['/b', '/a']);
  }));
});

test('--tag and --exclude-tag typed on the command line win over the preset, each on its own', async () => {
  await withServer(async (base, hits) => withDir(async (dir) => {
    await writePresetCollection(dir, base, [{ id: 'p1', name: 'P', tags: ['smoke'], excludeTags: ['orders'] }]);
    // --exclude-tag replaces the preset's exclusions, the preset's tags stay: smoke = a, b
    assert.equal((await run(dir, ['--preset', 'P', '--exclude-tag', 'slow'])).code, 0);
    assert.deepEqual(hits, ['/a', '/b']);
    // --tag replaces the preset's tags, its exclusions stay: slow is only in the excluded Orders folder
    hits.length = 0;
    const r = await run(dir, ['--preset', 'P', '--tag', 'slow']);
    assert.equal(r.code, 2);
    assert.match(r.io.err(), /No request matches --tag slow --exclude-tag orders/);
    assert.deepEqual(hits, []);
    // both typed: the preset's filter is ignored
    assert.equal((await run(dir, ['--preset', 'P', '--tag', 'slow', '--exclude-tag', 'smoke'])).code, 0);
    assert.deepEqual(hits, ['/c']);
  }));
});
