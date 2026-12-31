'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TOKEN = `tok-${'x'.repeat(30)}`;
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

let api; let child; let target; let base; let hits = [];
test.before(async () => {
  target = http.createServer((req, res) => {
    hits.push(req.url);
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ids":[1,2,3]}'); }, req.url === '/slow' ? 150 : 0);
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${target.address().port}`;
  const port = await freePort();
  api = `http://127.0.0.1:${port}/api`;
  child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_HOST: '', APILIX_ALLOWED_HOSTS: '', APILIX_ACCESS_TOKEN: TOKEN, PORT: String(port) }, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('server running')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code})`)));
  });
});
test.after(() => { child.kill(); target.closeAllConnections(); target.close(); });
test.beforeEach(() => { hits = []; });

const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const e = (from, out, to) => ({ id: `${from}.${out}`, from, out, to });
const req = (id) => n(id, 'request', { collectionId: 'c', requestId: id, name: id });
const collections = () => [{ _id: 'c', info: { name: 'C' }, item: [
  { id: 'list', name: 'list', request: { method: 'GET', url: { raw: `${base}/list` } } },
  { id: 'slow', name: 'slow', request: { method: 'GET', url: { raw: `${base}/slow` } } },
  { id: 'sql', name: 'sql', request: { method: 'SQLITE', requestType: 'database', url: { raw: '' }, database: { connectionId: 'db', databaseType: 'sqlite', operation: 'query', dialect: 'sqlite', query: 'select 12345 as id', params: '[]' } } },
] }];
const flow = (nodes, edges) => ({ id: 'f', name: 'F', version: 1, nodes: [n('s', 'start'), ...nodes], edges });
const slowLoop = () => flow([n('l', 'loop', { mode: 'count', count: '20' }), req('slow')], [e('s', 'next', 'l'), e('l', 'each', 'slow')]);
const post = (route, body, headers = { 'x-apilix-token': TOKEN }, signal) => fetch(`${api}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}), signal });

/** Run and read the events; `on(event, data, all)` is called for each. */
async function run(f, extra = {}, on = async () => {}) {
  const res = await post('/flow/run', { flow: f, collections: collections(), ...extra });
  assert.equal(res.status, 200, res.status === 200 ? '' : await res.text());
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop();
    for (const part of parts) {
      const [, event, data] = /^event: (.+)\ndata: (.+)$/.exec(part);
      events.push([event, JSON.parse(data)]);
      await on(event, JSON.parse(data), events);
    }
  }
  return events;
}
const outcome = (events) => events.at(-1)[1];

test('breakpoints: the run pauses, does one step, takes new breakpoints, goes on', async () => {
  const f = flow([n('a', 'variable', { name: 'a', value: '1' }), n('b', 'variable', { name: 'b', value: '2' }), n('c', 'variable', { name: 'c', value: '3' }), n('d', 'variable', { name: 'd', value: '4' })], [e('s', 'next', 'a'), e('a', 'next', 'b'), e('b', 'next', 'c'), e('c', 'next', 'd')]);
  const at = [];
  let runId;
  const events = await run(f, { breakpoints: { f: ['a'] } }, async (event, data) => {
    if (event === 'run-id') runId = data.runId;
    if (event !== 'paused') return;
    at.push(`${data.nodeId} ${data.reason} ${data.variables.length}`);
    if (at.length === 1) { assert.equal((await post(`/run/${runId}/step`)).status, 200); return; }
    assert.equal((await post(`/run/${runId}/breakpoints`, { breakpoints: { f: 'd' } })).status, 400);
    assert.equal((await post(`/run/${runId}/breakpoints`, { breakpoints: { f: ['d'] } })).status, 200);
    assert.equal((await post(`/run/${runId}/resume`)).status, 200);
  });
  assert.deepEqual(at, ['a breakpoint 0', 'b step 1', 'd breakpoint 3']);
  assert.equal(outcome(events).status, 'passed');
  for (const route of ['step', 'breakpoints']) assert.equal((await post(`/run/${runId}/${route}`, { breakpoints: {} })).status, 404);
  assert.equal((await post('/flow/run', { flow: f, collections: [], breakpoints: ['a', 1] })).status, 400);
});

