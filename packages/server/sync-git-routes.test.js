'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync, spawn } = require('node:child_process');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });

// The routes live in index.js, which is a whole server: it runs as a process, as in local-access.test.js.
test('git sync has its own repository even when the data folder is inside another one', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-sync-'));
  const remote = path.join(root, 'remote.git');
  const outer = path.join(root, 'outer');
  fs.mkdirSync(remote); fs.mkdirSync(outer);
  git(remote, 'init', '-q', '--bare');
  git(outer, 'init', '-q');
  fs.writeFileSync(path.join(outer, 'notes.txt'), 'one');
  git(outer, 'add', '.'); git(outer, 'commit', '-qm', 'first');
  fs.writeFileSync(path.join(outer, 'notes.txt'), 'not committed');
  const head = git(outer, 'rev-parse', 'HEAD');

  // left by an earlier version, which had no repository of its own there
  const folder = path.join(outer, 'data', 'git-sync', 'workspaces', 'w1');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'workspace.json'), '{"old":true}');
  const seed = path.join(root, 'seed');
  git(root, 'clone', '-q', remote, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'workspace.json'), '{"v":0}');
  git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'seed'); git(seed, 'push', '-q', 'origin', 'main');

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { env: { ...process.env, APILIX_ACCESS_TOKEN: '', APILIX_HOST: '', PORT: String(port), APILIX_DATA_DIR: path.join(outer, 'data') }, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(async () => { const gone = new Promise((r) => child.once('exit', r)); child.kill(); await gone; fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  await new Promise((resolve, reject) => { child.stdout.on('data', (d) => { if (String(d).includes('server running')) resolve(); }); child.on('exit', () => reject(new Error('server exited'))); });
  const call = async (route, body) => (await fetch(`http://127.0.0.1:${port}/api/sync/git/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId: 'w1', config: { remote, branch: 'main', authorName: 't', authorEmail: 't@t.test' }, ...body }) })).json();

  assert.deepEqual((await call('pull', {})).data, { v: 0 });
  assert.deepEqual(await call('push', { data: { v: 1 } }), { ok: true });
  fs.writeFileSync(path.join(folder, '.DS_Store'), 'x');
  assert.equal((await call('push', { data: { v: 1 } })).message, 'Nothing to commit');
  assert.deepEqual((await call('pull', {})).data, { v: 1 });
  assert.equal(git(remote, 'ls-tree', '--name-only', 'main'), 'workspace.json');
  assert.equal(git(outer, 'rev-parse', 'HEAD'), head);
  assert.equal(git(outer, 'remote'), '');
  assert.equal(fs.readFileSync(path.join(outer, 'notes.txt'), 'utf8'), 'not committed');
});
