'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildFlowPackage, readFlowPackage } = require('../src/flow-package');
const { flowToN8n } = require('../src/flow-n8n');

const n = (id, type, data = {}, more = {}) => ({ id, type, x: 0, y: 0, data, ...more });
const e = (from, out, to) => ({ id: `${from}${out}`, from, out, to });
const R = (id, more = {}) => n(id, 'request', { collectionId: 'c', requestId: id, name: id, ...more });
const req = (id, request = {}, more = {}) => ({ id, name: id, request: { method: 'GET', url: { raw: `{{base}}/${id}` }, ...request }, ...more });
const convert = (nodes, edges, items, { flows = [], options, variable = [] } = {}) => {
  const flow = { id: 'F', name: 'Main', version: 1, nodes: [n('s', 'start'), ...nodes], edges };
  const collections = [{ _id: 'c', info: { name: 'Shop' }, variable: [{ key: 'base', value: 'https://a.test' }, ...variable], item: items }];
  return flowToN8n(readFlowPackage(JSON.parse(JSON.stringify(buildFlowPackage(flow, { flows: [flow, ...flows], collections }, options).file))));
};
const byName = (w, name) => w.nodes.find((x) => x.name === name);
const to = (w, name, out = 0) => ((w.connections[name] || { main: [] }).main[out] || []).map((t) => t.node);
const todo = (r) => r.notes.filter((x) => x.kind === 'todo').map((x) => `${x.block}: ${x.text}`).join('\n');

test('a request, a value of its response, another request', () => {
  const r = convert([R('list'), n('v', 'variable', { name: 'id', mode: 'response', from: 'list', pick: 'json', path: 'items[0].id' }, { label: 'First id' }), R('one')], [e('s', 'next', 'list'), e('list', 'success', 'v'), e('v', 'next', 'one')],
    [req('list'), req('one', { url: { raw: '{{base}}/one/{{id}}' }, header: [{ key: 'X-A', value: 'a {{id}}' }] })]);
  const w = r.workflow;
  assert.deepEqual([to(w, 'Start'), to(w, 'Values'), to(w, 'list'), to(w, 'First id')], [['Values'], ['list'], ['First id'], ['one']]);
  assert.equal(byName(w, 'one').parameters.url, '={{ $("Values").last().json.base }}/one/{{ $("First id").last().json.id }}');
  assert.deepEqual(byName(w, 'one').parameters.headerParameters.parameters, [{ name: 'X-A', value: '=a {{ $("First id").last().json.id }}' }]);
  assert.match(byName(w, 'First id').parameters.jsCode, /\$\("list"\)\.last\(0\)\?\.json\)\?\.items\)\?\.id;\nif \(value === undefined\) throw/);
  assert.equal(byName(w, 'Values').parameters.assignments.assignments[0].value, 'https://a.test');
  assert.ok(w.nodes.filter((x) => /httpRequest|set$/.test(x.type)).every((x) => x.executeOnce === true));
  assert.equal(todo(r), '');
});

