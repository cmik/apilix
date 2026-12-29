'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { LOOPBACK, bindAddresses, hostnameOf, listenAll } = require('./local-access');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const lanAddress = () => Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

function get(address, port, host) {
  return new Promise((resolve) => {
    const req = http.get({ host: address, port, path: '/api/health', headers: host ? { host } : {}, timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve(e.code || e.message));
  });
}

/** A mock server that was just (re)started may not be listening yet: retry while the answer is a connection error. */
async function getWhenListening(address, port, host) {
  let answer;
  for (let i = 0; i < 20; i++) {
    answer = await get(address, port, host);
    if (typeof answer === 'number') return answer;
    await new Promise(r => setTimeout(r, 100));
  }
  return answer;
}

async function withApiServer(env, fn) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_HOST: '', APILIX_ALLOWED_HOSTS: '', ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { if (String(d).includes('server running')) resolve(); });
      child.on('exit', (code) => reject(new Error(`server exited (${code})`)));
    });
    await fn(port);
  } finally { child.kill(); }
}

test('host names and default addresses', () => {
  assert.equal(hostnameOf('LocalHost.:3001'), 'localhost');
  assert.equal(hostnameOf('[::1]:3001'), '[::1]');
  assert.deepEqual(bindAddresses(''), LOOPBACK);
  assert.deepEqual(bindAddresses('0.0.0.0'), ['0.0.0.0']);
});

test('listenAll fails when the port is taken instead of listening on half of it', async () => {
  const taken = await listenAll(() => http.createServer(), 0, ['127.0.0.1']);
  try {
    await assert.rejects(listenAll(() => http.createServer(), taken[0].address().port, ['127.0.0.1']), { code: 'EADDRINUSE' });
  } finally { taken[0].close(); }
});

test('the API server answers on this machine only, and only to its own names', async () => {
  await withApiServer({}, async (port) => {
    assert.equal(await get('127.0.0.1', port), 200);
    assert.equal(await get('127.0.0.1', port, `localhost:${port}`), 200);
    assert.equal(await get('127.0.0.1', port, `evil.example:${port}`), 403);
    const lan = lanAddress();
    if (lan) assert.notEqual(await get(lan, port, `localhost:${port}`), 200);
  });
});

test('a local mock server also checks the name it is called by, unless opened to other devices', async () => {
  await withApiServer({}, async (port) => {
    const mockPort = await freePort();
    const start = (network) => fetch(`http://127.0.0.1:${port}/api/mock/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: mockPort, network, routes: [] }) });
    await start(false);
    assert.equal(await getWhenListening('127.0.0.1', mockPort, `evil.example:${mockPort}`), 403);
    assert.equal(await getWhenListening('127.0.0.1', mockPort, `localhost:${mockPort}`), 404); // no route: it reached the mock
    await start(true);
    assert.equal(await getWhenListening('127.0.0.1', mockPort, `evil.example:${mockPort}`), 404);
  });
});

test('APILIX_ALLOWED_HOSTS adds names, APILIX_HOST opens the server on purpose', async () => {
  await withApiServer({ APILIX_ALLOWED_HOSTS: 'apilix.lan' }, async (port) => {
    assert.equal(await get('127.0.0.1', port, 'apilix.lan'), 200);
    assert.equal(await get('127.0.0.1', port, 'evil.example'), 403);
  });
  await withApiServer({ APILIX_HOST: '0.0.0.0' }, async (port) => {
    assert.equal(await get('127.0.0.1', port, 'anything.example'), 200);
  });
});

function call(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve(e.code || e.message));
    req.end();
  });
}

test('with an access token, every route needs it except the start-up probe and the OAuth redirect', async () => {
  const token = 'tok-' + 'x'.repeat(30);
  await withApiServer({ APILIX_ACCESS_TOKEN: token }, async (port) => {
    const ok = { 'x-apilix-token': token };
    // Without it: refused, whatever the route, the method, or even a path that does not exist (the guard precedes routing).
    for (const p of ['/api/settings', '/api/execute', '/api/run', '/api/flow/run', '/api/ai/status', '/api/schemas', '/api/schedules', '/api/databases/query-readonly', '/api/cdp/stream', '/api/nothing-here']) {
      assert.equal(await call(port, p), 401, `GET ${p}`);
      assert.equal(await call(port, p, { method: 'POST' }), 401, `POST ${p}`);
    }
    assert.equal(await call(port, '/api/settings', { headers: { 'x-apilix-token': 'wrong' } }), 401);
    assert.equal(await call(port, '/api/settings', { headers: { 'x-apilix-token': token + 'x' } }), 401);
    // With it: the request reaches the routes (not 401).
    assert.notEqual(await call(port, '/api/settings', { headers: ok }), 401);
    assert.notEqual(await call(port, '/api/nothing-here', { headers: ok }), 401);
    // Open on purpose.
    assert.equal(await call(port, '/api/health'), 200);
    assert.notEqual(await call(port, '/oauth/callback'), 401);
    // A preflight is answered without it, and lets the header through.
    assert.notEqual(await call(port, '/api/settings', { method: 'OPTIONS', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-apilix-token' } }), 401);
  });
});

test('without an access token nothing changes', async () => {
  await withApiServer({ APILIX_ACCESS_TOKEN: '' }, async (port) => {
    assert.notEqual(await call(port, '/api/settings'), 401);
  });
});

test('the token guard is mounted before any route or parser in index.js', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  const guard = src.indexOf('app.use(accessToken(');
  assert.ok(guard > 0);
  assert.ok(guard > src.indexOf('app.use(hostGuard('));
  const firstRoute = src.search(/\bapp\.(get|post|put|delete|patch|all)\(/);
  assert.ok(guard < firstRoute, 'a route is registered before the token guard');
  assert.ok(guard < src.indexOf('app.use(express.urlencoded'));
});
