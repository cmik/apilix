'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { cleanOrigin, configure } = require('./agent');
const { privateNetworkAccess } = require('./local-access');

test('only plain origins are accepted', () => {
  assert.equal(cleanOrigin('https://apilix.example.com/'), 'https://apilix.example.com');
  assert.equal(cleanOrigin('http://localhost:5173'), 'http://localhost:5173');
  for (const bad of ['*', 'null', 'ftp://a.b', 'https://a.b/path', 'https://u:p@a.b', 'https://a.b/?x=1', 'a.b', '']) assert.equal(cleanOrigin(bad), null, bad);
});

test('configure needs an origin, makes a strong token and refuses a short one', () => {
  assert.throws(() => configure([], {}), /address of the web version/);
  assert.throws(() => configure(['*'], {}), /Not an origin/);
  assert.throws(() => configure(['https://a.b', '--token', 'short'], {}), /16 characters/);
  assert.throws(() => configure(['https://a.b', '--port', 'x'], {}), /number/);
  const c = configure(['https://a.b/', 'https://a.b'], {});
  assert.deepEqual(c.origins, ['https://a.b']);
  assert.match(c.token, /^[0-9a-f]{64}$/);
  assert.equal(c.port, '3001');
});

test('the private network preflight is answered yes only when the browser asks', async () => {
  const app = express();
  app.use(privateNetworkAccess());
  app.use((req, res) => res.end('ok'));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const call = (method, headers) => new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, headers }, res => { res.resume(); resolve(res.headers); });
    req.on('error', reject); req.end();
  });
  try {
    assert.equal((await call('OPTIONS', { 'access-control-request-private-network': 'true' }))['access-control-allow-private-network'], 'true');
    assert.equal((await call('OPTIONS', {}))['access-control-allow-private-network'], undefined);
    assert.equal((await call('GET', { 'access-control-request-private-network': 'true' }))['access-control-allow-private-network'], undefined);
  } finally { server.close(); }
});

test('a flag without a value, or a port out of range, is refused', () => {
  const env = {};
  assert.throws(() => configure(['https://a.test', '--token'], env), /--token needs a value/);
  assert.throws(() => configure(['https://a.test', '--port', '--token', 'x'.repeat(20)], env), /--port needs a value/);
  assert.throws(() => configure(['https://a.test', '--port', '0'], env), /1 to 65535/);
  assert.throws(() => configure(['https://a.test', '--port', '70000'], env), /1 to 65535/);
  assert.equal(configure(['https://a.test', '--port', '3011'], env).port, '3011');
});

test('the token can come from APILIX_AGENT_TOKEN instead of the command line', () => {
  const long = 'k'.repeat(20);
  assert.equal(configure(['https://a.test'], { APILIX_AGENT_TOKEN: long }).token, long);
  assert.equal(configure(['https://a.test', '--token', 'm'.repeat(20)], { APILIX_AGENT_TOKEN: long }).token, 'm'.repeat(20));
  assert.throws(() => configure(['https://a.test'], { APILIX_AGENT_TOKEN: 'short' }), /at least 16/);
});
