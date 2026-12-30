'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateFlowDocs } = require('../src/docs');
const { workspaceSecrets } = require('../src/flow-model');

const n = (id, type, data = {}, extra = {}) => ({ id, type, x: 0, y: 0, data, ...extra });
const e = (from, out, to) => ({ id: `${from}.${out}`, from, out, to });
const collections = [{ _id: 'c', info: { name: 'Shop' }, item: [{ name: 'Folder', item: [
  { id: 'login', name: 'Login', request: { method: 'POST', url: { raw: 'https://api.test/login?token=abc123def&u={{user}}' } } },
] }, { id: 'sql', name: 'Rows', request: { requestType: 'postgres', url: '' } }] }];
const environments = [{ _id: 'e1', name: 'Dev', values: [{ key: 'pin', value: 'tr0ub4dor & <3', secret: true }] }];
const sub = { id: 'f2', name: 'Pay', description: '# Pays\n\nthe **order**', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'order', value: '' }] })], edges: [] };
const flow = {
  id: 'f1', name: 'Checkout', version: 1, description: 'Buys **one** thing.\n\n<script>alert(1)</script>',
  nodes: [
    n('s', 'start', { inputs: [{ name: 'user', value: 'ada', description: 'Who buys' }, { name: 'password', value: 'hunter2hunter2' }], environmentId: 'e1' }),
    n('a', 'request', { collectionId: 'c', requestId: 'login', name: 'Login', retries: 2, retryDelay: 500 }, { note: 'Signs in' }),
    n('v', 'variable', { name: 'token', mode: 'response', path: 'data.token', from: 'a' }),
    n('w', 'variable', { name: 'api_key', mode: 'value', value: 'LITERAL-KEY-1' }),
    n('q', 'condition', { match: 'any', rules: [{ on: 'variable', name: 'user', op: 'equals', value: 'ada' }, { on: 'response', from: 'a', assertion: { type: 'status', op: 'equals', value: '200' } }] }),
    n('l', 'loop', { mode: 'list', from: 'a', path: 'ids', max: 5, together: 2 }),
    n('p', 'flow', { flowId: 'f2', name: 'Pay', inputs: [{ name: 'order', value: '{{item}}' }] }),
    n('o', 'end', { status: 'success', message: 'done', values: [{ name: 'total', value: '{{total}}', description: 'Paid' }] }),
    n('x', 'delay', { ms: 1500 }, { label: 'Alone' }),
  ],
  edges: [e('s', 'next', 'a'), e('a', 'success', 'v'), e('v', 'next', 'w'), e('w', 'next', 'q'), e('q', 'true', 'l'), e('l', 'each', 'p'), e('l', 'done', 'o'), e('q', 'false', 'o')],
};
const context = { collections, environments, flows: [flow, sub] };
const make = (format, f = flow, options = {}) => generateFlowDocs(f, context, { format, secretValues: workspaceSecrets(context), ...options });

