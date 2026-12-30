'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

async function setup(fn) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); res.writeHead(req.url.startsWith('/bad') ? 500 : 200, { 'content-type': 'application/json' }); res.end('{"token":"s3cr3t","ids":[1,2]}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-flow-'));
  try { await fn({ base: `http://127.0.0.1:${server.address().port}`, hits, dir }); } finally { server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true }); }
}
const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const e = (from, out, to) => ({ id: `${from}.${out}`, from, out, to });
const workspace = (base, extra = {}) => ({
  collections: [{ _id: 'c', info: { name: 'C' }, item: [
    { id: 'login', name: 'Login', request: { method: 'GET', url: { raw: `${base}/login?u={{user}}&e={{stage}}` } } },
    { id: 'item', name: 'Item', request: { method: 'GET', url: { raw: `${base}/item/{{item}}` } } },
    { id: 'bad', name: 'Bad', request: { method: 'GET', url: { raw: `${base}/bad` } } },
  ] }],
  environments: [{ _id: 'e1', name: 'Dev', values: [{ key: 'stage', value: 'dev', enabled: true }] }, { _id: 'e2', name: 'Prod', values: [{ key: 'stage', value: 'prod', enabled: true }] }],
  activeEnvironmentId: 'e1', globalVariables: {}, collectionVariables: {}, databases: [{ _id: 'x', name: 'Half done', type: 'postgres' }],
  flows: [
    { id: 'f1', name: 'Checkout', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'user', value: 'ada' }] }), n('a', 'request', { collectionId: 'c', requestId: 'login', name: 'Login' }), n('v', 'variable', { name: 'token', mode: 'response', path: 'token' }), n('l', 'loop', { mode: 'list', from: 'a', path: 'ids' }), n('i', 'request', { collectionId: 'c', requestId: 'item', name: 'Item' })],
      edges: [e('s', 'next', 'a'), e('a', 'success', 'v'), e('v', 'next', 'l'), e('l', 'each', 'i')] },
    { id: 'f2', name: 'Broken <one>', version: 1, nodes: [n('s', 'start'), n('b', 'request', { collectionId: 'c', requestId: 'bad', name: 'Bad' })], edges: [e('s', 'next', 'b')] },
    { id: 'f3', name: 'Lost', version: 1, nodes: [n('s', 'start'), n('b', 'request', { collectionId: 'c', requestId: 'zz', name: 'Zed' })], edges: [e('s', 'next', 'b')] },
  ],
  ...extra,
});
async function cli(dir, doc, args) {
  await fs.writeFile(path.join(dir, 'w.json'), JSON.stringify(doc));
  const out = []; const err = [];
  const code = await runCli(args, { cwd: dir, stdout: { write: (c) => out.push(String(c)) }, stderr: { write: (c) => err.push(String(c)) } });
  return { code, out: out.join(''), err: err.join('') };
}

test('flow run: an exported workspace, its environment, inputs and loops', () => setup(async ({ base, hits, dir }) => {
  const doc = { apilixWorkspaceExport: '1', workspaceName: 'W', workspaceId: 'w', data: workspace(base) };
  const r = await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'checkout', '--var', 'user=a=b', '--reporter', 'json', '--out', 'r.json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(hits, ['/login?u=a=b&e=dev', '/item/1', '/item/2']);
  const report = JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8'));
  assert.deepEqual([report.kind, report.status, report.flow.name, report.environmentName, report.steps.length], ['flow', 'passed', 'Checkout', 'Dev', 8]);
  assert.match(r.err, /Half done.*left out/);
  assert.match(r.err, /Flow "Checkout" passed: 8 steps/);
  assert.ok(!r.err.includes('s3cr3t')); // values are not printed
  await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1', '--env', 'Prod']);
  assert.match(hits[3], /e=prod/);
}));

test('flow run: exit code 1 and a JUnit report when it fails', () => setup(async ({ base, dir }) => {
  const r = await cli(dir, workspace(base), ['flow', 'run', 'w.json', '--flow', 'f2', '--reporter', 'junit']);
  assert.equal(r.code, 1);
  assert.match(r.out, /tests="2" failures="2"/);
  assert.match(r.out, /Broken &lt;one&gt;/);
  assert.match(r.out, /status 500/);
}));

