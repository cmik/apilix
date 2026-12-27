'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('../src/index');

/** A script of a CLI run opens the connection: a server that hangs up at once stands for the database. */
for (const type of ['mysql', 'postgres']) {
  test(`a script query reaches the ${type} server`, async () => {
    let reached = 0;
    const db = net.createServer((socket) => { reached++; socket.on('error', () => {}); socket.destroy(); });
    const api = http.createServer((_req, res) => res.end('{}'));
    for (const s of [db, api]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apilix-cli-db-'));
    try {
      const script = "let failed = false; try { await apx.db.query('d1', 'SELECT 1'); } catch (e) { failed = true; } apx.test('refused', () => apx.expect(failed).to.equal(true));";
      await fs.writeFile(path.join(dir, 'c.json'), JSON.stringify({ info: { name: 'D', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: `http://127.0.0.1:${api.address().port}/` } }, event: [{ listen: 'test', script: { exec: [script] } }] }] }));
      await fs.writeFile(path.join(dir, 'd.json'), JSON.stringify([{ _id: 'd1', name: 'D', type, host: '127.0.0.1', port: db.address().port, username: 'u', password: 'p', database: 'd', ssl: false }]));
      await runCli(['run', 'c.json', '--databases', 'd.json', '--no-color'], { cwd: dir, stdout: { write() {} }, stderr: { write() {} } });
      assert.ok(reached >= 1);
    } finally {
      for (const s of [db, api]) { s.closeAllConnections?.(); await new Promise((r) => s.close(r)); }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
