'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const flowOf = (data) => ({ id: 'f', name: 'Sort', version: 1, nodes: [n('s', 'start'), n('i', 'ai', { name: 'kind', prompt: 'Sort: {{ticket}} for {{pin}}', ...data }), n('e', 'end', { status: 'success', message: '{{kind}}' })], edges: [{ id: '1', from: 's', out: 'next', to: 'i' }, { id: '2', from: 'i', out: 'success', to: 'e' }] });
const doc = (data) => ({ collections: [], environments: [{ _id: 'e', name: 'Dev', values: [{ key: 'ticket', value: 'it crashes', enabled: true }, { key: 'pin', value: 'plain word', enabled: true, secret: true }] }], activeEnvironmentId: 'e', flows: [flowOf(data)] });

/** A fake OpenAI-compatible AI, and the command in a folder of its own. */
async function setup(fn) {
  const asked = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; }).on('end', () => {
      if (req.url === '/customer') return res.end('{"city":"Lausanne"}');
      asked.push(JSON.parse(body).messages.map((m) => m.content).join('\n'));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: 'fake', choices: [{ message: { content: 'bug' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 2 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-flow-ai-'));
  const api = `http://127.0.0.1:${server.address().port}`;
  const env = { APILIX_AI_PROVIDER: 'openai-compat', APILIX_AI_BASE_URL: `${api}/v1`, APILIX_AI_MODEL: 'fake' };
  const run = async (args, vars = env) => {
    const err = [];
    const code = await runCli(args, { cwd: dir, env: vars, stdout: { write() {} }, stderr: { write: (c) => err.push(String(c)) } });
    return { code, err: err.join('') };
  };
  const write = (name, value) => fs.writeFile(path.join(dir, name), JSON.stringify(value));
  try { await fn({ run, write, env, api, asked }); } finally { server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true }); }
}

test('flow run: an AI block calls the AI of the APILIX_AI_* variables, without the secrets', () => setup(async ({ run, write, asked }) => {
  await write('w.json', doc());
  const r = await run(['flow', 'run', 'w.json']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /passed.*bug/);
  assert.match(r.err, /AI: 1 call \(30 input \/ 2 output tokens\)/);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Sort: it crashes/);
  // a secret is kept from it, also when the scripts may read it
  await run(['flow', 'run', 'w.json', '--allow-script-secrets']);
  assert.equal(asked.length, 2);
  assert.ok(!asked.join().includes('plain word'));
}));

test('flow run: without the variables, or with --no-ai, only a saved answer runs', () => setup(async ({ run, write, asked }) => {
  await write('w.json', doc());
  const missing = await run(['flow', 'run', 'w.json'], {});
  assert.equal(missing.code, 2);
  assert.match(missing.err, /calls the AI\. It requires APILIX_AI_MODEL/);
  const refused = await run(['flow', 'run', 'w.json', '--no-ai']);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /not allowed to \(--no-ai/);
  await write('w.json', doc({ mode: 'saved', saved: 'idea' }));
  const saved = await run(['flow', 'run', 'w.json', '--no-ai'], {});
  assert.equal(saved.code, 0, saved.err);
  assert.ok(!saved.err.includes('AI:'));
  assert.equal(asked.length, 0);
}));

test('monitor: a target calls the AI only with "allowAi": true', () => setup(async ({ run, write, asked }) => {
  await write('w.json', doc());
  const config = (more) => write('m.json', { outDir: 'out', targets: [{ name: 'sort', flow: 'Sort', workspace: 'w.json', ...more }] });
  await config({});
  assert.equal((await run(['monitor', 'm.json', '--once'])).code, 1);
  assert.equal(asked.length, 0);
  await config({ allowAi: true });
  assert.equal((await run(['monitor', 'm.json', '--once'])).code, 0);
  assert.equal(asked.length, 1);
  await config({ allowAi: 'yes' });
  assert.match((await run(['monitor', 'm.json', '--once'])).err, /allowAi must be true or false/);
  await write('m.json', { targets: [{ name: 'c', collection: 'c.json', allowAi: true }] });
  assert.match((await run(['monitor', 'm.json', '--once'])).err, /allowAi is for a flow/);
}));

test('flow run: a column with the name of a secret is not sent, whatever it looks like', () => setup(async ({ run, write, asked }) => {
  await write('w.json', doc({ prompt: 'Log says: {{password}}, {{ticket}}' }));
  await write('d.json', [{ password: 'sunny garden' }]);
  const r = await run(['flow', 'run', 'w.json', '--data', 'd.json']);
  assert.equal(r.code, 0, r.err);
  assert.match(asked[0], /Log says: <redacted>, it crashes/);
}));

test('flow run: --ai-shape-only, and the size of what is sent', () => setup(async ({ run, write, env, api, asked }) => {
  const flow = flowOf({ prompt: 'Where?', attach: true, pick: 'body' });
  flow.nodes.push(n('r', 'request', { collectionId: 'c', requestId: 'r', name: 'Customer' }));
  flow.edges = [{ id: '0', from: 's', out: 'next', to: 'r' }, { id: '1', from: 'r', out: 'success', to: 'i' }];
  const collections = [{ _id: 'c', info: { name: 'C' }, item: [{ id: 'r', name: 'Customer', request: { method: 'GET', url: { raw: `${api}/customer` } } }] }];
  await write('w.json', { ...doc(), collections, flows: [flow] });
  await run(['flow', 'run', 'w.json']);
  await run(['flow', 'run', 'w.json', '--ai-shape-only']);
  await write('m.json', { outDir: 'out', targets: [{ name: 'sort', flow: 'Sort', workspace: 'w.json', allowAi: true, aiShapeOnly: true }] });
  await run(['monitor', 'm.json', '--once']);
  assert.deepEqual(asked.map((t) => [t.includes('city'), t.includes('Lausanne')]), [[true, true], [true, false], [true, false]]);

  const big = doc();
  big.environments[0].values[0].value = 'word '.repeat(8000);
  await write('w.json', big);
  const long = await run(['flow', 'run', 'w.json']);
  assert.equal(long.code, 1);
  assert.match(long.err, /above the 8000 allowed .*APILIX_AI_MAX_CONTEXT_TOKENS/);
  assert.equal((await run(['flow', 'run', 'w.json'], { ...env, APILIX_AI_MAX_CONTEXT_TOKENS: '50000' })).code, 0);
  assert.match((await run(['flow', 'run', 'w.json'], { ...env, APILIX_AI_MAX_CONTEXT_TOKENS: 'big' })).err, /must be a whole number/);
}));
