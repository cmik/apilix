'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');

async function withServer(fn) {
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ auth: req.headers.authorization || '' })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

const script = (listen, lines) => ({ listen, script: { exec: lines } });
const logs = (result) => (result.scriptLogs || []).map((l) => l.args.join(' '));
const environment = { token: 'sk-very-secret', plain: 'visible' };
const item = (base, events, extra = {}) => ({
  id: 'main', name: 'main',
  request: { method: 'GET', url: { raw: `${base}/?k={{token}}` }, header: [{ key: 'Authorization', value: 'Bearer {{token}}' }], ...extra },
  event: events,
});

test('a script cannot read a secret variable, and the request still carries it', async () => {
  await withServer(async (base) => {
    const result = await executeRequest(item(base, [script('test', [
      'console.log(String(apx.environment.get("token")), String(apx.variables.get("token")), String(apx.iterationData.get("token")));',
      'console.log(String(apx.environment.has("token")), JSON.stringify(apx.environment.toObject()));',
      'console.log(apx.request.headers.get("Authorization"), apx.request.url, JSON.stringify(apx.request.headers.toObject()));',
      'apx.test("sent", () => apx.expect(apx.response.json().auth).to.equal("Bearer sk-very-secret"));',
    ])]), { environment, secretKeys: ['token'] });
    assert.strictEqual(result.testResults[0].passed, true);
    const printed = logs(result).join('\n');
    assert.ok(!printed.includes('sk-very-secret'), printed);
    assert.ok(printed.includes('visible'));
    assert.strictEqual(logs(result).filter((l) => l.includes('is a secret variable')).length, 1);
  });
});

test('without secretKeys a script reads every variable', async () => {
  await withServer(async (base) => {
    const result = await executeRequest(item(base, [script('test', ['console.log(apx.environment.get("token"))'])]), { environment });
    assert.ok(logs(result).includes('sk-very-secret'));
  });
});

test('a script reads back what it wrote into a secret variable', async () => {
  await withServer(async (base) => {
    const result = await executeRequest(item(base, [script('test', ['apx.environment.set("token", "mine"); console.log(apx.environment.get("token"))'])]), { environment, secretKeys: ['token'] });
    assert.ok(logs(result).includes('mine'));
    assert.strictEqual(result.updatedEnvironment.token, 'mine');
  });
});

test('a request launched by a script uses the secret without showing it to the caller', async () => {
  await withServer(async (base) => {
    const childItem = item(base, []);
    childItem.id = 'child';
    childItem.name = 'child';
    const result = await executeRequest(item(base, [script('test', [
      'apx.executeRequest("child", (err, res) => {',
      '  console.log(JSON.stringify([res.requestHeaders, res.resolvedUrl, res.updatedEnvironment]));',
      '  apx.test("child sent it", () => apx.expect(res.status).to.equal(200));',
      '});',
    ])]), { environment, secretKeys: ['token'], collectionItems: [childItem] });
    assert.strictEqual(result.testResults[0].passed, true);
    assert.ok(!logs(result).join('\n').includes('sk-very-secret'), logs(result).join('\n'));
    assert.strictEqual(result.updatedEnvironment.token, 'sk-very-secret');
  });
});

test('writing the same name in another scope does not reveal the stored value', async () => {
  await withServer(async (base) => {
    const result = await executeRequest(item(base, [script('test', [
      'apx.globals.set("token", "x"); console.log(String(apx.environment.get("token")));',
      'apx.environment.set("token", "y"); console.log(String(apx.iterationData.get("token")), JSON.stringify(apx.collectionVariables.toObject()), String(apx.collectionVariables.get("token")));',
    ])]), { environment, secretKeys: ['token'] });
    assert.ok(!logs(result).join('\n').includes('sk-very-secret'), logs(result).join('\n'));
  });
});

test('a name with spaces around it, an encoded body and a data column', async () => {
  await withServer(async (base) => {
    const body = { mode: 'urlencoded', urlencoded: [{ key: 'p', value: '{{pass}}' }] };
    const result = await executeRequest(item(base, [script('test', ['console.log(apx.request.body, JSON.stringify(apx.environment.toObject()), apx.iterationData.get("token"))'])], { method: 'POST', body }),
      { environment: { 'pass ': 'x', pass: 'P@ss word!', ' token ': 'spaced-secret' }, dataRow: { token: 'from-the-file' }, secretKeys: ['pass', 'token'] });
    const printed = logs(result).join('\n');
    for (const leaked of ['P@ss', 'P%40ss', 'spaced-secret']) assert.ok(!printed.includes(leaked), printed);
    assert.ok(printed.includes('from-the-file'));
  });
});

test('a launched request shows no secret in its test messages, and a filled secret is masked too', async () => {
  await withServer(async (base) => {
    const child = item(base, [script('test', ['apx.test("quotes", () => { throw new Error(apx.response.json().auth); });'])]);
    child.id = 'child';
    child.name = 'child';
    const result = await executeRequest(item(base, [script('prerequest', [
      'apx.environment.set("other", "x");',
    ]), script('test', [
      'apx.executeRequest("child", (e, res) => console.log(e, res.testResults[0].error, JSON.stringify(res.requestHeaders)));',
    ])]), { environment, secretKeys: ['token'], collectionItems: [child] });
    assert.ok(!logs(result).join('\n').includes('sk-very-secret'), logs(result).join('\n'));
  });
});

test('clearing a scope forgets what the script wrote into a secret name', async () => {
  await withServer(async (base) => {
    const result = await executeRequest(item(base, [script('test', ['apx.environment.set("token", "mine"); apx.environment.clear(); console.log(String(apx.environment.get("token")), String(apx.variables.get("token")));'])]), { environment, secretKeys: ['token'] });
    assert.ok(logs(result).includes('undefined undefined'), logs(result).join('\n'));
  });
});
