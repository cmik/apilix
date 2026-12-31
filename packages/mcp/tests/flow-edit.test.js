'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { upsertFlow, patchFlow, deleteFlow } = require('../src/flow-edit-ops');
const { publicFlow, publicFlows, maskFlow, maskList, sharedVariables } = require('../src/flow-ops');
const { createRedactor } = require('../src/redact');

const FILE = 'demo/w.json';
const C = `${FILE}#0`;
const start = (outputs = { next: 'a' }, more = {}) => ({ id: 's', type: 'start', outputs, ...more });
const request = (id, outputs, more = {}) => ({ id, type: 'request', collection: C, request: 'Get', ...(outputs ? { outputs } : {}), ...more });
const workspace = (flows = []) => ({
  collections: [{ _id: 'c1', info: { name: 'API' }, item: [{ id: 'dir', name: 'Dir', item: [{ id: 'r1', name: 'Get', request: { method: 'GET', url: 'x' } }] }, { id: 'r2', name: 'Post', request: { method: 'POST', url: 'x' } }] }],
  environments: [{ _id: 'dev', name: 'Dev', values: [{ key: 'tok', value: 'prodSecret_5f4e', secret: true }] }], flows,
});
const ctxOf = (doc) => { const redactor = createRedactor(); redactor.addEnvironment(doc.environments[0].values); redactor.addEnvironment(sharedVariables(doc)); return { file: FILE, redactor }; };
const create = (doc, args) => upsertFlow(doc, args, ctxOf(doc));
const patch = (doc, args) => patchFlow(doc, args, ctxOf(doc));
const show = (doc, flow) => maskFlow(publicFlow(doc, FILE, flow), ctxOf(doc).redactor);
const refused = (fn, pattern) => assert.throws(fn, (e) => { assert.equal(e.expected, true, e.stack); assert.match(e.message, pattern); return true; });

test('a flow is created with resolved requests and placed blocks; what cannot run is refused with the reasons', () => {
  const doc = workspace();
  const r = create(doc, { name: 'Checkout', blocks: [start({ next: 'a' }, { environment: `${FILE}#0`, settings: { inputs: [{ name: 'user', value: 'ada' }] } }), request('a', { success: 'v' }, { request: 'Dir/Get', settings: { retries: 2 } }),
    { id: 'v', type: 'variable', settings: { name: 'id', mode: 'response', from: 'a', path: 'id', colour: 'red' }, outputs: { next: 'x' } }, { id: 'x', type: 'script', collection: null, settings: { script: 'apx.flow.set("n", 1)' } }] });
  assert.equal(doc.flows.length, 0, 'the document given is not changed');
  const flow = r.doc.flows[0];
  assert.deepEqual([r.created, r.sensitive, r.problems, r.ignored, r.changes], [true, true, [], ['v.colour'], ['+ flow "Checkout": 4 blocks (1 script)']]);
  assert.deepEqual(flow.nodes.map((n) => n.x), [0, 260, 520, 780]);
  assert.deepEqual(flow.nodes[1].data, { collectionId: 'c1', requestId: 'r1', name: 'Get', retries: 2, retryDelay: 1000 });
  assert.equal(flow.nodes[0].data.environmentId, 'dev');
  assert.ok(flow.nodes.every((n) => n.label === undefined));

  const one = (blocks, more = {}) => () => create(doc, { name: 'F', blocks, ...more });
  refused(one([request('a')]), /no Start block/);
  refused(one([start({ next: 'zz' })]), /leads to a block that is not there/);
  refused(one([start({ each: 'a' }), request('a')]), /has no output "each" \(it has: next\)/);
  refused(one([start(), request('a', undefined, { request: 'Nope' })]), /No request matches/);
  refused(one([start(), request('a', undefined, { collection: 'other.json#0' })]), /not a collection of this workspace/);
  refused(one([start(), { id: 'a', type: 'request', settings: { collectionId: 'c1', requestId: 'r1' } }]), /"collectionId" is not written in "settings"/);
  refused(one([start(), { id: 'a', type: 'condition', settings: { rules: [{ on: 'variable', name: 'x', op: 'exists' }, { on: 'variable', name: 'y', op: 'equals' }] } }]), /rule 2 has no value/);
  refused(one([start(), { id: 'a', type: 'loop', settings: { from: 'nope', path: 'x' } }]), /reads the response of a block that is not there/);
  refused(one([start(), { id: 'a b', type: 'delay' }]), /cannot be the id/);
  refused(one([start(), { id: 'a', type: 'delay', flow: 'x' }]), /"flow" does not go with a delay/);
  refused(one([start({ next: 's' })]), /nothing can lead to the Start/);
  refused(one([start({ next: 'k' }), { id: 'k', type: 'cleanup' }]), /nothing can lead to the Cleanup/);
  assert.deepEqual(create(doc, { name: 'K', blocks: [start(), request('a'), { id: 'k', type: 'cleanup', outputs: { next: 'b' } }, request('b')] }).problems, []);
  refused(() => create(r.doc, { name: 'Checkout', blocks: [start({})] }), /already exists/);
  assert.equal(Object.prototype.polluted, undefined);
  create(doc, { name: 'P', blocks: JSON.parse('[{"id":"s","type":"start","settings":{"__proto__":{"polluted":1}},"outputs":{}}]') });
  assert.equal({}.polluted, undefined);
});

