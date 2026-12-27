'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../packages/core/src/stored-secrets');
const { protectStoredSecrets } = require('./stored-secrets');

const encrypt = (value) => `djEw${Buffer.from(`${value}${'.'.repeat(20)}`).toString('base64')}`;
const workspace = (password) => ({ collections: [], environments: [], globalVariables: {}, databases: [{ _id: 'd', type: 'mysql', host: 'h', password }] });

function withData(fn) {
  return async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-secrets-'));
    const write = (name, doc) => { const f = path.join(dataDir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof doc === 'string' ? doc : JSON.stringify(doc)); };
    const read = (name) => fs.readFileSync(path.join(dataDir, name), 'utf8');
    try { await fn({ dataDir, write, read, run: (o = {}) => protectStoredSecrets({ dataDir, core, encrypt, ...o }) }); } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  };
}

test('every saved copy is encrypted, once', withData(async ({ write, read, run }) => {
  write('sync-config.json', { w1: { provider: 'http', config: { endpoint: 'https://h/w', token: 'plain-token' }, metadata: { a: 1 }, encryptedRemotePassphrase: 'plain-phrase' }, w2: null });
  write('workspaces.json', { workspaces: [] });
  write('workspaces/w1.json', workspace('plain-1'));
  write('workspaces/w1/snapshots/s1.json', { snapshotId: 's1', data: workspace('plain-2') });
  write('workspaces/w1/history.json', [{ snapshotId: 's1' }]);
  write('workspaces-trash/w3-1.json', { workspace: {}, data: workspace('plain-3') });
  write('workspaces-trash/manifest-1.json', { workspaces: [] });
  assert.deepEqual(await run(), { files: 4, failed: 0, damaged: 0, available: true });
  const names = ['sync-config.json', 'workspaces/w1.json', 'workspaces/w1/snapshots/s1.json', 'workspaces-trash/w3-1.json'];
  for (const name of names) assert.ok(!read(name).includes('plain-'), name);
  const saved = JSON.parse(read('sync-config.json')).w1;
  assert.deepEqual([saved.config.endpoint, saved.config.token, saved.metadata], ['https://h/w', encrypt('plain-token'), { a: 1 }]);
  const before = names.map(read);
  assert.equal((await run()).files, 0);
  assert.deepEqual(names.map(read), before);
}));

test('a file put back later with an old date is converted too', withData(async ({ dataDir, write, read, run }) => {
  await run();
  const marker = path.join(dataDir, 'stored-secrets.json');
  write('workspaces/w1.json', workspace('plain-1'));
  fs.utimesSync(path.join(dataDir, 'workspaces/w1.json'), new Date(2020, 1), new Date(2020, 1));
  assert.ok(JSON.parse(fs.readFileSync(marker, 'utf8')).checkedAt > 0);
  assert.equal((await run()).files, 1);
  assert.ok(!read('workspaces/w1.json').includes('plain-'));
}));

test('nothing changes when this computer cannot encrypt, and it is tried again', withData(async ({ write, read, run }) => {
  write('workspaces/w1.json', workspace('plain-1'));
  assert.equal((await run({ encrypt: () => null })).available, false);
  assert.equal(JSON.parse(read('workspaces/w1.json')).databases[0].password, 'plain-1');
  assert.equal((await run()).files, 1);
}));

test('a damaged file is left as it is and does not stop the others', withData(async ({ write, read, run }) => {
  write('workspaces/a.json', '{"databases": [');
  write('workspaces/b.json', workspace('plain-1'));
  assert.deepEqual(await run(), { files: 1, failed: 0, damaged: 1, available: true });
  assert.equal(read('workspaces/a.json'), '{"databases": [');
  write('workspaces/a.json', workspace('plain-2')); // repaired
  assert.equal((await run()).files, 1);
  assert.ok(!read('workspaces/a.json').includes('plain-'));
}));

test('a save made between two files is kept', withData(async ({ write, read, run }) => {
  write('workspaces/a.json', workspace('plain-1'));
  write('workspaces/b.json', workspace('old'));
  let turns = 0;
  await run({ pause: async () => { turns += 1; if (turns === 3) write('workspaces/b.json', { ...workspace('new'), marker: true }); } });
  const b = JSON.parse(read('workspaces/b.json'));
  assert.deepEqual([b.marker, b.databases[0].password], [true, encrypt('new')]);
}));
