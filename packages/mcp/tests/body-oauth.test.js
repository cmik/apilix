'use strict';

/** upsert_request: GraphQL and form-data bodies, OAuth 2 client credentials. */

const test = require('node:test');
const assert = require('node:assert/strict');
const ops = require('../src/ops');

const start = () => ops.createCollection(ops.emptyWorkspace(), { name: 'API' }).doc;
const put = (doc, request) => ops.upsertRequest(doc, 0, { request: { name: 'r', method: 'POST', url: '{{base}}/x', ...request } });

test('graphql and form-data bodies are stored in the app format', () => {
  const g = put(start(), { body: { mode: 'graphql', query: '{ me { id } }', variables: '{"a":1}' } });
  assert.deepEqual(g.doc.collections[0].item[0].request.body, { mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{"a":1}' } });
  const f = put(g.doc, { body: { mode: 'formdata', fields: [{ key: 'a', value: '1' }, { key: 'b', value: '{{x}}', disabled: true }] } });
  assert.deepEqual(f.doc.collections[0].item[0].request.body.formdata, [{ key: 'a', value: '1', type: 'text' }, { key: 'b', value: '{{x}}', type: 'text', disabled: true }]);
  assert.throws(() => put(start(), { body: { mode: 'graphql' } }), /body\.query/);
  assert.throws(() => put(start(), { body: { mode: 'graphql', query: '{ a }', variables: '{ nope' } }), /not valid JSON/);
});

test('form-data file fields are refused', () => {
  assert.throws(() => put(start(), { body: { mode: 'formdata', fields: [{ key: 'f', type: 'file', src: '/etc/passwd' }] } }), /file fields cannot be set/);
});

test('a file body carries its content, never a path', () => {
  const r = put(start(), { body: { mode: 'file', base64: Buffer.from('hello').toString('base64') } });
  assert.deepEqual(r.doc.collections[0].item[0].request.body, { mode: 'file', raw: 'aGVsbG8=' });
  assert.throws(() => put(start(), { body: { mode: 'file', base64: '/home/user/key.pem' } }), /base64/);
  assert.throws(() => put(start(), { body: { mode: 'file', base64: 'A' } }), /base64/); // does not decode to what it says
  assert.throws(() => put(start(), { body: { mode: 'file', base64: Buffer.alloc(1048577).toString('base64') } }), /base64/);
  assert.equal(put(start(), { body: { mode: 'file', base64: Buffer.alloc(1048576).toString('base64') } }).doc.collections[0].item[0].request.body.mode, 'file');
});

test('oauth2 client credentials: the secret must be a variable, and it is a sensitive change', () => {
  const auth = { type: 'oauth2', tokenUrl: '{{base}}/token', clientId: 'app', clientSecret: '{{clientSecret}}', scopes: ['read'] };
  const r = put(start(), { auth });
  assert.equal(r.sensitive, true);
  assert.deepEqual(r.doc.collections[0].item[0].request.auth, { type: 'oauth2', oauth2: { grantType: 'client_credentials', tokenUrl: '{{base}}/token', clientId: 'app', clientSecret: '{{clientSecret}}', scopes: ['read'] } });
  assert.throws(() => put(start(), { auth: { ...auth, clientSecret: 'literalSecret_123456' } }), /\{\{variable\}\} reference/);
  assert.throws(() => put(start(), { auth: { ...auth, grantType: 'authorization_code' } }), /client_credentials/);
  assert.throws(() => put(start(), { auth: { ...auth, tokenUrl: '' } }), /tokenUrl/);
  // collections and folders take it too
  const c = ops.updateCollection(start(), 0, { auth });
  assert.equal(c.doc.collections[0].auth.type, 'oauth2');
});
