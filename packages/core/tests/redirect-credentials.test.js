'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { isSameSite, dropCredentials } = require('../src/redirect-credentials');

/** One server reached as 127.0.0.1 and as localhost: two hosts for the client. `/to?u=` redirects. */
async function withServer(fn) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push({ host: req.headers.host, path: u.pathname, headers: req.headers });
    if (u.pathname === '/to') { res.writeHead(302, { Location: u.searchParams.get('u') }); return res.end(); }
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  try { await fn({ a: `http://127.0.0.1:${port}`, b: `http://localhost:${port}`, hits }); } finally { server.close(); }
}
const to = (from, target) => `${from}/to?u=${encodeURIComponent(target)}`;
const item = (url, extra = {}, event = []) => ({ id: 'i', name: 'i', request: { method: 'GET', url: { raw: url }, ...extra }, event });

test('same site: origin, https upgrade of the same host, nothing else', () => {
  assert.ok(isSameSite('https://a.test/x', 'https://a.test/y'));
  assert.ok(isSameSite('http://a.test/x', 'https://a.test/x'));
  for (const [from, to_] of [
    ['https://a.test', 'http://a.test'], ['https://a.test', 'https://b.test'], ['https://a.test', 'https://sub.a.test'],
    ['http://a.test:3000', 'http://a.test:4000'], ['http://a.test:3000', 'https://a.test'], ['http://a.test', 'https://a.test:8443'],
    ['https://a.test', 'https://a.test@b.test'], ['https://a.test', 'not a url'],
  ]) assert.ok(!isSameSite(from, to_), `${from} -> ${to_}`);
});

test('dropCredentials: by name, by known name, by value; other headers stay', () => {
  const headers = { AUTHORIZATION: 'x', cookie: 'a=b', 'X-Acme': 'v1', 'X-Tenant': 'id-s3cret', Accept: '*/*', Host: 'a.test' };
  const dropped = dropCredentials(headers, { names: ['x-acme'], secretValues: ['s3cret'] });
  assert.deepStrictEqual(headers, { Accept: '*/*' });
  assert.deepStrictEqual(dropped, ['AUTHORIZATION', 'cookie', 'X-Acme', 'X-Tenant']);
});

test('a redirect to another host does not carry the credentials', async () => {
  await withServer(async ({ a, b, hits }) => {
    const request = {
      auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-Acme' }, { key: 'value', value: 'k1' }] },
      header: [{ key: 'Authorization', value: 'Bearer t' }, { key: 'X-Tenant', value: '{{mine}}' }, { key: 'X-Trace', value: 'abc' }],
    };
    const cookies = { '127.0.0.1': [{ name: 'sid', value: 'one' }], localhost: [{ name: 'other', value: 'two' }] };
    const result = await executeRequest(item(to(a, `${b}/end`), request), { environment: { mine: 'secretvalue' }, secretKeys: ['mine'], cookies });
    const [first, last] = hits;
    assert.strictEqual(first.headers['x-acme'], 'k1');
    assert.strictEqual(first.headers.cookie, 'sid=one');
    assert.strictEqual(last.path, '/end');
    for (const name of ['authorization', 'x-acme', 'x-tenant']) assert.strictEqual(last.headers[name], undefined, name);
    assert.strictEqual(last.headers.cookie, 'other=two');
    assert.strictEqual(last.headers['x-trace'], 'abc');
    assert.deepStrictEqual([...result.redirectChain[0].droppedHeaders].sort(), ['Authorization', 'Cookie', 'X-Acme', 'X-Tenant']);
    assert.match(result.warnings.join('\n'), /Redirected to another site \(http:\/\/localhost:\d+\)/);
    assert.ok(!result.warnings.join('\n').includes('secretvalue'));
  });
});

test('they do not come back when the other host redirects again, and a redirect on the same host keeps them', async () => {
  await withServer(async ({ a, b, hits }) => {
    const request = { header: [{ key: 'Authorization', value: 'Bearer t' }] };
    await executeRequest(item(to(a, to(b, `${b}/end`)), request), {});
    assert.deepStrictEqual(hits.map((h) => h.headers.authorization), ['Bearer t', undefined, undefined]);
    hits.length = 0;
    const same = await executeRequest(item(to(a, '/end'), request), {});
    assert.deepStrictEqual(hits.map((h) => h.headers.authorization), ['Bearer t', 'Bearer t']);
    assert.deepStrictEqual(same.warnings, []);
  });
});

test('apx.sendRequest: the same for the headers named like a credential', async () => {
  await withServer(async ({ a, b, hits }) => {
    const send = (url) => item(`${a}/main`, {}, [{ listen: 'prerequest', script: { exec: [
      `apx.sendRequest({ url: ${JSON.stringify(url)}, method: 'GET', header: [{ key: 'X-Api-Key', value: 'k' }, { key: 'Authorization', value: 't' }, { key: 'X-Trace', value: 'abc' }] }, () => {});`,
    ] } }]);
    await executeRequest(send(to(a, `${b}/end`)), {});
    const end = hits.find((h) => h.path === '/end');
    assert.strictEqual(end.headers['x-api-key'], undefined);
    assert.strictEqual(end.headers.authorization, undefined);
    assert.strictEqual(end.headers['x-trace'], 'abc');
    hits.length = 0;
    await executeRequest(send(to(a, '/end')), {});
    assert.strictEqual(hits.find((h) => h.path === '/end').headers['x-api-key'], 'k');
  });
});
