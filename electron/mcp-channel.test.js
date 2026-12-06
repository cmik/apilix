'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { startChannel, INFO_FILE } = require('./mcp-channel');
const client = require('../packages/mcp/src/app-channel');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apx-ch-'));

test('answers an authenticated call, refuses a bad token, cleans up', async () => {
  const dir = tmp();
  const ch = await startChannel({ dataDir: dir, dispatch: async (m, p) => { if (m === 'boom') { const e = new Error('nope'); e.code = 'EDENIED'; throw e; } return { m, p }; } });
  try {
    assert.deepStrictEqual(await client.call(dir, 'ping', { a: 1 }), { m: 'ping', p: { a: 1 } });
    await assert.rejects(client.call(dir, 'boom'), (e) => e.code === 'EDENIED' && /nope/.test(e.message));
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(path.join(dir, INFO_FILE)).mode & 0o777, 0o600);
      assert.strictEqual(fs.statSync(ch.socketPath).mode & 0o777, 0o600);
    }
    const bad = await new Promise((resolve) => {
      const s = net.connect(ch.socketPath, () => s.write(`${JSON.stringify({ id: 7, token: 'x', method: 'ping' })}\n`));
      s.on('data', (d) => { resolve(JSON.parse(d.toString())); s.destroy(); });
    });
    assert.strictEqual(bad.error.code, 'EAUTH');
  } finally { await ch.close(); }
  assert.ok(!fs.existsSync(path.join(dir, INFO_FILE)));
  await assert.rejects(client.call(dir, 'ping'), (e) => e.code === 'EAPPCLOSED');
});

test('a stale socket from a crashed run does not block the start', async () => {
  const dir = tmp();
  const a = await startChannel({ dataDir: dir, dispatch: async () => 1 });
  const stale = a.socketPath;
  await a.close();
  fs.writeFileSync(stale, '');
  const b = await startChannel({ dataDir: dir, dispatch: async () => 2 });
  try { assert.strictEqual(await client.call(dir, 'x'), 2); } finally { await b.close(); }
});

test('multi-byte characters split between chunks arrive intact', async () => {
  const dir = tmp();
  const ch = await startChannel({ dataDir: dir, dispatch: async (m, p) => ({ echo: p.text }) });
  try {
    const text = 'é€😀'.repeat(20000);
    const line = Buffer.from(`${JSON.stringify({ id: 1, token: ch.token, method: 'x', params: { text } })}\n`);
    const out = await new Promise((resolve, reject) => {
      const s = net.connect(ch.socketPath, async () => {
        for (let i = 0; i < line.length; i += 7) { s.write(line.subarray(i, i + 7)); if (i % 700 === 0) await new Promise((r) => setImmediate(r)); }
      });
      let buf = Buffer.alloc(0);
      s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.includes(0x0a)) { resolve(JSON.parse(buf.toString('utf8'))); s.destroy(); } });
      s.on('error', reject);
    });
    assert.strictEqual(out.result.echo, text);
    assert.strictEqual(await client.call(dir, 'x', { text }).then((r) => r.echo), text);
  } finally { await ch.close(); }
});
