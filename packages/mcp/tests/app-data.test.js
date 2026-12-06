'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer } = require('./client');
const { startFakeApi } = require('./fake-server');
const { makeTmp, writeJson } = require('./fixtures');
const { parseMcpArgs } = require('../src/args');
const { defaultAppDataDir } = require('../src/app-data');

// shape of a safeStorage blob; not a real secret
const BLOB = `djEw${'A1b2C3d4'.repeat(4)}`;
const SUPPLIED = 'operatorSupplied_Pw_8842';
const GLOBAL_SUPPLIED = 'operatorSupplied_Key_1177';

const get = (name, url, extra = {}) => ({ name, id: `id-${name}`, request: { method: 'GET', url, ...extra } });

function workspaceDoc(base, label) {
  return {
    collections: [{
      _id: `col-${label}`,
      info: { name: `Collection ${label}` },
      variable: [{ key: 'fromScope', value: 'from-file' }],
      item: [
        get('Auth', '{{base}}/echo?a={{fromScope}}&g={{plainGlobal}}', { header: [{ key: 'Authorization', value: 'Bearer {{password}}' }, { key: 'X-Env-Secret', value: '{{globalKey}}' }] }),
      ],
    }],
    environments: [{ name: 'Staging', values: [
      { key: 'base', value: base, enabled: true },
      { key: 'password', value: BLOB, enabled: true, secret: true },
      { key: 'ordinary', value: 'ordinary-value', enabled: true },
    ] }],
    collectionVariables: { [`col-${label}`]: { fromScope: `scoped-${label}` } },
    globalVariables: { plainGlobal: `global-${label}`, globalKey: BLOB },
    globalVariableMeta: { globalKey: { secret: true } },
  };
}

function makeAppData(base) {
  const dir = makeTmp('apilix-appdata-');
  writeJson(dir, 'workspaces.json', {
    activeWorkspaceId: 'wsb',
    workspaces: [{ id: 'wsa', name: 'Alpha' }, { id: 'wsb', name: 'Beta' }, { id: '../evil', name: 'Evil' }],
  });
  writeJson(dir, 'workspaces/wsa.json', workspaceDoc(base, 'a'));
  writeJson(dir, 'workspaces/wsb.json', workspaceDoc(base, 'b'));
  // never read: snapshots, history, files of workspaces the manifest does not list
  writeJson(dir, 'workspaces/wsa/snapshots/s1.json', workspaceDoc(base, 'snapshot'));
  writeJson(dir, 'workspaces/orphan.json', workspaceDoc(base, 'orphan'));
  writeJson(dir, 'evil.json', workspaceDoc(base, 'evil'));
  return dir;
}

function secretsFile(content, mode = 0o600, dir = makeTmp('apilix-secrets-')) {
  const file = writeJson(dir, 'secrets.json', content);
  fs.chmodSync(file, mode);
  return file;
}

const SECRETS = {
  version: 1,
  environments: [{ workspace: 'Alpha', environment: 'Staging', values: { password: SUPPLIED, ordinary: 'not-applied-value', unknown: 'not-applied-value' } }],
  globals: [{ workspace: 'Alpha', values: { globalKey: GLOBAL_SUPPLIED } }],
};

async function setup(extraArgs = []) {
  const api = await startFakeApi();
  const dir = makeAppData(api.base);
  const s = startServer(['--app-data-dir', dir, ...extraArgs]);
  await s.initialize();
  return { api, dir, s, done: async () => { await s.close(); await api.close(); assert.equal(s.badStdout.length, 0); } };
}

const names = (r) => r.data.collections.map((c) => c.name);

test('app data: lists every workspace of the manifest and nothing else', async () => {
  const { s, done } = await setup();
  try {
    const r = await s.call('list_collections');
    assert.deepEqual(names(r), ['Collection a', 'Collection b']);
    assert.deepEqual(r.data.collections.map((c) => [c.id, c.workspaceName]), [['wsa.json#0', 'Alpha'], ['wsb.json#0', 'Beta']]);
    assert.deepEqual(r.data.environments.map((e) => e.workspaceName), ['Alpha', 'Beta']);
    for (const id of ['orphan.json#0', '../evil.json#0', 'wsa/snapshots/s1.json#0', 'workspaces/wsa.json#0']) {
      const x = await s.call('list_requests', { collection: id });
      assert.equal(x.isError, true, id);
    }
  } finally { await done(); }
});

