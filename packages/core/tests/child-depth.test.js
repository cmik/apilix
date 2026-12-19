'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');
const { setExecutorConfig } = require('../src/request-engine');

async function withServer(fn) {
  const state = { hits: [] };
  const server = http.createServer((req, res) => { state.hits.push(req.url); res.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, state); } finally { await new Promise(r => server.close(r)); }
}

const req = (id, name, url, code) => ({ id, name, request: { method: 'GET', url: { raw: url } }, ...(code ? { event: [{ listen: 'test', script: { exec: [code] } }] } : {}) });

async function run(items) {
  const col = { info: { name: 'D', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: items };
  return executePreparedCollectionRun(prepareCollectionRun({ collection: col, allCollectionItems: items, executeChildRequests: true, environment: {}, collectionVariables: {}, globals: {}, iterations: 1 }));
}

test.afterEach(() => setExecutorConfig({ maxChildDepth: 10 }));

test('a request that launches itself stops after 10 levels by default, and says so', async () => {
  await withServer(async (base, state) => {
    const out = await run([req('l', 'Loop', `${base}/loop`, "apx.executeRequest('Loop', () => {});")]);
    assert.equal(state.hits.length, 11); // the request of the run and 10 levels
    const failed = out.iterations[0].results[0].testResults.filter(t => t.passed === false);
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /10 levels deep at most/);
  });
});

test('the limit is a setting: lower, higher, and 0 = no limit', async () => {
  await withServer(async (base, state) => {
    setExecutorConfig({ maxChildDepth: 3 });
    await run([req('l', 'Loop', `${base}/loop`, "apx.executeRequest('Loop', () => {});")]);
    assert.equal(state.hits.length, 4);
  });
  await withServer(async (base, state) => {
    setExecutorConfig({ maxChildDepth: 0 });
    // no limit: the chain ends by itself after 25 calls (a counter in the URL path of a shared variable)
    const code = "const n = Number(apx.collectionVariables.get('n') || 0); if (n < 25) { apx.collectionVariables.set('n', String(n + 1)); apx.executeRequest('Loop', () => {}); }";
    await run([req('l', 'Loop', `${base}/loop`, code)]);
    assert.equal(state.hits.length, 26);
  });
});

test('an invalid value falls back to 10', async () => {
  setExecutorConfig({ maxChildDepth: 'many' });
  await withServer(async (base, state) => {
    await run([req('l', 'Loop', `${base}/loop`, "apx.executeRequest('Loop', () => {});")]);
    assert.equal(state.hits.length, 11);
  });
});

test('two requests that call each other stop the same way', async () => {
  await withServer(async (base, state) => {
    setExecutorConfig({ maxChildDepth: 4 });
    const out = await run([
      req('a', 'A', `${base}/a`, "apx.executeRequest('B', () => {});"),
      req('b', 'B', `${base}/b`, "apx.executeRequest('A', () => {});"),
    ]);
    assert.ok(state.hits.length < 30);
    assert.ok(out.iterations[0].results[0].testResults.some(t => t.passed === false && /deep at most/.test(t.error)));
  });
});

test('a normal chain of requests launched by requests still works', async () => {
  await withServer(async (base, state) => {
    const out = await run([
      req('a', 'A', `${base}/a`, "apx.executeRequest('B', () => {});"),
      req('b', 'B', `${base}/b`, "apx.executeRequest('C', () => {});"),
      req('c', 'C', `${base}/c`),
    ]);
    assert.ok(state.hits.includes('/a') && state.hits.includes('/b') && state.hits.includes('/c'));
    assert.equal(out.iterations[0].results[0].testResults.filter(t => t.passed === false).length, 0);
  });
});

test('a user test with the name of the limit is not mistaken for the limit', async () => {
  await withServer(async (base) => {
    const out = await run([
      req('a', 'A', `${base}/a`, "apx.executeRequest('B', () => {});"),
      req('b', 'B', `${base}/b`, "apx.test('apx.executeRequest depth limit', () => { throw new Error('mine'); });"),
    ]);
    // B's own test failed in B's results; A only gets what the limit produced, which is nothing here
    assert.equal(out.iterations[0].results[0].testResults.filter(t => t.passed === false).length, 0);
  });
});

test('the depth limit hit from a pre-request script is reported too', async () => {
  await withServer(async (base, state) => {
    const item = { id: 'l', name: 'Loop', request: { method: 'GET', url: { raw: `${base}/loop` } }, event: [{ listen: 'prerequest', script: { exec: ["apx.executeRequest('Loop', () => {});"] } }] };
    const out = await run([item]);
    assert.equal(state.hits.length, 11);
    assert.equal(out.iterations[0].results[0].testResults.filter(t => t.passed === false && /deep at most/.test(t.error)).length, 1);
  });
});

test('with child requests off the request is not run again (and says so to the script)', async () => {
  await withServer(async (base, state) => {
    const col = { info: { name: 'D', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [req('l', 'Loop', `${base}/loop`, "apx.executeRequest('Loop', (e) => { apx.test('callback error: ' + (e && e.message), () => {}); });")] };
    const out = await executePreparedCollectionRun(prepareCollectionRun({ collection: col, allCollectionItems: col.item, executeChildRequests: false, environment: {}, collectionVariables: {}, globals: {}, iterations: 1 }));
    assert.equal(state.hits.length, 1);
    assert.match(out.iterations[0].results[0].testResults[0].name, /not found in collection/);
  });
});
