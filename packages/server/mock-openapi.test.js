'use strict';

// Routes built from an OpenAPI document are served by the real mock server.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildMockRoutes } = require('@apilix/core/openapi-mock');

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

const SPEC = {
  openapi: '3.0.3',
  servers: [{ url: 'http://localhost/api' }],
  paths: {
    '/pets/{id}': {
      get: { responses: {
        200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } } } } },
        404: { description: 'none', content: { 'application/json': { example: { error: 'not found' } } } },
      } },
    },
    '/pets': { post: { responses: { 201: { description: 'made', content: { 'application/json': { example: { id: 9 } } } } } } },
  },
};

test('the mock server answers the routes made from a specification, and the off ones stay silent', async () => {
  const { routes } = buildMockRoutes(SPEC);
  const withIds = routes.map((r, i) => ({ ...r, id: `r${i}` }));
  await withApiServer(async (port) => {
    const mockPort = await freePort();
    const start = await fetch(`http://127.0.0.1:${port}/api/mock/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: mockPort, routes: withIds }) });
    assert.equal(start.status, 200, await start.text());
    const base = `http://127.0.0.1:${mockPort}`;
    const ok = await fetch(`${base}/api/pets/42`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await ok.json(), { id: 0, name: 'string' });
    const created = await fetch(`${base}/api/pets`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { id: 9 });
    // the 404 route is off: the live route still answers, nothing else does
    assert.equal((await fetch(`${base}/api/unknown`)).status, 404);
    // switching the error route on and the live one off serves the error body
    const flipped = withIds.map((r) => (r.method === 'GET' ? { ...r, enabled: r.statusCode === 404 } : r));
    const put = await fetch(`http://127.0.0.1:${port}/api/mock/routes`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ routes: flipped }) });
    assert.equal(put.status, 200);
    const err = await fetch(`${base}/api/pets/42`);
    assert.equal(err.status, 404);
    assert.deepEqual(await err.json(), { error: 'not found' });
  });
});