test('a flow read and written back as it is does not change, whatever was masked', () => {
  const node = (id, type, data, more = {}) => ({ id, type, x: 7, y: 9, data, ...more });
  const flow = { id: 'f', name: 'Login', description: 'On https://bob:pass1234@h.example.com', version: 1, updatedAt: 'then', edges: [{ id: 'e1', from: 's', out: 'next', to: 'v' }, { id: 'e2', from: 'v', out: 'next', to: 'c' }, { id: 'e3', from: 'c', out: 'true', to: 'x' }, { id: 'e4', from: 'x', out: 'success', to: 'q' }], nodes: [
    node('s', 'start', { inputs: [{ name: 'password', value: 'hunter2-hunter2' }, { name: 'who', value: 'ada' }], environmentId: 'dev' }),
    node('v', 'variable', { name: 'apiKey', mode: 'value', value: 'letmeinplease' }),
    node('c', 'condition', { match: 'all', rules: [{ on: 'variable', name: 'x', op: 'equals', value: 'prodSecret_5f4e' }] }),
    node('x', 'script', { collectionId: 'c1', script: `const t = 'prodSecret_5f4e';\n${'// long\n'.repeat(4000)}` }, { label: 'Compute' }),
    node('q', 'script', { collectionId: '', apilixPendingScript: 'go()', apilixPendingSync: true })] };
  const doc = workspace([flow]);
  const shown = show(doc, 'f');
  for (const secret of ['hunter2', 'letmein', 'prodSecret', 'pass1234']) assert.ok(!JSON.stringify(shown).includes(secret), secret);
  const back = { flow: 'f', name: shown.name, description: shown.description, blocks: shown.blocks };
  const same = create(doc, back);
  assert.deepEqual([same.doc.flows[0], same.sensitive, same.changes], [flow, false, ['~ flow "Login": no change']]);

  // a row added before a masked one keeps it; the script that waits still waits
  const more = structuredClone(back);
  more.blocks[0].settings.inputs.unshift({ name: 'new', value: '{{tok}}' });
  const r = create(doc, more);
  assert.deepEqual(r.doc.flows[0].nodes[0].data.inputs, [{ name: 'new', value: '{{tok}}' }, ...flow.nodes[0].data.inputs]);
  assert.deepEqual([r.sensitive, r.changes], [true, ['~ flow "Login": ~ start "s"']]);
  assert.deepEqual(r.doc.flows[0].nodes.slice(1), flow.nodes.slice(1));

  // a masked value cannot go under another name, to another block, or be edited
  const change = (fn) => () => { const b = structuredClone(back); fn(b.blocks); return create(doc, b); };
  refused(change((b) => { b[0].settings.inputs[0].name = 'note'; }), /can only be sent back unchanged/);
  refused(change((b) => { b[1].settings.name = 'note'; }), /can only be sent back unchanged/);
  refused(change((b) => { b[0].settings.inputs.push({ name: 'copy', value: b[1].settings.value }); }), /can only be sent back unchanged/);
  refused(change((b) => { b[3].settings.script += 'x'; }), /can only be sent back unchanged/);
  refused(change((b) => { b[1].id = 'v2'; b[0].outputs.next = 'v2'; }), /can only be sent back unchanged/);
  // and a literal credential is not written
  refused(change((b) => { b[1].settings.value = 'another-key-1'; }), /literal credential/);
  refused(change((b) => { b[0].settings.inputs[1].value = 'https://bob:pass1234@h/'; }), /literal credential/);
  assert.equal(change((b) => { b[1].settings.value = '{{tok}}'; })().doc.flows[0].nodes[1].data.value, '{{tok}}');
});

test('patch: only what is given changes', () => {
  const doc = create(workspace(), { name: 'F', blocks: [start(), request('a', { success: 'e' }), { id: 'e', type: 'end', settings: { message: 'done' } }] }).doc;
  doc.flows[0].nodes[1].x = 333;
  const r = patch(doc, { flow: 'f', blocks: [{ id: 'a', settings: { retries: 1 }, outputs: { success: 'd', failure: 'e' } }, { id: 'd', type: 'delay', settings: { ms: 5 }, outputs: { next: 'e' } }] });
  const [s, a, e, d] = r.doc.flows[0].nodes;
  assert.deepEqual([s, e], [doc.flows[0].nodes[0], doc.flows[0].nodes[2]]);
  assert.deepEqual([a.x, a.data.retries, a.data.requestId, d.x > a.x], [333, 1, 'r1', true]);
  assert.deepEqual(r.changes, ['~ flow "F": ~ request "a", + delay "d", links']);
  assert.deepEqual(r.doc.flows[0].edges.map((x) => `${x.from}.${x.out}>${x.to}`).sort(), ['a.failure>e', 'a.success>d', 'd.next>e', 's.next>a']);
  const gone = patch(r.doc, { flow: 'f', remove: ['d'], blocks: [{ id: 'a', outputs: { failure: null } }] });
  assert.deepEqual(gone.doc.flows[0].edges.map((x) => x.out), ['next']);
  assert.ok(gone.problems.some((p) => p.level === 'warning' && p.block === 'e'));
  const named = patch(doc, { flow: 'f', name: 'G', blocks: [{ id: 'a', label: 'First', request: 'Post' }] });
  assert.deepEqual([named.doc.flows[0].name, named.doc.flows[0].nodes[1].label, named.doc.flows[0].nodes[1].data.name], ['G', 'First', 'Post']);
  refused(() => patch(doc, { flow: 'f', remove: ['s'] }), /cannot be removed/);
  refused(() => patch(doc, { flow: 'f', blocks: [{ id: 'a', type: 'delay' }] }), /remove it and add another/);
  refused(() => patch(doc, { flow: 'nope' }), /No flow named/);
  // a problem that was there does not prevent another change
  const lost = structuredClone(doc); lost.flows[0].nodes[1].data.requestId = 'gone';
  assert.equal(patch(lost, { flow: 'f', blocks: [{ id: 'e', settings: { message: 'bye' } }] }).problems[0].level, 'error');
  assert.equal(patch(lost, { flow: 'f', blocks: [{ id: 'a', settings: { retries: 3 } }] }).doc.flows[0].nodes[1].data.requestId, 'gone');
});

