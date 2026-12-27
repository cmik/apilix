'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const multer = require('multer');
const { registerLoadRoutes } = require('./load-routes');

async function withTarget(handler, fn) {
  const hits = [];
  const server = http.createServer((q, r) => { hits.push(q.url); handler(q, r); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, hits); } finally { await new Promise(r => server.close(r)); }
}

async function withApp(fn) {
  const app = express();
  registerLoadRoutes(app, { upload: multer({ storage: multer.memoryStorage() }) });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/load`;
  try { await fn(base); } finally { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
}

const collectionOf = (url) => ({ info: { name: 'c' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url: { raw: url } } }] });
function form(data, csv) {
  const f = new FormData();
  f.append('data', typeof data === 'string' ? data : JSON.stringify(data));
  if (csv) f.append('csvFile', new Blob([csv]), 'rows.csv');
  return f;
}

/** Read the event stream to its end: [{ event, data }]. */
async function readEvents(res, onEvent) {
  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop();
    for (const part of parts) {
      let event = 'message'; let data = '';
      for (const line of part.split('\n')) { if (line.startsWith('event: ')) event = line.slice(7); else if (line.startsWith('data: ')) data = line.slice(6); }
      const parsed = { event, data: JSON.parse(data) };
      events.push(parsed);
      if (onEvent) await onEvent(parsed);
    }
  }
  return events;
}

const payloadOf = (url, extra = {}) => ({ collection: collectionOf(url), environment: {}, collectionVariables: {}, globals: {}, profile: { users: 2, duration: '1s' }, ...extra });

test('streams load-id, progress and the final report', async () => {
  await withTarget((_q, r) => r.end('ok'), async (target, hits) => withApp(async (base) => {
    const res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`)) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const events = await readEvents(res);
    assert.equal(events[0].event, 'load-id');
    assert.match(events[0].data.loadId, /^[0-9a-f]{16}$/);
    assert.equal(events[0].data.profile.maxUsers, 2);
    const last = events[events.length - 1];
    assert.equal(last.event, 'report');
    assert.equal(last.data.report.stopReason, 'completed');
    assert.equal(last.data.report.totals.requests, hits.length);
    assert.ok(hits.length > 0);
    assert.ok(events.some(e => e.event === 'progress'));
  }));
});

test('a refusal comes as JSON before anything is sent: limits, hosts, input', async () => {
  await withTarget((_q, r) => r.end('ok'), async (target, hits) => withApp(async (base) => {
    let res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`, { profile: { users: 51, duration: '1s' } })) });
    assert.equal(res.status, 409);
    let body = await res.json();
    assert.equal(body.code, 'limits');
    assert.equal(body.details.over.users, 51);
    res = await fetch(base, { method: 'POST', body: form(payloadOf('https://api.example.com/x')) });
    assert.equal(res.status, 409);
    body = await res.json();
    assert.equal(body.code, 'hosts');
    assert.equal(body.details.hosts[0].host, 'api.example.com');
    assert.equal(hits.length, 0, 'nothing was sent');

    res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`, { profile: { users: 0, duration: '1s' } })) });
    assert.equal(res.status, 400);
    for (const data of ['not json', '[]', '{}', JSON.stringify({ collection: {}, profile: { users: 1, duration: '1s' }, schemaMode: 'loud' }), JSON.stringify({ collection: collectionOf('http://127.0.0.1:1/'), profile: { users: 1, duration: '1s' }, links: [] })]) {
      res = await fetch(base, { method: 'POST', body: form(data) });
      assert.equal(res.status, 400, String(data).slice(0, 50));
    }
  }));
});

test('the confirmation flags let the guarded runs through', async () => {
  await withTarget((_q, r) => r.end('ok'), async (target) => withApp(async (base) => {
    const res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`, { profile: { users: 51, duration: '1s' }, confirm: { large: true } })) });
    assert.equal(res.status, 200);
    const events = await readEvents(res);
    assert.equal(events[events.length - 1].data.report.profile.maxUsers, 51);
  }));
});

test('only one load at a time, and the stop route ends it with a report', async () => {
  await withTarget((_q, r) => setTimeout(() => r.end('ok'), 20), async (target) => withApp(async (base) => {
    const res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`, { profile: { users: 2, duration: '30s' } })) });
    let loadId;
    let busyChecked = false;
    const events = await readEvents(res, async (e) => {
      if (e.event === 'load-id') {
        loadId = e.data.loadId;
        const second = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`)) });
        assert.equal(second.status, 409);
        assert.equal((await second.json()).code, 'busy');
        busyChecked = true;
        await fetch(`${base}/${loadId}/stop`, { method: 'POST' });
      }
    });
    assert.ok(busyChecked);
    const report = events[events.length - 1].data.report;
    assert.equal(report.stopReason, 'stopped');
    assert.ok(report.durationMs < 10000);
    // free again
    const again = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`)) });
    assert.equal(again.status, 200);
    await readEvents(again);
  }));
});

