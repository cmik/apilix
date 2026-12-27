'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { looksEncrypted, holdsCredentials, databaseSlots, syncConfigSlots, workspaceSlots } = require('../src/stored-secrets');

const values = (slots) => slots.map((s) => s.value);
const BLOB = `djEw${'A'.repeat(24)}`;

test('an address holds credentials when it carries a password or a token', () => {
  for (const uri of ['mongodb://u:p@h/db', 'mongodb+srv://u:p%40x@h', 'mongodb://a:1:2@h1:1,h2:2/x', 'redis://:pw@h', 'https://ghp_token@github.com/u/r.git', 'https://h/x?token=abc', 'https://h/x?a=1&sig=z', 'mongodb://h/?authMechanismProperties=AWS_SESSION_TOKEN:z', 'mongodb://u:x{{pw}}@h', ':s3cret@cache.local:6379/0', 'u:p@h:1', BLOB]) assert.ok(holdsCredentials(uri), uri);
  for (const uri of ['mongodb://h:27017/db?retryWrites=true', 'mongodb://u:{{pw}}@h', '{{mongoUri}}', 'https://h/x?token={{t}}', 'https://github.com/u/r.git', 'git@github.com:u/r.git', 'u:{{pw}}@h', 'h:6379', '', undefined, 5]) assert.ok(!holdsCredentials(uri), String(uri));
});

test('database credentials: every type, never a lone variable', () => {
  const databases = [
    { type: 'mysql', username: 'u', password: 'p1' }, { type: 'postgres', password: '{{pw}}' }, { type: 'mssql', password: '' },
    { type: 'mongodb', connectionUri: 'mongodb://u:p2@h', auth: { username: 'u', password: 'p3' } }, { type: 'mongodb', connectionUri: 'mongodb://h' },
    { type: 'dynamodb', accessKeyId: 'AK', secretAccessKey: 's4', sessionToken: 't5' }, null, 'x',
  ];
  const slots = databaseSlots(databases);
  assert.deepEqual(values(slots), ['p1', 'mongodb://u:p2@h', 'p3', 's4', 't5']);
  slots.forEach((s) => s.set('X'));
  assert.equal(databases[0].password, 'X');
  assert.equal(databases[3].auth.password, 'X');
  assert.equal(databases[1].password, '{{pw}}');
  assert.deepEqual(databaseSlots(undefined), []);
});

test('sync settings: the fields of every provider', () => {
  const secret = (config) => values(syncConfigSlots(config));
  assert.deepEqual(secret({ bucket: 'b', region: 'r', prefix: 'p/', accessKeyId: 'AK', secretAccessKey: 'SK' }), ['AK', 'SK']);
  assert.deepEqual(secret({ keyId: 'b', secret: 'S' }), ['S']);
  assert.deepEqual(secret({ remote: 'https://u:t@h/r.git', branch: 'main', username: 'u', token: 'T', authorName: 'A', authorEmail: 'a@b.c' }), ['https://u:t@h/r.git', 'T']);
  assert.deepEqual(secret({ endpoint: 'https://h/w', token: '', remoteWorkspaceId: 'w' }), []);
  assert.deepEqual(secret(null), []);
});

test('workspace: secret variables and databases, odd data ignored', () => {
  const data = {
    environments: [{ values: [{ key: 'a', value: 'v1', secret: true }, { key: 'b', value: 'v2' }, null] }, null],
    globalVariables: { g: 'v3', h: 'v4', constructor: 'v5' }, globalVariableMeta: { g: { secret: true } }, databases: [{ password: 'v6' }],
  };
  assert.deepEqual(values(workspaceSlots(data)), ['v1', 'v3', 'v6']);
  for (const odd of [null, [], { environments: 'x', databases: {} }]) assert.deepEqual(workspaceSlots(odd), []);
  assert.ok(looksEncrypted(BLOB) && !looksEncrypted('djEwshort') && !looksEncrypted(null));
});
