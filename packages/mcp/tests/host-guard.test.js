'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { installHostGuard, isAllowed, parsePattern } = require('../src/host-guard');

test('pattern matching: exact, wildcard (subdomains only), port, IPv6, trailing dot, case', () => {
  const p = ['api.example.com', '*.corp.io', 'localhost:8080', '[::1]:9000', '127.0.0.1'].map(parsePattern);
  assert.ok(isAllowed(p, 'API.example.com', 80));
  assert.ok(isAllowed(p, 'api.example.com.', 80));
  assert.ok(!isAllowed(p, 'evil-api.example.com', 80));
  assert.ok(!isAllowed(p, 'api.example.com.evil.io', 80));
  assert.ok(isAllowed(p, 'a.b.corp.io', 443));
  assert.ok(!isAllowed(p, 'corp.io', 443), 'wildcard does not match the bare domain');
  assert.ok(!isAllowed(p, 'notcorp.io', 443));
  assert.ok(isAllowed(p, 'localhost', 8080));
  assert.ok(!isAllowed(p, 'localhost', 8081));
  assert.ok(isAllowed(p, '::1', 9000));
  assert.ok(!isAllowed(p, '::1', 1));
  assert.ok(isAllowed(p, '127.0.0.1', 1234));
  assert.ok(!isAllowed(p, '127.0.0.2', 1234));
  assert.ok(!isAllowed(p, '', 80));
});

test('socket guard blocks forbidden hosts and IPC, passes allowed ones, and uninstalls cleanly', async () => {
  const server = http.createServer((req, res) => res.end('hi'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const original = net.Socket.prototype.connect;
  const guard = installHostGuard(['127.0.0.1']);
  try {
    const ok = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
    });
    assert.equal(ok, 200);
    const err = await new Promise((resolve) => {
      http.get({ host: 'localhost', port, agent: false }, () => resolve(null)).on('error', resolve);
    });
    assert.equal(err.code, 'EAPILIXHOSTDENIED');
    const ipc = await new Promise((resolve) => {
      net.connect('/tmp/does-not-matter.sock').on('error', resolve);
    });
    assert.equal(ipc.code, 'EAPILIXHOSTDENIED');
    const portForm = await new Promise((resolve) => {
      net.connect(port, 'localhost').on('error', resolve);
    });
    assert.equal(portForm.code, 'EAPILIXHOSTDENIED');
    assert.deepEqual(guard.denied.slice(0, 2), ['localhost', 'local socket']);
  } finally {
    guard.uninstall();
    server.close();
  }
  assert.equal(net.Socket.prototype.connect, original);
});

test('denied[] is bounded and out-of-order uninstalls restore the original connect', async () => {
  const original = net.Socket.prototype.connect;
  const g1 = installHostGuard(['a.invalid']);
  const g2 = installHostGuard(['b.invalid']);
  for (let i = 0; i < 250; i += 1) net.connect(9, `h${i}.invalid`).on('error', () => {});
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(g1.denied.length <= 100, `kept ${g1.denied.length}`);
  g1.uninstall(); // installed first, removed first: g2 must stay active
  assert.notEqual(net.Socket.prototype.connect, original);
  const e = await new Promise((resolve) => { net.connect(9, 'c.invalid').on('error', resolve); });
  assert.equal(e.code, 'EAPILIXHOSTDENIED');
  g2.uninstall();
  assert.equal(net.Socket.prototype.connect, original);
});

test('m5: a trailing dot in a pattern is normalized like the compared host ("localhost." == "localhost")', () => {
  const p = ['localhost.', '*.corp.io.', 'api.example.com.:8080'].map(parsePattern);
  assert.ok(isAllowed(p, 'localhost', 80));
  assert.ok(isAllowed(p, 'localhost.', 80));
  assert.ok(isAllowed(p, 'a.corp.io', 80));
  assert.ok(!isAllowed(p, 'corp.io', 80));
  assert.ok(isAllowed(p, 'api.example.com', 8080));
  assert.ok(!isAllowed(p, 'api.example.com', 80));
  assert.deepEqual(parsePattern('*.corp.io.'), { host: 'corp.io', wildcard: true, port: null });
});

test('the app channel client gets through the guard; any other connect to any local socket, even that one, does not', async () => {
  const net = require('node:net');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apx-ipc-'));
  // the client hangs up at once, which the server side sees as ECONNRESET on Linux: not what is tested here
  const mk = (name) => new Promise((resolve) => { const p = path.join(dir, name); const s = net.createServer((c) => { c.on('error', () => {}); c.end('ok'); }); s.listen(p, () => resolve({ p, s })); });
  const a = await mk('a.sock');
  const b = await mk('b.sock');
  const { installHostGuard, withIpcAllowed } = require('../src/host-guard');
  const guard = installHostGuard(['example.com']);
  const tryConnect = (p) => new Promise((resolve) => { const c = net.connect(p); c.on('connect', () => { c.destroy(); resolve('ok'); }); c.on('error', (e) => resolve(e.code)); });
  try {
    const viaClient = await new Promise((resolve) => { const c = withIpcAllowed(a.p, () => net.connect(a.p)); c.on('connect', () => { c.destroy(); resolve('ok'); }); c.on('error', (e) => resolve(e.code)); });
    assert.equal(viaClient, 'ok');
    assert.equal(await tryConnect(a.p), 'EAPILIXHOSTDENIED'); // same socket, but not through the client: a script's attempt
    assert.equal(await tryConnect(b.p), 'EAPILIXHOSTDENIED');
  } finally { guard.uninstall(); a.s.close(); b.s.close(); }
});
