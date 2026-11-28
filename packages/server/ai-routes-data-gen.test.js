'use strict';

// /api/ai/generate-data and /api/ai/import-docs, against a local fake provider (never a real LLM).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createAiRouter } = require('./ai-routes');

const KEY = 'sk-test-KEY-abcdef123456';
const SECRET = 'S3CR3T-env-value-99';

async function startFakeProvider(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
      handler(res);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  };
}

async function withAiServer(fn, deps = {}) {
  const router = createAiRouter({ logger: { error: () => {} }, ...deps });
  const app = express();
  app.use('/api/ai', router);
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/ai`;
  const call = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text };
  };
  try { await fn({ call, router }); }
  finally { await new Promise(r => { server.closeAllConnections?.(); server.close(r); }); }
}

const settings = (extra = {}) => ({
  enabled: true, provider: 'openai-compat', model: 'llama', maxContextTokens: 8000, redactSecrets: true, sendResponseBodies: true, features: {}, ...extra,
});
const chatReply = (payload) => (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
};

// ── generate-data ──────────────────────────────────────────────────────────────

const row = (over = {}) => ({ case: 'ok', category: 'valid', expected_status: 200, values: [{ name: 'email', value: 'user@example.com' }, { name: 'age', value: '30' }], ...over });
const dataBody = (extra = {}) => ({
  fields: [{ name: 'email', type: 'email', enum: ['a@corp.test'] }, { name: 'age', type: 'integer', min: 0, max: 120 }],
  categories: ['valid', 'injection-lite'], count: 10, secretValues: [SECRET], ...extra,
});

test('/generate-data returns validated structured rows, and sends no value', async () => {
  const fake = await startFakeProvider(chatReply({ rows: [
    row(),
    row({ category: 'injection-lite', case: 'quote', expected_status: 400, values: [{ name: 'email', value: "'" }, { name: 'age', value: '1' }] }),
    row({ category: 'injection-lite', case: 'drop', values: [{ name: 'email', value: "'; DROP TABLE users;--" }, { name: 'age', value: '1' }] }),
  ] }));
  try {
    await withAiServer(async ({ call }) => {
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, features: { dataGen: true } }), apiKey: KEY });
      const r = await call('POST', '/generate-data', dataBody({ constraints: `use ${SECRET}` }));
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.rows.length, 2);
      assert.equal(r.json.blocked, 1);
      assert.deepEqual(r.json.columns, ['email', 'age']);
      assert.ok(!r.text.includes('DROP TABLE'));
      const sent = JSON.stringify(fake.calls[0].body);
      assert.ok(!sent.includes(SECRET));
      assert.ok(!sent.includes(KEY));
      assert.match(sent, /untrusted_data/);
      assert.equal(r.json.csv, undefined, 'the CSV is never built from the model');
    });
  } finally { await fake.close(); }
});

test('/generate-data in shape-only mode sends no enum value and no free sentence', async () => {
  const fake = await startFakeProvider(chatReply({ rows: [row()] }));
  try {
    await withAiServer(async ({ call }) => {
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, sendResponseBodies: false, features: { dataGen: true } }), apiKey: KEY });
      const r = await call('POST', '/generate-data', dataBody({ constraints: 'the customer is jane.doe' }));
      assert.equal(r.status, 200);
      assert.equal(r.json.shapeOnly, true);
      const sent = JSON.stringify(fake.calls[0].body);
      assert.ok(!sent.includes('a@corp.test') && !sent.includes('jane.doe'));
    });
  } finally { await fake.close(); }
});

test('/generate-data enforces the row cap whatever the model returns', async () => {
  const many = Array.from({ length: 200 }, (_, i) => row({ case: `r${i}`, values: [{ name: 'email', value: `u${i}@example.com` }, { name: 'age', value: String(i) }] }));
  const fake = await startFakeProvider(chatReply({ rows: many }));
  try {
    await withAiServer(async ({ call }) => {
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, maxContextTokens: 200000, features: { dataGen: true } }), apiKey: KEY });
      const r = await call('POST', '/generate-data', dataBody({ count: 5 }));
      assert.equal(r.status, 200);
      assert.ok(r.json.rows.length <= 5, `got ${r.json.rows.length}`);
      const big = await call('POST', '/generate-data', dataBody({ count: 100000 }));
      assert.equal(big.status, 200);
      assert.ok(big.json.rows.length <= 200);
    });
  } finally { await fake.close(); }
});

test('/generate-data: flag off, bad input and a structurally invalid answer', async () => {
  const fake = await startFakeProvider(chatReply({ rows: [{ case: 'x', category: 'weird', values: [] }] }));
  try {
    await withAiServer(async ({ call }) => {
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, features: { dataGen: false } }), apiKey: KEY });
      const off = await call('POST', '/generate-data', dataBody());
      assert.equal(off.json.code, 'DISABLED');
      assert.equal(fake.calls.length, 0, 'no call when the feature is off');
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, features: { dataGen: true } }), apiKey: KEY });
      assert.equal((await call('POST', '/generate-data', { categories: ['valid'] })).status, 400);
      assert.equal((await call('POST', '/generate-data', dataBody({ categories: [] }))).status, 400);
      assert.equal((await call('POST', '/generate-data', dataBody({ count: 'ten' }))).status, 400);
      const invalid = await call('POST', '/generate-data', dataBody());
      assert.equal(invalid.status, 422);
      assert.equal(invalid.json.code, 'INVALID_OUTPUT');
      assert.equal(fake.calls.length, 2, 'one retry on invalid structure');
    });
  } finally { await fake.close(); }
});

test('/preview shows the data generation payload, with no value in shape-only mode', async () => {
  await withAiServer(async ({ call }) => {
    await call('PUT', '/config', { settings: settings({ features: { dataGen: true } }), apiKey: KEY });
    const r = await call('POST', '/preview', { dataGen: dataBody({ constraints: 'jane.doe' }), settings: { sendResponseBodies: false } });
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.json);
    assert.ok(!text.includes('a@corp.test') && !text.includes('jane.doe') && !text.includes(SECRET));
    assert.ok(text.includes('email'));
    assert.equal((await call('POST', '/preview', { dataGen: { fields: 'x' } })).status, 400);
  });
});