test('flow run: usage mistakes are exit code 2, before anything is sent', () => setup(async ({ base, hits, dir }) => {
  const cases = [
    [['--flow', 'nope'], /No flow named "nope"/], [[], /Choose a flow with --flow/], [['--flow', 'f3'], /no longer exists/],
    [['--flow', 'f1', '--var', 'zzz=1'], /no input named "zzz"/], [['--flow', 'f1', '--var', 'oops'], /expected name=value/], [['--flow', 'f1', '--env', 'QA'], /No environment named "QA"/],
  ];
  for (const [args, expected] of cases) {
    const r = await cli(dir, workspace(base), ['flow', 'run', 'w.json', ...args]);
    assert.equal(r.code, 2);
    assert.match(r.err, expected);
  }
  assert.match((await cli(dir, { info: {}, item: [] }, ['flow', 'run', 'w.json'])).err, /not a workspace file/);
  assert.deepEqual(hits, []);
}));

test('flow run: values encrypted by the desktop app are said to be missing', () => setup(async ({ base, hits, dir }) => {
  const doc = workspace(base, { globalVariables: { key: `djEw${'A'.repeat(30)}` } });
  assert.match((await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1'])).err, /1 secret value\(s\) are encrypted/);
  // a value given with --globals is not hidden by the one that cannot be read
  doc.environments[0].values[0].value = `djEw${'A'.repeat(30)}`;
  await fs.writeFile(path.join(dir, 'g.json'), JSON.stringify({ stage: 'given', key: 'k' }));
  const r = await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1', '--globals', 'g.json']);
  assert.match(hits.find((h) => h.includes('given')) || '', /e=given/);
  assert.doesNotMatch(r.err, /encrypted/);
}));

test('flow run: a flow file, exported on its own', () => setup(async ({ base, hits, dir }) => {
  const { buildFlowPackage } = require('@apilix/core/flow-package');
  const w = workspace(base);
  const pack = (options) => buildFlowPackage(w.flows.find((x) => x.name === 'Checkout'), w, options).file;
  await fs.writeFile(path.join(dir, 'env.json'), JSON.stringify(w.environments[0]));
  const r = await cli(dir, pack(), ['flow', 'run', 'w.json', '--var', 'user=ada', '--environment', path.join(dir, 'env.json')]);
  assert.equal(r.code, 0, r.err);
  assert.ok(hits.length > 0);
  assert.doesNotMatch(r.err, /--environment/);
  hits.length = 0;
  const without = await cli(dir, pack({ includeRequests: false }), ['flow', 'run', 'w.json']);
  assert.equal(without.code, 2);
  assert.match(without.err, /exported without its requests/);
  assert.match((await cli(dir, { ...pack(), apilixFlowExport: 9 }, ['flow', 'run', 'w.json'])).err, /newer version/);
  const waiting = pack();
  waiting.flows[0].nodes.push({ id: 'w', type: 'script', x: 0, y: 0, data: { collectionId: '', apilixPendingScript: '1' } });
  assert.match((await cli(dir, waiting, ['flow', 'run', 'w.json'])).err, /waits for your review/);
  assert.equal(hits.length, 0);
  const masked = pack();
  masked.collections[0].item[0].request.header = [{ key: 'X-Key', value: '<redacted>' }];
  assert.match((await cli(dir, masked, ['flow', 'run', 'w.json', '--var', 'user=ada'])).err, /1 value\(s\) were masked/);
}));

test('flow run: what a flow file lacks is said, and its limits hold', () => setup(async ({ base, hits, dir }) => {
  const { buildFlowPackage } = require('@apilix/core/flow-package');
  const w = {
    flows: [{ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', data: {} }, { id: 'l', type: 'loop', data: { mode: 'count', count: '1' } }, { id: 'r', type: 'request', data: { collectionId: 'k', requestId: 'r' } }], edges: [{ from: 's', out: 'next', to: 'l' }, { from: 'l', out: 'each', to: 'r' }] }],
    collections: [{ _id: 'k', info: { name: 'K' }, variable: [{ key: 'apiKey', value: 'sec-ret-1', type: 'secret' }], item: [{ id: 'r', name: 'R', apilixPendingEvent: [{ listen: 'test', script: { exec: ['x()'] } }], request: { method: 'GET', url: { raw: `${base}/x/{{item.id}}?a={{where}}&g={{$guid}}` }, header: [{ key: 'X-Key', value: '{{apiKey}}' }] } }] }],
  };
  const { file } = buildFlowPackage(w.flows[0], w);
  const r = await cli(dir, file, ['flow', 'run', 'w.json']);
  assert.match(r.err, /give apiKey a value with --environment/);
  assert.match(r.err, /gives a value to where:/);
  assert.match(r.err, /1 script\(s\) of the requests waited for a review/);
  await fs.writeFile(path.join(dir, 'env.json'), JSON.stringify({ name: 'E', values: [{ key: 'where', value: 'here' }] }));
  const complete = await cli(dir, file, ['flow', 'run', 'w.json', '--environment', path.join(dir, 'env.json')]);
  assert.doesNotMatch(complete.err, /apiKey|where/);
  hits.length = 0;
  const limited = await cli(dir, { ...file, allowedDomains: { k: ['example.com'] } }, ['flow', 'run', 'w.json']);
  assert.equal(limited.code, 1);
  assert.match(limited.err, /allowed domains/);
  assert.equal(hits.length, 0);
}));

test('flow list', () => setup(async ({ base, dir }) => {
  const r = await cli(dir, workspace(base), ['flow', 'list', 'w.json']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Checkout {2}\(f1, 5 blocks\)/);
}));

test('flow run: another global of the workspace does not replace a value that cannot be read; the secrets of a collection are its own', () => setup(async ({ base, hits, dir }) => {
  const doc = workspace(base, { globalVariables: { stage: 'dev-default' } });
  doc.environments[0].values[0].value = `djEw${'A'.repeat(30)}`;
  doc.collections.push({ _id: 'other', info: { name: 'Other' }, item: [], variable: [{ key: 'who', value: 'x', secret: true }] });
  doc.collections[0].variable = [{ key: 'who', value: '42' }];
  doc.collections[0].item[0].event = [{ listen: 'test', script: { exec: ['apx.test("who", () => apx.expect(apx.variables.get("who")).to.equal("42"));'] } }];
  const r = await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /1 secret value\(s\) are encrypted/);
  assert.ok(!hits.join().includes('dev-default'), hits.join());
}));

test('monitor: a target that runs a flow', () => setup(async ({ base, hits, dir }) => {
  await fs.writeFile(path.join(dir, 'w.json'), JSON.stringify(workspace(base)));
  const run = async (targets) => {
    await fs.writeFile(path.join(dir, 'm.json'), JSON.stringify({ outDir: 'out', targets }));
    const err = [];
    const code = await runCli(['monitor', 'm.json', '--once'], { cwd: dir, stdout: { write: () => true }, stderr: { write: (c) => err.push(String(c)) } });
    return { code, err: err.join('') };
  };
  const good = await run([{ name: 'ok', flow: 'Checkout', workspace: 'w.json', inputs: { user: '--x=1' } }]);
  assert.equal(good.code, 0, good.err);
  assert.equal(hits[0], '/login?u=--x=1&e=dev');
  const bad = await run([{ name: 'broken', flow: 'f2', workspace: 'w.json' }]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /broken: fail \(1\/1 request\(s\) failed\)/);
  for (const [target, why] of [[{ flow: 'x' }, /workspace is required/], [{ flow: 'x', workspace: 'w.json', preset: 'p' }, /preset is for a collection/], [{ collection: 'c.json', inputs: {} }, /inputs is for a flow/], [{ flow: 'x', workspace: 'w.json', inputs: { a: {} } }, /inputs\.a must be/], [{ flow: 'x', workspace: 'w.json', inputs: { a: 1234 } }, /put it in quotes/], [{ collection: 'c.json', allowScriptSecrets: ['c'] }, /must be true or false$/m]]) {
    assert.match((await run([{ name: 't', ...target }])).err, why);
  }
}));

test('flow run: the domains a workspace file gives to each collection', () => setup(async ({ base, hits, dir }) => {
  const args = ['flow', 'run', 'w.json', '--flow', 'f1'];
  assert.equal((await cli(dir, workspace(base, { allowedDomains: { c: ['api.example.com'] } }), args)).code, 1);
  assert.equal(hits.length, 0);
  assert.equal((await cli(dir, workspace(base, { allowedDomains: { c: ['api.example.com'] } }), [...args, '--allow-domain', '127.0.0.1'])).code, 0);
  assert.equal((await cli(dir, workspace(base, { allowedDomains: { c: null } }), args)).code, 0);
  assert.equal((await cli(dir, workspace(base, { allowedDomains: { c: null } }), [...args, '--allow-domain', 'other.test'])).code, 1);
  // the file cannot add domains to those the user allows
  assert.equal((await cli(dir, workspace(base, { allowedDomains: { c: ['127.0.0.1'] } }), [...args, '--allow-domain', 'other.test'])).code, 1);
  assert.match((await cli(dir, workspace(base, { allowedDomains: { c: 'x' } }), args)).err, /must be a list of domains/);
}));

test('flow run: an input whose name holds "="; secrets for the scripts of one collection', () => setup(async ({ base, hits, dir }) => {
  const doc = workspace(base);
  doc.flows[0].nodes[0].data.inputs.push({ name: 'a=b', value: '' });
  doc.collections[0].item[0].request.url.raw += '&ab={{a=b}}';
  await fs.writeFile(path.join(dir, 'w.json'), JSON.stringify(doc));
  await fs.writeFile(path.join(dir, 'm.json'), JSON.stringify({ outDir: 'out', targets: [{ name: 'ok', flow: 'f1', workspace: 'w.json', inputs: { 'a=b': '01=2' } }] }));
  const err = [];
  assert.equal(await runCli(['monitor', 'm.json', '--once'], { cwd: dir, stdout: { write: () => true }, stderr: { write: (c) => err.push(String(c)) } }), 0, err.join(''));
  assert.match(hits[0], /&ab=01=2/);

  doc.environments[0].values.push({ key: 'sign', value: 'k3y-of-signature', secret: true });
  doc.collections[0].item[0].event = [{ listen: 'test', script: { exec: ['apx.test("reads it", () => apx.expect(apx.environment.get("sign")).to.equal("k3y-of-signature"));'] } }];
  assert.equal((await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1'])).code, 1);
  assert.equal((await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1', '--allow-script-secrets-of', 'c'])).code, 0);
  assert.match((await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'f1', '--allow-script-secrets-of', 'zz'])).err, /no collection has the id "zz"/);
}));

test('flow run: a flow that runs another one of the workspace', () => setup(async ({ base, hits, dir }) => {
  const doc = workspace(base);
  doc.flows.push({ id: 'main', name: 'Main', version: 1, nodes: [n('s', 'start'), n('x', 'flow', { flowId: 'f1', name: 'Checkout', inputs: [{ name: 'user', value: 'bob' }] })], edges: [{ id: 'e', from: 's', out: 'next', to: 'x' }] });
  const r = await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'main']);
  assert.equal(r.code, 0, r.err);
  assert.match(hits[0], /u=bob/);
  doc.flows = doc.flows.filter((f) => f.id !== 'f1');
  assert.match((await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'main'])).err, /uses a flow that no longer exists/);
}));

test('flow run: a script without a collection reads no secret, even when every collection may', () => setup(async ({ base, dir }) => {
  const doc = workspace(base, { flows: [{ id: 'f', name: 'S', version: 1, nodes: [n('s', 'start'), n('x', 'script', { script: 'apx.test("sees " + apx.environment.get("apiKey"), () => {});' })], edges: [e('s', 'next', 'x')] }] });
  doc.environments[0].values.push({ key: 'apiKey', value: 'k3y', enabled: true, secret: true });
  const seen = async (...args) => { const r = await cli(dir, doc, ['flow', 'run', 'w.json', '--reporter', 'json', ...args]); assert.equal(r.code, 0, r.err); return JSON.parse(r.out).steps[1].result.testResults[0].name; };
  assert.equal(await seen('--allow-script-secrets-of', 'c'), 'sees undefined');
  assert.equal(await seen('--allow-script-secrets'), 'sees k3y');
  const junit = await cli(dir, doc, ['flow', 'run', 'w.json', '--reporter', 'junit']);
  assert.match(junit.out, /\[script\] Script/);
}));

test('docs --flow: a page about a flow of a workspace', () => setup(async ({ base, dir }) => {
  const doc = workspace(base);
  doc.environments[0].values.push({ key: 'pw', value: 'sw0rdfish-9', secret: true });
  doc.flows[0].description = 'Signs in with sw0rdfish-9';
  const md = await cli(dir, doc, ['docs', 'w.json', '--flow', 'Checkout', '--format', 'md']);
  assert.equal(md.code, 0);
  assert.match(md.out, /^# Checkout\n\nSigns in with ••••••\n\n```mermaid/);
  assert.match(md.out, /in the response of \*\*2\. Login\*\*/);
  const locked = structuredClone(doc);
  locked.environments[0].values.push({ key: 'pin', value: `djEw${'A'.repeat(40)}`, secret: true });
  assert.match((await cli(dir, locked, ['docs', 'w.json', '--flow', 'f1'])).err, /1 secret value\(s\) are encrypted/);
  assert.doesNotMatch(md.err, /encrypted/);
  const html = await cli(dir, doc, ['docs', 'w.json', '--flow', 'f1', '--out', 'flow.html']);
  assert.equal(html.code, 0);
  assert.match(await fs.readFile(path.join(dir, 'flow.html'), 'utf8'), /^<!DOCTYPE html>[\s\S]*<figure class="flow"/);
  for (const [args, wrong] of [[['--flow', 'Nope'], /No flow named "Nope"/], [['--flow', 'f1', '--format', 'openapi'], /html or md/], [['--flow', 'f1', '--folder', 'x'], /--folder cannot be used with --flow/], [['--flow', 'f1', '--out', 'w.json'], /refusing to overwrite/]]) {
    const out = await cli(dir, doc, ['docs', 'w.json', ...args]);
    assert.equal(out.code, 2);
    assert.match(out.err, wrong);
  }
}));

test('flow run: a query that never ends does not keep the command from ending', () => setup(async ({ base, dir }) => {
  // enough of a PostgreSQL server to sign in; the query gets no answer
  const sockets = [];
  const db = net.createServer((s) => {
    sockets.push(s); s.on('error', () => {});
    s.once('data', () => s.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73])));
  });
  await new Promise((r) => db.listen(0, '127.0.0.1', r));
  try {
    const doc = workspace(base, {
      databases: [{ _id: 'd', name: 'D', type: 'postgres', host: '127.0.0.1', port: db.address().port, username: 'u', password: 'p', database: 'x' }],
      flows: [{ id: 'w', name: 'Wait', version: 1, nodes: [n('s', 'start'), n('q', 'wait', { collectionId: 'c', requestId: 'sql', name: 'Sql', rules: [{ on: 'variable', name: 'done', op: 'exists' }], interval: 500, timeout: 1000 })], edges: [e('s', 'next', 'q')] }],
    });
    doc.collections[0].item.push({ id: 'sql', name: 'Sql', request: { method: 'POSTGRESQL', requestType: 'sql', url: { raw: '' }, sql: { connectionId: 'd', query: 'select 1' } } });
    const before = Date.now();
    const r = await cli(dir, doc, ['flow', 'run', 'w.json', '--flow', 'Wait']);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out + r.err, /No answer within/);
    assert.ok(Date.now() - before < 15000);
  } finally { sockets.forEach((s) => s.destroy()); db.close(); }
}));

