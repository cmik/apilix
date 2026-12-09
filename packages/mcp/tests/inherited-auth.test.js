'use strict';

/** Agent runs send the authentication a request inherits from its folder or collection, as the app does. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./client');
const { makeTmp, writeJson } = require('./fixtures');
const { startFakeApi } = require('./fake-server');

const TOKEN = 'inheritedToken_7a6b5c4d';
const bearer = (value) => ({ type: 'bearer', bearer: [{ key: 'token', value, type: 'string' }] });
const ok = (r) => { assert.equal(r.isError, false, r.text); return r.data; };

async function run(api, collection, request) {
  const dir = makeTmp('apilix-auth-');
  writeJson(dir, 'c.json', { info: { name: 'C', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, ...collection });
  const s = startServer(['--workspace', dir, '--allow', 'requests:read', '--allow', 'runner:execute', '--allow-host', '127.0.0.1']);
  try {
    await s.initialize();
    const r = await s.call('run_request', { collection: 'c.json', request });
    return { r, sent: api.lastHeaders && api.lastHeaders.authorization };
  } finally { await s.close(); }
}

test('the nearest folder wins over the collection; "inherit" counts as unset, "noauth" stops it', async () => {
  const api = await startFakeApi();
  const get = (name, extra = {}) => ({ name, request: { method: 'GET', url: { raw: `${api.base}/echo` }, header: [], ...extra } });
  const collection = {
    auth: bearer('collectionToken_111'),
    item: [
      get('root'),
      { name: 'F', auth: bearer(TOKEN), item: [get('in folder'), get('says inherit', { auth: { type: 'inherit' } }), get('own', { auth: bearer('ownToken_22222222') }), get('none', { auth: { type: 'noauth' } })] },
      { name: 'Closed', auth: { type: 'noauth' }, item: [get('blocked')] },
    ],
  };
  try {
    const expected = { root: 'Bearer collectionToken_111', 'F/in folder': `Bearer ${TOKEN}`, 'F/says inherit': `Bearer ${TOKEN}`, 'F/own': 'Bearer ownToken_22222222', 'F/none': null, 'Closed/blocked': null };
    for (const [request, header] of Object.entries(expected)) {
      const { r, sent } = await run(api, collection, request);
      ok(r);
      assert.equal(sent ?? null, header, request);
      assert.ok(!r.text.includes(TOKEN) && !r.text.includes('collectionToken_111'), `${request}: a token reached the agent`);
    }
  } finally { await api.close(); }
});

test('an inherited OAuth 2 token address is held to the allowed hosts', async () => {
  const api = await startFakeApi();
  const collection = {
    auth: { type: 'oauth2', oauth2: { grantType: 'client_credentials', tokenUrl: 'http://elsewhere.invalid/token', clientId: 'id', clientSecret: 'clientSecret_abcdef' } },
    item: [{ name: 'r', request: { method: 'GET', url: { raw: `${api.base}/echo` }, header: [] } }],
  };
  try {
    const { r } = await run(api, collection, 'r');
    assert.match(r.text, /Blocked by --allow-host|not allowed/, r.text);
    assert.ok(!r.text.includes('clientSecret_abcdef'));
  } finally { await api.close(); }
});
