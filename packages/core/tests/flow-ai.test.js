'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareFlowRun, executePreparedFlowRun } = require('../src/flow-runner');
const { executeFlowDataRun } = require('../src/flow-data-runner');
const { checkFlow, stopFlow, MAX_FIELDS } = require('../src/flow-model');
const { MAX_AI_CALLS, answerProblem } = require('../src/flow-ai');
const { flowToN8n } = require('../src/flow-n8n');

const seen = [];
const server = http.createServer((req, res) => { seen.push(req.url); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ticket":{"title":"Broken","password":"hunter2-long"},"access_token":"abcdefgh12"}'); });
let base;
test.before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.closeAllConnections(); server.close(); });
test.beforeEach(() => { seen.length = 0; });

const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const ai = (id, data = {}) => n(id, 'ai', { name: 'answer', prompt: 'Hello', ...data });
const OUT = { start: 'next', cleanup: 'next', variable: 'next', loop: 'each', parallel: 'b1' };
const flow = (nodes, text, inputs = [], id = 'f') => {
  const all = [n('s', 'start', { inputs }), ...nodes];
  return { id, name: id, version: 1, nodes: all, edges: text.split(' ').map((l) => { const [left, to] = l.split('>'); const [from, out] = left.split('.'); return { id: l, from, out: out || OUT[all.find((x) => x.id === from).type] || 'success', to }; }) };
};
const collections = () => [{ _id: 'c', info: { name: 'C' }, variable: [], item: [{ id: 'get', name: 'get', request: { method: 'GET', url: { raw: `${base}/get?a={{answer}}` } } }] }];
const get = n('g', 'request', { collectionId: 'c', requestId: 'get', name: 'get' });
/** An AI that keeps what it was asked. */
function fake(reply = 'ok') {
  const asked = [];
  const aiFn = async (input) => {
    asked.push(input);
    const answer = typeof reply === 'function' ? await reply(input, asked.length) : reply;
    return { answer, model: 'm', usage: { inputTokens: 10, outputTokens: 2 }, notes: [], sent: { system: input.system, prompt: input.prompt } };
  };
  return { asked, aiFn };
}
const prepare = (f, payload = {}) => prepareFlowRun({ flow: f, collections: collections(), ...payload });
const run = (f, payload, options) => executePreparedFlowRun(prepare(f, payload), options);
const step = (out, id) => out.steps.find((s) => s.nodeId === id);

test('a text answer goes in a variable the next blocks read', async () => {
  const { asked, aiFn } = fake('  bug \n');
  const out = await run(flow([ai('a', { system: 'You sort {{what}}', prompt: 'Sort: {{title}}' }), get], 's>a a>g', [{ name: 'title', value: 'It broke' }, { name: 'what', value: 'tickets' }]), { aiFn });
  assert.equal(out.status, 'passed');
  assert.deepEqual([asked[0].system, asked[0].prompt, asked[0].attachment, asked[0].schema, asked[0].maxTokens], ['You sort tickets', 'Sort: It broke', undefined, undefined, 1024]);
  assert.deepEqual(seen, ['/get?a=bug']);
  assert.deepEqual(step(out, 'a').value, { name: 'answer', text: 'bug' });
  assert.deepEqual(step(out, 'a').ai, { model: 'm', sent: { system: 'You sort tickets', prompt: 'Sort: It broke' }, calls: 1, inputTokens: 10, outputTokens: 2 });
  assert.deepEqual(out.ai, { calls: 1, inputTokens: 10, outputTokens: 2 });
});

