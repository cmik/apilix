'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { prepareFlowRun } = require('../src/flow-runner');
const { stopFlow } = require('../src/flow-model');
const { readFlowData, matchColumns, MAX_ROWS } = require('../src/flow-data');
const { executeFlowDataRun } = require('../src/flow-data-runner');
const { buildFlowJUnitReport } = require('../src/runner-reporters');

let base; let server; let hits = [];
test.before(async () => {
  server = http.createServer((req, res) => {
    hits.push(`${req.url}${req.headers.cookie ? ` ${req.headers.cookie}` : ''}`);
    res.writeHead(req.url.includes('bad') ? 500 : 200, { 'content-type': 'application/json', 'set-cookie': 'sid=1; Path=/' });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });
test.beforeEach(() => { hits = []; });

const n = (id, type, data = {}) => ({ id, type, x: 0, y: 0, data });
const e = (from, out, to) => ({ id: `${from}.${out}`, from, out, to });
const collections = () => [{ _id: 'c', info: { name: 'C' }, item: [
  { id: 'get', name: 'Get', request: { method: 'GET', url: { raw: `${base}/{{user}}/{{plan}}/{{left}}` } } },
  { id: 'bye', name: 'Bye', request: { method: 'GET', url: { raw: `${base}/bye/{{user}}/{{flowStatus}}` } } },
] }];
const q = (id) => n(id, 'request', { collectionId: 'c', requestId: id, name: id });
// "left" is set at the end of a row: the next one must not see it
const flow = (more = [], edges = []) => ({ id: 'f', name: 'F', version: 1, nodes: [n('s', 'start', { inputs: [{ name: 'user', value: 'nobody' }] }), q('get'), n('v', 'variable', { name: 'left', value: 'x', scope: 'environment' }), ...more], edges: [e('s', 'next', 'get'), e('get', 'success', 'v'), ...edges] });
const run = (data, options, f = flow(), extra = {}) => executeFlowDataRun(prepareFlowRun({ flow: f, collections: collections(), environment: { left: '-' }, ...extra }), typeof data === 'string' ? readFlowData(data, 'csv') : data, options);

test('flow data: CSV with commas, semicolons or tabs; JSON with the digits of long numbers', () => {
  assert.deepEqual(readFlowData('\uFEFFuser,note\r\nada,"a;b, ""c""\nd"\r\n\r\nbob,\r\n', 'csv'), { columns: ['user', 'note'], rows: [['ada', 'a;b, "c"\nd'], ['bob', '']] });
  assert.deepEqual(readFlowData('\n"a,b";price;;\n1;2,5;;\n', 'csv'), { columns: ['a,b', 'price'], rows: [['1', '2,5']] });
  assert.deepEqual(readFlowData('a\tb\n1\t2', 'csv').rows, [['1', '2']]);
  assert.deepEqual(readFlowData('[{"id":12345678901234567890,"ok":true},{"tags":["a"],"id":null}]', 'json'), { columns: ['id', 'ok', 'tags'], rows: [['12345678901234567890', 'true', null], ['', null, '["a"]']] });
  const refused = (text, format, why) => assert.throws(() => readFlowData(text, format), (err) => err.name === 'InputError' && why.test(err.message));
  refused('a,b\n1', 'csv', /^Invalid CSV: line 2 does not have/);
  // a spreadsheet leaves lines of separators; a value is never told
  assert.deepEqual(readFlowData('a;b;\n;;\n1;2;\n"";;\n;;\n', 'csv').rows, [['1', '2']]);
  for (const [text, format, why] of [['a,b\n1,hunter2"x', 'csv', 'Invalid CSV: a quote is misplaced at line 2'], ['a\n"hunter2', 'csv', 'Invalid CSV: a quote is never closed'], ['[{"a":\nhunter2}]', 'json', 'Invalid JSON: it cannot be read'], ['[\n{"a":"hunter2" 1}]', 'json', 'Invalid JSON: it cannot be read at line 2']]) assert.throws(() => readFlowData(text, format), { message: why });
  assert.deepEqual(readFlowData(new TextEncoder().encode('\uFEFFa\nZoé'), 'csv').rows, [['Zoé']]);
  assert.throws(() => readFlowData(Buffer.from('a\nZoé', 'latin1'), 'csv'), /not encoded in UTF-8/);
  refused('a,a\n1,2', 'csv', /two columns named "a"/);
  refused('{{x}}\n1', 'csv', /cannot name a variable/);
  refused('a', 'csv', /no row/);
  refused('', 'csv', /no column/);
  refused(`a\n${'1\n'.repeat(MAX_ROWS + 1)}`, 'csv', /too many rows/);
  assert.equal(readFlowData(`a\n${'1\n'.repeat(MAX_ROWS)}`, 'csv').rows.length, MAX_ROWS);
  refused('{"a":1}', 'json', /list of objects/);
  refused('[1]', 'json', /list of objects/);
  refused('[{"__proto__":"x"}]', 'json', /cannot name a variable/);
  refused(JSON.stringify([Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`c${i}`, 1]))]), 'json', /too many columns/);
});

