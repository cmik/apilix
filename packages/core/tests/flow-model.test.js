'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkFlow, readFlows, findFlow, flowContent, outputsOf, subFlows, MAX_NODES, caseLabel } = require('../src/flow-model');

const collections = [{ _id: 'c1', item: [{ id: 'dir', name: 'Folder', item: [{ id: 'r1', name: 'Login', request: {} }] }] }];
const node = (id, type, data = {}, more = {}) => ({ id, type, x: 0, y: 0, data, ...more });
const link = (from, out, to) => ({ id: `${from}-${out}`, from, out, to });
const flow = (nodes, edges, more = {}) => ({ id: 'f', name: 'Flow', version: 1, nodes, edges, ...more });
const errors = (raw, ctx) => checkFlow(raw, ctx).issues.filter((i) => i.level === 'error').map((i) => i.message);

test('a complete flow has no issue and keeps its content', () => {
  const raw = flow([
    node('s', 'start', { inputs: [{ name: 'user', value: 'ada' }, { name: '', value: '' }] }),
    node('a', 'request', { collectionId: 'c1', requestId: 'r1', name: 'Login', retries: 2 }),
    node('c', 'condition', { match: 'any', rules: [{ on: 'response', from: 'a', assertion: { type: 'status', op: 'class', value: '2' } }, { on: 'variable', name: 'user', op: 'equals', value: 'ada' }] }),
    node('l', 'loop', { mode: 'list', from: 'a', path: 'items', max: 5 }),
    node('v', 'variable', { name: 'token', mode: 'response', pick: 'json', path: '$.token' }),
    node('d', 'delay', { ms: 20 }),
    node('e', 'end', { status: 'failure', message: 'no' }),
  ], [link('s', 'next', 'a'), link('a', 'success', 'c'), link('a', 'failure', 'e'), link('c', 'true', 'l'), link('l', 'each', 'v'), link('v', 'next', 'd')]);
  const { flow: clean, issues } = checkFlow(raw, { collections });
  assert.deepEqual(issues, []);
  assert.deepEqual(clean.nodes[0].data, { inputs: [{ name: 'user', value: 'ada' }], environmentId: '' });
  assert.equal(clean.nodes[2].data.rules.length, 2);
  assert.deepEqual(clean.nodes[3].data, { mode: 'list', max: 5, together: 1, itemVar: 'item', indexVar: 'index', from: 'a', pick: 'json', path: 'items' });
  assert.equal(clean.edges.length, 6);
});

test('a request that was deleted is an error that names it', () => {
  const raw = flow([node('s', 'start'), node('a', 'request', { collectionId: 'c1', requestId: 'gone', name: 'Old one' })], [link('s', 'next', 'a')]);
  assert.deepEqual(errors(raw, { collections }), ['"Old one" uses a request that no longer exists ("Old one")']);
  assert.deepEqual(errors(raw), []); // nothing to compare with
});

test('incomplete blocks are errors on the block', () => {
  const raw = flow([node('s', 'start'), node('a', 'request'), node('c', 'condition', { rules: [{ on: 'variable', name: 'x', op: 'equals' }] }), node('v', 'variable', { name: '__proto__' }), node('l', 'loop', { mode: 'list', path: 'a..b' })],
    [link('s', 'next', 'a'), link('a', 'success', 'c'), link('c', 'true', 'v'), link('v', 'next', 'l')]);
  const found = checkFlow(raw).issues.filter((i) => i.level === 'error');
  assert.deepEqual(found.map((i) => i.nodeId), ['a', 'c', 'v', 'l']);
});

test('links: one per output, between blocks that exist, never into the start', () => {
  const raw = flow([node('s', 'start'), node('d', 'delay'), node('e', 'end')],
    [link('s', 'next', 'd'), { id: 'x', from: 's', out: 'next', to: 'e' }, link('d', 'nope', 'e'), link('d', 'next', 's'), link('d', 'next', 'ghost'), null]);
  const { flow: clean, issues } = checkFlow(raw);
  assert.equal(clean.edges.length, 1);
  assert.equal(issues.filter((i) => i.level === 'error').length, 5);
});