test('a JSON answer: its fields are variables, one that does not fit is a failure and leaves none', async () => {
  const fields = [{ name: 'kind' }, { name: 'score', type: 'number', description: '0 to 10' }, { name: 'tags', type: 'list' }];
  const { asked, aiFn } = fake((_, call) => (call === 1 ? { kind: 'bug', score: 7, tags: ['a', 'b'] } : { kind: 'bug' }));
  const seenTags = n('l', 'loop', { mode: 'variable', variable: 'answer.tags' });
  const f = flow([ai('a', { output: 'json', fields }), seenTags, n('v', 'variable', { name: 'x', value: '{{item}}-{{answer.score}}' }), ai('b', { output: 'json', fields }), n('w', 'variable', { name: 'y', value: '{{answer.kind}}' })], 's>a a>l l>v l.done>b b.failure>w');
  const out = await run(f, { aiFn });
  assert.equal(out.status, 'passed');
  assert.deepEqual(asked[0].schema.required, ['kind', 'score', 'tags']);
  assert.deepEqual(asked[0].schema.properties.score, { type: 'number', description: '0 to 10' });
  assert.deepEqual(step(out, 'a').returned.map((r) => r.name), ['answer.kind', 'answer.score', 'answer.tags']);
  assert.deepEqual(out.steps.filter((s) => s.nodeId === 'v').map((s) => s.value.text), ['a-7', 'b-7']);
  assert.match(step(out, 'b').message, /"score" is missing/);
  assert.equal(step(out, 'w').value.text, '{{answer.kind}}'); // not the one of the first answer
});

test('a saved answer calls nobody, and needs no AI', async () => {
  const out = await run(flow([ai('a', { mode: 'saved', prompt: '', output: 'json', fields: [{ name: 'ok', type: 'boolean' }], saved: '{"ok":true}' }), n('v', 'variable', { name: 'x', value: '{{answer.ok}}' })], 's>a a>v'));
  assert.equal(step(out, 'v').value.text, 'true');
  assert.equal(step(out, 'a').ai.saved, true);
  assert.equal(out.ai.calls, 0);
});

test('without the AI, nothing is sent, also when the block is in a flow it runs', () => {
  const inner = flow([ai('a')], 's>a', [], 'in');
  const outer = flow([get, n('x', 'flow', { flowId: 'in' })], 's>g g>x');
  assert.throws(() => prepare(outer, { flows: [inner], aiUnavailable: 'It is off' }), /calls the AI. It is off/);
  assert.throws(() => prepare(inner), /cannot be called from here/);
  assert.throws(() => prepare(inner, { aiFn: 'x' }), /cannot be called/);
});