test('a flow is streamed step by step', async () => {
  const events = await run(flow([req('list'), n('l', 'loop', { mode: 'list', from: 'list', path: 'ids' }), n('v', 'variable', { name: 'x', value: '{{item}}' })], [e('s', 'next', 'list'), e('list', 'success', 'l'), e('l', 'each', 'v')]));
  assert.deepEqual([events[0][0], events[1][0], events[2][0], events.at(-1)[0]], ['run-id', 'step-start', 'step-end', 'flow-end']);
  assert.equal(outcome(events).status, 'passed');
  assert.deepEqual(events.filter(([k, d]) => k === 'step-end' && d.type === 'variable').map(([, d]) => d.value.text), ['1', '2', '3']);
  assert.deepEqual(hits, ['/list']);
});

test('the access token is needed, and a flow that cannot run is refused before anything is sent', async () => {
  assert.equal((await post('/flow/run', { flow: slowLoop() }, {})).status, 401);
  const lost = await post('/flow/run', { flow: flow([req('gone')], [e('s', 'next', 'gone')]), collections: collections() });
  assert.equal(lost.status, 400);
  const told = await lost.json();
  assert.match(told.error, /no longer exists/);
  assert.equal(told.issues[0].nodeId, 'gone');
  for (const bad of [{}, { flow: slowLoop(), collections: {} }, { flow: slowLoop(), schemaMode: 'x' }, { flow: 'x' }, { flow: slowLoop(), collections: collections(), secretKeys: 'k' }, { flow: slowLoop(), collections: collections(), allowedDomains: { c: 'x' } }, { flow: slowLoop(), collections: collections(), databases: 1 }]) {
    assert.equal((await post('/flow/run', bad)).status, 400);
  }
  assert.deepEqual(hits, []);
});

test('pause holds the flow, resume goes on, stop ends it', async () => {
  let id; let held;
  const events = await run(slowLoop(), {}, async (event, data, all) => {
    if (event === 'run-id') id = data.runId;
    if (event !== 'step-end' || data.type !== 'request') return;
    const sent = all.filter(([k, d]) => k === 'step-end' && d.type === 'request').length;
    if (sent === 1) {
      await post(`/run/${id}/pause`);
      await new Promise((r) => setTimeout(r, 400)); // a request already leaving may finish
      const before = hits.length;
      await new Promise((r) => setTimeout(r, 500));
      held = hits.length === before;
      await post(`/run/${id}/resume`);
    }
    if (sent === 3) await post(`/run/${id}/stop`);
  });
  assert.equal(held, true);
  assert.equal(outcome(events).status, 'stopped');
  assert.ok(hits.length >= 3 && hits.length < 8, `${hits.length} requests`);
});

test('a page that goes away stops the flow', async () => {
  const gone = new AbortController();
  const res = await post('/flow/run', { flow: slowLoop(), collections: collections() }, undefined, gone.signal);
  await res.body.getReader().read();
  gone.abort();
  await new Promise((r) => setTimeout(r, 500));
  const before = hits.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(hits.length, before);
  assert.ok(before < 8);
});

test('a SQLite request: the rows are read by the next block', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-flow-')), 'a.sqlite');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const events = await run(
    flow([req('sql'), n('v', 'variable', { name: 'id', mode: 'response', path: 'rows[0].id' })], [e('s', 'next', 'sql'), e('sql', 'success', 'v')]),
    { databases: [{ _id: 'db', name: 'Lite', type: 'sqlite', filePath: file }] },
  );
  assert.equal(outcome(events).status, 'passed', outcome(events).message);
  assert.equal(events.at(-2)[1].value.text, '12345');
  assert.deepEqual(events.at(-2)[1].variables, [{ name: 'id', scope: 'flow', text: '12345', change: 'added' }]);
});