test('one start block; what is not linked is a warning, not an error', () => {
  assert.match(errors(flow([], []))[0], /no Start/);
  assert.match(errors(flow([node('a', 'start'), node('b', 'start')], []))[0], /more than one Start/);
  const { issues } = checkFlow(flow([node('s', 'start'), node('d', 'delay'), node('e', 'end')], [link('s', 'next', 'd')]));
  assert.deepEqual(issues, [{ level: 'warning', nodeId: 'e', message: '"End" is not linked to the start: it will not run' }]);
});

test('a response can only be read from a request block, an environment must exist', () => {
  assert.match(errors(flow([node('s', 'start'), node('v', 'variable', { name: 'a', mode: 'response', from: 's' })], [link('s', 'next', 'v')]))[0], /not there/);
  const raw = flow([node('s', 'start', { environmentId: 'e1' })], []);
  assert.match(errors(raw, { environments: [] })[0], /environment/);
  assert.deepEqual(errors(raw, { environments: [{ _id: 'e1' }] }), []);
});

test('untrusted values: sizes, kinds, versions', () => {
  assert.equal(checkFlow(null).flow, null);
  assert.equal(checkFlow(flow([], [], { version: 2 })).flow, null);
  const many = Array.from({ length: MAX_NODES + 5 }, (_, i) => node(`n${i}`, 'delay', { ms: 1e12 }, { x: Infinity, y: 'a' }));
  const { flow: clean } = checkFlow(flow(many, []));
  assert.equal(clean.nodes.length, MAX_NODES);
  assert.deepEqual([clean.nodes[0].x, clean.nodes[0].y, clean.nodes[0].data.ms], [0, 0, 300000]);
  assert.match(errors(flow([node('s', 'start'), node('z', 'toString')], []))[0], /unknown kind/);
});

test('readFlows drops what is not a flow and leaves the others as they are, even from a newer version', () => {
  const newer = flow([{ id: 'x', type: 'future', extra: 1 }], [], { version: 9, other: true });
  assert.deepEqual(readFlows([null, 3, { id: 'a' }, newer, { ...newer, name: 'dup' }]), [newer]);
  assert.deepEqual(readFlows(undefined), []);
});

test('findFlow: id, then name; the same name twice must be told apart', () => {
  const list = [flow([], [], { id: 'a', name: 'Login' }), flow([], [], { id: 'b', name: 'login' }), flow([], [], { id: 'c', name: 'Pay' }), flow([], [], { id: 'd', name: 'Pay' })];
  assert.equal(findFlow(list, 'b').flow.id, 'b');
  assert.equal(findFlow(list, 'Login').flow.id, 'a');
  assert.match(findFlow(list, 'Pay').error, /Several flows.*c, d/);
  assert.match(findFlow(list, 'x').error, /No flow/);
});

test('flowContent leaves out where the blocks stand', () => {
  const a = flow([node('s', 'start')], [], { updatedAt: '1' });
  const b = flow([{ ...node('s', 'start'), x: 50 }], [], { updatedAt: '2' });
  assert.deepEqual(flowContent(a), flowContent(b));
});

test('what is cut or unreadable is said, never replaced without a word', () => {
  const rule = { on: 'variable', name: 'x', op: 'equals', value: '1' };
  const only = (type, data) => errors(flow([node('s', 'start', type === 'start' ? data : {}), ...(type === 'start' ? [] : [node('n', type, data)])], type === 'start' ? [] : [link('s', 'next', 'n')]));
  assert.match(only('condition', { rules: Array(25).fill(rule) })[0], /more than 20 rules/);
  assert.match(only('condition', { rules: [{ ...rule, value: 'a'.repeat(3000) }] })[0], /longer than 2000/);
  assert.match(only('condition', { rules: [{ on: 'response', assertion: { type: 'body', op: 'contains', value: 'a'.repeat(3000) } }] })[0], /longer than 2000/);
  assert.match(only('start', { inputs: Array.from({ length: 51 }, (_, i) => ({ name: `v${i}`, value: '' })) })[0], /more than 50 inputs/);
  assert.match(only('start', { inputs: [{ name: 'a', value: [1, 2] }] })[0], /not a text/);
  assert.match(only('variable', { name: 'a', value: { x: 1 } })[0], /not a text/);
  assert.match(only('variable', { name: 'a', value: null })[0], /not a text/);
  assert.match(only('variable', { name: 'a', mode: 'Response', path: 'x' })[0], /where its value comes from/);
  assert.match(only('loop', { mode: 'while' })[0], /what to go through/);
  assert.deepEqual(only('variable', { name: 'a', value: 5 }), []);
});

