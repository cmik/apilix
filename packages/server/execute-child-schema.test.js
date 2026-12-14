'use strict';

// POST /api/execute: a request launched by a script (apx.executeRequest) is checked against its linked schema
// when the app sends a schemaMode. Spawns the real server, like local-access.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function withApiServer(fn) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_HOST: '', APILIX_ALLOWED_HOSTS: '', APILIX_ACCESS_TOKEN: '', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { if (String(d).includes('server running')) resolve(); });
      child.on('exit', (code) => reject(new Error(`server exited (${code})`)));
    });
    await fn(port);
  } finally { child.kill(); }
}

async function withTarget(body, fn) {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/pet' ? body : '{}'); });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((res) => server.close(res)); }
}

const PET = { id: 's1', name: 'Pet', schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } };

function payload(base, extra) {
  const child = { id: 'child', name: 'Get pet', request: { method: 'GET', url: `${base}/pet`, apilix: { schemaLinks: [{ schemaId: 's1', match: '2xx' }] } } };
  const parent = {
    id: 'parent', name: 'Parent', request: { method: 'GET', url: `${base}/other` },
    event: [{ listen: 'test', script: { exec: ["apx.executeRequest('Get pet', function () {});"] } }],
  };
  return { item: parent, collectionItems: [child, parent], environment: {}, collectionVariables: {}, globals: {}, schemas: [PET], ...extra };
}

async function execute(port, body) {
  const res = await fetch(`http://127.0.0.1:${port}/api/execute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}

test('execute: a strict mismatch on a child request fails the request', async () => {
  await withTarget('{"name":42}', async (base) => {
    await withApiServer(async (port) => {
      const { status, json } = await execute(port, payload(base, { schemaMode: 'strict' }));
      assert.equal(status, 200);
      const t = json.testResults.find((x) => x.name === 'Schema: 200 (Get pet)');
      assert.ok(t, JSON.stringify(json.testResults));
      assert.equal(t.passed, false);
    });
  });
});

test('execute: without a schemaMode, or with off, children are not checked; a bad mode is a 400', async () => {
  await withTarget('{"name":42}', async (base) => {
    await withApiServer(async (port) => {
      for (const extra of [{}, { schemaMode: 'off' }]) {
        const { json } = await execute(port, payload(base, extra));
        assert.deepEqual((json.testResults || []).filter((x) => /^Schema/.test(x.name)), []);
      }
      const bad = await execute(port, payload(base, { schemaMode: 'loud' }));
      assert.equal(bad.status, 400);
    });
  });
});
