'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { KEY, CERT } = require('../mcp/tests/tls-fixture');

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('the certificate settings of the app apply to requests, token calls and the WSDL import', { timeout: 30000 }, async () => {
  const target = https.createServer({ key: KEY, cert: CERT }, (_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"access_token":"t"}'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const host = `localhost:${target.address().port}`;
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_ACCESS_TOKEN: '', PORT: String(port) }, stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}/api`;
    for (let i = 0; i < 100; i++) { if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
    const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const oauth2Config = { grantType: 'client_credentials', clientId: 'c', clientSecret: 's', tokenUrl: `https://${host}/token` };
    const calls = async () => {
      const run = await (await post('/execute', { item: { id: 'r', name: 'R', request: { method: 'GET', url: { raw: `https://${host}/` } } } })).json();
      const others = [await post('/oauth/refresh', { oauth2Config }), await post('/oauth/exchange-code', { oauth2Config, authorizationCode: 'x' }), await fetch(`${base}/wsdl?url=${encodeURIComponent(`https://${host}/s?wsdl`)}`)];
      return { run, status: others.map((r) => r.status), texts: await Promise.all(others.map((r) => r.text())) };
    };
    const refused = await calls(); // before any setting is received
    assert.deepEqual(refused.run.untrustedHosts.map((h) => h.host), [host]);
    assert.deepEqual(refused.status, [400, 400, 502]);
    for (const text of refused.texts) assert.match(text, new RegExp(`not trusted.*add ${host} in Settings`));
    for (const requests of [{ tlsExceptions: [host] }, { tlsExceptions: [], customCAs: CERT }, { customCAs: '', sslVerification: false }]) {
      await post('/settings', { requests });
      const ok = await calls();
      assert.deepEqual([ok.run.status, ...ok.status], [200, 200, 200, 200], Object.keys(requests).join());
    }
  } finally {
    child.kill();
    target.closeAllConnections();
    await new Promise((r) => target.close(r));
  }
});