test('a rule without the value it compares with is a problem, an empty text to be equal to is not', () => {
  const issues = (rule) => checkFlow({ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', data: {} }, { id: 'c', type: 'condition', data: { rules: [rule] } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'c' }] }).issues.map((i) => i.message).join();
  const on = (type, op, extra = {}) => ({ on: 'response', assertion: { type, op, value: '', ...extra } });
  for (const rule of [on('body', 'contains'), on('body', 'not-contains'), on('status', 'equals'), on('time', 'lt'), on('header', 'starts-with', { name: 'x' }), on('json', 'gt', { path: 'a' }), { on: 'variable', name: 'x', op: 'gt', value: ' ' }]) {
    assert.match(issues(rule), /has no value to compare with/, JSON.stringify(rule));
  }
  for (const rule of [on('json', 'equals', { path: 'a' }), on('body', 'is-json'), { on: 'variable', name: 'x', op: 'not-equals', value: '' }]) assert.equal(issues(rule), '', JSON.stringify(rule));
});

test('a list of statuses with one that cannot be read is a problem, not a shorter list', () => {
  const issues = (value) => errors(flow([node('s', 'start'), node('c', 'condition', { rules: [{ on: 'response', assertion: { type: 'status', op: 'in', value } }] })], [link('s', 'next', 'c')]));
  assert.deepEqual(issues('200, 201,'), []);
  assert.deepEqual(issues([200, '404']), []);
  assert.match(issues('200, {{code}}').join(), /not a number from 100 to 599: \{\{code\}\}/);
});

test('parallel: its outputs follow its branches; joining them on a block is told', () => {
  assert.deepEqual(outputsOf({ type: 'parallel', data: { branches: 3 } }), ['b1', 'b2', 'b3', 'done', 'failure']);
  assert.deepEqual(outputsOf({ type: 'parallel', data: null }), ['b1', 'b2', 'done', 'failure']);
  assert.deepEqual(outputsOf({ type: '__proto__' }), []);
  const nodes = [node('s', 'start'), node('p', 'parallel', {}), node('a', 'delay'), node('b', 'delay'), node('z', 'delay'), node('e', 'end')];
  const base = [link('s', 'next', 'p'), link('p', 'b1', 'a'), link('p', 'b2', 'b')];
  const told = (links, more = []) => checkFlow(flow([...nodes, ...more], [...base, ...links]), { collections }).issues.filter((i) => /several branches/.test(i.message)).map((i) => [i.nodeId, i.level]);
  assert.deepEqual(told([link('a', 'next', 'z'), link('b', 'next', 'z'), link('z', 'next', 'e')]), [['z', 'warning']]);
  assert.deepEqual(told([link('a', 'next', 'e'), link('b', 'next', 'e'), link('p', 'done', 'z')]), []);
  // links that go back, to the block or to a loop around it
  assert.deepEqual(told([link('a', 'next', 'p'), link('b', 'next', 'p'), link('p', 'done', 'z')]), []);
  const loop = [link('l', 'each', 'p'), link('l', 'done', 'z'), link('a', 'next', 'l'), link('b', 'next', 'l')];
  const inLoop = checkFlow(flow([...nodes, node('l', 'loop', { mode: 'count', count: '2' })], [link('s', 'next', 'l'), ...base.slice(1), ...loop]), { collections });
  assert.deepEqual(inLoop.issues.filter((i) => /several branches/.test(i.message)), []);
  // a link of a branch that is not there any more
  const { flow: clean } = checkFlow(flow(nodes, [...base, link('p', 'b5', 'z')]), { collections });
  assert.ok(!clean.edges.some((e) => e.out === 'b5'));
});

test('flows that run flows: missing, in circles, too deep, wrong inputs, or that cannot run', () => {
  const make = (id, uses, extra = []) => ({ ...flow([node('s', 'start', { inputs: [{ name: 'who', value: '' }] }), ...uses.map((u, i) => node(`${id}${i}`, 'flow', { flowId: u, name: u, inputs: [] })), ...extra], uses.length ? [link('s', 'next', `${id}0`)] : []), id, name: id.toUpperCase() });
  const errors = (raw, flows) => checkFlow(raw, { collections, flows }).issues.filter((i) => i.level === 'error').map((i) => [i.nodeId, i.message]);
  const [a, b, c] = [make('a', ['b']), make('b', ['c']), make('c', [])];
  assert.deepEqual(errors(a, [a, b, c]), []);
  assert.deepEqual(subFlows(a, [a, b, c]).flows.map((f) => f.id), ['b', 'c']);
  assert.deepEqual(errors(a, [a, b]), [['a0', 'the flow "B" uses a flow that no longer exists ("c")']]);
  assert.deepEqual(errors(make('a', ['a']), [a]), [['a0', 'The flows run each other in circles: "A" → "A"']]);
  assert.match(errors(a, [a, b, make('c', ['b'])])[0][1], /in circles: "A" → "B" → "C" → "B"/);
  const chain = ['1', '2', '3', '4', '5', '6', '7'].map((x, i, all) => make(`n${x}`, all[i + 1] ? [`n${all[i + 1]}`] : []));
  assert.match(errors(chain[0], chain)[0][1], /5 levels at most/);
  assert.deepEqual(errors(chain[1], chain), []);
  const wrong = make('a', []); wrong.nodes.push(node('x', 'flow', { flowId: 'c', name: 'C', inputs: [{ name: 'zip', value: '1' }] })); wrong.edges = [link('s', 'next', 'x')];
  assert.deepEqual(errors(wrong, [c]), [['x', '"C" gives a value to "zip", which is not an input of the flow "C"']]);
  const broken = make('c', [], [node('r', 'request', { collectionId: 'c1', requestId: 'gone' })]);
  assert.match(errors(a, [a, b, broken])[0][1], /^The flow "C" cannot run: .*no longer exists/);
  // without the flows of the workspace nothing is said about them
  assert.deepEqual(checkFlow(a, { collections }).issues, []);
  // many flows that run each other stay fast
  const many = Array.from({ length: 60 }, (_, i) => make(`m${i}`, Array.from({ length: 60 }, (_x, j) => `m${j}`)));
  const from = Date.now(); const checked = new Map();
  for (const f of many) checkFlow(f, { collections, flows: many, checked });
  assert.ok(Date.now() - from < 5000);
});

test('what the user wrote about a flow is kept, within limits', () => {
  const { flow, issues } = checkFlow({ id: 'f', name: 'F', version: 1, description: 'd'.repeat(20000), nodes: [{ id: 's', type: 'start', x: 0, y: 0, note: 'n'.repeat(3000), data: { inputs: [{ name: 'a', value: '', description: 'x'.repeat(900) }, { name: 'b', value: '', description: 5 }] } }, { id: 'e', type: 'end', x: 0, y: 0, note: '  ', data: { values: [{ name: 'o', value: '1', description: 'Out' }] } }], edges: [{ id: 'x', from: 's', out: 'next', to: 'e' }] });
  assert.deepEqual(issues, []);
  assert.deepEqual([flow.description.length, flow.nodes[0].note.length, flow.nodes[0].data.inputs[0].description.length], [10000, 2000, 500]);
  assert.deepEqual([flow.nodes[0].data.inputs[1], flow.nodes[1].data.values, 'note' in flow.nodes[1]], [{ name: 'b', value: '' }, [{ name: 'o', value: '1', description: 'Out' }], false]);
});

test('a Wait until block: its request, its rules on its own response, its limits', () => {
  const rule = { on: 'response', from: 'other', assertion: { type: 'status', op: 'equals', value: '200' } };
  const raw = (data) => ({ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'w', type: 'wait', x: 0, y: 0, data }, { id: 'v', type: 'variable', x: 0, y: 0, data: { name: 'x', mode: 'response', from: 'w', path: 'id' } }], edges: [{ id: '1', from: 's', out: 'next', to: 'w' }, { id: '2', from: 'w', out: 'ready', to: 'v' }] });
  const { flow, issues } = checkFlow(raw({ collectionId: 'c', requestId: 'r', name: 'Job', rules: [rule], interval: 1, timeout: 1e12, extra: 1 }));
  assert.deepEqual(issues, []);
  assert.deepEqual(flow.nodes[1].data, { collectionId: 'c', requestId: 'r', name: 'Job', match: 'all', rules: [{ ...rule, from: '', assertion: { type: 'status', op: 'equals', value: '200' } }], interval: 500, timeout: 1200000 });
  assert.match(checkFlow(raw({})).issues.map((i) => i.message).join(), /"Wait until" has no rule.*"Wait until" has no request/);
  assert.match(checkFlow(raw({ collectionId: 'c', requestId: 'r', rules: [rule] }), { collections: [{ _id: 'c', item: [] }] }).issues[0].message, /no longer exists/);
});