test('a client that leaves stops the load', async () => {
  let hitsAfter = 0;
  await withTarget((_q, r) => { hitsAfter++; r.end('ok'); }, async (target) => withApp(async (base) => {
    const ctl = new AbortController();
    const res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`, { profile: { users: 2, duration: '30s' } })), signal: ctl.signal });
    const reader = res.body.getReader();
    await reader.read(); // load-id
    ctl.abort();
    await new Promise(r => setTimeout(r, 400));
    const seen = hitsAfter;
    await new Promise(r => setTimeout(r, 400));
    assert.ok(hitsAfter - seen <= 2, 'no more requests once the client is gone');
    const free = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`)) });
    assert.equal(free.status, 200);
    await readEvents(free);
  }));
});

test('data rows come from a csv file; only what a load uses is taken from the payload', async () => {
  await withTarget((_q, r) => r.end('ok'), async (target, hits) => withApp(async (base) => {
    const res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x?u={{user}}`, { dbQueryFn: 'x', databases: [{ id: 'd' }], mongoConnections: { a: {} } }), 'user\nann\nbob') });
    assert.equal(res.status, 200);
    await readEvents(res);
    assert.ok(hits.some(u => u.includes('u=ann')) && hits.some(u => u.includes('u=bob')), [...new Set(hits)].join());
    const { pickPayload } = require('./load-routes');
    const picked = pickPayload({ collection: {}, dbQueryFn: 1, databases: [], mongoConnections: {}, profile: {} });
    assert.deepEqual(Object.keys(picked).sort(), ['collection', 'profile']);
  }));
});

test('an unexpected upload field is a JSON 400', async () => {
  await withTarget((_q, r) => setTimeout(() => r.end('ok'), 20), async (target) => withApp(async (base) => {
    // a file under a field name the route does not expect is refused by the upload layer
    const wrongField = new FormData();
    wrongField.append('data', JSON.stringify(payloadOf(`${target}/x`)));
    wrongField.append('otherFile', new Blob(['a']), 'a.csv');
    const res = await fetch(base, { method: 'POST', body: wrongField });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Invalid upload/);
  }));
});

test('an upload over the size limit is a JSON 400 that says so', async () => {
  const app = express();
  registerLoadRoutes(app, { upload: multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 } }) });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/load`, { method: 'POST', body: form(payloadOf('http://127.0.0.1:1/x'), 'y'.repeat(100)) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /too large/);
  } finally { await new Promise(r => server.close(r)); }
});

test('the secret names sent by the app reach the engine', async () => {
  await withTarget((_q, r) => r.end('ok'), async (target, hits) => withApp(async (base) => {
    const collection = collectionOf(`${target}/x`);
    collection.item[0].event = [{ listen: 'prerequest', script: { exec: [`apx.sendRequest('${target}/seen-' + apx.environment.get('token'), () => {});`] } }];
    const res = await fetch(base, { method: 'POST', body: form(payloadOf(`${target}/x`, { collection, environment: { token: 'sk-very-secret' }, secretKeys: ['token'], profile: { users: 1, duration: '1s' } })) });
    await readEvents(res);
    assert.ok(hits.includes('/seen-undefined'), hits.slice(0, 3).join());
    assert.ok(!hits.some(h => h.includes('sk-very-secret')));
  }));
});

test('an upload over the limits is a 400 with a clear message', async () => {
  const { takeDataFile } = require('./load-routes');
  const app = express();
  app.post('/up', takeDataFile(multer({ storage: multer.memoryStorage(), limits: { fileSize: 10, fieldSize: 20 } })), (_req, res) => res.json({ ok: true }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const send = async (...args) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/up`, { method: 'POST', body: form(...args) }); return [r.status, (await r.json()).error]; };
  try {
    assert.deepEqual(await send('{}', 'a\n1'), [200, undefined]);
    assert.deepEqual(await send('{}', 'a\n1234567890'), [400, 'The data file is too large']);
    assert.deepEqual(await send('x'.repeat(30)), [400, 'The collection to run is too large']);
  } finally { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
});