test('a connection sees the variables as the request does: a protected flow variable wins, a removed one is gone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sql = (id, query, script) => ({ id, name: id, ...(script ? { event: [{ listen: 'test', script: { exec: [script] } }] } : {}), request: { method: 'SQLITE', requestType: 'database', url: { raw: '' }, database: { connectionId: 'db', databaseType: 'sqlite', operation: 'query', dialect: 'sqlite', query, params: '[]' } } });
  const cols = [{ _id: 'c', info: { name: 'C' }, item: [sql('make', 'create table t (x)', "apx.environment.unset('file')"), sql('again', 'select x from t')] }];
  const databases = [{ _id: 'db', name: 'Lite', type: 'sqlite', filePath: path.join(dir, '{{file}}.sqlite') }];
  const chosen = await run(flow([n('v', 'variable', { name: 'file', value: '{{src}}' }), req('make')], [e('s', 'next', 'v'), e('v', 'next', 'make')]),
    { collections: cols, databases, globals: { file: 'A', src: 'B' }, secretKeys: ['src'] });
  assert.equal(outcome(chosen).status, 'passed', outcome(chosen).message);
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.endsWith('.sqlite')), ['B.sqlite']);
  const removed = await run(flow([req('make'), req('again')], [e('s', 'next', 'make'), e('make', 'success', 'again')]),
    { collections: cols, databases, environment: { file: 'C' } });
  assert.equal(outcome(removed).status, 'failed');
  assert.equal(outcome(removed).message.includes('again'), true, outcome(removed).message);
});

test('turns at the same time on a connection whose file holds a variable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = await run(flow([n('v', 'variable', { name: 'names', value: '["a","b","c","d","e","f"]' }), n('l', 'loop', { mode: 'variable', variable: 'names', together: 3 }), req('sql')], [e('s', 'next', 'v'), e('v', 'next', 'l'), e('l', 'each', 'sql')]),
    { databases: [{ _id: 'db', name: 'Lite', type: 'sqlite', filePath: path.join(dir, '{{item}}.sqlite') }] });
  assert.equal(outcome(events).status, 'passed', outcome(events).message);
  assert.equal(events.filter(([name, d]) => name === 'step-end' && d.type === 'request').length, 6);
});

test('names that are not texts are refused; a wait sends something', async (t) => {
  for (const extra of [{ secretKeys: [{ key: 'src' }] }, { secretKeys: { c: [1] } }, { allowedDomains: [null] }, { hiddenKeys: { c: ['x'] } }]) {
    assert.equal((await post('/flow/run', { flow: flow([], []), collections: [], ...extra })).status, 400, JSON.stringify(extra));
  }
  const express = require('express');
  const { registerFlowRoutes } = require('./flow-routes');
  const app = express();
  app.use(express.json());
  registerFlowRoutes(app, { runStates: new Map(), databaseFns: () => ({}), heartbeatMs: 20 });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/flow/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flow: flow([n('d', 'delay', { ms: 150 })], [e('s', 'next', 'd')]), collections: [] }) });
  const text = await res.text();
  assert.match(text, /\n\n: heartbeat\n\n/);
  assert.match(text, /event: flow-end/);
});

test('a stop, or a page that goes away, starts the cleanup; a second stop cuts it', async () => {
  const f = flow([n('d', 'delay', { ms: 5000 }), n('k', 'cleanup'), req('slow'), req('list')], [e('s', 'next', 'd'), e('k', 'next', 'slow'), e('slow', 'success', 'list')]);
  const stops = async (at) => { let id; return run(f, {}, async (event, data) => { if (event === 'run-id') id = data.runId; if (event === 'step-start' && at.includes(data.nodeId)) await post(`/run/${id}/stop`); }); };
  assert.deepEqual([outcome(await stops(['d'])).cleanup, hits], [{ status: 'passed' }, ['/slow', '/list']]);
  hits = [];
  assert.deepEqual([outcome(await stops(['d', 'slow'])).cleanup.status, hits], ['stopped', ['/slow']]);
  hits = [];
  const gone = new AbortController();
  const res = await post('/flow/run', { flow: f, collections: collections() }, undefined, gone.signal);
  await res.body.getReader().read();
  await new Promise((r) => setTimeout(r, 200));
  gone.abort();
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepEqual(hits, ['/slow', '/list']);
});

