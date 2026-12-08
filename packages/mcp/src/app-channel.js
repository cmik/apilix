'use strict';

/** Client of the app's local channel (see electron/mcp-channel.js). Never writes the app's data itself. */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { WorkspaceError } = require('./workspace');
const { withIpcAllowed } = require('./host-guard');

const INFO_FILE = 'mcp-channel.json';
const MAX_LINE = 8 * 1024 * 1024;

function readInfo(dataDir) {
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(dataDir, INFO_FILE), 'utf8')); } catch {
    throw new WorkspaceError('The Apilix app is not reachable: open it and enable "Agent access (MCP)" in its settings.', 'EAPPCLOSED');
  }
  if (!info || typeof info.socketPath !== 'string' || typeof info.token !== 'string') throw new WorkspaceError('The Apilix app channel file is invalid.', 'EAPPCLOSED');
  return info;
}

/** One request, one connection. Rejects with a WorkspaceError (EAPPCLOSED when the app is gone, ETIMEOUT, or the app's own code). */
function call(dataDir, method, params, { timeoutMs = 130000 } = {}) {
  return new Promise((resolve, reject) => {
    let info;
    try { info = readInfo(dataDir); } catch (e) { reject(e); return; }
    const sock = withIpcAllowed(info.socketPath, () => net.connect(info.socketPath)); // the host guard lets only this connect through
    let buf = Buffer.alloc(0); let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); fn(v); };
    const timer = setTimeout(() => finish(reject, new WorkspaceError('The Apilix app did not answer in time.', 'ETIMEOUT')), timeoutMs);
    sock.on('connect', () => sock.write(`${JSON.stringify({ id: 1, token: info.token, method, params: params || {} })}\n`));
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]); // bytes: a character may be split between two chunks
      if (buf.length > MAX_LINE) return finish(reject, new WorkspaceError('The app answer is too large.', 'EFAILED'));
      const i = buf.indexOf(0x0a);
      if (i < 0) return;
      let msg;
      try { msg = JSON.parse(buf.subarray(0, i).toString('utf8')); } catch { return finish(reject, new WorkspaceError('The app sent an invalid answer.', 'EFAILED')); }
      if (msg.error) finish(reject, new WorkspaceError(msg.error.message, msg.error.code || 'EFAILED'));
      else finish(resolve, msg.result);
    });
    sock.on('error', () => finish(reject, new WorkspaceError('The Apilix app is not reachable: open it and enable "Agent access (MCP)" in its settings.', 'EAPPCLOSED')));
    sock.on('close', () => finish(reject, new WorkspaceError('The Apilix app closed the connection.', 'EAPPCLOSED')));
  });
}

module.exports = { call, readInfo, INFO_FILE };