test('a switch: an output for each case, in order, and "other"; what cannot be compared is said', () => {
  const sw = (data) => checkFlow(flow([node('s', 'start'), node('w', 'switch', data), node('e', 'end')], [link('s', 'next', 'w'), link('w', 'c2', 'e')]));
  const ok = sw({ value: '{{x}}', cases: [{ id: 'c2', op: 'equals', value: 1, name: ' One ' }, { id: 'c1', op: 'gt', value: '3', extra: 1 }] });
  assert.deepEqual(ok.issues, []);
  assert.deepEqual(ok.flow.nodes[1].data, { mode: 'value', value: '{{x}}', cases: [{ id: 'c2', name: 'One', op: 'equals', value: '1' }, { id: 'c1', op: 'gt', value: '3' }] });
  assert.deepEqual(outputsOf(ok.flow.nodes[1]), ['c2', 'c1', 'other']);
  for (const data of [null, {}, { cases: 'x' }, { cases: [null, { id: 'other' }, { id: '__proto__' }, { id: 'c11' }, { id: 5 }] }]) assert.deepEqual(outputsOf({ type: 'switch', data }), ['other']);
  const said = (data) => sw(data).issues.filter((i) => i.level === 'error').map((i) => i.message).join('\n');
  assert.match(said({ value: 'x', cases: [] }), /has no case/);
  assert.match(said({ value: ' ', cases: [{ id: 'c2', op: 'equals', value: '' }] }), /has nothing to compare/);
  // the link of a case that is wrong is not wrong too
  assert.equal(said({ value: 'x', cases: [{ id: 'c2', op: 'gt', value: '' }] }), '"Switch" case 1 has no value to compare with');
  assert.match(said({ value: 'x', cases: [{ id: 'c2', op: 'like', value: '1' }] }), /case 1 has no comparison/);
  assert.match(said({ value: 'x', cases: [{ id: 'c2', op: 'equals', value: '1' }, { id: 'c2', op: 'equals', value: '1' }, { op: 'equals' }] }), /two cases with the id c2[\s\S]*case 3 needs an id/);
  assert.match(said({ value: 'x', cases: Array.from({ length: 11 }, (_, i) => ({ id: `c${i + 1}`, op: 'equals', value: '1' })) }), /more than 10 cases/);
  assert.match(said({ mode: 'response', from: 'e', path: 'a', cases: [{ id: 'c2', op: 'equals', value: '1' }] }), /reads the response of a block that is not there/);
  assert.deepEqual([{ op: 'gte', value: '5' }, { op: 'equals', value: '' }, { name: 'N' }, { op: '__proto__', value: 'x'.repeat(60) }, null].map(caseLabel), ['≥ 5', 'empty', 'N', `= ${'x'.repeat(40)}…`, '']);
});

test('a cleanup: one at most, nothing leads to it, and what hangs from it is linked', () => {
  const check = (nodes, links) => checkFlow(flow([node('s', 'start'), node('d', 'delay'), node('k', 'cleanup', { x: 1 }), ...nodes], [link('s', 'next', 'd'), ...links]));
  const ok = check([node('e', 'delay')], [link('k', 'next', 'e')]);
  assert.deepEqual([ok.issues, ok.flow.nodes[2].data], [[], {}]);
  assert.deepEqual(check([], []).issues.map((i) => [i.level, i.message]), [['warning', 'Nothing is linked to "Cleanup"']]);
  assert.match(check([node('k2', 'cleanup')], []).issues.map((i) => i.message).join(), /more than one Cleanup/);
  assert.match(check([], [link('d', 'next', 'k')]).issues.map((i) => i.message).join(), /does not join two blocks/);
});
