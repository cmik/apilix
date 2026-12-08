'use strict';

/**
 * Local channel between `apilix mcp --app` and the running app. Local only: a Unix socket (mode 0600, in a folder
 * 0700) or a Windows named pipe, never a TCP port. Every request carries a token that only the owner can read (it is
 * written, 0600, in the app data folder). Disabled unless the app asks for it.
 *
 * Wire format: one JSON object per line. Request  { id, token, method, params }
 *                                       Response { id, result } or { id, error: { code, message } }
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');

const MAX_LINE = 8 * 1024 * 1024;
const INFO_FILE = 'mcp-channel.json';

function socketPathFor(dataDir) {
  const id = crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 12);
  if (process.platform === 'win32') return `\\\\.\\pipe\\apilix-mcp-${id}`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.join(os.tmpdir(), `apilix-${uid}`, `mcp-${id}.sock`); // short: sun_path is ~104 bytes
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Start the channel. `dispatch(method, params)` answers a request (it may throw an Error carrying `.code`).
 * Resolves with { socketPath, token, close() }.
 */
async function startChannel({ dataDir, dispatch, onActivity }) {
  const socketPath = socketPathFor(dataDir);
  const token = crypto.randomBytes(32).toString('hex');
  if (process.platform !== 'win32') {
    const dir = path.dirname(socketPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    try { fs.unlinkSync(socketPath); } catch (e) { if (e.code !== 'ENOENT') throw e; } // left by a crashed run
  }

  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    const reply = (obj) => { if (!sock.destroyed) sock.write(`${JSON.stringify(obj)}\n`); };
    sock.on('data', (chunk) => {
      // Bytes, not text: a multi-byte character may be split between two chunks and is decoded once the line is whole.
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_LINE) { sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf(0x0a)) >= 0) {
        const line = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 1);
        if (line.trim()) handle(line, reply);
      }
    });
  });

  async function handle(line, reply) {
    let req;
    try { req = JSON.parse(line); } catch { reply({ id: null, error: { code: 'EBADREQUEST', message: 'Invalid JSON' } }); return; }
    const id = req && req.id !== undefined ? req.id : null;
    if (!req || typeof req !== 'object' || !safeEqual(req.token || '', token)) { reply({ id, error: { code: 'EAUTH', message: 'Invalid token' } }); return; }
    if (typeof req.method !== 'string') { reply({ id, error: { code: 'EBADREQUEST', message: 'Missing method' } }); return; }
    try {
      if (onActivity) onActivity(req.method);
      reply({ id, result: await dispatch(req.method, req.params || {}) });
    } catch (e) {
      reply({ id, error: { code: (e && e.code) || 'EFAILED', message: (e && e.message) || String(e) } });
    }
  }

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  if (process.platform !== 'win32') fs.chmodSync(socketPath, 0o600);
  writeFileAtomicSync(path.join(dataDir, INFO_FILE), JSON.stringify({ socketPath, token, pid: process.pid }));
  fs.chmodSync(path.join(dataDir, INFO_FILE), 0o600);

  return {
    socketPath, token,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r()));
      for (const f of [path.join(dataDir, INFO_FILE), process.platform === 'win32' ? null : socketPath]) {
        if (f) try { fs.unlinkSync(f); } catch { /* already gone */ }
      }
    },
  };
}

module.exports = { startChannel, socketPathFor, INFO_FILE };
