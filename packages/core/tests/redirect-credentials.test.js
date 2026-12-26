'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { isSameSite, dropCredentials } = require('../src/redirect-credentials');

/** One server reached as 127.0.0.1 and as localhost: two hosts for the client. The routes set in `routes` redirect. */
async function withServer(fn) {
  const hits = [];
  const routes = new Map();
  const server = http.createServer((req, res) => {
    hits.push({ host: req.headers.host, path: req.url, headers: req.headers });
    if (routes.has(req.url)) { res.writeHead(302, { Location: routes.get(req.url) }); return res.end(); }
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  /** The address on `from` that redirects to `target`. */
  const to = (from, target) => { const path = `/to${routes.size}`; routes.set(path, target); return from + path; };
  try { await fn({ to, a: `http://127.0.0.1:${port}`, b: `http://localhost:${port}`, hits }); } finally { server.close(); }
}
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
  await withServer(async ({ to, a, b, hits }) => {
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
    assert.deepStrictEqual([...result.redirectChain[0].droppedHeaders].sort(), ['Authorization', 'Cookie (replaced by the cookies of that site)', 'X-Acme', 'X-Tenant']);
    assert.match(result.warnings.join('\n'), /Redirected to another site \(http:\/\/localhost:\d+\)/);
    assert.ok(!result.warnings.join('\n').includes('secretvalue'));
  });
});

test('names that only look like a credential, and headers to keep, stay', () => {
  const headers = { 'Idempotency-Key': 'a', 'X-Country-Code': 'FR', 'X-Acme-Key': 'k', host: 'b.test', 'Proxy-Authorization': 'p' };
  assert.deepStrictEqual(dropCredentials(headers, { keep: ['host', 'proxy-authorization'] }), ['X-Acme-Key']);
  assert.deepStrictEqual(Object.keys(headers), ['Idempotency-Key', 'X-Country-Code', 'host', 'Proxy-Authorization']);
});

test('the jar: a cookie is kept for the site that set it, and comes back on the next run', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push([req.url, req.headers.cookie]);
    if (req.url === '/a') { res.writeHead(302, { Location: `http://localhost:${server.address().port}/b` }); return res.end(); }
    res.writeHead(200, { 'Set-Cookie': 'sid=1' }); res.end('{}');
  });
  await new Promise((r) => server.listen(0, r));
  try {
    const run = (cookies) => executeRequest(item(`http://127.0.0.1:${server.address().port}/a`), { cookies });
    const { updatedCookies } = await run({});
    assert.deepStrictEqual(Object.keys(updatedCookies), ['localhost']);
    await run(updatedCookies);
    assert.deepStrictEqual(seen.slice(2), [['/a', undefined], ['/b', 'sid=1']]);
  } finally { server.close(); }
});

test('the jar: no Secure cookie over http and no expired one after a redirect', async () => {
  await withServer(async ({ to, a, b, hits }) => {
    const cookies = { localhost: [{ name: 'deep', value: '1', path: '/admin' }, { name: 's', value: '1', secure: true }, { name: 'old', value: '1', expires: 'Thu, 01 Jan 2015 00:00:00 GMT' }, { name: 'ok', value: '1', expires: null }] };
    await executeRequest(item(to(a, `${b}/end`)), { cookies });
    assert.strictEqual(hits[1].headers.cookie, 'ok=1');
  });
});

test('the jar: after a redirect a subdomain gets only what was set for the whole domain', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.cookie);
    if (req.url === '/a') { res.writeHead(302, { Location: `http://sub.localhost:${server.address().port}/b` }); return res.end(); }
    res.writeHead(200, { 'Set-Cookie': ['x=1; Domain=other.test', 'y=1; Domain=sub.localhost'] }); res.end('{}');
  });
  await new Promise((r) => server.listen(0, r));
  try {
    const cookies = { localhost: [{ name: 'sid', value: '1' }, { name: 'own', value: '1', hostOnly: true }, { name: 'all', value: '1', hostOnly: false }] };
    const result = await executeRequest(item(`http://localhost:${server.address().port}/a`), { cookies });
    if (/ENOTFOUND/.test(result.error || '')) return; // this system does not resolve *.localhost
    assert.deepStrictEqual(seen, ['sid=1; own=1; all=1', 'all=1']);
    assert.deepStrictEqual(result.updatedCookies['sub.localhost'].map((c) => [c.name, c.hostOnly]), [['x', true], ['y', false]]);
    assert.ok(!result.updatedCookies['other.test'], 'a site cannot set cookies for another');
  } finally { server.close(); }
});

test('OAuth: the token request does not follow a redirect to another site', async () => {
  const { refreshOAuth2Token, exchangeAuthorizationCodeForToken } = require('../src/oauth');
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/away') { res.writeHead(307, { Location: `http://localhost:${server.address().port}/token` }); return res.end(); }
    if (req.url === '/same') { res.writeHead(307, { Location: '/token' }); return res.end(); }
    res.setHeader('content-type', 'application/json'); res.end('{"access_token":"tok"}');
  });
  await new Promise((r) => server.listen(0, r));
  try {
    const config = (path) => ({ grantType: 'client_credentials', clientId: 'c', clientSecret: 's', tokenUrl: `http://127.0.0.1:${server.address().port}${path}` });
    await assert.rejects(refreshOAuth2Token(config('/away')), /redirects to another site/);
    await assert.rejects(exchangeAuthorizationCodeForToken(config('/away'), 'code'), /redirects to another site/);
    assert.deepStrictEqual(hits, ['/away', '/away']);
    assert.strictEqual((await refreshOAuth2Token(config('/same'))).accessToken, 'tok');
  } finally { server.close(); }
});

test('they do not come back when the other host redirects again, and a redirect on the same host keeps them', async () => {
  await withServer(async ({ to, a, b, hits }) => {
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
  await withServer(async ({ to, a, b, hits }) => {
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