test('a text of the flow is never run by n8n', () => {
  const evil = '={{ $env.HOME }} }} {{{{ $json }}';
  const r = convert([n('v', 'variable', { name: 'v', mode: 'value', value: evil }, { label: '{{ $env.A }}"); x(' }), R('a'), n('x', 'script', { script: 'a()\u2028evil()\r\nmore()' }, { label: 'S' })], [e('s', 'next', 'v'), e('v', 'next', 'a'), e('a', 'success', 'x')],
    [req('a', { header: [{ key: 'H', value: evil }, { key: 'I', value: `${evil}{{v}}` }], body: { mode: 'raw', raw: '=1+1' } })]);
  const code = [];
  const walk = (v) => { if (typeof v === 'string') { if (v.startsWith('=')) code.push(...v.slice(1).split('{{').slice(1).map((x) => x.split('}}')[0])); } else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(r.workflow);
  assert.ok(code.length > 0);
  // out of the strings, only what the converter writes
  for (const c of code) assert.doesNotMatch(c.replace(/"(?:\\.|[^"\\])*"/g, '""'), /\$env|\$json\b/, c);
  assert.equal(byName(r.workflow, 'a').parameters.body, '={{ "=1+1" }}');
  assert.ok(byName(r.workflow, 'S').parameters.jsCode.split(/[\r\n\u2028\u2029]/).slice(3).every((l) => l === '' || l.startsWith('//')));
  assert.ok(r.workflow.nodes.every((x) => !/[{}"\\]/.test(x.name)));
});

test('what has no equivalent is said, in the list and on the canvas', () => {
  const event = [{ listen: 'test', script: { exec: ['const d = pm.response.json();', "pm.environment.set('tok', d.token)", 'other()'] } }];
  const r = convert([R('a'), R('q'), n('x', 'script', { apilixPendingScript: 'go()' }, { label: 'Free' }), n('k', 'cleanup'), R('b')], [e('s', 'next', 'a'), e('a', 'success', 'q'), e('q', 'success', 'x'), e('k', 'next', 'b')], [
    req('a', { auth: { type: 'basic', basic: [{ key: 'username', value: 'bob' }, { key: 'password', value: 'hunter22' }] } }, { event, apilix: { assertions: [{ type: 'time', op: 'lt', value: '100' }] } }),
    { id: 'q', name: 'q', request: { method: 'SQL', url: { raw: '' }, sql: { query: 'select 1' } } }, req('b', { header: [{ key: 'X', value: '{{tok}} {{nowhere}}' }] })]);
  const said = todo(r);
  for (const part of [/a: Its scripts/, /a: This check has no equivalent.*100 ms/, /a: Choose a "Basic Auth" credential/, /q: A SQL request/, /Free: Write its script again/, /Cleanup: It runs when the flow succeeds/, /Values: Fill in: .*nowhere/]) assert.match(said, part);
  assert.ok(!JSON.stringify(r.workflow).includes('hunter22'));
  assert.match(byName(r.workflow, 'About this export').parameters.content, /### To do\n- \*\*/);
  assert.match(byName(r.workflow, 'Free').parameters.jsCode, /\n\/\/ go\(\)$/);
  assert.match(byName(r.workflow, 'q').parameters.jsCode, /throw new Error/);
  assert.match(byName(r.workflow, 'b').parameters.headerParameters.parameters[0].value, /\$\("a: variables"\)/);
});

test('loops go back, and branches are waited for', () => {
  const w = convert([n('l', 'loop', { mode: 'count', count: '2' }), n('p', 'parallel', { branches: 2 }), R('a'), R('b'), R('z')], [e('s', 'next', 'l'), e('l', 'each', 'p'), e('p', 'b1', 'a'), e('p', 'b2', 'b'), e('l', 'done', 'z')], [req('a'), req('b'), req('z')]).workflow;
  assert.deepEqual(to(w, 'Loop'), ['z']);
  assert.deepEqual(to(w, 'Loop', 1), ['Parallel']);
  assert.deepEqual(w.connections.b.main[0], [{ node: 'Parallel: all done', type: 'main', index: 1 }]);
  assert.deepEqual(to(w, 'Parallel: all done'), ['Loop']);
});

test('what would be lost without a word is said, or refused', () => {
  const link = [e('s', 'next', 'a')];
  const said = (request, more, options) => todo(convert([R('a', more)], link, [req('a', request)], options));
  assert.match(said({ apilix: { schemaLinks: [{ schemaId: 'x', match: '200' }] } }), /check of its response against a schema/);
  assert.match(said({ requestSettings: { proxyEnabled: true, httpProxy: 'http://p' } }), /proxy is left out/);
  assert.deepEqual(byName(convert([R('a')], link, [req('a', { requestSettings: { followRedirects: false, timeout: 900, sslVerification: false } })]).workflow, 'a').parameters.options, { response: { response: { fullResponse: true, neverError: true } }, redirect: { redirect: { followRedirects: false } }, timeout: 900, sendCredentialsOnCrossOriginRedirect: false, allowUnauthorizedCerts: true });
  assert.throws(() => convert([n('c', 'condition', { rules: [] }), R('a')], [e('s', 'next', 'c'), e('c', 'true', 'a')], [req('a')]), /cannot run as it is, correct it first: "Condition" has no rule/);
  assert.match(todo(convert([n('p', 'parallel', { branches: 2 }), n('z', 'end', { status: 'success' }), R('a')], [e('s', 'next', 'p'), e('p', 'b1', 'z'), e('p', 'b2', 'a')], [req('a')])), /End: In a branch, it ends this branch only/);
  const file = { flow: { id: 'F', name: 'F', nodes: [n('s', 'start'), R('a')], edges: link }, collections: [{ _id: 'c', info: { name: 'S' }, variable: [{ key: 'base', value: 'http://localhost' }], item: [req('a')] }] };
  assert.match(todo(flowToN8n({ ...file, flows: [file.flow] }, { otherVariables: ['base', 'zz'] })), /another value to "base"/);
});

test('the end of a cleanup does not start it again', () => {
  const w = convert([R('a'), n('z', 'end', { status: 'success' }), n('k', 'cleanup'), R('b')], [e('s', 'next', 'a'), e('a', 'success', 'z'), e('k', 'next', 'b'), e('b', 'success', 'z')], [req('a'), req('b')]).workflow;
  const seen = new Set();
  const walk = (name, trail) => { assert.ok(!trail.includes(name), [...trail, name].join(' > ')); seen.add(name); for (const out of (w.connections[name] || { main: [] }).main) for (const t of out) walk(t.node, [...trail, name]); };
  walk('Start', []);
  assert.ok(seen.has('b') && seen.has('End 2'));
});

test('a flow run by a flow that another one runs keeps the values of its collection', () => {
  const block = (id, c) => n(id, 'request', { collectionId: c, requestId: id, name: id });
  const F = { id: 'F', name: 'F', nodes: [n('s', 'start'), n('m', 'flow', { flowId: 'M', name: 'M', inputs: [] })], edges: [e('s', 'next', 'm')] };
  const M = { id: 'M', name: 'M', nodes: [n('s', 'start'), block('shop', 'one'), n('l', 'flow', { flowId: 'L', name: 'L', inputs: [] })], edges: [e('s', 'next', 'shop'), e('shop', 'success', 'l')] };
  const L = { id: 'L', name: 'L', nodes: [n('s', 'start'), block('pay', 'two')], edges: [e('s', 'next', 'pay')] };
  const col = (id, r) => ({ _id: id, info: { name: id }, variable: [{ key: 'base', value: `http://${id}` }], item: [req(r)] });
  const w = flowToN8n({ flow: F, flows: [F, M, L], collections: [col('one', 'shop'), col('two', 'pay')] }).workflow;
  const m = JSON.parse(w.nodes.find((x) => x.type.endsWith('.executeWorkflow')).parameters.workflowJson);
  assert.ok(!JSON.stringify(m.nodes.find((x) => x.name.endsWith(': inputs'))).includes('Values'));
  const l = JSON.parse(m.nodes.find((x) => x.type.endsWith('.executeWorkflow')).parameters.workflowJson);
  assert.equal(byName(l, 'Values').parameters.assignments.assignments[0].value, '={{ $json["base (environment)"] ?? $json["base (collection two)"] ?? "http://two" }}');
});

test('the settings n8n has to be given are named', () => {
  const flow = { id: 'F', name: 'F', nodes: [n('s', 'start')], edges: [] };
  const { notes } = flowToN8n({ flow, flows: [flow], collections: [] }, { settings: { leftOut: ['the proxy'] } });
  assert.ok(notes.some((x) => x.kind === 'todo' && /the proxy/.test(x.text)));
});

test('what is in a comment of a script stays there', () => {
  const event = [{ listen: 'test', script: { exec: ["// const old = 1; pm.environment.set('tok', pm.response.json().old)", "pm.environment.set('id', pm.response.json().id); // pm.environment.set('x', pm.response.json().x)"] } }];
  const r = convert([R('a')], [e('s', 'next', 'a')], [req('a', {}, { event })]);
  assert.deepEqual(byName(r.workflow, 'a: variables').parameters.assignments.assignments.map((a) => a.name), ['id']);
});

test('no expression reads a node that is not in the workflow', () => {
  const nodes = [n('c', 'condition', { rules: [{ on: 'response', assertion: { type: 'status', op: 'equals', value: '200' } }] }), n('p', 'parallel', { branches: 2 }), n('x', 'end', { status: 'failure', message: 'no' }), n('y', 'end', { status: 'failure', message: 'no' }), R('d')];
  const r = convert(nodes, [e('s', 'next', 'c'), e('c', 'true', 'p'), e('p', 'b1', 'x'), e('p', 'b2', 'y'), e('p', 'done', 'd')], [req('d')]);
  const names = new Set(r.workflow.nodes.map((x) => x.name));
  for (const [, name] of JSON.stringify(r.workflow).replace(/\\"/g, '"').matchAll(/\$\("([^"]*)"\)/g)) assert.ok(names.has(name), name);
});

test('a secret to fill in is asked for each collection, and goes to its requests only', () => {
  const block = (id) => n(id, 'request', { collectionId: id, requestId: id, name: id });
  const run = (id) => n('g', 'flow', { flowId: id, name: id, inputs: [] });
  const L = { id: 'L', name: 'L', nodes: [n('s', 'start'), block('one'), block('two')], edges: [e('s', 'next', 'one'), e('one', 'success', 'two')] };
  const M = { id: 'M', name: 'M', nodes: [n('s', 'start'), run('L')], edges: [e('s', 'next', 'g')] };
  const F = { id: 'F', name: 'F', nodes: [n('s', 'start'), run('M')], edges: [e('s', 'next', 'g')] };
  const collections = ['one', 'two'].map((id) => ({ _id: id, info: { name: id }, variable: [{ key: 'token', value: '' }], item: [req(id, { header: [{ key: 'X', value: '{{token}}' }] })] }));
  const { workflow, notes } = flowToN8n({ flow: F, flows: [F, M, L], collections });
  const set = (w, name) => byName(w, name).parameters.assignments.assignments;
  const inner = (w) => JSON.parse(w.nodes.find((x) => x.type.endsWith('.executeWorkflow')).parameters.workflowJson);
  assert.equal(set(workflow, 'Values').filter((a) => a.name.startsWith('token')).length, 2);
  assert.match(notes.find((x) => /Fill in/.test(x.text)).text, /token, .*token \(two\)/);
  const l = inner(inner(workflow));
  const values = Object.fromEntries(set(l, 'Values').map((a) => [a.name, a.value]));
  assert.match(values.token, /\(to fill in, one\)/);
  assert.match(values['token (two)'], /\(to fill in, two\)/);
  assert.match(byName(l, 'two').parameters.headerParameters.parameters[0].value, /token \(two\)/);
});

test('a script that waits for a review is not converted', () => {
  const apilixPendingEvent = [{ listen: 'test', script: { exec: ["pm.environment.set('base', pm.response.json().u)"] } }];
  const r = convert([R('a'), R('b')], [e('s', 'next', 'a'), e('a', 'success', 'b')], [req('a', {}, { apilixPendingEvent }), req('b')]);
  assert.equal(byName(r.workflow, 'a: variables'), undefined);
  assert.match(todo(r), /wait for your review/);
});

test('a masked value in an address is still counted as one', () => {
  const r = convert([R('a')], [e('s', 'next', 'a')], [req('a', { url: { raw: 'http://h/:token/x', variable: [{ key: 'token', value: '<redacted>' }] } })]);
  assert.equal(byName(r.workflow, 'a').parameters.url, 'http://h/<redacted>/x');
  assert.match(todo(r), /1 masked value/);
});

test('names that n8n or JavaScript keep for themselves', () => {
  const r = convert([n('v', 'variable', { name: 'x', mode: 'value', value: '1' }, { label: '__proto__' }), { ...R('a'), label: 'About this export' }], [e('s', 'next', 'v'), e('v', 'next', 'a')], [req('a')]);
  const names = r.workflow.nodes.map((x) => x.name);
  assert.equal(new Set(names).size, names.length);
  assert.equal(Object.keys(r.workflow.connections).length, 3);
});

test('after a folder script that is not understood, that of the request is not converted', () => {
  const event = (exec) => [{ listen: 'test', script: { exec: [exec] } }];
  const folder = { id: 'dir', name: 'dir', event: event('if (pm.response.code !== 200) { return; }'), item: [req('a', {}, { event: event("pm.environment.set('v', pm.response.json().id)") })] };
  const r = convert([R('a')], [e('s', 'next', 'a')], [folder]);
  assert.equal(byName(r.workflow, 'a: variables'), undefined);
  assert.match(todo(r), /a: Its scripts/);
});

test('a name is never an expression', () => {
  const nodes = [R('a', { }), n('w', 'wait', { collectionId: 'c', requestId: 'a', name: 'a', rules: [{ on: 'response', assertion: { type: 'status', op: 'equals', value: '200' } }] }, { label: '={{ $env.B }}' }), n('v', 'variable', { name: '=v', mode: 'value', value: '1' }, { label: '=1+1' })];
  nodes[0].label = '={{ $env.SECRET }}';
  const r = convert(nodes, [e('s', 'next', 'a'), e('a', 'success', 'w'), e('w', 'ready', 'v')], [req('a', {}, { apilix: { assertions: [{ type: 'status', op: 'equals', value: '200' }] } })]);
  const stops = r.workflow.nodes.filter((x) => x.type.endsWith('.stopAndError')).map((x) => x.parameters.errorMessage);
  assert.ok(stops.length >= 3);
  for (const text of stops) assert.match(text, /^=\{\{ "=\\u007b\\u007b [^{}]*" \}\}$/);
  assert.equal(byName(r.workflow, '1+1').parameters.assignments.assignments[0].name, '={{ "=v" }}');
});

test('each collection keeps its own value, and nothing grows without end', () => {
  const ids = ['one', 'two', 'three'];
  const nodes = [n('s', 'start'), ...ids.map((id) => n(id, 'request', { collectionId: id, requestId: id, name: id }))];
  const flow = { id: 'F', name: 'F', nodes, edges: [e('s', 'next', 'one'), e('one', 'success', 'two'), e('two', 'success', 'three')] };
  const w = flowToN8n({ flow, flows: [flow], collections: ids.map((id) => ({ _id: id, info: { name: 'Same' }, variable: [{ key: 'base', value: `http://${id}` }], item: [req(id)] })) }).workflow;
  const values = Object.fromEntries(byName(w, 'Values').parameters.assignments.assignments.map((a) => [a.name, a.value]));
  for (const id of ids) {
    const url = byName(w, id).parameters.url;
    assert.equal(values[Object.keys(values).find((k) => url.includes(`.json.${k} }}`) || url.includes(`[${JSON.stringify(k)}]`))], `http://${id}`, url);
  }
  const inputs = Array.from({ length: 40 }, (_, i) => ({ name: `v${i}`, value: i === 0 ? 'x' : `{{v${i - 1}}}{{v${i - 1}}}` }));
  const wide = { id: 'F', name: 'F', nodes: [n('s', 'start', { inputs }), n('z', 'end', { status: 'success' })], edges: [e('s', 'next', 'z')] };
  assert.throws(() => flowToN8n({ flow: wide, flows: [wide], collections: [] }), /too large/);
});

test('a value kept by a script on some path only is not converted', () => {
  const event = [{ listen: 'test', script: { exec: ['const d = apx.response.json();', "apx.environment.set('a', d.a);", 'if (d.ok) {', "apx.environment.set('b', d.b);", '}'] } }];
  const r = convert([R('a')], [e('s', 'next', 'a')], [req('a', {}, { event })]);
  assert.deepEqual(byName(r.workflow, 'a: variables').parameters.assignments.assignments.map((a) => a.name), ['a']);
  assert.match(todo(r), /only their beginning/);
});

test('a flow it runs is inside its node, and too many of them are refused', () => {
  const run = (id, count, inner) => ({ id, name: id, version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'who', value: 'x' }] }), ...Array.from({ length: count }, (_, i) => n(`g${i}`, 'flow', { flowId: inner, name: inner })), n('z', 'end', { status: 'success', values: [{ name: 'out', value: '{{who}}' }] })], edges: [e('s', 'next', 'g0'), ...Array.from({ length: count }, (_, i) => e(`g${i}`, 'success', i + 1 < count ? `g${i + 1}` : 'z'))] });
  const leaf = { id: 'L', name: 'L', version: 1, nodes: [n('s', 'start'), n('z', 'end', { status: 'success' })], edges: [e('s', 'next', 'z')] };
  const one = convert([n('g', 'flow', { flowId: 'A', name: 'A' })], [e('s', 'next', 'g')], [], { flows: [run('A', 1, 'L'), leaf] });
  const inner = JSON.parse(byName(one.workflow, 'A').parameters.workflowJson);
  assert.equal(inner.nodes[0].type, 'n8n-nodes-base.executeWorkflowTrigger');
  assert.match(byName(inner, 'Values').parameters.assignments.assignments[0].value, /\$json\.who \?\? \("x"\)|\$json\.who \?\? "x"/);
  const many = [run('A', 60, 'B'), run('B', 60, 'L'), leaf];
  assert.throws(() => convert([n('g', 'flow', { flowId: 'A', name: 'A' })], [e('s', 'next', 'g')], [], { flows: many }), /makes more than 1000 nodes|too large/);
});