test('flows that run a flow: named when a change or a deletion breaks them, and no circles', () => {
  let { doc } = create(workspace(), { name: 'In', blocks: [start({ next: 'e' }, { settings: { inputs: [{ name: 'who', value: '' }] } }), { id: 'e', type: 'end' }] });
  ({ doc } = create(doc, { name: 'Out', blocks: [start({ next: 'c' }), { id: 'c', type: 'flow', flow: 'In', settings: { inputs: [{ name: 'who', value: 'ada' }] } }] }));
  const [inner, outer] = doc.flows;
  assert.deepEqual(outer.nodes[1].data, { flowId: inner.id, name: 'In', inputs: [{ name: 'who', value: 'ada' }] });
  assert.deepEqual(patch(doc, { flow: 'In', blocks: [{ id: 's', settings: { inputs: [] } }] }).breaks, [{ flow: outer.id, name: 'Out' }]);
  assert.deepEqual(patch(doc, { flow: 'In', blocks: [{ id: 'e', settings: { message: 'x' } }] }).breaks, []);
  refused(() => patch(doc, { flow: 'In', blocks: [{ id: 'l', type: 'flow', flow: 'Out' }, { id: 's', outputs: { next: 'l' } }] }), /in circles/);
  const r = deleteFlow(doc, { flow: 'In' }, ctxOf(doc));
  assert.deepEqual([r.doc.flows.map((f) => f.name), r.breaks, r.changes], [['Out'], [{ flow: outer.id, name: 'Out' }], ['- flow "In"']]);
});

const stored = (nodes, more = {}) => ({ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [], environmentId: '' } }, ...nodes.map((n) => ({ x: 1, y: 1, ...n }))], edges: [], ...more });
const dataOf = (r, id) => r.doc.flows[0].nodes.find((n) => n.id === id).data;

test('what the agent does not touch stays, even when it cannot be read', () => {
  const rules = [{ on: 'variable', name: 'a', op: 'exists' }, { on: 'variable', name: 'role', op: 'equals', value: '' }, { on: 'variable', name: 'paid', op: 'contains', value: '' }];
  const doc = workspace([stored([{ id: 'c', type: 'condition', data: { match: 'all', rules } }, { id: 'x', type: 'script', data: { collectionId: 'c1', script: 'mine()', apilixPendingScript: 'theirs()', apilixPendingSync: true } }])]);
  const r = patch(doc, { flow: 'f', blocks: [{ id: 'c', label: 'Check', settings: { match: 'any' } }, { id: 'x', label: 'New' }] });
  assert.deepEqual(dataOf(r, 'c'), { match: 'any', rules });
  assert.ok(r.problems.some((p) => /rule 3 has no value/.test(p.message)));
  assert.deepEqual(dataOf(r, 'x'), doc.flows[0].nodes[2].data);
  // a new list takes its place, and it is told
  const fixed = patch(doc, { flow: 'f', blocks: [{ id: 'c', settings: { rules: [rules[0]] } }] });
  assert.deepEqual([dataOf(fixed, 'c').rules, fixed.ignored], [[rules[0]], ['c.rules: 1 that could not be read before is gone']]);
  refused(() => patch(doc, { flow: 'f', blocks: [{ id: 'c', settings: { rules: [rules[0], { on: 'variable', name: 'z', op: 'nope' }] } }] }), /rule 2 has no comparison/);
});

test('a setting that would become another value is refused', () => {
  const one = (type, settings) => () => create(workspace(), { name: 'F', blocks: [start({}), { id: 'b', type, settings }] });
  refused(one('end', { status: 'error' }), /"status" cannot be "error" \(it would become "success"\)/);
  refused(one('delay', { ms: 600000 }), /"ms" cannot be 600000 \(it would become 300000\)/);
  refused(one('delay', { ms: '10s' }), /"ms" cannot be/);
  refused(one('parallel', { onFailure: 'continue' }), /"onFailure"/);
  refused(one('condition', { match: 'or', rules: [{ on: 'variable', name: 'x', op: 'exists' }] }), /"match"/);
  refused(one('end', { message: 'x'.repeat(600) }), /"message"/);
  for (const [type, settings] of [['delay', { ms: '10' }], ['end', { message: ' done ', values: [{ name: ' a ', value: 1 }, { name: '', value: '' }] }], ['condition', { rules: [{ on: 'response', assertion: { type: 'status', op: 'in', value: '200, 201' } }] }], ['loop', { mode: 'count', count: 3 }]]) {
    assert.deepEqual(one(type, settings)().ignored, [], type);
  }
});

test('what is gone can be taken away with null', () => {
  const doc = workspace([stored([{ id: 'x', type: 'script', data: { collectionId: 'gone', script: 'a()' } }])]);
  doc.flows[0].nodes[0].data.environmentId = 'gone';
  assert.equal(patch(doc, { flow: 'f', blocks: [{ id: 's', label: 'Go' }] }).doc.flows[0].nodes[0].data.environmentId, 'gone');
  const r = patch(doc, { flow: 'f', blocks: [{ id: 's', environment: null }, { id: 'x', collection: null }] });
  assert.deepEqual([dataOf(r, 's').environmentId, dataOf(r, 'x').collectionId, r.problems.filter((p) => p.level === 'error')], ['', '', []]);
});