test('flow docs: the steps in sentences, in the order they are read, and what the flow uses', () => {
  const { content, extension, mimeType, warnings } = make('markdown');
  assert.deepEqual([extension, mimeType], ['md', 'text/markdown']);
  for (const wanted of [
    /^# Checkout\n\nBuys \*\*one\*\* thing\./, /## Inputs\n\n\| Name \| Default value \| Description \|/, /\| user \| ada \| Who buys \|/,
    /\| total \| {{total}} \| Paid \| 8\. End \|/, /### 2\. Login\n\n> Signs in\n\nSends `POST https:\/\/api\.test\/login\?token=<redacted>&u={{user}}` \("Login" of the collection "Shop"\)\. When it fails, it is sent again up to 2 times, 0\.5 s apart\./,
    /failure → the flow fails/, /Sets `{{token}}` to `data\.token` in the response of \*\*2\. Login\*\*\./, /Checks that one of these is true:\n\n- `{{user}}` equals "ada"\n- Status is 200, in the response of \*\*2\. Login\*\*/,
    /for each item of `ids` in the response of \*\*2\. Login\*\*, 5 turns at most, 2 at the same time/, /### 7\. Pay\n\nRuns the flow "Pay" with these values:/, /Ends the flow as a success: done/,
    /These blocks do not run: Alone\./, /\| Login \| POST https:\/\/api\.test/, /\| Pay \| Pays the order \| 7\. Pay \|/, /## Environment\n\nDev/,
    /```mermaid\nflowchart LR\n {2}n1\(\["1 · Start"\]\)\n/, /n1 --> n2\n {2}n2 -->\|success\| n3/, /n6 -->\|each item\| n7/,
  ]) assert.match(content, wanted);
  assert.doesNotMatch(content, /hunter2|LITERAL-KEY|<script/);
  assert.match(warnings.join('\n'), /"Alone" is not linked to the start/);
  const html = make('html').content;
  assert.match(html, /<figure class="flow"/);
  assert.match(html, /<a href="#s2">2\. Login<\/a>/);
  assert.match(html, /<section class="req" id="s7">/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /hunter2|LITERAL-KEY|<script/);
  assert.match(make('html', flow, { includeCredentials: true }).content, /hunter2hunter2/);
  assert.throws(() => make('openapi'), /Unsupported format/);
  assert.throws(() => make('html', { ...flow, version: 9 }), /newer version/);
});

test('flow docs: a secret of the workspace is masked wherever it is copied, even with the credentials', () => {
  const secret = 'tr0ub4dor & <3';
  const copied = { ...flow, name: `N ${secret}`, description: `${'d'.repeat(9990)} ${secret} end`, nodes: [n('s', 'start', { inputs: [{ name: 'x', value: `a${encodeURIComponent(secret)}`, description: secret }] }, { note: secret, label: secret }), n('d', 'end', { message: secret, values: [{ name: 'y', value: JSON.stringify({ a: secret }) }] })], edges: [e('s', 'next', 'd')] };
  for (const format of ['html', 'markdown']) for (const includeCredentials of [false, true]) {
    const { content } = make(format, copied, { includeCredentials });
    assert.doesNotMatch(content, /tr0ub/);
    assert.match(content, /••••••/);
  }
});

test('flow docs: untrusted texts stay texts, and odd flows are drawn', () => {
  const bad = '"]) --> x\n```\n<img src=x onerror=alert(1)> | `a` #quot; </svg><script>';
  const nodes = [n('s', 'start', { inputs: [{ name: 'i', value: bad, description: bad }] }, { label: bad, note: bad }), n('c', 'variable', { name: 'v', value: bad }, { x: 1e6, y: -1e6, label: 'far' }), n('z', 'parallel', { branches: 8 })];
  const f = { id: 'x', name: bad, version: 1, nodes, edges: [e('s', 'next', 'c'), e('c', 'next', 'c')] };
  const html = make('html', f).content;
  assert.equal((html.match(/<\/svg>/g) || []).length, 1);
  assert.doesNotMatch(html, /<script|<img/);
  const [, width] = html.match(/viewBox="0 0 (\d+) /);
  assert.ok(Number(width) < 2000, width);
  const md = make('markdown', f).content;
  const drawn = md.slice(md.indexOf('```mermaid'), md.indexOf('```', md.indexOf('```mermaid') + 5));
  assert.equal(drawn.split('\n').length, 2 + 3 + 2 + 1);
  assert.doesNotMatch(drawn, /<|--> x/);
  assert.match(make('markdown', { id: 'y', name: 'Empty', version: 1, nodes: [], edges: [] }).content, /^# Empty\n$/);
  assert.match(make('html', { id: 'y', name: 'Empty', version: 1, nodes: [], edges: [] }).content, /<h1>Empty<\/h1>/);
  assert.match(generateFlowDocs(flow, {}, { format: 'markdown' }).content, /a request that is not in this workspace/);
});
