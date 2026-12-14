'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProvider } = require('../src/provider');
const { chatUrl, DEFAULT_API_VERSION } = require('../src/providers/azure-openai');
const { startFake, json } = require('./helpers');

const chat = (content) => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
const cfg = (fake, extra = {}) => ({ kind: 'azure-openai', baseUrl: fake.url, model: 'my-gpt', apiKey: 'az-key-123456', ...extra });
const req = { system: 'sys', messages: [{ role: 'user', content: 'hi' }], schema: 'connectionTest' };

test('calls the deployment URL with api-key, no Bearer, and no model in the body', async () => {
  const fake = await startFake((_c, res) => json(res, 200, chat('{"ok":true}')));
  try {
    const r = await createProvider(cfg(fake)).complete(req);
    assert.deepEqual(r.data, { ok: true });
    assert.deepEqual(r.usage, { inputTokens: 7, outputTokens: 3 });
    const c = fake.calls[0];
    assert.equal(c.url, `/openai/deployments/my-gpt/chat/completions?api-version=${DEFAULT_API_VERSION}`);
    assert.equal(c.headers['api-key'], 'az-key-123456');
    assert.equal(c.headers.authorization, undefined);
    assert.equal(c.body.model, undefined);
    assert.equal(c.body.response_format.type, 'json_schema');
    assert.equal(c.body.max_completion_tokens > 0, true);
  } finally { await fake.close(); }
});

test('uses the configured API version', async () => {
  const fake = await startFake((_c, res) => json(res, 200, chat('{"ok":true}')));
  try {
    await createProvider(cfg(fake, { apiVersion: '2025-03-01-preview' })).complete(req);
    assert.match(fake.calls[0].url, /api-version=2025-03-01-preview$/);
  } finally { await fake.close(); }
});

test('falls back to a prompt-described schema when response_format is rejected', async () => {
  const fake = await startFake((c, res) => (c.body.response_format
    ? json(res, 400, { error: { message: 'response_format unsupported' } })
    : json(res, 200, chat('{"ok":true}'))));
  try {
    const r = await createProvider(cfg(fake)).complete(req);
    assert.deepEqual(r.data, { ok: true });
    assert.equal(fake.calls.length, 2);
    assert.match(fake.calls[1].body.messages[0].content, /JSON schema/);
  } finally { await fake.close(); }
});

test('swaps to max_tokens when the deployment rejects max_completion_tokens', async () => {
  const fake = await startFake((c, res) => (c.body.max_completion_tokens
    ? json(res, 400, { error: { message: "Unsupported parameter: 'max_completion_tokens'. Use 'max_tokens' instead." } })
    : json(res, 200, chat('{"ok":true}'))));
  try {
    await createProvider(cfg(fake)).complete(req);
    assert.equal(fake.calls.at(-1).body.max_tokens > 0, true);
  } finally { await fake.close(); }
});

test('a 401 is an AUTH error and the key is in no message', async () => {
  const fake = await startFake((_c, res) => json(res, 401, { error: { message: 'Access denied due to invalid subscription key az-key-123456' } }));
  try {
    await assert.rejects(createProvider(cfg(fake)).complete(req), (e) => {
      assert.equal(e.code, 'AUTH');
      assert.ok(!e.message.includes('az-key-123456'));
      return true;
    });
  } finally { await fake.close(); }
});

test('endpoint forms: trailing slash and /openai are accepted', () => {
  const base = 'https://res.openai.azure.com';
  const want = `${base}/openai/deployments/d/chat/completions?api-version=${DEFAULT_API_VERSION}`;
  for (const u of [base, `${base}/`, `${base}/openai`, `${base}/openai/`]) assert.equal(chatUrl({ baseUrl: u, model: 'd' }), want);
});

test('refuses a deployment name that could change the path, a bad version, and a non-https endpoint', () => {
  const ok = { baseUrl: 'https://res.openai.azure.com', model: 'd' };
  for (const model of ['../x', 'a/b', 'a?b=1', 'a b', '', 'x'.repeat(129)]) {
    assert.throws(() => chatUrl({ ...ok, model }), { code: 'NO_PROVIDER' }, model);
  }
  for (const apiVersion of ['latest', '2024-10-21&x=1', "2024-10-21'"]) {
    assert.throws(() => chatUrl({ ...ok, apiVersion }), { code: 'NO_PROVIDER' }, apiVersion);
  }
  for (const baseUrl of ['http://res.openai.azure.com', 'ftp://x', 'https://user:pw@res.openai.azure.com', '', 'not a url']) {
    assert.throws(() => chatUrl({ ...ok, baseUrl }), { code: 'NO_PROVIDER' }, baseUrl);
  }
});

test('the openai-compat provider still sends Bearer and the model', async () => {
  const fake = await startFake((_c, res) => json(res, 200, chat('{"ok":true}')));
  try {
    await createProvider({ kind: 'openai-compat', baseUrl: fake.url, model: 'llama', apiKey: 'k-123456' }).complete(req);
    assert.equal(fake.calls[0].headers.authorization, 'Bearer k-123456');
    assert.equal(fake.calls[0].body.model, 'llama');
    assert.equal(fake.calls[0].headers['api-key'], undefined);
  } finally { await fake.close(); }
});

test('pasted forms of the endpoint: portal Target URI, v1 endpoint, resource behind a path', () => {
  const want = (prefix) => `https://res.openai.azure.com${prefix}/openai/deployments/d/chat/completions?api-version=${DEFAULT_API_VERSION}`;
  for (const baseUrl of [
    'https://res.openai.azure.com/openai/v1',
    'https://res.openai.azure.com/openai/v1/',
    'https://res.openai.azure.com/openai/deployments/x/chat/completions?api-version=2024-02-01',
  ]) assert.equal(chatUrl({ baseUrl, model: 'd' }), want(''), baseUrl);
  assert.equal(chatUrl({ baseUrl: 'https://res.openai.azure.com/gw/openai', model: 'd' }), want('/gw'));
  assert.equal(chatUrl({ baseUrl: 'https://res.openai.azure.com/gw/', model: 'd' }), want('/gw'));
});