test('masked rows that look the same are not mixed up', () => {
  const rule = (value) => ({ on: 'variable', name: 'token', op: 'not-equals', value });
  const doc = workspace([stored([{ id: 'c', type: 'condition', data: { match: 'all', rules: [rule('firstSecretAA1'), rule('secondSecretBB2')] } }])]);
  const shown = show(doc, 'f').blocks[1].settings.rules;
  refused(() => patch(doc, { flow: 'f', blocks: [{ id: 'c', settings: { rules: [shown[1]] } }] }), /look the same/);
  const more = { on: 'variable', name: 'x', op: 'exists' };
  assert.deepEqual(dataOf(patch(doc, { flow: 'f', blocks: [{ id: 'c', settings: { rules: [more, ...shown] } }] }), 'c').rules, [more, ...doc.flows[0].nodes[1].data.rules]);
});

test('a literal credential is refused wherever it is', () => {
  const doc = create(workspace(), { name: 'F', blocks: [start({ next: 'e' }), { id: 'e', type: 'end' }] }).doc;
  const add = (type, settings, more = {}) => () => patch(doc, { flow: 'F', blocks: [{ id: 'n', type, settings, ...more }] });
  const rules = (r) => ({ rules: [r] });
  refused(add('condition', rules({ on: 'variable', name: 'password', op: 'equals', value: 'hunter2-hunter2' })), /literal credential/);
  refused(add('condition', rules({ on: 'response', assertion: { type: 'header', name: 'Authorization', op: 'equals', value: 'Bearer abcdef123456' } })), /literal credential/);
  refused(add('end', { message: 'https://bob:pass1234@h/' }), /literal credential/);
  for (const key of ['prompt', 'system', 'saved']) refused(add('ai', { name: 'k', prompt: 'x', [key]: 'see https://bob:pass1234@h/' }), /literal credential/);
  refused(add('ai', { name: 'k', prompt: 'Log in with password: hunter22x' }), /literal credential/);
  refused(add('ai', { name: 'k', prompt: 'x', output: 'json', fields: [{ name: 'a', description: 'like password: hunter22x' }] }), /literal credential/);
  refused(add('ai', { name: 'apiKey', mode: 'saved', saved: 'letmein-please-99' }), /literal credential/);
  refused(add('ai', { name: 'k', prompt: 'x', output: 'json', fields: [{ name: 'a', description: 'https://bob:pass1234@h/' }] }), /literal credential/);
  refused(add('variable', { name: 'payload', mode: 'value', value: '{"password":"hunter2-hunter2"}' }), /literal credential/);
  refused(add('delay', { ms: 1 }, { label: 'https://bob:pass1234@h/' }), /literal credential/);
  refused(() => patch(doc, { flow: 'F', description: 'see https://bob:pass1234@h/' }), /literal credential/);
  // what a condition compares every day
  for (const r of [{ on: 'variable', name: 'password', op: 'equals', value: '{{pw}}' }, { on: 'response', assertion: { type: 'json', path: '$.error.code', op: 'equals', value: 'CARD_DECLINED' } }, { on: 'response', assertion: { type: 'json', path: 'tokens', op: 'gt', value: '3' } }]) {
    assert.equal(add('condition', rules(r))().doc.flows[0].nodes.length, 3);
  }
});

test('long texts: a description is not cut without a word, and several long scripts fit in an answer', () => {
  const doc = workspace([stored(Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, type: 'script', data: { collectionId: '', script: 'a();\n'.repeat(4300) } })), { description: `${'d'.repeat(3900)}TAIL` })]);
  const shown = show(doc, 'f');
  assert.match(shown.description, /TAIL$/);
  refused(() => patch(doc, { flow: 'f', description: `${shown.description}${'!'.repeat(200)}` }), /4000 characters at most/);
  const long = workspace([stored([], { description: 'd'.repeat(4500) })]);
  refused(() => patch(long, { flow: 'f', description: 'short' }), /longer than the 4000/);
  assert.equal(patch(long, { flow: 'f', name: 'G' }).doc.flows[0].description.length, 4500);
  assert.equal(patch(doc, { flow: 'f', description: shown.description, name: 'G' }).doc.flows[0].description, doc.flows[0].description);
  assert.ok(JSON.stringify(shown).length < 90000, String(JSON.stringify(shown).length));
  assert.ok(shown.blocks.slice(1).every((b) => b.settings.script.includes('...[truncated')));
});

test('a script can build an Authorization header, and reads back as it is', () => {
  const scripts = ['const h = `Bearer ${token}`;', '// Send a Bearer token', "check('Basic auth check ok')", 'const h = `Bearer {{tok}}`;', "const h = `Bearer ${apx.environment.get('tok')}`;", 'const u = `https://h/?token=${t}`; go(u);', 'const u = `https://${user}:${pw}@h/`;', "const u = 'https://h/?token=' + t;", 'const a = b ? token = 1 : 2;'];
  for (const script of scripts) {
    const { doc } = create(workspace(), { name: 'F', blocks: [start({ next: 'x' }), { id: 'x', type: 'script', settings: { script } }] });
    assert.equal(show(doc, doc.flows[0].id).blocks[1].settings.script, script);
  }
  for (const script of ["h = 'Bearer eyJhbGciOi.x1'", 'h = `Bearer ${a}eyJhbGciOi1`', "h = 'Basic Ym9iOnB3'", "u = 'https://bob:pass1234@h/'", 'u = `https://${user}:pass1234@h/`', 'u = `https://h/?token=abc123${t}`', "u = '/a?token=abc123'"]) {
    refused(() => create(workspace(), { name: 'F', blocks: [start({ next: 'x' }), { id: 'x', type: 'script', settings: { script } }] }), /literal credential/);
  }
});

