'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createConformanceRouter, MAX_RESULTS } = require('./conformance-routes');

async function withApp(fn) {
  const app = express();
  app.use('/api/conformance', createConformanceRouter());
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const post = (body, raw) => fetch(`http://127.0.0.1:${server.address().port}/api/conformance`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  try { await fn(post); } finally { await new Promise(r => server.close(r)); }
}

const spec = {
  openapi: '3.0.3', info: { title: 'Shop', version: '1' },
  components: { schemas: { User: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } } } },
  paths: { '/users/{id}': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } } } } } },
};
const result = (body, extra = {}) => ({ name: 'one', method: 'GET', url: 'http://h/users/1', status: 200, body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, ...extra });

test('checks the results of a run against the specification', async () => {
  await withApp(async post => {
    const r = await post({ spec, results: [result({ id: 1 }), result({ id: 'SECRET-VALUE' })] });
    assert.equal(r.status, 200);
    const doc = await r.json();
    assert.equal(doc.summary.checked, 2);
    assert.equal(doc.summary.violating, 1);
    assert.equal(doc.violations[0].errors[0].message, 'must be integer');
    assert.doesNotMatch(JSON.stringify(doc), /SECRET-VALUE/);
  });
});

test('input is validated', async () => {
  await withApp(async post => {
    for (const body of [
      {}, { spec: {}, results: [] }, { spec: { info: {} }, results: [] }, { spec, results: 'x' }, { spec },
      { spec, results: [{ method: 'GET', url: '/x' }] },
      { spec, results: [{ method: 'GET', url: '/x', status: 200, body: 5 }] },
      { spec, results: Array(MAX_RESULTS + 1).fill(result({})) },
      { spec, results: [{ method: 'GET', url: '/x', status: 200, body: 'x'.repeat(1_000_001) }] },
    ]) assert.equal((await post(body)).status, 400, JSON.stringify(body).slice(0, 70));
    assert.equal((await post(null, '[1]')).status, 400);
    assert.equal((await post(null, '{bad')).status, 400);
  });
});

test('a specification that cannot be used gives 422 with a message, not a crash', async () => {
  await withApp(async post => {
    const paths = {};
    for (let i = 0; i < 5001; i++) paths[`/p${i}`] = { get: { responses: { 200: {} } } };
    const r = await post({ spec: { openapi: '3.0.3', info: {}, paths }, results: [result({})] });
    assert.equal(r.status, 422);
    assert.match((await r.json()).error, /more than 5000 operations/);
  });
});

test('what is not documented or not JSON is reported as not checked', async () => {
  await withApp(async post => {
    const doc = await (await post({ spec, results: [result({}, { status: 201 }), result('', { body: '' })] })).json();
    assert.equal(doc.summary.checked, 0);
    assert.equal(doc.summary.skipped, 2);
  });
});
