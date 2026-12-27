'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('a connection whose credentials are still encrypted is refused, with the reason, before any connection', { timeout: 30000 }, async () => {
  let reached = 0;
  const db = net.createServer((socket) => { reached += 1; socket.destroy(); });
  await new Promise((r) => db.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_ACCESS_TOKEN: '', PORT: String(port) }, stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}/api`;
    for (let i = 0; i < 100; i++) { if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
    const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const connection = { _id: 'd', name: 'Main', type: 'mysql', host: '127.0.0.1', port: db.address().port, username: 'u', database: 'd', password: `djEw${'A'.repeat(40)}` };
    const reason = /"Main" were encrypted by the desktop app/;
    for (const route of ['test', 'pool/open', 'query-readonly']) {
      const res = await post(`/databases/${route}`, { ...connection, sql: 'select 1' });
      assert.equal(res.status, 400, route);
      assert.match((await res.json()).error, reason);
    }
    const blob = connection.password;
    for (const body of [{ uri: `mongodb://127.0.0.1:${db.address().port}`, auth: { mode: 'scram', username: 'u', password: blob } }, { uri: blob }]) {
      const res = await post('/mongo/introspect/databases', body);
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /were encrypted by the desktop app/);
    }
    // from a script
    const code = "const { error } = await apx.db.query('d', 'select 1'); apx.test('told', () => apx.expect(error).to.include('encrypted by the desktop app'));";
    const run = await (await post('/execute', { item: { id: 'r', name: 'R', request: { method: 'GET', url: { raw: `${base}/health` } }, event: [{ listen: 'test', script: { exec: [code] } }] }, databases: [connection] })).json();
    assert.deepEqual(run.testResults.map((t) => [t.name, t.passed, t.error]), [['told', true, null]]);
    assert.equal(reached, 0);
  } finally {
    child.kill();
    await new Promise((r) => db.close(r));
  }
});