test('a credential the user wrote does not prevent another change, however it is stored', () => {
  const doc = workspace([stored([{ id: 'c', type: 'condition', data: { match: 'all', rules: [{ on: 'variable', name: 'token', path: '', op: 'equals', value: 'hunter2-hunter2' }, { on: 'response', assertion: { type: 'json', path: 'password', op: 'equals', value: 'hunter2-hunter2' } }] } }])]);
  doc.flows[0].nodes[0].data.inputs = [{ name: 'password ', value: 'hunter2-hunter2' }];
  const r = patch(doc, { flow: 'f', blocks: [{ id: 's', label: 'L' }, { id: 'c', settings: { match: 'any' } }] });
  assert.deepEqual([dataOf(r, 's').inputs, dataOf(r, 'c').rules], [doc.flows[0].nodes[0].data.inputs, doc.flows[0].nodes[1].data.rules]);
});

test('a rule that was broken is not dropped when its repair cannot be read either', () => {
  const rules = [{ on: 'variable', name: 'a', op: 'exists' }, { on: 'variable', name: 'b', op: 'exists' }, { on: 'variable', name: 'paid', op: 'contains', value: '' }];
  const doc = workspace([stored([{ id: 'c', type: 'condition', data: { match: 'all', rules } }])]);
  const repair = (value) => patch(doc, { flow: 'f', blocks: [{ id: 'c', settings: { rules: [rules[0], rules[1], { on: 'variable', name: 'paid', op: 'equals', value }] } }] });
  refused(() => repair(true), /rule 3 has no value/);
  assert.equal(dataOf(repair('true'), 'c').rules.length, 3);
});

test('links the agent does not give stay, even two on one output', () => {
  const doc = workspace([stored([{ id: 'a', type: 'end', data: {} }, { id: 'b', type: 'end', data: {} }], { edges: [{ id: 'e1', from: 's', out: 'next', to: 'a' }, { id: 'e2', from: 's', out: 'next', to: 'b' }] })]);
  assert.deepEqual(patch(doc, { flow: 'f', blocks: [{ id: 's', label: 'Go' }] }).doc.flows[0].edges, doc.flows[0].edges);
  assert.deepEqual(patch(doc, { flow: 'f', blocks: [{ id: 's', outputs: { next: 'a' } }] }).doc.flows[0].edges.map((e) => e.id), ['e1']);
});

test('the name of a flow is told without the password of its URL', () => {
  const doc = workspace([stored([], { name: 'https://bob:pass1234@h/' })]);
  const all = [patch(doc, { flow: 'f', description: 'x' }), create(doc, { flow: 'f', description: 'x' }), deleteFlow(doc, { flow: 'f' }, ctxOf(doc))];
  for (const r of all) assert.ok(!r.changes.join().includes('pass1234'), r.changes.join());
});

test('ordinary words after "Basic" or "Bearer" are not a credential', () => {
  const { doc } = create(workspace(), { name: 'Basic checkout', description: 'Bearer token refresh', blocks: [start({ next: 'e' }, { label: 'Basic auth', settings: { inputs: [{ name: 'offer', value: 'Basic plan' }] } }), { id: 'e', type: 'end', settings: { message: 'Bearer token missing' } }] });
  const shown = show(doc, doc.flows[0].id);
  assert.deepEqual([shown.name, shown.description, shown.blocks[0].label, shown.blocks[0].settings.inputs[0].value, shown.blocks[1].settings.message], ['Basic checkout', 'Bearer token refresh', 'Basic auth', 'Basic plan', 'Bearer token missing']);
});

test('a literal credential is refused even by a server that shows them', () => {
  const doc = workspace();
  const ctx = { file: FILE, redactor: createRedactor({ includeCredentials: true }) };
  const end = (settings) => () => upsertFlow(doc, { name: 'F', blocks: [start({ next: 'e' }), { id: 'e', type: 'end', settings }] }, ctx);
  refused(end({ message: 'https://bob:pass1234@h/' }), /literal credential/);
  refused(end({ values: [{ name: 'body', value: '{"password":"hunter2-hunter2"}' }] }), /literal credential/);
  refused(end({ message: 'Bearer eyJhbGciOi.x1' }), /literal credential/);
});

test('a block whose id is a secret can be changed; one beyond the limit is refused with the reason', () => {
  const doc = workspace([stored([{ id: 'prodSecret_5f4e', type: 'delay', data: { ms: 1 } }])]);
  assert.equal(dataOf(patch(doc, { flow: 'f', blocks: [{ id: 'prodSecret_5f4e', settings: { ms: 2 } }] }), 'prodSecret_5f4e').ms, 2);
  const many = workspace([stored(Array.from({ length: 210 }, (_, i) => ({ id: `d${i}`, type: 'delay', data: { ms: 1 } })))]);
  refused(() => patch(many, { flow: 'f', blocks: [{ id: 'd205', settings: { ms: 2 } }] }), /beyond the 200 blocks/);
});

test('long scripts do not cut the short ones', () => {
  const script = (n) => 'x'.repeat(n);
  const sizes = [...Array(3).fill(20000), ...Array(12).fill(3000)];
  const doc = workspace([stored(sizes.map((n, i) => ({ id: `x${i}`, type: 'script', data: { collectionId: '', script: script(n) } })))]);
  const shown = show(doc, 'f').blocks.slice(1).map((b) => b.settings.script);
  assert.ok(shown.slice(3).every((s) => s === script(3000)));
  assert.ok(shown.join('').length < 51000);
});