test('flow run: the way a switch took is printed, not the value it compared', () => {
  const { formatStep } = require('../src/flow');
  const line = formatStep({ type: 'switch', label: 'Which', path: [], ok: true, out: 'c1', message: 's3cret-t0ken → = {{wanted}}' }, { red: (x) => x });
  assert.equal(line, '✓ Which → = {{wanted}}');
});

// npm hands on the signal: it comes twice
test('flow run: Ctrl+C still runs the cleanup', { skip: process.platform === 'win32' }, () => setup(async ({ base, hits, dir }) => {
  const doc = workspace(base);
  doc.flows = [{ id: 'f', name: 'F', version: 1, nodes: [n('s', 'start'), n('d', 'delay', { ms: 20000 }), n('k', 'cleanup'), n('b', 'request', { collectionId: 'c', requestId: 'bad', name: 'Bad' })], edges: [e('s', 'next', 'd'), e('k', 'next', 'b')] }];
  await fs.writeFile(path.join(dir, 'w.json'), JSON.stringify(doc));
  const child = spawn(process.execPath, [path.join(__dirname, '../../../bin/apilix.js'), 'flow', 'run', 'w.json'], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (c) => { const told = err.includes('Start'); err += c; if (!told && err.includes('Start')) { child.kill('SIGINT'); setTimeout(() => child.kill('SIGINT'), 30); } });
  const code = await new Promise((done) => child.on('exit', done));
  assert.deepEqual([code, hits], [1, ['/bad']], err);
  assert.match(err, /the cleanup of the flow still runs/);
  assert.match(err, /stopped: 4 steps, \d+ ms\. Stopped\. The cleanup failed: "Bad": status 500/);
}));

