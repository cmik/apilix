'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { executeRequest, setExecutorConfig } = require('../src/request-engine');
const { exchangeAuthorizationCodeForToken } = require('../src/oauth');
const { checksCertificate, certificateError } = require('../src/tls-trust');
const { envProxyFor } = require('../src/connections');
const { KEY, CERT } = require('../../mcp/tests/tls-fixture'); // self-signed, for localhost and 127.0.0.1

const BASE = { sslVerification: true, tlsExceptions: [], customCAs: '', clientCertificates: [], proxyEnabled: false, httpProxy: '', httpsProxy: '', followRedirects: true, requestTimeout: 5000 };

/** A self-signed https server; `answer(req, res)` or 200 {}. */
async function secureServer(answer = (_req, res) => res.end('{}')) {
  const seen = [];
  const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => { seen.push(req.url); answer(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${server.address().port}`;
  return { host, url: `https://${host}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

async function withServers(answers, config, fn) {
  const servers = [];
  try {
    for (const a of answers) servers.push(await secureServer(a));
    setExecutorConfig({ ...BASE, ...(typeof config === 'function' ? config(...servers) : config) });
    await fn(...servers);
  } finally {
    setExecutorConfig(BASE);
    for (const s of servers) s.close();
  }
}

const item = (url, extra = {}, event) => ({ id: 'r', name: 'R', request: { method: 'GET', url, ...extra }, ...(event ? { event } : {}) });
const preScript = (code) => [{ listen: 'prerequest', script: { exec: code } }];

test('checksCertificate: on unless turned off, or a trusted server (exact port, every port, subdomains)', () => {
  assert.equal(checksCertificate('https://a.test/'), true);
  assert.equal(checksCertificate('https://a.test/', { sslVerification: false }), false);
  const cfg = { sslVerification: true, tlsExceptions: ['a.test:443', 'b.test', '*.c.test'] };
  assert.equal(checksCertificate('https://a.test/x', cfg), false);
  assert.equal(checksCertificate('https://a.test:8443/x', cfg), true);
  assert.equal(checksCertificate('https://b.test:8443/x', cfg), false);
  assert.equal(checksCertificate('https://x.c.test/', cfg), false);
  assert.equal(checksCertificate('https://a.test.evil.test/', cfg), true);
});

test('certificateError leaves the other errors as they are', () => {
  const err = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  const sink = new Map();
  assert.equal(certificateError(err, 'https://a.test/', sink), err);
  assert.equal(sink.size, 0);
});

test('a self-signed certificate is refused by default, before anything is sent, and the server is named', async () => {
  await withServers([undefined], {}, async (s) => {
    const r = await executeRequest(item(`${s.url}/x`), {});
    assert.match(r.error, new RegExp(`certificate of ${s.host} is not trusted: self.signed certificate$`));
    assert.deepEqual(r.untrustedHosts.map((h) => h.host), [s.host]);
    assert.deepEqual(s.seen, []);
  });
});

test('a trusted server is reached, also when the request asks for the check; another one is still checked', async () => {
  await withServers([undefined, undefined], (a) => ({ tlsExceptions: [a.host] }), async (a, b) => {
    assert.equal((await executeRequest(item(a.url), {})).status, 200);
    assert.equal((await executeRequest(item(a.url, { requestSettings: { sslVerification: true } }), {})).status, 200);
    assert.ok((await executeRequest(item(b.url), {})).untrustedHosts);
    assert.equal((await executeRequest(item(b.url, { requestSettings: { sslVerification: false } }), {})).status, 200);
  });
});

test('a custom authority makes the certificate valid, for requests and for scripts', async () => {
  await withServers([undefined], { customCAs: CERT }, async (s) => {
    const r = await executeRequest(item(s.url, {}, preScript(`await apx.sendRequest('${s.url}/script')`)), {});
    assert.equal(r.status, 200, r.error);
    assert.equal(r.untrustedHosts, undefined);
    assert.deepEqual(s.seen, ['/script', '/']);
  });
});

test('a redirect of a trusted server does not open another one: request, script and token call', async () => {
  let next;
  const redirect = (_req, res) => { res.writeHead(307, { Location: `${next}/away` }); res.end(); };
  await withServers([redirect, undefined], (a) => ({ tlsExceptions: [a.host] }), async (a, b) => {
    next = b.url;
    const direct = await executeRequest(item(a.url), {});
    assert.deepEqual(direct.untrustedHosts.map((h) => h.host), [b.host]);
    const script = await executeRequest(item(a.url, { requestSettings: { followRedirects: false } }, preScript(`await apx.sendRequest('${a.url}')`)), {});
    assert.deepEqual(script.untrustedHosts.map((h) => h.host), [b.host]);
    await assert.rejects(exchangeAuthorizationCodeForToken({ clientId: 'c', tokenUrl: a.url }, 'code', '', {}, { tls: { tlsExceptions: [a.host] } }), /redirects to another site/);
    assert.deepEqual(b.seen, []);
  });
});

test('and the other way: from a checked server to a trusted one', async () => {
  let next;
  await withServers([(_req, res) => { res.writeHead(302, { Location: `${next}/ok` }); res.end(); }, undefined], (_a, b) => ({ customCAs: '', tlsExceptions: [b.host] }), async (a, b) => {
    next = b.url;
    setExecutorConfig({ customCAs: CERT });
    const r = await executeRequest(item(a.url, { requestSettings: { followRedirects: false } }, preScript(`await apx.sendRequest('${a.url}')`)), {});
    assert.equal(r.untrustedHosts, undefined);
    assert.deepEqual(b.seen, ['/ok']);
  });
});

test('a script: the call is refused with the reason, and the request reports the server', async () => {
  await withServers([undefined], {}, async (s) => {
    const http1 = http.createServer((_req, res) => res.end('{}'));
    await new Promise((r) => http1.listen(0, '127.0.0.1', r));
    try {
      const r = await executeRequest(item(`http://127.0.0.1:${http1.address().port}`, {}, preScript(`apx.sendRequest('${s.url}', (e) => console.log(e && e.message))`)), {});
      assert.match(JSON.stringify(r.scriptLogs), /is not trusted/);
      assert.deepEqual(r.untrustedHosts.map((h) => h.host), [s.host]);
      assert.deepEqual(s.seen, []);
    } finally { http1.closeAllConnections(); http1.close(); }
  });
});

test('a request launched by a script passes on the server it could not trust', async () => {
  await withServers([undefined], {}, async (s) => {
    const child = { id: 'c', name: 'Child', request: { method: 'GET', url: s.url } };
    const r = await executeRequest(item('http://127.0.0.1:9', {}, preScript("await apx.executeRequest('Child')")), { collectionItems: [child] });
    assert.deepEqual(r.untrustedHosts.map((h) => h.host), [s.host]);
  });
});

test('the token call: refused without losing the result, accepted by its own setting or for a trusted server', async () => {
  const token = (_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"access_token":"t"}'); };
  await withServers([token, undefined], (_a, b) => ({ tlsExceptions: [b.host] }), async (a, b) => {
    const auth = (more = {}) => ({ auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials', clientId: 'c', clientSecret: 's', tokenUrl: a.url, ...more } } });
    const refused = await executeRequest(item(b.url, auth()), {});
    assert.match(refused.error, /is not trusted/);
    assert.deepEqual(refused.untrustedHosts.map((h) => h.host), [a.host]);
    assert.deepEqual([a.seen, b.seen], [[], []]);
    assert.equal((await executeRequest(item(b.url, auth({ sslVerification: false })), {})).requestHeaders.Authorization, 'Bearer t');
    setExecutorConfig({ tlsExceptions: [a.host, b.host] });
    assert.equal((await executeRequest(item(b.url, auth({ sslVerification: true })), {})).status, 200);
  });
});

test('through a proxy the certificate of the server is checked too', async () => {
  const proxy = http.createServer();
  proxy.on('connect', (req, client) => {
    const [host, port] = req.url.split(':');
    const up = net.connect(Number(port), host, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(client); client.pipe(up); });
    up.on('error', () => client.destroy()); client.on('error', () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const via = { proxyEnabled: true, httpProxy: `http://127.0.0.1:${proxy.address().port}` };
    await withServers([undefined], via, async (s) => {
      assert.deepEqual((await executeRequest(item(s.url), {})).untrustedHosts.map((h) => h.host), [s.host]);
      setExecutorConfig({ tlsExceptions: [s.host] });
      assert.equal((await executeRequest(item(s.url), {})).status, 200);
      setExecutorConfig({ tlsExceptions: [], customCAs: CERT });
      assert.equal((await executeRequest(item(s.url), {})).status, 200);
    });
  } finally { proxy.closeAllConnections(); proxy.close(); }
});

/** An https proxy (self-signed): tunnels CONNECT, answers plain http requests itself. */
async function secureProxy() {
  const seen = [];
  const names = [];
  const proxy = https.createServer({ key: KEY, cert: CERT, SNICallback: (name, cb) => { names.push(name); cb(null); } }, (req, res) => { seen.push(req.url); res.end('{"via":"proxy"}'); });
  proxy.on('connect', (req, client) => {
    seen.push(`CONNECT ${req.url}`);
    const [host, port] = req.url.split(':');
    const up = net.connect(Number(port), host, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(client); client.pipe(up); });
    up.on('error', () => client.destroy()); client.on('error', () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, 'localhost', r));
  const host = `localhost:${proxy.address().port}`;
  return { host, url: `https://${host}`, seen, names, close: () => { proxy.closeAllConnections(); proxy.close(); } };
}

test('an https proxy is checked under its own name: trusting it or the server says nothing about the other', async () => {
  const proxy = await secureProxy();
  try {
    await withServers([undefined], { proxyEnabled: true, httpProxy: proxy.url }, async (s) => {
      const send = async (url, tlsExceptions, more = {}) => { setExecutorConfig({ customCAs: '', sslVerification: true, tlsExceptions, ...more }); return executeRequest(item(url), {}); };
      const refused = (r) => (r.untrustedHosts || []).map((h) => h.host);
      for (const url of [s.url, 'http://plain.test/']) {
        assert.deepEqual(refused(await send(url, [])), [proxy.host], url);
        assert.deepEqual(refused(await send(url, [s.host, 'plain.test'])), [proxy.host], `${url}, the server is trusted`);
      }
      assert.deepEqual(proxy.seen, [], 'nothing was sent to a proxy that is not trusted');
      assert.ok(proxy.names.length === 4 && proxy.names.every((n) => n === 'localhost'), 'the proxy is asked by its name');
      assert.deepEqual(refused(await send(s.url, [proxy.host])), [s.host]);
      for (const [list, more] of [[[proxy.host, s.host]], [[], { customCAs: CERT }], [[], { sslVerification: false }]]) {
        { const r = await send(s.url, list, more); assert.equal(r.status, 200, 'tls ' + JSON.stringify([list, Object.keys(more || {}), r.error])); }
        { const r = await send('http://plain.test/x', list, more); assert.equal(r.status, 200, 'plain ' + JSON.stringify([list, Object.keys(more || {}), r.error])); }
      }
    });
  } finally { proxy.close(); }
});

const PROXY_VARS = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap((n) => [n, n.toUpperCase()]);
/** Runs `fn` with only these proxy variables in the environment. */
async function withEnv(vars, fn) {
  const before = Object.fromEntries(PROXY_VARS.map((n) => [n, process.env[n]]));
  for (const n of PROXY_VARS) delete process.env[n];
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const n of PROXY_VARS) { if (before[n] === undefined) delete process.env[n]; else process.env[n] = before[n]; }
  }
}
/** What a script gets when it calls `url`: { said: message or status, refused: [hosts] }. */
async function fromScript(url, config) {
  setExecutorConfig({ ...BASE, ...config });
  const r = await executeRequest(item('http://127.0.0.1:9', {}, preScript(`apx.sendRequest('${url}', (e, r) => console.log(e ? e.message : r.code + ' ' + r.text()))`)), {});
  return { said: JSON.stringify(r.scriptLogs), refused: (r.untrustedHosts || []).map((h) => h.host) };
}

test('a script behind an https proxy of the environment: each of the two certificates has its own decision', async () => {
  const proxy = await secureProxy();
  try {
    await withServers([undefined], {}, (s) => withEnv({ https_proxy: proxy.url, http_proxy: proxy.url }, async () => {
      for (const url of [s.url, 'http://plain.test/']) {
        assert.deepEqual((await fromScript(url)).refused, [proxy.host], url);
        assert.deepEqual((await fromScript(url, { tlsExceptions: [s.host, 'plain.test'] })).refused, [proxy.host], `${url}, trusted`);
      }
      assert.deepEqual(proxy.seen, []);
      assert.deepEqual((await fromScript(s.url, { tlsExceptions: [proxy.host] })).refused, [s.host]);
      assert.match((await fromScript(s.url, { customCAs: CERT })).said, /200/);
      proxy.seen.length = 0;
      assert.match((await fromScript('http://plain.test:8080/a?b=1', { customCAs: CERT })).said, /via.*proxy/);
      assert.match((await fromScript('http://plain.test/a', { customCAs: CERT })).said, /via.*proxy/);
      assert.deepEqual(proxy.seen, ['http://plain.test:8080/a?b=1', 'http://plain.test/a']);
      process.env.no_proxy = 'other.test, 127.0.0.1';
      assert.deepEqual((await fromScript(s.url)).refused, [s.host], 'not through the proxy: the server is the one offered');
    }));
  } finally { proxy.close(); }
});

test('through a proxy of the environment, redirects get their own decision, and the password stays with the proxy', async () => {
  const seen = []; const auth = [];
  const proxy = http.createServer((req, res) => { seen.push(req.url); auth.push(req.headers['proxy-authorization']); res.writeHead(302, { Location: next }); res.end(); });
  let next;
  proxy.on('connect', (req, client) => {
    seen.push(`CONNECT ${req.url}`); auth.push(req.headers['proxy-authorization']);
    const [host, port] = req.url.split(':');
    const up = net.connect(Number(port), host, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(client); client.pipe(up); });
    up.on('error', () => client.destroy()); client.on('error', () => up.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const got = [];
  try {
    await withServers([(_req, res) => { res.writeHead(302, { Location: got.next }); res.end(); }, (req, res) => { got.push(req.headers['proxy-authorization']); res.end('{}'); }], {}, (a, b) => {
      const url = `http://u:p%40ss@127.0.0.1:${proxy.address().port}`;
      return withEnv({ HTTP_PROXY: url, HTTPS_PROXY: url }, async () => {
        next = a.url; got.next = `${b.url}/ok`; // http (proxy) -> a -> b
        assert.deepEqual((await fromScript('http://plain.test/', { tlsExceptions: [a.host] })).refused, [b.host]);
        assert.deepEqual(b.seen, []);
        assert.match((await fromScript('http://plain.test/', { tlsExceptions: [a.host, b.host] })).said, /200/);
        assert.deepEqual(seen.slice(-3), ['http://plain.test/', `CONNECT ${a.host}`, `CONNECT ${b.host}`]);
        assert.ok(auth.every((h) => h === `Basic ${Buffer.from('u:p@ss').toString('base64')}`));
        assert.deepEqual(got.slice(), [undefined]);
      });
    });
  } finally { proxy.closeAllConnections(); proxy.close(); }
});

test('a proxy typed without a scheme is an http one, and its refusal is what the request reports', async () => {
  const proxy = http.createServer();
  proxy.on('connect', (_req, client) => client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    setExecutorConfig({ ...BASE, proxyEnabled: true, httpProxy: `127.0.0.1:${proxy.address().port}` });
    assert.equal((await executeRequest(item('https://public.test/'), {})).status, 407);
    setExecutorConfig({ httpProxy: 'socks5://127.0.0.1:1' });
    assert.match((await executeRequest(item('https://public.test/'), {})).error, /proxy is not supported/);
  } finally { setExecutorConfig(BASE); proxy.closeAllConnections(); proxy.close(); }
});

test('a refused certificate is not tried again: trust does not change during a run', async () => {
  const { prepareCollectionRun, executePreparedCollectionRun } = require('../src/collection-runner');
  await withServers([undefined], {}, async (s) => {
    const started = Date.now();
    const run = await executePreparedCollectionRun(prepareCollectionRun({ collection: { info: { name: 'c' }, item: [item(s.url)] }, maxRetries: 3, retryDelay: 2000 }, {}));
    assert.deepEqual(run.iterations[0].results[0].untrustedHosts.map((h) => h.host), [s.host]);
    assert.ok(Date.now() - started < 1500);
  });
});

test('through a proxy: an Expect header, and an IPv6 address', async () => {
  const seen = [];
  const proxy = http.createServer((req, res) => { let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => { seen.push([req.method, req.url, req.headers['proxy-authorization'], body]); res.end('{}'); }); });
  proxy.on('connect', (req, client) => { seen.push(req.url); client.end('HTTP/1.1 502 no\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const address = `http://u:p@127.0.0.1:${proxy.address().port}`;
  try {
    await withEnv({ http_proxy: address, https_proxy: address }, async () => {
      setExecutorConfig(BASE);
      const code = "apx.sendRequest({ url: 'http://plain.test/x', method: 'POST', header: [{ key: 'Expect', value: '100-continue' }], body: 'hello' }, (e, r) => console.log(e ? e.message : r.code))";
      const r = await executeRequest(item('http://127.0.0.1:9', {}, preScript(code)), {});
      assert.match(JSON.stringify(r.scriptLogs), /200/);
      await fromScript('https://[::1]:9/');
    });
    assert.deepEqual(seen, [['POST', 'http://plain.test/x', `Basic ${Buffer.from('u:p').toString('base64')}`, 'hello'], '[::1]:9']);
  } finally { proxy.closeAllConnections(); proxy.close(); }
});

test('spaces around a URL do not change how its server is checked', async () => {
  await withServers([undefined], {}, async (s) => {
    assert.deepEqual((await executeRequest(item(` ${s.url}/ `), {})).untrustedHosts.map((h) => h.host), [s.host]);
    assert.deepEqual((await fromScript(` ${s.url}/`)).refused, [s.host]);
    assert.match((await fromScript(` ${s.url}/`, { tlsExceptions: [s.host] })).said, /200/);
    assert.equal((await executeRequest(item(` ${s.url}/`), {})).status, 200);
  });
});

test('a key that is too weak is a refused certificate, although Node has no code for it', () => {
  const sink = new Map();
  const err = certificateError(Object.assign(new Error('EE certificate key too weak'), { code: 'UNSPECIFIED' }), 'https://old.test/', sink);
  assert.match(err.message, /certificate of old\.test:443 is not trusted: EE certificate key too weak/);
  assert.deepEqual([...sink.keys()], ['old.test:443']);
});

test('the proxy of the settings: .domain entries are left out of it, and a wrong address is said', async () => {
  const { buildProxyOption } = require('../src/request-engine');
  for (const entry of ['.in.test', '*.in.test', 'in.test']) assert.equal(buildProxyOption('http://p.test:1', 'https://a.in.test/', { noProxy: entry }), undefined, entry);
  assert.equal(buildProxyOption('http://p.test:1', 'https://notin.test/', { noProxy: '.in.test' }).host, 'p.test');
  setExecutorConfig({ ...BASE, proxyEnabled: true, httpProxy: 'http://bad host:8080' });
  assert.match((await executeRequest(item('https://a.test/'), {})).error, /proxy address in the settings is not valid/);
  setExecutorConfig(BASE);
});

test('NO_PROXY and the scheme choose the proxy', async () => {
  await withEnv({ HTTPS_PROXY: 'http://p.test:1', no_proxy: '.in.test,*.wild.test one.test:8443,127.0.0.1' }, () => {
    const via = (url) => envProxyFor(url)?.host;
    assert.equal(via('https://a.test/'), 'p.test');
    assert.equal(via('http://a.test/'), undefined);
    for (const url of ['https://x.in.test/', 'https://x.wild.test/', 'https://one.test:8443/', 'https://localhost/']) assert.equal(via(url), undefined, url);
    for (const url of ['https://in.test/', 'https://one.test/', 'https://notin.test/']) assert.equal(via(url), 'p.test', url);
    process.env.no_proxy = '*';
    assert.equal(via('https://a.test/'), undefined);
  });
  const bypass = (list, url) => withEnv({ https_proxy: 'http://p.test:1', no_proxy: list }, () => envProxyFor(url) === undefined);
  for (const [list, url] of [['10.0.0.0/8', 'https://10.1.2.3/'], ['fd00::/8', 'https://[fd12::1]/'], ['*ample.test', 'https://example.test/'], ['0.0.0.0', 'https://localhost/'], ['127.1', 'https://127.0.0.1/'], ['[::1]:8443', 'https://[::1]:8443/']]) assert.equal(await bypass(list, url), true, `${list} ${url}`);
  for (const [list, url] of [['10.0.0.0/8', 'https://11.1.2.3/'], ['10.0.0.0/8', 'https://a.test/'], ['10.0.0.0/99', 'https://10.0.0.1/'], ['[::1]:8443', 'https://[::1]/']]) assert.equal(await bypass(list, url), false, `${list} ${url}`);
  await withEnv({ https_proxy: 'http://u:p%ss@p.test:1' }, () => assert.deepEqual(envProxyFor('https://a.test/').auth, { username: 'u', password: 'p%ss' }));
  await withEnv({ https_proxy: 'http://p.test:notaport' }, () => assert.throws(() => envProxyFor('https://a.test/'), /not a valid address/));
  await withEnv({ all_proxy: 'socks5://p.test' }, () => assert.throws(() => envProxyFor('https://a.test/'), /not supported/));
});

test('a custom Host header does not change the name the certificate must hold; without a check it still names the site', async () => {
  const names = [];
  const server = https.createServer({ key: KEY, cert: CERT, SNICallback: (name, cb) => { names.push(name); cb(null); } }, (_req, res) => res.end('{}'));
  await new Promise((r) => server.listen(0, 'localhost', r));
  try {
    const send = (config) => { setExecutorConfig({ ...BASE, ...config }); return executeRequest(item(`https://localhost:${server.address().port}/`, { header: [{ key: 'Host', value: 'app.example' }] }), {}); };
    assert.equal((await send({ customCAs: CERT })).status, 200);
    assert.equal((await send({ sslVerification: false })).status, 200);
    assert.deepEqual(names, ['localhost', 'app.example']);
  } finally { setExecutorConfig(BASE); server.closeAllConnections(); server.close(); }
});

test('gRPC: refused by default, accepted for a trusted server or with its authority', async () => {
  const grpc = require('@grpc/grpc-js');
  const { startServer, PROTO } = require('./grpc-helpers');
  const s = await startServer({ credentials: grpc.ServerCredentials.createSsl(null, [{ private_key: Buffer.from(KEY), cert_chain: Buffer.from(CERT) }]) });
  try {
    const host = `localhost:${s.port}`; // by name: the gRPC library cannot use TLS with an IP address on Node 26
    const call = (tls = {}) => executeRequest({ id: 'g', name: 'G', request: { requestType: 'grpc', grpc: { target: host, tls: { mode: 'tls', ...tls }, proto: { source: PROTO }, service: 'demo.Greeter', method: 'SayHello', message: '{}' } } }, {});
    setExecutorConfig(BASE);
    const refused = await call();
    assert.match(refused.error, new RegExp(`certificate of ${host} is not trusted: self.signed certificate$`));
    assert.deepEqual(refused.untrustedHosts.map((h) => h.host), [host]);
    assert.equal((await call({ caCert: CERT })).status, 200);
    setExecutorConfig({ customCAs: CERT });
    assert.equal((await call({ caCert: require('node:tls').rootCertificates[0] })).status, 200, 'the CA of the request is added to those of the settings');
    setExecutorConfig({ customCAs: '', tlsExceptions: [host] });
    assert.equal((await call()).status, 200);
  } finally { setExecutorConfig(BASE); s.forceStop(); }
});