test('a flow sent back as it was shown keeps an environment and a collection that are gone; null takes them away', () => {
  const doc = workspace([stored([{ id: 'x', type: 'script', data: { collectionId: 'gone', script: 'go()' } }])]);
  doc.flows[0].nodes[0].data.environmentId = 'gone';
  const { blocks } = show(doc, 'f');
  assert.deepEqual([blocks[0].environment, blocks[1].collection], [undefined, undefined]);
  const r = create(doc, { flow: 'f', name: 'New', blocks });
  assert.deepEqual([dataOf(r, 's').environmentId, dataOf(r, 'x').collectionId], ['gone', 'gone']);
  const cleared = patch(doc, { flow: 'f', blocks: [{ id: 's', environment: null }, { id: 'x', collection: null }] });
  assert.deepEqual([dataOf(cleared, 's').environmentId, dataOf(cleared, 'x').collectionId], ['', '']);
});

test('a plain value under "countryCode" or "sort_key" can be written, a password cannot', () => {
  const one = (inputs) => () => create(workspace(), { name: 'F', blocks: [start({}, { settings: { inputs } })] });
  const fine = [{ name: 'countryCode', value: 'FR' }, { name: 'sort_key', value: 'name' }, { name: 'form', value: 'code=FR&key=a' }, { name: 'passenger', value: 'Ada' }, { name: 'payload', value: '{"name":"Ada","email":"ada@example.com"}' }, { name: 'body', value: '{"code":"FR","key":"a","token":"{{tok}}"}' }];
  assert.deepEqual(one(fine)().doc.flows[0].nodes[0].data.inputs, fine);
  for (const [name, value] of [['userPassword', 'hunter2'], ['passphrase', 'correct-horse-battery'], ['accessKey', 'AKIAIOSFODNN7EXAMPLE'], ['aws_access_key_id', 'AKIA1'], ['pass', 'hunter2-hunter2'], ['userPw', 'abc'], ['X-Signature', 'abc'], ['pin', '4821'], ['body', 'a=1&pass=hunter2'], ['body', '{"a":{"password":"hunter2"}}'], ['body', '{"tokens":["abc"]}'], ['body', 'user=ada&password=hunter2'], ['url', '{{baseUrl}}/items?ids=1,2&token=abc123456']]) {
    refused(one([{ name, value }]), /literal credential/);
  }
});

test('patch: a masked setting that is not given does not prevent another change, but keeps its name', () => {
  const doc = workspace([stored([{ id: 'e', type: 'end', data: { status: 'success', message: 'x prodSecret_5f4e', values: [] } }, { id: 'v', type: 'variable', data: { name: 'apiKey', mode: 'value', value: 'letmeinplease1' } }])]);
  const one = (id, settings) => () => dataOf(patch(doc, { flow: 'f', blocks: [{ id, settings }] }), id);
  assert.deepEqual([one('e', { status: 'failure' })().status, one('e', { status: 'failure' })().message], ['failure', 'x prodSecret_5f4e']);
  assert.equal(one('v', { mode: 'response', path: 'a' })().mode, 'response');
  refused(one('v', { name: 'note' }), /can only be sent back unchanged/);
  refused(one('v', { name: 'note', value: '<redacted>' }), /can only be sent back unchanged/);
  refused(one('e', { message: 'y <redacted>' }), /can only be sent back unchanged/);
  assert.deepEqual([one('v', { name: 'note', value: 'plain' })().name], ['note']);
  refused(() => create(workspace(), { name: 'F', blocks: [start({ next: 'e' }), { id: 'e', type: 'end', settings: { message: 'https://h/?ids=1,2&token=abc123456' } }] }), /literal credential/);
});

test('a condition can check the type or the format of a token, not compare it with a literal', () => {
  const rule = (op, value) => () => create(workspace(), { name: 'F', blocks: [start({ next: 'r' }), request('r', { success: 'c' }), { id: 'c', type: 'condition', settings: { rules: [{ on: 'response', assertion: { type: 'json', path: 'access_token', op, value } }] } }] });
  rule('equals', 'Bearer')();
  rule('type', 'string')(); rule('format', 'uuid')();
  refused(rule('equals', 'abc'), /literal credential/);
});

