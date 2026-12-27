'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');

const event = (listen, code) => ({ listen, script: { type: 'text/javascript', exec: [code] } });
async function withServer(fn) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); res.end('{}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`, seen); } finally { server.close(); }
}
const scopes = () => ({ environment: { token: 'env', keep: '1' }, collectionVariables: { token: 'coll', c: '1' }, globals: { token: 'glob', g: '1' } });
const after = (r) => [r.updatedEnvironment, r.updatedCollectionVariables, r.updatedGlobals];

for (const listen of ['prerequest', 'test']) {
  test(`unset and clear remove saved variables (${listen})`, () => withServer(async (url) => {
    const run = (code) => executeRequest({ name: 'a', event: [event(listen, code)], request: { method: 'GET', url } }, scopes());
    assert.deepEqual(after(await run("apx.environment.unset(' token ')")), [{ keep: '1' }, scopes().collectionVariables, scopes().globals]);
    assert.deepEqual(after(await run("apx.collectionVariables.unset('token'); apx.globals.unset('token');")), [scopes().environment, { c: '1' }, { g: '1' }]);
    assert.deepEqual(after(await run('apx.environment.clear(); apx.globals.clear(); apx.collection.clear();')), [{}, {}, {}]);
    // the last word wins
    assert.deepEqual((await run("apx.environment.unset('token'); apx.environment.set('token', 'new')")).updatedEnvironment, { token: 'new', keep: '1' });
    assert.deepEqual((await run("apx.environment.set('token', 'new'); apx.environment.unset('token')")).updatedEnvironment, { keep: '1' });
    assert.deepEqual((await run("apx.environment.unset('nothing')")).updatedEnvironment, scopes().environment);
  }));
}

test('a removed variable falls back to the next scope, in the script and in the request', () => withServer(async (url, seen) => {
  const code = `apx.environment.unset('token'); const a = apx.variables.get('token');
    apx.collection.unset('token'); const b = apx.variables.get('token');
    apx.globals.unset('token'); const c = apx.variables.get('token');
    apx.environment.set('said', [a, b, c, apx.variables.has('token'), apx.iterationData.get('token')].join());`;
  const run = (js, more) => executeRequest({ name: 'a', event: [event('prerequest', js)], request: { method: 'GET', url: `${url}/{{token}}` } }, { ...scopes(), ...more });
  const r = await run(code, { collVars: [{ key: 'token', value: 'default' }] });
  assert.equal(r.updatedEnvironment.said, 'coll,glob,default,true,default');
  await run("apx.environment.unset('token')");
  await run("apx.environment.unset('token'); apx.variables.set('token', 'set')");
  await run("apx.environment.unset('token')", { dataRow: { token: 'row' } });
  assert.deepEqual(seen, ['/default', '/coll', '/set', '/row']);
}));

test('a secret can be removed by name, not by clear, and is never read', () => withServer(async (url) => {
  const run = (code) => executeRequest({ name: 'a', event: [event('test', code)], request: { method: 'GET', url } }, { ...scopes(), secretKeys: ['token'] });
  assert.deepEqual((await run("apx.environment.unset('token')")).updatedEnvironment, { keep: '1' });
  assert.deepEqual((await run('apx.environment.clear()')).updatedEnvironment, { token: 'env' });
  assert.deepEqual((await run("apx.environment.set('token', 'x'); apx.environment.clear()")).updatedEnvironment, { token: 'env' });
  const told = await run("apx.collection.unset('token'); apx.environment.set('said', String(apx.variables.get('token')))");
  assert.equal(told.updatedEnvironment.said, 'undefined');
}));

test('removals travel between a script and the requests it launches', () => withServer(async (url, seen) => {
  const child = (code) => ({ id: 'c', name: 'Child', event: [event('test', code)], request: { method: 'GET', url: `${url}/{{token}}` } });
  const run = (childCode, code) => executeRequest({ name: 'a', event: [event('test', code)], request: { method: 'GET', url } }, { environment: { token: 'env' }, collectionItems: [child(childCode)] });
  const logout = await run("apx.environment.unset('token')", "apx.executeRequest('Child', () => apx.environment.set('said', String(apx.environment.get('token')) + String(apx.variables.get('token'))))");
  assert.deepEqual(logout.updatedEnvironment, { said: 'undefinedundefined' });
  assert.equal(seen[1], '/env');
  const login = await run("apx.environment.set('token', 'fresh')", "apx.environment.unset('token'); apx.executeRequest('Child', () => apx.environment.set('said', apx.environment.get('token')))");
  assert.deepEqual(login.updatedEnvironment, { token: 'fresh', said: 'fresh' });
  assert.notEqual(seen[3], '/env');
}));

test('a child that removes a variable: what the caller wrote before goes, what it writes meanwhile stays', () => withServer(async (url) => {
  const run = (childCode, code, more) => executeRequest({ name: 'a', event: [event('test', code)], request: { method: 'GET', url } },
    { ...scopes(), ...more, collectionItems: [{ id: 'c', name: 'Child', event: [event('test', childCode)], request: { method: 'GET', url } }] });
  const said = "apx.globals.set('said', [apx.environment.get('token'), apx.environment.has('token')].join())";
  const generic = await run("apx.environment.unset('token'); apx.collection.unset('token'); apx.globals.unset('token')", "apx.variables.set('token', 'a'); apx.executeRequest('Child', () => apx.globals.set('said', String(apx.variables.get('token'))))");
  assert.deepEqual(after(generic), [{ keep: '1' }, { c: '1' }, { g: '1', said: 'undefined' }]);
  const meanwhile = await run("apx.environment.unset('token')", "apx.executeRequest('Child', () => {}); apx.environment.set('token', 'new')");
  assert.equal(meanwhile.updatedEnvironment.token, 'new');
  const secret = await run("apx.environment.unset('token')", `apx.environment.set('token', 'mine'); apx.executeRequest('Child', () => { ${said} })`, { secretKeys: ['token'] });
  assert.equal(secret.updatedGlobals.said, ',false');
  assert.deepEqual(secret.updatedEnvironment, { keep: '1' });
  const refreshed = await run("apx.environment.set('token', 'fresh')", "apx.executeRequest('Child', () => apx.environment.clear())", { secretKeys: ['token'] });
  assert.deepEqual(refreshed.updatedEnvironment, { token: 'env' });
}));

test('the next request of a run no longer has the variable', () => withServer(async (url, seen) => {
  const items = [{ id: '1', name: 'out', event: [event('test', "apx.environment.unset('token')")], request: { method: 'GET', url: `${url}/{{token}}` } }, { id: '2', name: 'next', request: { method: 'GET', url: `${url}/after-{{token}}` } }];
  await executePreparedCollectionRun(prepareCollectionRun({ collection: { info: { name: 'c' }, item: items }, environment: { token: 'env' } }));
  assert.equal(seen[0], '/env');
  assert.ok(seen[1].startsWith('/after-') && !seen[1].includes('env'), seen[1]);
}));