test('app data: --app-data-workspace (name or id) and --app-data-active-only limit what can be read', async () => {
  for (const [args, expected] of [
    [['--app-data-workspace', 'Alpha'], ['Collection a']],
    [['--app-data-workspace', 'wsb', '--app-data-workspace', 'Alpha'], ['Collection a', 'Collection b']],
    [['--app-data-active-only'], ['Collection b']],
  ]) {
    const { s, done } = await setup(args);
    try {
      const r = await s.call('list_collections');
      assert.deepEqual(names(r), expected, args.join(' '));
      if (!expected.includes('Collection a')) {
        assert.equal((await s.call('list_requests', { collection: 'wsa.json#0' })).isError, true);
      }
    } finally { await done(); }
  }
});

test('app data: an unknown or ambiguous workspace and a folder without manifest stop the server', async () => {
  const dir = makeAppData('http://127.0.0.1:1');
  for (const [args, message] of [
    [['--app-data-dir', dir, '--app-data-workspace', 'Gamma'], /no such workspace/],
    [['--app-data-dir', makeTmp()], /No readable workspaces\.json/],
  ]) {
    const s = startServer(args);
    const { code } = await s.exited;
    assert.equal(code, 2);
    assert.match(s.stderr, message);
  }
});

test('app data: option combinations that are refused', () => {
  for (const [args, message] of [
    [['--app-data-active-only'], /require --app-data/],
    [['--app-data', '--workspace', '.'], /cannot be combined/],
    [['--app-data', '--allow-write'], /refused with --app-data/],
    [['--app-data', '--app-data-active-only', '--app-data-workspace', 'x'], /mutually exclusive/],
    [['--secrets-file', 's.json'], /requires --allow-host/],
    [['--secrets-file', 's.json', '--allow-any-host'], /refused with --allow-any-host/],
    [['--secrets-file', 's.json', '--allow-write', '--no-run'], /refused with --allow-write/],
  ]) assert.throws(() => parseMcpArgs(args), message, args.join(' '));
  assert.deepEqual(parseMcpArgs(['--app-data']).workspaces, []);
  assert.equal(defaultAppDataDir('darwin', '/h'), path.join('/h', 'Library', 'Application Support', 'Apilix'));
});