test('flow run: once per row of a CSV or JSON file, with reports per row', () => setup(async ({ base, hits, dir }) => {
  const doc = workspace(base);
  doc.collections[0].item[1].request.url.raw = `${base}/{{path}}/{{user}}`;
  doc.flows = [{ id: 'f', name: 'Rows', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'user', value: 'x' }] }), n('i', 'request', { collectionId: 'c', requestId: 'item', name: 'Item' })], edges: [e('s', 'next', 'i')] }];
  await fs.writeFile(path.join(dir, 'd.csv'), 'user;path\nada;ok\nbob;bad\neve;ok\n');
  await fs.writeFile(path.join(dir, 'd.json'), JSON.stringify([{ user: 'ada', path: 'ok' }]));
  const table = await cli(dir, doc, ['flow', 'run', 'w.json', '--csv', 'd.csv']);
  assert.deepEqual([table.code, hits], [1, ['/ok/ada', '/bad/bob', '/ok/eve']]);
  assert.match(table.err, /Row 2 of 3[\s\S]*Flow "Rows, row 2" failed: 2 steps, \d+ ms\. "Item" failed: status 500[\s\S]*Flow "Rows" failed: \d+ ms\. 2 of 3 rows passed, 1 failed/);
  assert.doesNotMatch(table.err, /ada/);
  const report = JSON.parse((await cli(dir, doc, ['flow', 'run', 'w.json', '--csv', 'd.csv', '--bail', '--reporter', 'json'])).out);
  assert.deepEqual([report.kind, report.skipped, report.rows.map((r) => [r.row, r.status, r.data.user, r.steps.length])], ['flow', 1, [[1, 'passed', 'ada', 2], [2, 'failed', 'bob', 2]]]);
  const json = await cli(dir, doc, ['flow', 'run', 'w.json', '--data', 'd.json', '--reporter', 'junit']);
  assert.equal(json.code, 0);
  assert.match(json.out, /<testsuite name="Rows \(row 1\)" tests="2" failures="0"/);
  for (const [args, why] of [[['--csv', 'd.csv', '--data', 'd.json'], /not both/], [['--bail'], /data file/], [['--data', 'd.csv'], /Invalid JSON/], [['--csv', 'none.csv'], /Unable to read data file/], [['--csv', ''], /--csv needs the path/], [['--data', ''], /--data needs the path/]]) {
    const bad = await cli(dir, doc, ['flow', 'run', 'w.json', ...args]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, why);
  }
}));

test('flow run: --hide-secret-inputs, which the monitor uses, masks what its alerts tell of a request', () => setup(async ({ dir }) => {
  const doc = {
    collections: [{ _id: 'c', info: { name: 'C' }, item: [{ id: 'r', name: 'Lost', request: { method: 'GET', url: { raw: 'http://{{password}}.invalid/' } } }] }], environments: [],
    flows: [{ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'password', value: '' }] } }, { id: 'a', type: 'request', x: 0, y: 0, data: { collectionId: 'c', requestId: 'r', name: 'Lost' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'a' }] }],
  };
  const report = async (...args) => { await cli(dir, doc, ['flow', 'run', 'w.json', '--var', 'password=hunter22zz', '--reporter', 'json', '--out', 'r.json', ...args]); return JSON.parse(await fs.readFile(path.join(dir, 'r.json'), 'utf8')); };
  assert.match((await report()).steps[1].result.error, /hunter22zz/);
  const hidden = await report('--hide-secret-inputs');
  assert.ok(!(hidden.message + hidden.steps[1].result.error + hidden.steps[1].result.url).includes('hunter22zz'));
}));