test('a page that goes away while the cleanup is paused: the cleanup goes on', async () => {
  const f = flow([n('d', 'delay', { ms: 0 }), n('k', 'cleanup'), req('list')], [e('s', 'next', 'd'), e('k', 'next', 'list')]);
  const gone = new AbortController();
  const res = await post('/flow/run', { flow: f, collections: collections(), breakpoints: { f: ['list'] } }, undefined, gone.signal);
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('event: paused')) text += new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(hits, []);
  gone.abort();
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(hits, ['/list']);
});

test('a data file: the flow once per row, some rows only; bad data is refused', async () => {
  const f = flow([n('c', 'condition', { rules: [{ on: 'variable', name: 'ok', op: 'equals', value: 'yes' }] }), req('list'), n('e', 'end', { status: 'failure', message: 'no' })], [e('s', 'next', 'c'), e('c', 'true', 'list'), e('c', 'false', 'e')]);
  const data = { columns: ['ok'], rows: [['yes'], ['no'], ['yes']] };
  const events = await run(f, { data });
  assert.deepEqual(events.filter(([k]) => k === 'row-end').map(([, d]) => [d.row, d.status]), [[1, 'passed'], [2, 'failed'], [3, 'passed']]);
  assert.deepEqual([outcome(events).message, hits.length, outcome(events).rows], ['2 of 3 rows passed, 1 failed', 2, undefined]);
  assert.equal((await run(f, { data, bail: true })).filter(([k]) => k === 'row-end').length, 2);
  assert.deepEqual((await run(f, { data, only: [2] })).filter(([k]) => k === 'row-end').map(([, d]) => d.row), [2]);
  for (const extra of [{ data: { columns: ['ok'], rows: [[1]] } }, { data: null }, { data, only: ['1'] }]) {
    const res = await post('/flow/run', { flow: f, collections: collections(), ...extra });
    assert.equal(res.status, 400);
  }
});

test('an AI block: off until the settings turn it on, then the provider gets the masked message', async () => {
  const asked = [];
  const provider = http.createServer((q, res) => { let body = ''; q.on('data', (d) => { body += d; }); q.on('end', () => {
    asked.push({ auth: q.headers.authorization, ...JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'bug' } }], usage: { prompt_tokens: 9, completion_tokens: 1 } }));
  }); });
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  const configure = (features, enabled = true, model = 'm') => fetch(`${api}/ai/config`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-apilix-token': TOKEN }, body: JSON.stringify({ apiKey: 'K-123456', settings: { enabled, provider: 'openai-compat', baseUrl: `http://127.0.0.1:${provider.address().port}`, model, features } }) });
  const f = flow([n('i', 'ai', { name: 'kind', prompt: 'Sort {{title}} {{pin}}' }), n('v', 'variable', { name: 'x', value: '{{kind}}!' })], [e('s', 'next', 'i'), e('i', 'success', 'v')]);
  const payload = { environment: { title: 'It broke', pin: 'S3cretPin' }, secretKeys: ['pin'] };
  // what the payload says about the AI counts for nothing
  const refused = async (why, headers) => {
    const res = await post('/flow/run', { flow: f, collections: [], ...payload, aiFn: true, aiUnavailable: 'mine' }, { 'x-apilix-token': TOKEN, ...headers });
    assert.equal(res.status, 400);
    const { error, issues } = await res.json();
    assert.match(error, why);
    assert.equal(issues[0].nodeId, 'i');
  };
  try {
    await refused(/AI features are off/);
    assert.equal((await configure({})).status, 200);
    await refused(/AI blocks of flows are off/);
    await configure({ flowAi: true }, true, '');
    await refused(/No model is chosen/);
    await configure({ flowAi: true });
    await refused(/Only the computer that runs/, { 'x-forwarded-for': '10.0.0.1' });
    assert.equal(asked.length, 0);
    const events = await run(f, payload);
    assert.deepEqual([outcome(events).status, outcome(events).ai], ['passed', { calls: 1, inputTokens: 9, outputTokens: 1 }]);
    const steps = events.filter(([k]) => k === 'step-end').map(([, d]) => d);
    assert.equal(steps.at(-1).value.text, 'bug!');
    assert.equal(steps[1].ai.sent.prompt, 'Sort It broke <redacted>');
    assert.equal(asked[0].auth, 'Bearer K-123456');
    // the "secrets" event tells the app what to hide
    assert.ok(!JSON.stringify([asked[0].messages, events.filter(([k]) => k !== 'secrets')]).match(/S3cretPin|K-123456/));
  } finally {
    await fetch(`${api}/ai/config`, { method: 'DELETE', headers: { 'x-apilix-token': TOKEN } });
    provider.closeAllConnections(); provider.close();
  }
});