test('notes of blocks, descriptions of inputs and outputs: read, written, taken away; no credential', () => {
  const doc = workspace([stored([{ id: 'v', type: 'variable', note: 'Why', data: { name: 'x', mode: 'value', value: '1' } }])]);
  const get = (d) => maskFlow(publicFlow(d, 'w.json', 'f'), createRedactor(d));
  assert.equal(get(doc).blocks[1].note, 'Why');
  const made = patch(doc, { flow: 'f', blocks: [{ id: 's', note: 'First', settings: { inputs: [{ name: 'user', value: '', description: 'Who signs in' }] } }, { id: 'v', label: 'L' }] }).doc;
  assert.deepEqual([made.flows[0].nodes[0].note, made.flows[0].nodes[0].data.inputs[0].description, made.flows[0].nodes[1].note], ['First', 'Who signs in', 'Why']);
  assert.equal(get(made).blocks[0].settings.inputs[0].description, 'Who signs in');
  assert.equal('note' in patch(made, { flow: 'f', blocks: [{ id: 'v', note: '' }] }).doc.flows[0].nodes[1], false);
  // a whole set of blocks without the note: it stays, as the label does
  const { blocks } = get(doc);
  assert.equal(create(doc, { flow: 'f', blocks: blocks.map(({ note: _n, ...b }) => b) }).doc.flows[0].nodes[1].note, 'Why');
  // a password in a sample of a body
  const sample = '{"password":"Sup3rS3cret99"}';
  assert.doesNotMatch(JSON.stringify(get(workspace([stored([{ id: 'e', type: 'end', note: sample, data: { status: 'success', values: [{ name: 'o', value: '1', description: sample }] } }])]))), /Sup3r/);
  refused(() => patch(doc, { flow: 'f', blocks: [{ id: 'v', note: sample }] }), /literal credential/);
  const told = 'Send this:\n\n```json\n{"user":"ada","password":"Sup3rS3cret99"}\n```';
  const documented = workspace([stored([], { description: told })]);
  assert.match(get(documented).description, /Send this:[\s\S]*ada/);
  assert.doesNotMatch(JSON.stringify([get(documented), maskList(publicFlows(documented, 'w.json'), createRedactor(documented))]), /Sup3r/);
  refused(() => patch(doc, { flow: 'f', description: told }), /literal credential/);
  // many long notes leave room for the rest, and one that was cut is not written back
  const many = workspace([stored(Array.from({ length: 60 }, (_, i) => ({ id: `v${i}`, type: 'variable', note: i === 0 ? 'short' : 'n'.repeat(1900), data: { name: `x${i}`, mode: 'value', value: '1' } })), { description: 'd'.repeat(3000) })]);
  const shownMany = get(many);
  assert.ok(JSON.stringify(shownMany).length < 40000);
  assert.equal(shownMany.blocks[1].note, 'short');
  refused(() => patch(many, { flow: 'f', blocks: [{ id: 'v5', note: `${shownMany.blocks[6].note} more` }] }), /not a masked one/);
  assert.equal(patch(many, { flow: 'f', blocks: [{ id: 'v5', note: shownMany.blocks[6].note, label: 'L' }] }).doc.flows[0].nodes[6].note.length, 1900);
  assert.ok(maskList(publicFlows(many, 'w.json'), createRedactor(many))[0].description.length < 400);
  refused(() => patch(doc, { flow: 'f', blocks: [{ id: 'v', note: 'see https://bob:pass1234@h/' }] }), /literal credential/);
  refused(() => patch(doc, { flow: 'f', blocks: [{ id: 's', settings: { inputs: [{ name: 'user', value: '', description: 'https://bob:pass1234@h/' }] } }] }), /literal credential/);
});

test('what a newer app stored in a block stays, and a flow does not take the name of another', () => {
  const doc = workspace([stored([{ id: 'd', type: 'delay', color: 'red', label: 'Old', data: { ms: 1, future: 1 } }]), { ...stored([]), id: 'g', name: 'G' }]);
  const block = patch(doc, { flow: 'f', blocks: [{ id: 'd', settings: { ms: 2 } }] }).doc.flows[0].nodes[1];
  assert.deepEqual([block.color, block.label, block.data], ['red', 'Old', { future: 1, ms: 2 }]);
  assert.equal('label' in patch(doc, { flow: 'f', blocks: [{ id: 'd', label: '' }] }).doc.flows[0].nodes[1], false);
  refused(() => patch(doc, { flow: 'f', name: ' G ' }), /already exists/);
  assert.equal(patch(doc, { flow: 'f', name: 'H' }).doc.flows[0].name, 'H');
});

test('a flow that already runs in circles can be renamed', () => {
  const calls = (id, name, to) => ({ ...stored([{ id: 'c', type: 'flow', data: { flowId: to, name: to, inputs: [] } }], { edges: [{ id: 'e', from: 's', out: 'next', to: 'c' }] }), id, name });
  const doc = workspace([calls('a', 'A', 'b'), calls('b', 'B', 'a')]);
  assert.equal(patch(doc, { flow: 'a', name: 'New' }).doc.flows[0].name, 'New');
});

test('a wait block is written with its request, read back the same, and found by that request', () => {
  const doc = workspace();
  const rules = [{ on: 'response', assertion: { type: 'json', path: 'state', op: 'equals', value: 'done' } }];
  const blocks = [start({ next: 'w' }), { id: 'w', type: 'wait', collection: C, request: 'Get', settings: { rules, interval: 1000, timeout: 30000 }, outputs: { ready: 'v' } }, { id: 'v', type: 'variable', settings: { name: 'x', mode: 'response', from: 'w', path: 'id' } }];
  const next = create(doc, { name: 'F', blocks }).doc;
  assert.deepEqual(next.flows[0].nodes[1].data, { collectionId: 'c1', requestId: 'r1', name: 'Get', match: 'all', rules: [{ ...rules[0], from: '' }], interval: 1000, timeout: 30000 });
  const shown = show(next, 'F');
  assert.deepEqual([shown.blocks[1].collection, shown.blocks[1].request, shown.blocks[1].name, shown.blocks[1].outputs, shown.problems], [C, 'r1', 'Get', { ready: 'v' }, []]);
  assert.equal(create(next, { flow: 'F', blocks: shown.blocks }).changes[0].includes('no change'), true);
  assert.equal(publicFlows(next, FILE, 'r1').length, 1);
  refused(() => create(doc, { name: 'G', blocks: [start({ next: 'w' }), { id: 'w', type: 'wait', settings: { rules } }] }), /a wait block needs "collection" and "request"/);
});

