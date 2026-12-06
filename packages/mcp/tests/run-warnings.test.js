'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./client');
const { startFakeApi } = require('./fake-server');
const { makeTmp, writeJson, ENV_SECRET } = require('./fixtures');

const item = (name, request) => ({ name, id: `id-${name}`, request });

async function setup() {
  const api = await startFakeApi();
  const dir = makeTmp();
  writeJson(dir, 'c.json', {
    info: { name: 'Warnings' },
    item: [
      item('Missing', {
        method: 'POST',
        url: '{{base}}/echo/{{inPath}}?q={{inQuery}}',
        header: [{ key: 'X-One', value: 'Bearer {{inHeader}}' }, { key: 'X-Two', value: '{{$guid}} {{$notADynamic}} {{inHeader}}' }],
        body: { mode: 'raw', raw: '{"a":{"b":"{{ inBody }}"}}' },
      }),
      item('Form', { method: 'POST', url: '{{base}}/echo', body: { mode: 'urlencoded', urlencoded: [{ key: 'f', value: '{{inForm}}' }] } }),
      item('Redirected', { method: 'GET', url: '{{base}}/redirect-clean?q={{beforeRedirect}}' }),
      item('ServerBraces', { method: 'GET', url: '{{base}}/redirect-braces' }),
      item('Clean', { method: 'GET', url: '{{base}}/ping', header: [{ key: 'X-Id', value: '{{$guid}}' }] }),
    ],
  });
  writeJson(dir, 'env.json', {
    name: 'Env',
    values: [
      { key: 'base', value: api.base, enabled: true },
      { key: 'hidden', value: ENV_SECRET, enabled: true, secret: true },
      { key: 'off', value: 'x', enabled: false },
    ],
  });
  const s = startServer(['--workspace', dir, '--allow-host', '127.0.0.1']);
  await s.initialize();
  const done = async () => { await s.close(); await api.close(); };
  return { api, s, done, args: { collection: 'c.json', environment: 'env.json' } };
}

const sorted = (a) => [...a].sort();

test('unresolvedVariables: names left in the URL, headers and body; dynamic tokens ignored', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_request', { ...args, request: 'Missing' });
    assert.equal(r.isError, false, r.text);
    const expected = ['inBody', 'inHeader', 'inPath', 'inQuery'];
    assert.deepEqual(sorted(r.data.result.unresolvedVariables), expected);
    assert.deepEqual(sorted(r.data.unresolvedVariables), expected);
  } finally { await done(); }
});

test('unresolvedVariables: also found in a urlencoded body and when bodies are not returned', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_request', { ...args, request: 'Form', includeResponseBody: false });
    assert.deepEqual(r.data.result.unresolvedVariables, ['inForm']);
  } finally { await done(); }
});

test('unresolvedVariables: a placeholder sent before a redirect is still reported', async () => {
  const { api, s, done, args } = await setup();
  try {
    const r = await s.call('run_request', { ...args, request: 'Redirected' });
    assert.equal(r.data.result.status, 200, r.text);
    assert.equal(api.hits['/landed'], 1);
    assert.deepEqual(r.data.result.unresolvedVariables, ['beforeRedirect']);
  } finally { await done(); }
});

test('unresolvedVariables: braces that only appear in a server redirect target are not reported', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_request', { ...args, request: 'ServerBraces' });
    assert.equal(r.data.result.status, 200, r.text);
    assert.equal(r.data.result.unresolvedVariables, undefined);
  } finally { await done(); }
});

test('a request with every variable resolved reports neither field', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_request', { ...args, request: 'Clean' });
    assert.equal(r.data.result.status, 200);
    assert.equal(r.data.result.unresolvedVariables, undefined);
    assert.equal(r.data.unresolvedVariables, undefined);
    assert.equal(r.data.ignoredVariables, undefined);
  } finally { await done(); }
});

test('ignoredVariables: overrides shadowed by the environment or by every data row are named, never their values', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_request', {
      ...args, request: 'Clean',
      variables: { hidden: 'agent-value-1', off: 'agent-value-2', fromData: 'agent-value-3', used: 'agent-value-4' },
      data: { fromData: 'row-value' },
    });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.ignoredVariables, [{ name: 'hidden', shadowedBy: 'environment' }, { name: 'fromData', shadowedBy: 'data' }]);
    for (const v of ['agent-value', 'row-value', ENV_SECRET]) assert.ok(!r.text.includes(v), `leaked ${v}`);
  } finally { await done(); }
});

test('ignoredVariables: a variable that only some data rows define is not reported', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_collection', { ...args, variables: { some: 'a', every: 'b' }, data: [{ some: '1', every: '1' }, { every: '2' }] });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.ignoredVariables, [{ name: 'every', shadowedBy: 'data' }]);
  } finally { await done(); }
});

test('run_collection: aggregates names once, also for results that are not listed, and keeps them in the history', async () => {
  const { s, done, args } = await setup();
  try {
    const r = await s.call('run_collection', { ...args, iterations: 2, maxResults: 1, variables: { base: 'unused' } });
    assert.equal(r.isError, false, r.text);
    const expected = ['beforeRedirect', 'inBody', 'inForm', 'inHeader', 'inPath', 'inQuery'];
    assert.deepEqual(sorted(r.data.unresolvedVariables), expected);
    assert.deepEqual(r.data.ignoredVariables, [{ name: 'base', shadowedBy: 'environment' }]);
    const last = await s.call('get_last_results', {});
    assert.deepEqual(sorted(last.data.runs[0].unresolvedVariables), expected);
    assert.deepEqual(last.data.runs[0].ignoredVariables, [{ name: 'base', shadowedBy: 'environment' }]);
  } finally { await done(); }
});
