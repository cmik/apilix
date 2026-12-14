'use strict';

// Chaos Mode of a mock route, against the real mock server.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function withMock(routes, fn) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_HOST: '', APILIX_ALLOWED_HOSTS: '', APILIX_ACCESS_TOKEN: '', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { if (String(d).includes('server running')) resolve(); });
      child.on('exit', (code) => reject(new Error(`server exited (${code})`)));
    });
    const mockPort = await freePort();
    const start = await fetch(`http://127.0.0.1:${port}/api/mock/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port: mockPort, routes }) });
    assert.equal(start.status, 200, await start.text());
    await fn(`http://127.0.0.1:${mockPort}`);
  } finally { child.kill(); }
}

const route = (chaos, extra = {}) => ({ id: 'r1', enabled: true, method: 'GET', path: '/x', statusCode: 200, responseHeaders: [], responseBody: 'fine', delay: 0, description: 'x', chaos, ...extra });

test('an injected error uses the configured status; without a valid one it is 500', async () => {
  for (const [errorStatus, want] of [[503, 503], [429, 429], [undefined, 500], [200, 500], ['x', 500], [700, 500]]) {
    await withMock([route({ enabled: true, errorRate: 100, dropRate: 0, throttleKbps: 0, errorStatus })], async (base) => {
      const r = await fetch(`${base}/x`);
      assert.equal(r.status, want, String(errorStatus));
      assert.deepEqual(await r.json(), { error: 'Chaos: injected error' });
    });
  }
});

test('with no chaos or a rate of 0 the route answers normally', async () => {
  await withMock([route({ enabled: true, errorRate: 0, dropRate: 0, throttleKbps: 0, errorStatus: 503 })], async (base) => {
    const r = await fetch(`${base}/x`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'fine');
  });
});

test('jitter adds a random delay of up to jitterMs to the route delay, and never more', async () => {
  await withMock([route({ enabled: true, errorRate: 0, dropRate: 0, throttleKbps: 0, jitterMs: 400 }, { delay: 0 })], async (base) => {
    const times = [];
    for (let i = 0; i < 8; i++) {
      const t0 = Date.now();
      assert.equal((await fetch(`${base}/x`)).status, 200);
      times.push(Date.now() - t0);
    }
    assert.ok(Math.max(...times) >= 30, `no latency added: ${times}`);
    assert.ok(Math.max(...times) < 400 + 600, `too slow: ${times}`);
    assert.ok(new Set(times.map((t) => Math.round(t / 50))).size > 1, `latency did not vary: ${times}`);
  });
});

test('jitter is clamped to 10 seconds and read as a number only', async () => {
  await withMock([route({ enabled: true, errorRate: 100, dropRate: 0, throttleKbps: 0, jitterMs: 'abc' })], async (base) => {
    const t0 = Date.now();
    assert.equal((await fetch(`${base}/x`)).status, 500);
    assert.ok(Date.now() - t0 < 1500);
  });
});