test('app data: a run applies the app variables and never sends an encrypted secret', async () => {
  const { s, done } = await setup(['--allow-host', '127.0.0.1']);
  try {
    const r = await s.call('run_request', { collection: 'wsa.json#0', request: 'Auth', environment: 'wsa.json#0' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.data.result.resolvedUrl, /a=scoped-a&g=global-a$/);
    assert.deepEqual([...r.data.unresolvedVariables].sort(), ['globalKey', 'password']);
    assert.deepEqual([...r.data.undecryptableSecrets].sort(), ['globalKey', 'password']);
    assert.ok(!r.text.includes(BLOB), 'ciphertext returned');
  } finally { await done(); }
});

test('secrets file: fills declared secrets of the designated workspace only, and masks them everywhere', async () => {
  const { s, done } = await setup(['--allow-host', '127.0.0.1', '--include-credentials', '--secrets-file', secretsFile(SECRETS)]);
  try {
    const run = (ws) => s.call('run_request', { collection: `${ws}.json#0`, request: 'Auth', environment: `${ws}.json#0`, maxBodyBytes: 65536 });
    const a = await run('wsa');
    assert.equal(a.isError, false, a.text);
    assert.equal(a.data.unresolvedVariables, undefined, a.text);
    assert.equal(a.data.undecryptableSecrets, undefined);
    const echoed = JSON.parse(a.data.result.body);
    assert.equal(echoed.seen, 'Bearer <redacted>'); // the real value was sent, and is masked on the way back
    assert.equal(echoed.envSecret, '<redacted>');
    const b = await run('wsb');
    assert.deepEqual([...b.data.undecryptableSecrets].sort(), ['globalKey', 'password']);
    const resource = await s.request('resources/read', { uri: `apilix://environment/${encodeURIComponent('wsa.json#0')}` });
    const everything = a.text + b.text + JSON.stringify(resource) + (await s.call('get_last_results')).text + s.stderr;
    for (const value of [SUPPLIED, GLOBAL_SUPPLIED, BLOB, Buffer.from(SUPPLIED).toString('base64')]) assert.ok(!everything.includes(value), `leaked ${value}`);
    // a non-secret variable is not overridden, and is reported by name only
    const env = JSON.parse(resource.result.contents[0].text);
    assert.equal(env.variables.find((v) => v.key === 'ordinary').value, 'ordinary-value');
    assert.match(s.stderr, /"ordinary" is not a secret variable/);
    assert.match(s.stderr, /"unknown" is not a secret variable/);
  } finally { await done(); }
});

test('secrets file: refused when unsafe, ambiguous or malformed, without echoing its content', async () => {
  const dir = makeAppData('http://127.0.0.1:1');
  const linkDir = makeTmp('apilix-secrets-');
  const link = path.join(linkDir, 'link.json');
  fs.symlinkSync(secretsFile(SECRETS), link);
  const cases = [
    [secretsFile(SECRETS, 0o644), /chmod 600/],
    [link, /symbolic links/],
    [secretsFile(SECRETS, 0o600, dir), /inside a folder exposed/],
    [path.join(linkDir, 'absent.json'), /does not exist/],
    [secretsFile(`{"version":1, ${SUPPLIED}`), /not valid JSON/],
    [secretsFile({ environments: [] }), /"version": 1/],
    [secretsFile({ version: 1, environments: [{ environment: 'Staging', values: { password: 'abc' } }] }), /at least 4 characters/],
    [secretsFile({ version: 1, globals: [{ values: { globalKey: SUPPLIED } }] }), /needs "workspace"/],
    [secretsFile({ version: 1, environments: [{ environment: 'Staging', values: { password: SUPPLIED } }] }), /matches 2 environments/],
  ];
  for (const [file, message] of cases) {
    if (process.platform === 'win32' && /chmod|symbolic/.test(message.source)) continue;
    const s = startServer(['--app-data-dir', dir, '--allow-host', '127.0.0.1', '--secrets-file', file]);
    const { code } = await s.exited;
    assert.equal(code, 2, String(message));
    assert.match(s.stderr, message);
    assert.ok(!s.stderr.includes(SUPPLIED), `value echoed: ${message}`);
  }
});

test('--workspace mode: an encrypted secret is not sent either, and the secrets file applies', async () => {
  const api = await startFakeApi();
  const dir = makeTmp();
  writeJson(dir, 'ws.json', workspaceDoc(api.base, 'a'));
  const args = { collection: 'ws.json#0', request: 'Auth', environment: 'ws.json#0' };
  const plain = startServer(['--workspace', dir, '--allow-host', '127.0.0.1']);
  const filled = startServer(['--workspace', dir, '--allow-host', '127.0.0.1', '--secrets-file', secretsFile({ version: 1, environments: [{ environment: 'Staging', values: { password: SUPPLIED } }] })]);
  try {
    await plain.initialize();
    await filled.initialize();
    const a = await plain.call('run_request', args);
    assert.deepEqual(a.data.undecryptableSecrets, ['password']);
    assert.ok(a.data.unresolvedVariables.includes('password'));
    const b = await filled.call('run_request', args);
    assert.equal(b.data.undecryptableSecrets, undefined, b.text);
    assert.ok(!b.data.unresolvedVariables.includes('password'));
    assert.ok(!b.text.includes(SUPPLIED));
  } finally { await plain.close(); await filled.close(); await api.close(); }
});

test('host check: app globals and collection variables are part of the baseline agent variables may not override', () => {
  const { findHostOverride } = require('../src/model');
  const collection = { info: { name: 'c' }, item: [get('R', '{{base}}/x')] };
  for (const stored of [{ globals: { base: 'http://a.test' } }, { scopeVariables: { base: 'http://a.test' } }]) {
    const hit = findHostOverride(collection, { ...stored, variables: { base: 'http://evil.test' } });
    assert.equal(hit.from, 'a.test');
    assert.equal(hit.to, 'evil.test');
    assert.equal(findHostOverride(collection, stored), null);
  }
});
