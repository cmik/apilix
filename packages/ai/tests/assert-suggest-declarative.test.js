'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { suggestAssertions, sanitizeDeclarative } = require('../src/assert-suggest');
const { getPrompt } = require('../src/prompts');
const { validateOutput } = require('../src/validate');

const SECRET = 'S3CR3T-env-value-99';
const response = {
  status: 201,
  statusText: 'Created',
  headers: { 'content-type': 'application/json', 'set-cookie': 'sid=abcdef123456' },
  responseTime: 42,
  body: JSON.stringify({ id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', status: 'active', total: 30, items: [{ price: 10 }, { price: 20 }], note: SECRET }),
};
const request = { method: 'POST', url: 'https://api.test/orders', header: [{ key: 'Authorization', value: 'Bearer abcdefghijklmnop' }] };

const fake = (answer, calls = []) => ({
  calls,
  complete: async (req) => { calls.push(req); return { data: answer, usage: { inputTokens: 10, outputTokens: 5 }, model: 'm', latencyMs: 3 }; },
});
const sug = (title, assertion, kind = 'body', extra = {}) => ({ title, kind, assertion, confidence: 'high', ...extra });

test('the declarative schema accepts the contract and rejects unknown kinds, types or fields', () => {
  const ok = { suggestions: [sug('a', { type: 'status', op: 'equals', value: '201' }, 'status')] };
  assert.equal(validateOutput('assertSuggestDeclarative', ok).ok, true);
  assert.equal(validateOutput('assertSuggestDeclarative', { suggestions: [sug('a', { type: 'status', op: 'equals' }, 'capture')] }).ok, false);
  assert.equal(validateOutput('assertSuggestDeclarative', { suggestions: [sug('a', { type: 'script', op: 'x' })] }).ok, false);
  assert.equal(validateOutput('assertSuggestDeclarative', { suggestions: [sug('a', { type: 'status', op: 'equals', extra: 1 })] }).ok, false);
  assert.equal(validateOutput('assertSuggestDeclarative', { suggestions: [{ title: 'a', kind: 'body', confidence: 'high' }] }).ok, false);
});

test('only assertions that pass on the captured response are kept, checked in-process with the runner evaluator', async () => {
  const provider = fake({
    suggestions: [
      sug('Status is 201', { type: 'status', op: 'equals', value: '201' }, 'status'),
      sug('Status is 200', { type: 'status', op: 'equals', value: '200' }, 'status'),
      sug('Id is a uuid', { type: 'json', op: 'format', path: 'id', value: 'uuid' }, 'schema'),
      sug('Invented field', { type: 'json', op: 'exists', path: 'missing.deep' }),
      sug('Status is a known value', { type: 'json', op: 'equals', path: 'status', value: 'active' }),
      sug('Two items', { type: 'json', op: 'length-equals', path: 'items', value: '2' }),
      sug('Content type', { type: 'header', op: 'contains', name: 'Content-Type', value: 'json' }, 'header'),
      sug('Fast enough', { type: 'time', op: 'lt', value: '2000' }, 'timing', { volatile: true }),
      sug('Too fast', { type: 'time', op: 'lt', value: '1' }, 'timing'),
    ],
  });
  const r = await suggestAssertions({ provider, request, response, format: 'declarative', secretValues: [SECRET] });
  assert.equal(r.format, 'declarative');
  assert.deepEqual(r.suggestions.map(s => s.title), ['Status is 201', 'Id is a uuid', 'Status is a known value', 'Two items', 'Content type', 'Fast enough']);
  assert.ok(r.suggestions.every(s => s.assertion && s.script === undefined && s.executed === true));
  assert.ok(r.suggestions.every(s => /^ai-[0-9a-f]{10}$/.test(s.id)), 'ids derive from the assertion, not from the position');
  assert.equal(new Set(r.suggestions.map(s => s.id)).size, r.suggestions.length);
  assert.equal(r.suggestions.find(s => s.title === 'Fast enough').volatile, true);
  assert.equal(r.discardedCount, 3);
  assert.deepEqual(r.discarded.map(d => d.title), ['Status is 200', 'Invented field', 'Too fast']);
  assert.ok(r.discarded.every(d => d.reason));
  assert.equal(r.executed, true);
});

test('the model is asked for the declarative schema and prompt, and the default is still the script one', async () => {
  const calls = [];
  await suggestAssertions({ provider: fake({ suggestions: [] }, calls), response, format: 'declarative' });
  assert.equal(calls[0].schema, 'assertSuggestDeclarative');
  assert.match(calls[0].system, /not code/);
  assert.ok(!/apx\.test/.test(calls[0].system), 'no script API is described');
  const calls2 = [];
  const r = await suggestAssertions({ provider: fake({ suggestions: [] }, calls2), response });
  assert.equal(calls2[0].schema, 'assertSuggest');
  assert.equal(r.format, 'script');
  const calls3 = [];
  await suggestAssertions({ provider: fake({ suggestions: [] }, calls3), response, format: 'weird' });
  assert.equal(calls3[0].schema, 'assertSuggest');
});

test('hostile or malformed output is dropped, bounded and neutralised; nothing is executed', () => {
  const out = sanitizeDeclarative([
    sug('Script', { type: 'script', op: 'x', value: 'apx.test()' }),
    sug('Unknown op', { type: 'status', op: 'explode', value: '1' }),
    sug('Variable', { type: 'json', op: 'equals', path: 'a', value: '{{secret}}' }),
    sug('Bad path', { type: 'json', op: 'exists', path: 'a..b' }),
    sug('Bad kind', { type: 'status', op: 'equals', value: '200' }, 'capture'),
    sug('Proto', { type: 'json', op: 'exists', path: '__proto__.x' }),
    sug('  Title with <img src=x onerror=1> and ![x](http://evil.test/p.png)  ', { type: 'status', op: 'class', value: '2xx' }, 'status'),
    sug('Dup A', { type: 'status', op: 'class', value: '2xx' }, 'status'),
    { title: 'No assertion', kind: 'body', confidence: 'high' },
    null,
    'text',
    sug('', { type: 'status', op: 'equals', value: '200' }),
    sug('With id', { id: 'evil', type: 'json', op: 'type', path: 'a', value: 'string', enabled: false }),
  ]);
  // `__proto__.x` is a well-formed path; the evaluator never walks the prototype, so it fails on any response (below)
  assert.deepEqual(out.map(o => o.assertion.type + ':' + o.assertion.op), ['json:exists', 'status:class', 'json:type']);
  assert.ok(out.every(o => o.assertion.id === undefined), 'the editor makes its own ids');
  assert.ok(out.every(o => !/<img|!\[/.test(o.title)));
  const many = sanitizeDeclarative(Array.from({ length: 80 }, (_, i) => sug(`s${i}`, { type: 'status', op: 'equals', value: String(200 + i) }, 'status')));
  assert.equal(many.length, 20);
});

test('a prototype path never passes the validation on the response', async () => {
  const provider = fake({ suggestions: [sug('Proto', { type: 'json', op: 'exists', path: '__proto__.x' }), sug('Constructor', { type: 'json', op: 'exists', path: 'constructor' })] });
  const r = await suggestAssertions({ provider, response, format: 'declarative' });
  assert.equal(r.suggestions.length, 0);
  assert.equal(r.discardedCount, 2);
});

test('secrets never reach the provider; the shape-only mode sends no value and no existing assertion text', async () => {
  const calls = [];
  await suggestAssertions({
    provider: fake({ suggestions: [] }, calls), request, response, format: 'declarative', secretValues: [SECRET],
    existingAssertions: ['Status is 201', `JSON note equals "${SECRET}"`],
  });
  const sent = JSON.stringify(calls[0]);
  assert.ok(!sent.includes(SECRET), 'a secret value is scrubbed everywhere, existing assertions included');
  assert.ok(!sent.includes('abcdefghijklmnop'));
  assert.ok(sent.includes('existingAssertions') && sent.includes('Status is 201'));
  assert.ok(sent.includes('untrusted_data'));

  const shape = [];
  await suggestAssertions({ provider: fake({ suggestions: [] }, shape), request, response, format: 'declarative', sendResponseBodies: false, existingAssertions: ['Status is 201'] });
  const sentShape = JSON.stringify(shape[0]);
  assert.ok(!sentShape.includes('active') && !sentShape.includes('f47ac10b'), 'no value of the body');
  assert.ok(!sentShape.includes('existingAssertions'));
});

test('validation uses the real body even when only its shape was sent', async () => {
  const provider = fake({ suggestions: [sug('Status is a string', { type: 'json', op: 'type', path: 'status', value: 'string' }, 'schema')] });
  const r = await suggestAssertions({ provider, request, response, format: 'declarative', sendResponseBodies: false });
  assert.equal(r.shapeOnly, true);
  assert.equal(r.suggestions.length, 1);
});

test('the latency the model saw is the one the timing assertions are checked against; an abort stops validation', async () => {
  const provider = fake({ suggestions: [sug('Under 50', { type: 'time', op: 'lt', value: '50' }, 'timing'), sug('Under 40', { type: 'time', op: 'lt', value: '40' }, 'timing')] });
  const r = await suggestAssertions({ provider, response, format: 'declarative' });
  assert.deepEqual(r.suggestions.map(s => s.title), ['Under 50']);
  const noTime = await suggestAssertions({ provider, response: { ...response, responseTime: undefined }, format: 'declarative' });
  assert.equal(noTime.suggestions.length, 0, 'without a known latency a time check cannot pass');
  const ac = new AbortController();
  const aborting = { complete: async () => { ac.abort(); return { data: { suggestions: [sug('a', { type: 'status', op: 'equals', value: '201' }, 'status')] }, usage: {}, model: 'm' }; } };
  await assert.rejects(() => suggestAssertions({ provider: aborting, response, format: 'declarative', signal: ac.signal }), /cancelled/);
});

test('the prompt names every type and op the evaluator knows', () => {
  const { OPS } = require('@apilix/core/assertions');
  const p = getPrompt('assertSuggestDeclarative', { data: '{}' });
  for (const ops of Object.values(OPS)) for (const op of ops) assert.ok(p.system.includes(op), `the prompt does not mention ${op}`);
  assert.ok(p.user.includes('untrusted_data'));
});
