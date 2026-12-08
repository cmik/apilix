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
    assert.equal(await get('127.0.0.1', mockPort, `evil.example:${mockPort}`), 403);
    assert.equal(await get('127.0.0.1', mockPort, `localhost:${mockPort}`), 404); // no route: it reached the mock
    await start(true);
    assert.equal(await get('127.0.0.1', mockPort, `evil.example:${mockPort}`), 404);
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