test('the preview of an AI block: what would leave, masked, without calling anything', async () => {
  const f = { id: 'f', name: 'F', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'kind', system: 'Be brief', prompt: 'Sort {{title}} {{pin}} {{later}}', attach: true, pick: 'body', output: 'json', fields: [{ name: 'k', type: 'text' }] })], edges: [e('s', 'next', 'i')] };
  const ask = async (body) => { const res = await post('/flow/ai-preview', { flow: f, lastResponse: { status: 200, body: '{"a":1,"password":"hunter2-long"}', headers: {} }, environment: { pin: 'S3cretPin' }, variables: { title: 'It broke S3cretPin' }, secretKeys: ['pin'], ...body }); return { status: res.status, ...(await res.json()) }; };
  const got = await ask({});
  assert.equal(got.status, 200, got.error);
  assert.match(got.prompt, /^Sort It broke <redacted> <redacted> \{\{later\}\}\n\n<data>\n/);
  assert.match(got.prompt, /"a": ?1/);
  assert.ok(!JSON.stringify(got).match(/S3cretPin|hunter2/));
  assert.ok(got.notes.some((t) => t.includes('{{pin}}')));
  assert.match(got.schema, /"k"/);
  assert.ok(got.rules && got.estimatedTokens > 50);
  // what an AI block answered is no secret, whatever its field is called
  const about = { ...f, nodes: [f.nodes[0], { ...f.nodes[1], data: { name: 'x', prompt: 'It is {{answer.key}}, {{other.key}}' } }] };
  const variables = { 'answer.key': 'login-problem-7', 'other.key': 'zk39-aab1-77' };
  assert.equal((await ask({ flow: about, variables, aiAnswers: ['answer.key'] })).prompt, 'It is login-problem-7, <redacted>');
  assert.equal((await ask({ aiAnswers: 'x' })).status, 400);
  // the limits of the screen
  assert.ok(!(await ask({ aiSettings: { sendResponseBodies: false } })).prompt.includes(': 1'));
  assert.match((await ask({ aiSettings: { maxContextTokens: 100 } })).error, /tokens/);
  assert.match((await ask({ lastResponse: undefined })).error, /no response/);
  assert.equal((await ask({ flow: { ...f, nodes: [n('s', 'start'), req('list')] } })).status, 400);
  assert.equal((await ask({ lastResponse: 'x' })).status, 400);
  assert.equal((await post('/flow/ai-preview', { flow: f }, {})).status, 401);
  assert.deepEqual(hits, []);
});