test('flow data: a column is the input of its name, or a variable; nothing goes from a row to the next', async () => {
  assert.deepEqual(matchColumns(flow(), ['user', 'plan']), [{ name: 'user', input: true }, { name: 'plan', input: false }]);
  const events = [];
  const out = await run('user,plan\nada,free\nbob,paid', { onEvent: (event, d) => events.push(event.startsWith('row') ? `${event} ${d.row}` : event) });
  assert.deepEqual(hits, ['/ada/free/-', '/bob/paid/-']);
  assert.deepEqual([out.status, out.message, out.total, out.rows.map((r) => [r.row, r.status, r.steps.length])], ['passed', '2 of 2 rows passed', 2, [[1, 'passed', 3], [2, 'passed', 3]]]);
  assert.deepEqual(events.filter((x) => !x.startsWith('step')), ['run-id', 'data-start', 'row-start 1', 'row-end 1', 'row-start 2', 'row-end 2', 'flow-end']);
  // a row without the value keeps that of the flow, or the one given for all
  hits = [];
  await run(readFlowData('[{"plan":"a"},{"user":"eve","plan":"b"}]', 'json'), {}, flow(), { inputs: { user: 'all' } });
  assert.deepEqual(hits, ['/all/a/-', '/eve/b/-']);
});

test('flow data: a row that fails does not stop the others, unless asked; each has its cleanup; some rows only', async () => {
  const f = flow([n('k', 'cleanup'), q('bye')], [e('k', 'next', 'bye')]);
  const text = 'user,plan\nada,1\nbad,2\neve,3';
  const all = await run(text, {}, f);
  assert.deepEqual(hits.map((h) => h.split(' ')[0]), ['/ada/1/-', '/bye/ada/passed', '/bad/2/-', '/bye/bad/failed', '/eve/3/-', '/bye/eve/passed']);
  assert.deepEqual([all.status, all.message, all.rows[1].message], ['failed', '2 of 3 rows passed, 1 failed', '"get" failed: status 500']);
  const bail = await run(text, { bail: true }, f);
  assert.deepEqual([bail.status, bail.message, bail.skipped], ['failed', '1 of 3 rows passed, 1 failed, 1 did not run to the end (stopped at row 2)', 1]);
  const some = await run(text, { only: [3, 1, 3] }, f);
  assert.deepEqual([some.rows.map((r) => r.row), some.total], [[1, 3], 2]);
  await assert.rejects(run(text, { only: [4] }, f), /not in the data/);

  const xml = buildFlowJUnitReport({ flowName: 'F', run: bail });
  assert.match(xml, /<testsuites name="F" tests="7" failures="3"/);
  assert.match(xml, /<testsuite name="F \(row 2\)" tests="3" failures="2"/);
  assert.match(xml, /did not run to the end/);
});

test('flow data: a Stop runs the cleanup of the row, then no other; the time is for all the rows', async () => {
  const f = flow([n('d', 'delay', { ms: 5000 }), n('k', 'cleanup'), q('bye')], [e('v', 'next', 'd'), e('k', 'next', 'bye')]);
  const runState = { paused: false, stopped: false };
  const out = await run('user,plan\nada,1\nbob,2', { runState, onEvent: (event, d) => { if (event === 'step-start' && d.nodeId === 'd') setTimeout(() => stopFlow(runState), 20); } }, f);
  assert.deepEqual([out.status, out.rows.length, out.skipped, hits.at(-1).split(' ')[0]], ['stopped', 1, 2, '/bye/ada/stopped']);
  // during a cleanup: the first Stop lets it end
  hits = [];
  const g = flow([n('k', 'cleanup'), n('d', 'delay', { ms: 100 }), q('bye')], [e('k', 'next', 'd'), e('d', 'next', 'bye')]);
  const stops = async (times) => { const state = { paused: false, stopped: false }; return run('user,plan\nada,1\nbob,2', { runState: state, onEvent: (event, d) => { if (event === 'step-start' && d.nodeId === 'd') for (let i = 0; i < times; i++) stopFlow(state); } }, g); };
  const once = await stops(1);
  assert.deepEqual([once.status, once.passed, once.skipped, hits.length], ['stopped', 1, 1, 2]);
  const twice = await stops(2);
  assert.deepEqual([twice.rows[0].status, twice.skipped, hits.length], ['stopped', 2, 3]);
  // the bodies that do not fit
  const thin = await run('user,plan\nada,1\nbob,2', { maxKeptBodies: 3 });
  assert.deepEqual(thin.rows.map((r) => [r.steps[1].result.body, !!r.steps[1].bodyDropped]), [['{}', false], ['', true]]);
  const wait = { ...flow(), nodes: [n('s', 'start'), n('d', 'delay', { ms: 60 })], edges: [e('s', 'next', 'd')] };
  const late = await run('a\n1\n2\n3\n4\n5', { maxDataMs: 100 }, wait);
  assert.equal(late.status, 'failed');
  assert.ok(late.rows.length < 4 && late.skipped > 0, late.message);
});
