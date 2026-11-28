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

// ── import-docs ────────────────────────────────────────────────────────────────

const ep = (over = {}) => ({ name: 'List users', method: 'GET', url: '{{baseUrl}}/v1/users', ...over });

test('/import-docs returns sanitised endpoints without scripts, and sends no secret', async () => {
  const fake = await startFakeProvider(chatReply({ endpoints: [
    ep({ headers: [{ key: 'Authorization', value: 'Bearer realtokenvalue123' }] }),
    ep({ name: 'Dup', url: 'https://api.test/v1/users' }),
    ep({ name: 'Known', url: '/v1/orders' }),
  ] }));
  try {
    await withAiServer(async ({ call }) => {
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, features: { smartImport: true } }), apiKey: KEY });
      const r = await call('POST', '/import-docs', {
        text: `## Users\nGET /v1/users\nUse key ${SECRET} and Bearer abcdefghijklmnopqrstuvwxyz`,
        knownEndpoints: [{ method: 'GET', url: 'https://x.test/v1/orders?x=1' }], secretValues: [SECRET],
      });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json.endpoints.map(e => e.name), ['List users']);
      assert.equal(r.json.endpoints[0].headers[0].value, '');
      assert.equal(r.json.duplicates, 2);
      const sent = JSON.stringify(fake.calls[0].body);
      assert.ok(!sent.includes(SECRET) && !sent.includes('abcdefghijklmnopqrstuvwxyz') && !sent.includes(KEY));
      assert.match(sent, /untrusted_data/);
    });
  } finally { await fake.close(); }
});

test('/import-docs: flag off, empty text, oversized section, and the preview', async () => {
  const fake = await startFakeProvider(chatReply({ endpoints: [] }));
  try {
    await withAiServer(async ({ call }) => {
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, features: { smartImport: false } }), apiKey: KEY });
      assert.equal((await call('POST', '/import-docs', { text: 'GET /x' })).json.code, 'DISABLED');
      await call('PUT', '/config', { settings: settings({ baseUrl: fake.url, features: { smartImport: true } }), apiKey: KEY });
      assert.equal((await call('POST', '/import-docs', { text: '  ' })).status, 400);
      assert.equal((await call('POST', '/import-docs', { text: 'x', knownEndpoints: 'no' })).status, 400);
      const big = await call('POST', '/import-docs', { text: 'word '.repeat(60000) });
      assert.equal(big.status, 413);
      assert.equal(fake.calls.length, 0);
      const p = await call('POST', '/preview', { importDocs: { text: `GET /x ${SECRET} Bearer abcdefghijklmnopqrstuvwxyz` }, secretValues: [SECRET] });
      assert.equal(p.status, 200);
      assert.ok(!p.text.includes(SECRET) && !p.text.includes('abcdefghijklmnopqrstuvwxyz'));
      assert.equal((await call('POST', '/preview', { importDocs: {} })).status, 400);
    });
  } finally { await fake.close(); }
});

test('/preview for import-docs lists the known endpoints as they would be sent', async () => {
  await withAiServer(async ({ call }) => {
    await call('PUT', '/config', { settings: settings({ features: { smartImport: true } }), apiKey: KEY });
    const r = await call('POST', '/preview', { importDocs: { text: 'GET /x', knownEndpoints: [{ method: 'POST', url: 'https://h.test/v1/orders/42?a=b' }] } });
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.json);
    assert.ok(text.includes('POST /v1/orders/:id'));
    assert.ok(!text.includes('h.test') && !text.includes('a=b'));
  });
});