test('a switch: its cases are outputs; a masked case comes back whole, a literal credential is refused', () => {
  const doc = workspace();
  const cases = [{ id: 'c1', op: 'equals', value: 'paid', name: 'Paid' }, { id: 'c2', op: 'gt', value: '5' }];
  const blocks = (settings, outputs = { c2: 'a', other: 'a' }) => [start({ next: 'w' }), { id: 'w', type: 'switch', settings, outputs }, request('a')];
  const made = create(doc, { name: 'F', blocks: blocks({ mode: 'value', value: '{{state}}', cases }) });
  const flow = made.doc.flows[0];
  assert.deepEqual([made.problems, flow.edges.map((e) => e.out)], [[], ['next', 'c2', 'other']]);
  assert.deepEqual(flow.nodes[1].data.cases, cases);
  // a case that goes away takes its link with it
  const less = patch(made.doc, { flow: flow.id, blocks: [{ id: 'w', settings: { cases: [cases[0]] } }] });
  assert.deepEqual(less.doc.flows[0].edges.map((e) => e.out), ['next', 'other']);
  refused(() => create(doc, { name: 'G', blocks: blocks({ value: '{{state}}', cases }, { c3: 'a' }) }), /has no output "c3" \(it has: c1, c2, other\)/);
  refused(() => create(doc, { name: 'G', blocks: blocks({ value: '{{state}}', cases: [{ op: 'equals', value: 'x' }] }, {}) }), /case 1 needs an id from c1 to c10/);
  refused(() => create(doc, { name: 'G', blocks: blocks({ value: '{{password}}', cases: [{ ...cases[0], value: 'hunter2-hunter2' }] }, {}) }), /a case would hold a literal credential/);
  refused(() => create(doc, { name: 'G', blocks: blocks({ value: '{{state}}', cases: [{ ...cases[0], value: 'prodSecret_5f4e' }] }, {}) }), /a case would hold a literal credential/);

  const held = structuredClone(flow);
  held.nodes[1].data = { mode: 'response', from: '', pick: 'json', path: 'user.password', cases: [{ id: 'c1', op: 'equals', value: 'hunter2-hunter2' }, cases[1]] };
  const kept = workspace([held]);
  const shown = show(kept, held.id).blocks.find((b) => b.id === 'w');
  assert.equal(shown.settings.cases[0].value, '<redacted>');
  const moved = patch(kept, { flow: held.id, blocks: [{ id: 'w', settings: { cases: [shown.settings.cases[1], shown.settings.cases[0]] } }] });
  assert.deepEqual(moved.doc.flows[0].nodes[1].data.cases.map((c) => c.value), ['5', 'hunter2-hunter2']);
  refused(() => patch(kept, { flow: held.id, blocks: [{ id: 'w', settings: { cases: [{ ...shown.settings.cases[0], op: 'contains' }] } }] }), /can only be sent back unchanged/);
  // what is compared decides what is masked: it cannot change under a masked case, nor make a credential of one that was there
  for (const settings of [{ path: 'user.state' }, { mode: 'value', value: '{{state}}' }, { path: 'user.state', cases: shown.settings.cases }]) refused(() => patch(kept, { flow: held.id, blocks: [{ id: 'w', settings }] }), /can only be sent back unchanged/);
  refused(() => upsertFlow(kept, { flow: held.id, blocks: show(kept, held.id).blocks.map((b) => (b.id === 'w' ? { ...b, settings: { ...b.settings, path: 'user.state' } } : b)) }, ctxOf(kept)), /can only be sent back unchanged/);
  const plain = create(doc, { name: 'P', blocks: blocks({ value: '{{state}}', cases: [{ ...cases[0], value: 'hunter2-hunter2' }] }, {}) }).doc;
  refused(() => patch(plain, { flow: 'P', blocks: [{ id: 'w', settings: { value: '{{password}}' } }] }), /a case would hold a literal credential/);
});

test('an AI block: its credentials are masked and kept, and it goes on waiting for a review until its message is another one', () => {
  const data = { mode: 'live', system: '', prompt: 'Read {"password":"hunter2-hunter2"}', attach: false, name: 'k', output: 'json', maxTokens: 1024, timeout: 60000, saved: '{"token":"abcd-1234-efgh-5678"}', fields: [{ name: 'a', type: 'text', description: 'as {"password":"hunter3-hunter3"}' }], apilixPendingImport: 'x' };
  const doc = workspace([stored([{ id: 'i', type: 'ai', data }])]);
  const seen = show(doc, 'f');
  assert.ok(!/hunter|abcd-1234/.test(JSON.stringify(seen)));
  const block = seen.blocks.find((b) => b.id === 'i');
  assert.deepEqual(dataOf(patch(doc, { flow: 'f', blocks: [{ id: 'i', settings: { ...block.settings, maxTokens: 50 } }] }), 'i'), { ...data, maxTokens: 50 });
  assert.equal(dataOf(patch(doc, { flow: 'f', blocks: [{ id: 'i', settings: { prompt: 'Mine' } }] }), 'i').apilixPendingImport, 'x'); // its saved answer and the description of its field are still those it came with
  assert.equal(dataOf(patch(doc, { flow: 'f', blocks: [{ id: 'i', settings: { prompt: 'Mine', saved: '', fields: [{ name: 'a' }] } }] }), 'i').apilixPendingImport, undefined);
  const named = { ...data, output: 'text', mode: 'saved', name: 'apiKey', saved: 'letmein-please-99', prompt: '' };
  const prose = workspace([stored([{ id: 'i', type: 'ai', data: { ...data, output: 'text', fields: [{ name: 'a', description: 'like password: hunter22x' }], prompt: 'Log in with password: hunter22x', saved: 'token: tok-1234567' } }])]);
  assert.ok(!/hunter22x|tok-1234567/.test(JSON.stringify(show(prose, 'f'))));
  const kept = workspace([stored([{ id: 'i', type: 'ai', data: named }])]);
  assert.ok(!JSON.stringify(show(kept, 'f')).includes('letmein'));
  for (const settings of [{ name: 'k' }, { output: 'json', fields: [{ name: 'a' }] }]) refused(() => patch(kept, { flow: 'f', blocks: [{ id: 'i', settings }] }), /can only be sent back unchanged/);
  assert.equal(dataOf(patch(kept, { flow: 'f', blocks: [{ id: 'i', settings: { maxTokens: 50 } }] }), 'i').saved, 'letmein-please-99');
});