test('a response is attached, whole or in part', async () => {
  const { asked, aiFn } = fake();
  await run(flow([get, ai('a', { attach: true, from: 'g', path: 'ticket.title' }), ai('b', { attach: true, pick: 'body' }), ai('c', { attach: true, pick: 'header', header: 'Content-Type' })], 's>g g>a a>b b>c'), { aiFn });
  assert.deepEqual(asked[0].attachment, { pick: 'json', names: ['ticket', 'title'], text: 'Broken' });
  assert.match(asked[1].attachment.text, /^\{"ticket"/);
  assert.deepEqual(asked[2].attachment, { pick: 'header', names: ['Content-Type'], text: 'application/json' });
});

test('secrets are not put in the message, and are given to be masked elsewhere', async () => {
  const { asked, aiFn } = fake();
  const f = flow([n('v', 'variable', { name: 'copy', value: 'x{{pin}}x{{key}}' }), ai('a', { prompt: '{{pin}} {{key}} {{copy}} {{password}} {{sessionToken}} {{plain}}' })], 's>v v>a', [{ name: 'password', value: 'abc' }]);
  await run(f, { aiFn, environment: { pin: '12', key: 'S3cretValue', sessionToken: 'looks-like-one', plain: 'hello', hid: 'hidden-one' }, secretKeys: { c: ['pin', 'key'] }, hiddenKeys: ['hid'] }, { tellVariables: true });
  assert.equal(asked[0].prompt, '<redacted> <redacted> <redacted> <redacted> <redacted> hello');
  for (const value of ['S3cretValue', 'looks-like-one', 'hidden-one']) assert.ok(asked[0].secretValues.includes(value), value);
  assert.ok(!asked[0].secretValues.includes('hello'));
});

test('an error that quotes a secret is not told', async () => {
  const out = await run(flow([ai('a')], 's>a'), { environment: { key: 'S3cretValue' }, secretKeys: ['key'], aiFn: async () => { throw new Error('bad S3cretValue'); } });
  assert.equal(out.status, 'failed');
  assert.ok(!JSON.stringify(out).includes('S3cretValue'));
});

test('the calls of a run are counted together: loops, branches, second tries', async () => {
  const { asked, aiFn } = fake();
  const f = flow([n('l', 'loop', { mode: 'count', count: '30', together: 5 }), ai('a'), n('v', 'variable', { name: 'x', value: '1' })], 's>l l>a a.failure>v');
  const out = await run(f, { aiFn });
  assert.equal(asked.length, MAX_AI_CALLS);
  assert.equal(out.ai.calls, MAX_AI_CALLS);
  assert.match(out.steps.findLast((s) => s.nodeId === 'a').message, /has made its 20 calls/);

  const twice = [];
  const json = flow([n('l', 'loop', { mode: 'count', count: '30' }), ai('a', { output: 'json', fields: [{ name: 'k' }] })], 's>l l>a');
  const again = await run(json, { aiFn: async (i) => { twice.push(i.mayRetry()); return { answer: { k: 'v' }, usage: {} }; } });
  assert.equal(again.ai.calls, MAX_AI_CALLS);
  assert.equal(twice.length, MAX_AI_CALLS / 2);
});

test('the rows of a data file share the calls, and their use is added up', async () => {
  const { asked, aiFn } = fake();
  const rows = Array.from({ length: 25 }, (_, i) => [String(i)]);
  const out = await executeFlowDataRun(prepare(flow([ai('a', { prompt: '{{x}}' })], 's>a', [{ name: 'x', value: '' }]), { aiFn }), { columns: ['x'], rows });
  assert.equal(asked.length, MAX_AI_CALLS);
  assert.deepEqual([out.passed, out.failed, out.ai.calls, out.ai.inputTokens], [20, 5, 20, 200]);
});

test('a Stop, or the time of the block, ends the call', async () => {
  const never = (signals) => (i) => { signals.push(i.signal); return new Promise(() => {}); };
  const signals = [];
  const runState = { paused: false, stopped: false };
  setTimeout(() => stopFlow(runState), 120);
  const from = Date.now();
  const out = await run(flow([ai('a')], 's>a'), { aiFn: never(signals) }, { runState });
  assert.equal(out.status, 'stopped');
  assert.ok(Date.now() - from < 2000);
  assert.equal(signals[0].aborted, true);

  const prepared = prepare(flow([ai('a', { timeout: 5000 })], 's>a'), { aiFn: never(signals) });
  prepared.flow.nodes.find((x) => x.id === 'a').data.timeout = 100;
  const late = await executePreparedFlowRun(prepared);
  assert.match(late.message, /did not answer within/);
  assert.equal(late.ai.calls, 1);
  assert.equal(signals[1].aborted, true);
});

test('an empty answer is a failure; in the cleanup it does not keep the rest from running', async () => {
  const { aiFn } = fake('  ');
  const f = flow([ai('a'), n('c', 'cleanup'), ai('b'), n('v', 'variable', { name: 'x', value: '1' })], 's>a c>b b>v');
  const out = await run(f, { aiFn });
  assert.match(out.message, /empty answer/);
  assert.ok(step(out, 'v'));
});

test('what is wrong in a block', () => {
  const wrong = (data) => checkFlow(flow([ai('a', data)], 's>a')).issues.filter((i) => i.level === 'error').map((i) => i.message).join(' ');
  assert.equal(wrong({}), '');
  assert.match(wrong({ prompt: ' ' }), /has no message/);
  assert.match(wrong({ name: '__proto__' }), /variable name/);
  assert.match(wrong({ mode: 'x', output: 'y' }), /where its answer comes from.*what kind/);
  assert.match(wrong({ apilixPendingImport: 'Hello' }), /waits for your review/);
  assert.match(wrong({ output: 'json' }), /no field/);
  assert.match(wrong({ output: 'json', fields: [{ name: 'a b' }, { name: 'constructor' }, { name: 'k' }, { name: 'k' }, { name: 'z', type: 'date' }] }), /field 1 needs.*field 2 needs.*"k" is there twice.*"z" is of an unknown kind/);
  assert.match(wrong({ output: 'json', fields: Array.from({ length: MAX_FIELDS + 1 }, (_, i) => ({ name: `f${i}` })) }), /more than 20 fields/);
  assert.match(wrong({ mode: 'saved' }), /no saved answer/);
  assert.match(wrong({ mode: 'saved', output: 'json', fields: [{ name: 'k' }], saved: '{"k":1}' }), /"k" is not a text/);
  assert.match(wrong({ attach: true, from: 'nobody' }), /reads the response of a block that is not there/);
  assert.equal(wrong({ from: 'nobody' }), ''); // nothing is attached
  assert.equal(answerProblem([{ name: 'k', type: 'text' }], JSON.parse('{"k":"v","__proto__":1}')), 'it has fields that were not asked for');
});

test('the export to n8n says that it cannot take this block yet', () => {
  const f = flow([ai('a')], 's>a');
  assert.throws(() => flowToN8n({ flow: f, flows: [f], collections: [] }), /AI block/);
});

test('ten JSON blocks at the same time use the calls that are left, no more', async () => {
  const { asked, aiFn } = fake(async () => { await new Promise((r) => setTimeout(r, 20)); return { k: 'v' }; });
  const data = { output: 'json', fields: [{ name: 'k' }] };
  const f = flow([n('l', 'loop', { mode: 'count', count: '10' }), ai('a', data), n('m', 'loop', { mode: 'count', count: '10', together: 10 }), ai('b', data)], 's>l l>a l.done>m m>b');
  const out = await run(f, { aiFn });
  assert.deepEqual([out.status, asked.length], ['passed', 20]);
});

test('a call that was not made does not count', async () => {
  const out = await run(flow([ai('a')], 's>a'), { aiFn: async () => { throw Object.assign(new Error('too long'), { notSent: true }); } });
  assert.deepEqual([out.status, out.ai.calls], ['failed', 0]);
});

test('a response that cannot be read takes the failure way, and no earlier answer is left', async () => {
  const { asked, aiFn } = fake();
  const read = { attach: true, path: 'nothing.here' };
  const f = flow([get, ai('a'), ai('b', read), n('v', 'variable', { name: 'x', value: '{{answer}}' }), n('c', 'cleanup'), ai('d', { name: 'other' }), ai('e', { ...read, name: 'other' }), n('w', 'variable', { name: 'y', value: '{{other}}' })], 's>g g>a a>b b.failure>v c>d d>e e>w');
  const out = await run(f, { aiFn });
  assert.equal(asked.length, 2);
  assert.match(step(out, 'b').message, /"nothing.here" is not in the response/);
  assert.equal(step(out, 'v').value.text, '{{answer}}');
  assert.equal(step(out, 'w').value.text, '{{other}}');
});

test('a secret is masked as it is written in JSON, and by the value it had before a script changed it', async () => {
  const { asked, aiFn } = fake();
  const tricky = 'pa"ss\\wo\nrd99';
  const renew = n('r', 'script', { script: 'apx.environment.set("sess", "session-NEW-value"); apx.environment.set("refreshToken", "renewed-one-1");' });
  await run(flow([renew, ai('a')], 's>r r>a'), { aiFn, environment: { pin: tricky, sess: 'session-OLD-value', refreshToken: 'renewed-one-0' }, hiddenKeys: ['pin', 'sess'] });
  for (const value of [JSON.stringify(tricky).slice(1, -1), 'session-OLD-value', 'session-NEW-value', 'renewed-one-0', 'renewed-one-1']) assert.ok(asked[0].secretValues.includes(value), value);
});

test('with too many secrets to hide, the AI is no longer called', async () => {
  const { asked, aiFn } = fake();
  const environment = Object.fromEntries(Array.from({ length: 11000 }, (_, i) => [`k${i}`, `value-${i}`]));
  const out = await run(flow([ai('a')], 's>a'), { aiFn, environment, hiddenKeys: Object.keys(environment) });
  assert.match(out.message, /too many secret values/);
  assert.equal(asked.length, 0);
});

test('the fields of an answer are not taken for secrets by their names; what is left out is told', async () => {
  const { asked, aiFn } = fake((i) => (i.schema ? { key: 'category', code: 'bug' } : 'ok'));
  const f = flow([ai('a', { output: 'json', fields: [{ name: 'key' }, { name: 'code' }] }), ai('b', { prompt: '{{answer.key}} {{answer.code}} {{myPassword}}', name: 'other' })], 's>a a>b');
  const out = await run(f, { aiFn, environment: { myPassword: 'long-password-1' } });
  assert.equal(asked[1].prompt, '{{answer.key}} {{answer.code}} <redacted>'); // put in place by buildFlowPrompt
  assert.deepEqual(asked[1].answers, { 'answer.key': 'category', 'answer.code': 'bug' });
  assert.ok(!asked[1].secretValues.includes('category'));
  assert.deepEqual(step(out, 'b').notes, ['Not sent, as a secret or by its name: {{myPassword}}']);
});

test('the fields of an earlier answer under the same name are gone', async () => {
  const { aiFn } = fake((i) => (i.schema ? { kind: 'bug' } : 'hello'));
  const f = flow([ai('a', { output: 'json', fields: [{ name: 'kind' }] }), ai('b'), n('v', 'variable', { name: 'x', value: '{{answer}} {{answer.kind}}' })], 's>a a>b b>v');
  assert.equal(step(await run(f, { aiFn }), 'v').value.text, 'hello {{answer.kind}}');
});

test('an id too long for a number is refused rather than changed', () => {
  assert.match(answerProblem([{ name: 'id', type: 'number' }], JSON.parse('{"id":12345678901234567890}')), /too long for a number/);
  assert.equal(answerProblem([{ name: 'id', type: 'number' }], { id: 1.5 }), null);
});

test('a credential known by its name is masked, also when an AI block will use this name; the keys of tickets are not', async () => {
  const { asked, aiFn } = fake('done');
  const list = n('t', 'variable', { name: 'tickets', value: '[{"key":"PROJ-1234","code":"bug","title":"It broke PROJ-1234","token":"abcdefgh9999"}]' });
  const f = flow([ai('a', { prompt: 'Hi {{token}}' }), list, n('l', 'loop', { mode: 'variable', variable: 'tickets', itemVar: 'ticket' }), ai('b', { name: 'token', prompt: '{{ticket.key}} {{ticket.code}}: {{ticket.title}} {{ticket.token}}' }), ai('c', { prompt: '{{token}} {{tickets}}' })], 's>a a>t t>l l>b b>c');
  await run(f, { aiFn, environment: { token: 'abcdefgh1234' } });
  assert.equal(asked[0].prompt, 'Hi <redacted>');
  assert.ok(asked[0].secretValues.includes('abcdefgh1234'));
  assert.equal(asked[1].prompt, 'PROJ-1234 bug: It broke PROJ-1234 <redacted>');
  assert.equal(asked[2].prompt, '{{token}} [{"key":"PROJ-1234","code":"bug","title":"It broke PROJ-1234","token":"<redacted>"}]');
});

test('turns at the same time do not take the answers of each other for secrets', async () => {
  const { asked, aiFn } = fake((i, call) => (i.schema ? { key: `category-number-${call}x9` } : 'ok'));
  const f = flow([n('l', 'loop', { mode: 'count', count: '3', together: 3 }), ai('a', { output: 'json', fields: [{ name: 'key' }] }), n('d', 'delay', { ms: 50 }), ai('b', { name: 'other', prompt: 'got {{answer.key}}' })], 's>l l>a a>d d.next>b');
  await run(f, { aiFn });
  assert.deepEqual(asked.filter((i) => !i.schema).map((i) => i.answers['answer.key']).sort(), [1, 2, 3].map((k) => `category-number-${k}x9`));
});

test('settings about a credential, and words, are not hidden everywhere', async () => {
  const { asked, aiFn } = fake();
  await run(flow([ai('a', { prompt: 'To the customer about {{tokenUrl}}' })], 's>a'), { aiFn, environment: { authMode: 'customer', tokenUrl: 'https://api.example.com', password: 'administrator' } });
  const inputs = [{ name: 'authMode', value: 'customer' }, { name: 'tokenUrl', value: 'https://api.example.com' }, { name: 'item', value: 'x' }];
  await run(flow([ai('a', { prompt: 'To the customer about {{tokenUrl}} {{authMode}}' })], 's>a', inputs), { aiFn });
  assert.deepEqual([asked[1].prompt, asked[1].secretValues], ['To the customer about https://api.example.com customer', []]);
  const loop = n('l', 'loop', { mode: 'variable', variable: 'rows' });
  await run(flow([loop, ai('a', { prompt: 'Check {{item.key}}' })], 's>l l>a', [{ name: 'rows', value: '[{"key":"kx9f8a7b6c5d4e3f"}]' }]), { aiFn });
  assert.equal(asked[2].prompt, 'Check <redacted>');
  assert.equal(asked[0].prompt, 'To the customer about https://api.example.com');
  assert.deepEqual(asked[0].secretValues, []);
});

test('only what an AI block gave is taken away with its answer', async () => {
  const { aiFn } = fake((_, call) => (call < 3 ? 'ok' : ''));
  const note = n('v', 'variable', { name: 'r.note', value: 'mine' });
  const f = flow([note, ai('a', { name: 'r' }), n('l', 'loop', { mode: 'count', count: '1' }), ai('b', { name: 'item' }), n('w', 'variable', { name: 'x', value: '{{r}} {{r.note}} {{item}}' }), ai('c', { name: 'r' }), n('z', 'variable', { name: 'y', value: '{{r}} {{r.note}}' })], 's>v v>a a>l l>b l.done>w w>c c.failure>z');
  const out = await run(f, { aiFn });
  assert.equal(step(out, 'w').value.text, 'ok mine {{item}}');
  assert.equal(step(out, 'z').value.text, '{{r}} mine');
});

test('a password on a line of a variable is masked, as in a response', async () => {
  const { asked, aiFn } = fake();
  await run(flow([ai('a', { prompt: 'Explain {{config}}' })], 's>a', [{ name: 'config', value: 'db:\n  password: supersecret\n  user: ada' }]), { aiFn });
  assert.equal(asked[0].prompt, 'Explain db:\n  password: <redacted>\n  user: ada');
});

test('an answer copied in another variable, or given to another flow, is not a secret', async () => {
  const { asked, aiFn } = fake((i) => (i.schema ? { key: 'K-12345678' } : 'ok'));
  const inner = flow([ai('x', { prompt: '{{key}}' })], 's>x', [{ name: 'key', value: '' }], 'inner');
  const f = flow([ai('a', { output: 'json', fields: [{ name: 'key' }] }), n('v', 'variable', { name: 'ticketKey', value: '{{answer.key}}' }), ai('b', { name: 'other', prompt: '{{ticketKey}} {{answer.key}}' }), n('r', 'flow', { flowId: 'inner', inputs: [{ name: 'key', value: '{{answer.key}}' }] })], 's>a a>v v>b b>r');
  const out = await run(f, { aiFn, flows: [f, inner] });
  assert.equal(out.status, 'passed', out.message);
  assert.deepEqual(asked[1].answers, { ticketKey: 'K-12345678', 'answer.key': 'K-12345678' });
  assert.deepEqual(asked[2].answers, { key: 'K-12345678' });
  assert.deepEqual([asked[1].secretValues, asked[2].secretValues], [[], []]);
});

test('an AI block nothing leads to does not keep the flow from running', async () => {
  const out = await run(flow([ai('a'), n('d', 'delay', { ms: 1 })], 's>d'));
  assert.equal(out.status, 'passed');
  const inner = flow([ai('a')], 's>a', [], 'inner');
  const outer = (links) => { const f = flow([n('r', 'flow', { flowId: 'inner' }), n('d', 'delay', { ms: 1 })], links); return prepare(f, { flows: [f, inner] }); };
  assert.ok(outer('s>d'));
  assert.throws(() => outer('s>d d.next>r'), /calls the AI/);
  assert.throws(() => prepare(flow([ai('a'), n('c', 'cleanup'), n('d', 'delay', { ms: 1 })], 's>d c>a')), /calls the AI/);
});

test('a value goes by the name it was read under, not only by its variable', async () => {
  const { asked, aiFn } = fake();
  const f = flow([get, n('v', 'variable', { name: 'x', mode: 'response', pick: 'json', path: 'access_token' }), ai('a', { prompt: '{{x}}' })], 's>g g>v v>a');
  const out = await run(f, { aiFn });
  assert.equal(asked[0].prompt, '<redacted>');
  assert.ok(asked[0].secretValues.includes('abcdefgh12'));
  assert.match(step(out, 'a').notes[0], /\{\{x\}\}/);
  const errors = [{ name: 'errors', value: '[{"code":"insufficient_funds"}]' }];
  const loop = flow([n('l', 'loop', { mode: 'variable', variable: 'errors' }), n('k', 'variable', { name: 'kind', value: '{{item.code}}' }), ai('a', { prompt: '{{item.code}} {{kind}}' })], 's>l l>k k>a', errors);
  await run(loop, { aiFn });
  assert.deepEqual([asked[1].prompt, asked[1].secretValues], ['insufficient_funds insufficient_funds', []]);
  await run(flow([n('l', 'loop', { mode: 'variable', variable: 'tokens' }), ai('a', { prompt: '{{item}}' })], 's>l l>a', [{ name: 'tokens', value: '["kx9f8a7b6c5d"]' }]), { aiFn });
  assert.equal(asked[2].prompt, '<redacted>');
});

test('what is copied from a value that sounds secret is not told either', async () => {
  const { asked, aiFn } = fake();
  const environment = { password: 'abcdefghijkl' };
  const inner = flow([ai('x', { prompt: 'use {{given}}' })], 's>x', [{ name: 'given', value: '' }], 'inner');
  const f = flow([n('v', 'variable', { name: 'y', value: '{{password}}' }), n('w', 'variable', { name: 'z', value: '{{y}}' }), n('c', 'script', { script: "apx.flow.set('copy', apx.environment.get('password'))" }), ai('a', { prompt: 'use {{y}} {{z}} {{copy}}' }), n('r', 'flow', { flowId: 'inner', inputs: [{ name: 'given', value: '{{y}}' }] })], 's>v v>w w>c c>a a>r');
  const out = await run(f, { aiFn, environment, flows: [f, inner] });
  assert.equal(out.status, 'passed', out.message);
  assert.deepEqual(asked.map((i) => i.prompt), ['use <redacted> <redacted> <redacted>', 'use <redacted>']);
});

test('an input that is a common word is not cut out of the rest', async () => {
  const { asked, aiFn } = fake();
  await run(flow([ai('a', { prompt: 'The admin asks: {{password}}' })], 's>a', [{ name: 'password', value: 'admin' }]), { aiFn });
  assert.deepEqual([asked[0].prompt, asked[0].secretValues], ['The admin asks: <redacted>', []]);
});

test('an answer kept under a longer name stays; a saved answer needs no response', async () => {
  const { aiFn } = fake();
  const f = flow([ai('a', { name: 't' }), ai('b', { name: 't.sum' }), ai('c', { name: 't' }), n('v', 'variable', { name: 'x', value: '{{t.sum}}' })], 's>a a>b b>c c>v');
  assert.equal(step(await run(f, { aiFn }), 'v').value.text, 'ok');
  assert.deepEqual(checkFlow(flow([ai('a', { mode: 'saved', saved: 'x', attach: true, from: 'gone', pick: 'header' })], 's>a')).issues, []);
  assert.equal(checkFlow(flow([ai('a', { attach: true, from: 'gone' })], 's>a')).issues.length, 1);
});

test('a loop goes by every name that leads to its list, or by the answer it reads', async () => {
  const { asked, aiFn } = fake((i) => (i.schema ? { tokens: ['checkout-flow'] } : 'ok'));
  const inputs = [{ name: 'tokens.data', value: '["kx9f8a7b6c5d"]' }, { name: 'passwords.list', value: '[{"v":"hunterXY-1"}]' }];
  const loop = (id, variable) => n(id, 'loop', { mode: 'variable', variable });
  const f = flow([loop('l', 'tokens.data'), ai('a', { prompt: '{{item}}' }), loop('m', 'passwords.list'), ai('b', { prompt: '{{item.v}}' }), ai('c', { name: 'r', output: 'json', fields: [{ name: 'tokens', type: 'list' }] }), loop('o', 'r.tokens'), ai('d', { prompt: '{{item}}' })], 's>l l>a l.done>m m>b m.done>c c>o o>d', inputs);
  await run(f, { aiFn });
  assert.deepEqual(asked.map((i) => i.prompt), ['<redacted>', '<redacted>', 'Hello', '{{item}}']);
  assert.deepEqual(asked[3].answers, { item: 'checkout-flow' });
});

test('a password that is by chance what an AI block answered is still one', async () => {
  const { asked, aiFn } = fake('letmein');
  const f = flow([ai('a', { name: 'role' }), n('v', 'variable', { name: 'password', value: '{{given}}' }), ai('b', { prompt: 'pw {{password}}' })], 's>a a>v v>b', [{ name: 'given', value: 'letmein' }]);
  await run(f, { aiFn });
  assert.equal(asked[1].prompt, 'pw <redacted>');
});

test('a script that keeps the token of a response does not make it readable', async () => {
  const { asked, aiFn } = fake();
  const own = collections();
  own[0].item[0].event = [{ listen: 'test', script: { exec: ["apx.environment.set('mine', apx.response.json().access_token); apx.environment.set('title', apx.response.json().ticket.title)"] } }];
  const f = flow([get, n('c', 'script', { collectionId: 'c', script: "apx.flow.set('t', apx.response.json().access_token)" }), ai('a', { prompt: '{{t}} {{mine}} {{title}}' })], 's>g g>c c>a');
  const out = await run(f, { aiFn, collections: own });
  assert.equal(out.status, 'passed', out.message);
  assert.equal(asked[0].prompt, '<redacted> <redacted> Broken');
});

test('turns at the same time keep the codes of their errors; a first try is counted when the second does not end', async () => {
  const { asked, aiFn } = fake();
  const value = JSON.stringify(['insufficient_funds', 'card_declined_x', 'expired_card_y'].map((code) => ({ code })));
  await run(flow([n('l', 'loop', { mode: 'variable', variable: 'errors', together: 3 }), n('d', 'delay', { ms: 30 }), ai('a', { prompt: '{{item}}' })], 's>l l>d d.next>a', [{ name: 'errors', value }]), { aiFn });
  assert.ok(asked.length === 3 && asked.every((i) => !i.prompt.includes('<redacted>')));
  const slow = async ({ mayRetry }) => { mayRetry({ inputTokens: 7000, outputTokens: 500 }); await new Promise(() => {}); };
  const out = await run(flow([ai('a', { timeout: 1000 })], 's>a'), { aiFn: slow });
  assert.deepEqual(out.ai, { calls: 2, inputTokens: 7000, outputTokens: 500 });
});

test('the app gets the answer in full, unless it holds a secret; the others do not', async () => {
  const long = 'x '.repeat(400) + 'end';
  const f = flow([ai('a')], 's>a');
  assert.equal(step(await run(f, { aiFn: fake(long).aiFn }, { tellVariables: true }), 'a').ai.answer, long);
  assert.equal(step(await run(f, { aiFn: fake(long).aiFn }), 'a').ai.answer, undefined);
  const told = step(await run(f, { aiFn: fake(`${long} S3cretPin-9`).aiFn, environment: { pin: 'S3cretPin-9' }, hiddenKeys: ['pin'] }, { tellVariables: true }), 'a');
  assert.equal(told.ok, true);
  assert.equal(told.ai.answer, undefined);
  assert.equal(step(await run(flow([ai('a', { mode: 'saved', saved: long })], 's>a'), {}, { tellVariables: true }), 'a').ai.answer, undefined);
});
