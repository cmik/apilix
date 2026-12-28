'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { executeRequest } = require('../src/request-engine');
const { isSameSite, dropCredentials, restoreCredentials, urlCredentials } = require('../src/redirect-credentials');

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
  const headers = { AUTHORIZATION: 'x', cookie: 'a=b', 'X-Acme': 'v1', 'X-Tenant': 'id-s3cret', Accept: 's3cret', Host: 'a.test' };
  const dropped = dropCredentials(headers, { names: ['x-acme'], secretValues: ['s3cret'] });
  assert.deepStrictEqual(headers, { Accept: 's3cret' });
  assert.deepStrictEqual(dropped, ['AUTHORIZATION', 'cookie', 'X-Acme', 'X-Tenant']);
});

test('restoreCredentials puts back only Authorization and Cookie, and never replaces one', () => {
  const options = { headers: { accept: 'a', cookie: 'new=1' }, auth: undefined };
  restoreCredentials(options, { Authorization: 'Bearer t', Cookie: 'old=1', 'X-Api-Key': 'k' });
  assert.deepStrictEqual(options, { headers: { accept: 'a', cookie: 'new=1', Authorization: 'Bearer t' }, auth: undefined });
  restoreCredentials(options, {}, urlCredentials('http://us%40er:p%3Aw@a.test/'));
  assert.strictEqual(options.auth, 'us@er:p:w');
  assert.strictEqual(urlCredentials('http://a.test/'), undefined);
  assert.strictEqual(urlCredentials('http://us%40er:100%@a.test/'), 'us@er:100%');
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
  const headers = { 'Idempotency-Key': 'a', IdempotencyKey: 'a', 'X-Country-Code': 'FR', 'X-Acme-Key': 'k', host: 'b.test', 'Proxy-Authorization': 'p' };
  assert.deepStrictEqual(dropCredentials(headers, { keep: ['host', 'proxy-authorization'] }), ['X-Acme-Key']);
  assert.deepStrictEqual(Object.keys(headers), ['Idempotency-Key', 'IdempotencyKey', 'X-Country-Code', 'host', 'Proxy-Authorization']);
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

test('the jar: after a redirect, Secure cookies need https, except on this computer', async () => {
  const seen = [];
  const proxy = http.createServer((req, res) => { // answers for every host
    seen.push([req.url, req.headers.cookie]);
    if (req.url === 'http://a.test/') res.writeHead(302, { Location: 'http://b.test/' });
    res.end('{}');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const cookies = { 'b.test': [{ name: 's', value: '1', secure: true }, { name: 'ok', value: '1' }] };
    await executeRequest(item('http://a.test/'), { cookies, requestSettings: { proxyEnabled: true, httpProxy: `http://127.0.0.1:${proxy.address().port}` } });
    assert.deepStrictEqual(seen, [['http://a.test/', undefined], ['http://b.test/', 'ok=1']]);
  } finally { proxy.close(); }
});

test('the jar: path and expiry after a redirect', async () => {
  await withServer(async ({ to, a, b, hits }) => {
    const cookies = { localhost: [{ name: 'deep', value: '1', path: '/admin' }, { name: 's', value: '1', secure: true }, { name: 'old', value: '1', expires: 'Thu, 01 Jan 2015 00:00:00 GMT' }, { name: 'ok', value: '1', expires: null }] };
    await executeRequest(item(to(a, `${b}/end`)), { cookies });
    assert.strictEqual(hits[1].headers.cookie, 's=1; ok=1');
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
    const cookies = { localhost: [{ name: 'sid', value: '1' }, { name: 'own', value: '1', hostOnly: true }, { name: 'all', value: '1', hostOnly: false }], '.localhost': [{ name: 'dot', value: '1' }] };
    const result = await executeRequest(item(`http://localhost:${server.address().port}/a`), { cookies });
    if (/ENOTFOUND/.test(result.error || '')) return; // this system does not resolve *.localhost
    assert.deepStrictEqual(seen, ['sid=1; own=1; all=1; dot=1', 'all=1; dot=1']);
    assert.deepStrictEqual(result.updatedCookies['sub.localhost'].map((c) => [c.name, c.hostOnly]), [['x', true], ['y', false]]);
    assert.ok(!result.updatedCookies['other.test'], 'a site cannot set cookies for another');
  } finally { server.close(); }
});

/** `routes`: path -> [status, headers]; anything else answers 200 with the Set-Cookie of `last`. */
async function withRoutes(routes, fn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push([req.headers.host.split(':')[0] + req.url, req.headers.cookie]);
    const [status, headers] = routes(server.address().port)[req.url] || [200, {}];
    res.writeHead(status, headers); res.end('{}');
  });
  await new Promise((r) => server.listen(0, r));
  try { await fn(`http://127.0.0.1:${server.address().port}`, seen); } finally { server.close(); }
}

test('a cookie set by the redirect itself is sent to the next address and kept', async () => {
  await withRoutes(() => ({ '/login': [302, { Location: '/home', 'Set-Cookie': ['sid=new', 'old=; Max-Age=0', 'adm=1; Path=/admin'] }] }), async (base, seen) => {
    const cookies = { '127.0.0.1': [{ name: 'sid', value: 'before' }, { name: 'old', value: '1' }, { name: 'lang', value: 'fr' }] };
    const { updatedCookies } = await executeRequest({ id: 'i', name: 'i', request: { method: 'POST', url: { raw: `${base}/login` } } }, { cookies });
    assert.deepStrictEqual(seen, [['127.0.0.1/login', 'sid=before; old=1; lang=fr'], ['127.0.0.1/home', 'lang=fr; sid=new']]);
    assert.strictEqual(updatedCookies['127.0.0.1'].find((c) => c.name === 'sid').value, 'new');
    assert.ok(Date.parse(updatedCookies['127.0.0.1'].find((c) => c.name === 'old').expires) < Date.now());
    await executeRequest(item(`${base}/later`), { cookies: updatedCookies });
    assert.strictEqual(seen[2][1], 'sid=new; lang=fr; adm=1');
    assert.strictEqual(cookies['127.0.0.1'][0].value, 'before', 'the jar given is not changed');
  });
});

test('deleting the cookie of another path leaves the live one', async () => {
  await withRoutes(() => ({ '/login': [302, { Location: '/home', 'Set-Cookie': ['sid=new; Path=/', 'sid=; Path=/old; Max-Age=0'] }] }), async (base, seen) => {
    const { updatedCookies } = await executeRequest(item(`${base}/login`), {});
    assert.strictEqual(seen[1][1], 'sid=new');
    assert.deepStrictEqual(updatedCookies['127.0.0.1'].map((c) => c.value), ['new']);
  });
});

test('deleting a cookie: with or without a path; of a name set and deleted in one response, the last one for the same path counts', async () => {
  await withRoutes(() => ({ '/app/logout': [200, { 'Set-Cookie': 'sid=; Max-Age=0' }], '/bye': [200, { 'Set-Cookie': ['sid=; Max-Age=0; Path=/app', 'never=; Max-Age=0'] }], '/rolled': [200, { 'Set-Cookie': ['sid=rolled; Path=/', 'sid=; Path=/; Max-Age=0'] }], '/zero': [200, { 'Set-Cookie': 'sid=z; Expires=0' }], '/login': [302, { Location: '/app/home', 'Set-Cookie': ['sid=new; Path=/app', 'sid=; Path=/; Max-Age=0'] }] }), async (base, seen) => {
    const out = await executeRequest(item(`${base}/app/logout`), { cookies: { '127.0.0.1': [{ name: 'sid', value: 'live', path: '/app' }] } });
    assert.strictEqual(out.updatedCookies['127.0.0.1'][0].value, '');
    await executeRequest(item(`${base}/login`, { header: [{ key: 'cookie', value: 'a=1' }] }), { cookies: { '127.0.0.1': [{ name: 'sid', value: 'old' }] } });
    assert.strictEqual(seen[2][1], 'sid=new');
    const bye = await executeRequest(item(`${base}/bye`), { cookies: { '127.0.0.1': [{ name: 'sid', value: 'live', path: '/' }] } });
    assert.deepStrictEqual(bye.updatedCookies['127.0.0.1'].map((c) => [c.name, c.value]), [['sid', '']], 'and nothing added for a cookie that was not there');
    const rolled = await executeRequest(item(`${base}/rolled`), {});
    assert.deepStrictEqual(rolled.updatedCookies['127.0.0.1'].filter((c) => !c.expires), []);
    const zero = await executeRequest(item(`${base}/zero`), {});
    await executeRequest(item(`${base}/app/home`), { cookies: zero.updatedCookies });
    assert.strictEqual(seen[seen.length - 1][1], 'sid=z', 'Expires=0 is not a date');
  });
});

test('https to http on the same host: the cookies follow as in a browser, the credentials do not', async () => {
  const https = require('node:https');
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'apilix-tls-'));
  const seen = []; let plain; let secure;
  try {
    try { execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' }); } catch (_) { return; } // no openssl here
    plain = http.createServer((req, res) => {
      seen.push([req.url, req.headers.cookie]);
      if (req.url === '/login') res.writeHead(302, { Location: '/home', 'Set-Cookie': 'sid=1' });
      res.end('{}');
    });
    await new Promise((r) => plain.listen(0, r));
    secure = https.createServer({ key: fs.readFileSync(path.join(dir, 'k')), cert: fs.readFileSync(path.join(dir, 'c')) }, (req, res) => { seen.push([req.url, req.headers.cookie]); res.writeHead(302, { Location: `http://localhost:${plain.address().port}/login`, 'Set-Cookie': 'fresh=1' }); res.end(); });
    await new Promise((r) => secure.listen(0, r));
    const result = await executeRequest(item(`https://localhost:${secure.address().port}/s`, { requestSettings: { sslVerification: false }, header: [{ key: 'Authorization', value: 't' }] }), { cookies: { localhost: [{ name: 'private', value: '1' }] } });
    assert.deepStrictEqual(seen, [['/s', 'private=1'], ['/login', 'private=1; fresh=1'], ['/home', 'private=1; fresh=1; sid=1']]);
    assert.ok(result.redirectChain[0].droppedHeaders.includes('Authorization'));
  } finally { plain?.close(); secure?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('back on the first site, its cookies are sent as in the first request; a failure keeps what was set', async () => {
  await withRoutes((port) => ({ '/a': [302, { Location: `http://localhost:${port}/b` }], '/b': [302, { Location: `http://127.0.0.1:${port}/c` }], '/bad': [302, { Location: 'http://127.0.0.1:1/', 'Set-Cookie': 'sid=1' }] }), async (base, seen) => {
    await executeRequest(item(`${base}/a`), { cookies: { '127.0.0.1': [{ name: 'sid', value: '1', path: '/x' }] } });
    assert.deepStrictEqual(seen.map((s) => s[1]), ['sid=1', undefined, 'sid=1']);
    const failed = await executeRequest(item(`${base}/bad`), {});
    assert.ok(failed.error);
    assert.strictEqual(failed.redirectChain.length, 1);
    assert.strictEqual(failed.resolvedUrl, 'http://127.0.0.1:1/');
    assert.strictEqual(failed.updatedCookies['127.0.0.1'][0].value, '1');
  });
});

test('on the other site the cookies are chosen again for each address', async () => {
  await withRoutes((port) => ({ '/a': [302, { Location: `http://localhost:${port}/b` }], '/b': [302, { Location: '/app/x', 'Set-Cookie': 'fresh=1' }] }), async (base, seen) => {
    const cookies = { localhost: [{ name: 'app', value: '1', path: '/app' }, { name: 'onlyb', value: '1', path: '/b' }] };
    await executeRequest(item(`${base}/a`), { cookies });
    assert.deepStrictEqual(seen, [['127.0.0.1/a', undefined], ['localhost/b', 'onlyb=1'], ['localhost/app/x', 'app=1; fresh=1']]);
  });
});

test('a redirect that is not followed: no warning, and its cookies belong to the site that answered', async () => {
  await withRoutes((port) => ({ '/a': [302, { Location: `http://localhost:${port}/b`, 'Set-Cookie': 'sid=A' }] }), async (base, seen) => {
    const result = await executeRequest(item(`${base}/a`, { header: [{ key: 'Authorization', value: 't' }] }), { requestSettings: { followRedirects: false } });
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(result.status, 302);
    assert.deepStrictEqual(result.warnings, []);
    assert.strictEqual(result.redirectChain[0].droppedHeaders, undefined);
    assert.deepStrictEqual(Object.keys(result.updatedCookies), ['127.0.0.1']);
  });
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
    const { scriptLogs } = await executeRequest(send(to(a, `${b}/end`)), {});
    assert.match(JSON.stringify(scriptLogs), /redirected to another site: X-Api-Key, Authorization not sent/);
    const end = hits.find((h) => h.path === '/end');
    assert.strictEqual(end.headers['x-api-key'], undefined);
    assert.strictEqual(end.headers.authorization, undefined);
    assert.strictEqual(end.headers['x-trace'], 'abc');
    hits.length = 0;
    await executeRequest(send(to(a, '/end')), {});
    assert.strictEqual(hits.find((h) => h.path === '/end').headers['x-api-key'], 'k');
  });
});

test('apx.sendRequest: the credentials of the address win over the header, on each hop of the same site', async () => {
  const { runScript } = require('../src/script-runtime');
  await withServer(async ({ to, a, hits }) => {
    const url = to(a, `${a}/end`).replace('http://', 'http://user:pass@');
    await runScript(`apx.sendRequest({ url: ${JSON.stringify(url)}, method: 'GET', header: [{ key: 'Authorization', value: 'Bearer t' }] }, () => {});`, null, {}, {});
    const basic = `Basic ${Buffer.from('user:pass').toString('base64')}`;
    assert.deepStrictEqual(hits.map((h) => h.headers.authorization), [basic, basic]);
  });
});
