'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ops = require('../src/ops');

const fresh = () => ops.emptyWorkspace();
const withCollection = () => ops.createCollection(fresh(), { name: 'API' }).doc;

test('createCollection: adds a collection, refuses a duplicate name, leaves the input untouched', () => {
  const start = fresh();
  const r = ops.createCollection(start, { name: ' API ', description: 'd' });
  assert.equal(start.collections.length, 0);
  assert.equal(r.doc.collections[0].info.name, 'API');
  assert.ok(r.doc.collections[0]._id);
  assert.match(r.doc.collections[0].info.schema, /collection\/v2\.1\.0/);
  assert.deepEqual(r.changes, ['+ collection "API"']);
  assert.throws(() => ops.createCollection(r.doc, { name: 'API' }), /already exists/);
  assert.throws(() => ops.createCollection(start, { name: '' }), /1 to 200/);
});

test('upsertRequest: creates, then updates the same request by name, keeping what is not touched', () => {
  const a = ops.upsertRequest(withCollection(), 0, { request: { name: 'List', method: 'get', url: '{{base}}/users', headers: [{ key: 'X-Trace', value: '1' }] } });
  assert.equal(a.created, true);
  const item = a.doc.collections[0].item[0];
  assert.equal(item.request.method, 'GET');
  assert.equal(item.request.url.raw, '{{base}}/users');
  item.response = [{ name: 'OK' }]; // a saved example must survive an update
  const b = ops.upsertRequest(a.doc, 0, { request: { name: 'list', description: 'd' } });
  assert.equal(b.created, false);
  assert.equal(b.doc.collections[0].item.length, 1);
  assert.deepEqual(b.doc.collections[0].item[0].response, [{ name: 'OK' }]);
  assert.equal(b.doc.collections[0].item[0].request.url.raw, '{{base}}/users');
  assert.equal(b.ref, a.ref);
});

test('upsertRequest: sensitive changes are flagged (url, auth, scripts, credential headers), others are not', () => {
  const base = withCollection();
  const flag = (request) => ops.upsertRequest(base, 0, { request: { name: 'R', ...request } }).sensitive;
  assert.equal(flag({ method: 'POST' }), false);
  assert.equal(flag({ description: 'x' }), false);
  assert.equal(flag({ body: { mode: 'raw', raw: '{}' } }), false);
  assert.equal(flag({ headers: [{ key: 'X-Trace', value: '1' }] }), false);
  assert.equal(flag({ headers: [{ key: 'authorization', value: 'Bearer x' }] }), true);
  assert.equal(flag({ url: 'http://x' }), true);
  assert.equal(flag({ auth: { type: 'bearer', token: '{{token}}' } }), true);
  assert.equal(flag({ scripts: { test: 'apx.test("x", () => {})' } }), true);
});

test('upsertRequest: scripts and auth are written in the Postman shape, and an empty script removes the event', () => {
  const a = ops.upsertRequest(withCollection(), 0, { request: { name: 'R', scripts: { prerequest: 'a\nb', test: 't' }, auth: { type: 'bearer', token: '{{token}}' } } });
  const item = a.doc.collections[0].item[0];
  assert.deepEqual(item.event.map((e) => e.listen).sort(), ['prerequest', 'test']);
  assert.deepEqual(item.event.find((e) => e.listen === 'prerequest').script.exec, ['a', 'b']);
  assert.deepEqual(item.request.auth, { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] });
  const b = ops.upsertRequest(a.doc, 0, { ref: a.ref, request: { scripts: { prerequest: '', test: '' } } });
  assert.equal(b.doc.collections[0].item[0].event, undefined);
});

test('upsertRequest: folders by path, unknown parent and bad input are refused', () => {
  const f = ops.upsertFolder(withCollection(), 0, { name: 'Users' });
  const g = ops.upsertFolder(f.doc, 0, { parent: 'Users', name: 'Admin' });
  const r = ops.upsertRequest(g.doc, 0, { parent: 'Users/Admin', request: { name: 'Get' } });
  assert.equal(r.doc.collections[0].item[0].item[0].item[0].name, 'Get');
  assert.match(r.changes[0], /Users\/Admin\/Get/);
  assert.throws(() => ops.upsertRequest(g.doc, 0, { parent: 'Nope', request: { name: 'x' } }), /No folder matches/);
  assert.throws(() => ops.upsertRequest(g.doc, 0, { request: { name: 'x', method: 'GE T' } }), /HTTP method/);
  assert.throws(() => ops.upsertRequest(g.doc, 0, { request: { name: 'x', body: { mode: 'binary' } } }), /body must be/);
  assert.throws(() => ops.upsertRequest(g.doc, 5, { request: { name: 'x' } }), /No such collection/);
});

test('moveItem: moves, refuses a cycle and a name clash; deleteItem removes', () => {
  let doc = withCollection();
  doc = ops.upsertFolder(doc, 0, { name: 'A' }).doc;
  doc = ops.upsertFolder(doc, 0, { parent: 'A', name: 'B' }).doc;
  doc = ops.upsertRequest(doc, 0, { request: { name: 'Ping' } }).doc;
  const m = ops.moveItem(doc, 0, { ref: 'Ping', toParent: 'A/B' });
  assert.equal(m.doc.collections[0].item.length, 1);
  assert.equal(m.doc.collections[0].item[0].item[0].item[0].name, 'Ping');
  assert.throws(() => ops.moveItem(doc, 0, { ref: 'A', toParent: 'A/B' }), /into itself/);
  const twice = ops.upsertRequest(m.doc, 0, { request: { name: 'Ping' } }).doc;
  assert.throws(() => ops.moveItem(twice, 0, { ref: 'Ping', toParent: 'A/B' }), /already exists in the destination/);
  const d = ops.deleteItem(m.doc, 0, { ref: 'A/B/Ping' });
  assert.equal(d.doc.collections[0].item[0].item[0].item.length, 0);
  assert.deepEqual(d.changes, ['- request "A/B/Ping"']);
});

test('environments: create, merge by name, secrets are declared empty and never written or cleared', () => {
  const a = ops.upsertEnvironment(fresh(), { name: 'Local', set: [{ key: 'base', value: 'http://x' }, { key: 'token', secret: true }] });
  assert.equal(a.created, true);
  assert.deepEqual(a.doc.environments[0].values, [
    { key: 'base', value: 'http://x', enabled: true },
    { key: 'token', value: '', enabled: true, secret: true },
  ]);
  assert.ok(a.changes.some((c) => /secret, empty/.test(c)));
  assert.equal(a.sensitive, true);
  const b = ops.upsertEnvironment(a.doc, { index: 0, set: [{ key: 'base', value: 'http://y' }] });
  assert.equal(b.doc.environments[0].values[0].value, 'http://y');
  assert.equal(b.doc.environments.length, 1);
  // the operator types the secret in the app
  b.doc.environments[0].values[1].value = 'S3CRET';
  assert.throws(() => ops.upsertEnvironment(b.doc, { index: 0, set: [{ key: 'token', value: 'x' }] }), /typed by the operator/);
  assert.throws(() => ops.upsertEnvironment(b.doc, { index: 0, set: [{ key: 'token', secret: false }] }), /cannot be cleared/);
  assert.throws(() => ops.upsertEnvironment(b.doc, { index: 0, unset: ['token'] }), /cannot be removed/);
  assert.throws(() => ops.upsertEnvironment(fresh(), { name: 'E', set: [{ key: 'k', value: 'v', secret: true }] }), /typed by the operator/);
  // the masked placeholder never overwrites anything
  const same = ops.upsertEnvironment(b.doc, { index: 0, set: [{ key: 'base', value: ops.PLACEHOLDER }] });
  assert.equal(same.doc.environments[0].values[0].value, 'http://y');
  assert.equal(b.doc.environments[0].values[1].value, 'S3CRET');
});

test('environments: no value is echoed in the change summary', () => {
  const r = ops.upsertEnvironment(fresh(), { name: 'E', set: [{ key: 'password', value: 'hunter2-hunter2' }] });
  assert.ok(!JSON.stringify(r.changes).includes('hunter2'));
});

test('deleteEnvironment refuses an environment that holds secrets', () => {
  const a = ops.upsertEnvironment(fresh(), { name: 'E', set: [{ key: 'k', secret: true }] });
  assert.throws(() => ops.deleteEnvironment(a.doc, 0), /holds secret variables/);
  const b = ops.upsertEnvironment(fresh(), { name: 'E', set: [{ key: 'k', value: 'v' }] });
  assert.equal(ops.deleteEnvironment(b.doc, 0).doc.environments.length, 0);
});

test('collection variables: set, unset, secrets stay secret', () => {
  let doc = withCollection();
  doc = ops.setCollectionVariables(doc, 0, { set: [{ key: 'baseUrl', value: 'http://x' }, { key: 'key', secret: true }] }).doc;
  assert.deepEqual(doc.collections[0].variable, [
    { key: 'baseUrl', value: 'http://x', type: 'string' },
    { key: 'key', value: '', type: 'secret' },
  ]);
  assert.throws(() => ops.setCollectionVariables(doc, 0, { set: [{ key: 'key', value: 'x' }] }), /typed by the operator/);
  assert.throws(() => ops.setCollectionVariables(doc, 0, { unset: ['key'] }), /cannot be removed/);
  const u = ops.setCollectionVariables(doc, 0, { unset: ['baseUrl'] }).doc;
  assert.deepEqual(u.collections[0].variable.map((v) => v.key), ['key']);
});

test('globals: set, declare secret, refuse to write or remove a secret', () => {
  let doc = ops.setGlobals(fresh(), { set: { region: 'eu' }, secrets: ['apiKey'] }).doc;
  assert.deepEqual(doc.globalVariables, { region: 'eu', apiKey: '' });
  assert.deepEqual(doc.globalVariableMeta, { apiKey: { secret: true } });
  assert.throws(() => ops.setGlobals(doc, { set: { apiKey: 'x' } }), /typed by the operator/);
  assert.throws(() => ops.setGlobals(doc, { unset: ['apiKey'] }), /cannot be removed/);
  assert.throws(() => ops.setGlobals(doc, { set: { a: 'x' }, secrets: ['a'] }), /without a value/);
  doc = ops.setGlobals(doc, { unset: ['region'] }).doc;
  assert.deepEqual(Object.keys(doc.globalVariables), ['apiKey']);
});

test('deleteCollection removes its variables entry; revisionOf changes with content only', () => {
  let doc = withCollection();
  doc.collectionVariables[doc.collections[0]._id] = { a: '1' };
  const r = ops.revisionOf(doc);
  assert.equal(ops.revisionOf(structuredClone(doc)), r);
  const d = ops.deleteCollection(doc, 0).doc;
  assert.deepEqual(d.collectionVariables, {});
  assert.notEqual(ops.revisionOf(d), r);
});

test('limits: too many variables in one call', () => {
  const set = Array.from({ length: 1001 }, (_, i) => ({ key: `k${i}`, value: 'v' }));
  assert.throws(() => ops.upsertEnvironment(fresh(), { name: 'E', set }), /At most 1000/);
});

test('moveItem and copyItem across collections: sensitive only when what is inherited changes', () => {
  const base = () => ({
    collections: [
      { _id: 'a', info: { name: 'Open' }, item: [{ id: 'f', name: 'F', item: [{ id: 'r', name: 'r', request: { method: 'GET' }, response: [{ name: 'saved' }] }] }] },
      { _id: 'b', info: { name: 'Private' }, auth: { type: 'bearer' }, item: [] },
      { _id: 'c', info: { name: 'Plain' }, item: [] },
    ],
    environments: [],
  });
  const plain = ops.moveItem(base(), 0, { ref: 'F', toIndex: 2 });
  assert.equal(plain.sensitive, false);
  assert.equal(plain.doc.collections[0].item.length, 0);
  assert.equal(plain.doc.collections[2].item[0].item[0].id, 'r', 'ids are kept');
  assert.equal(ops.moveItem(base(), 0, { ref: 'F', toIndex: 1 }).sensitive, true);
  const saved = base();
  saved.collections[2].auth = { type: 'noauth' };
  saved.collections[2].event = [{ listen: 'test', script: { exec: [''] } }];
  assert.equal(ops.moveItem(saved, 0, { ref: 'F', toIndex: 2 }).sensitive, false, 'noauth and empty scripts pass nothing on');

  const copy = ops.copyItem(base(), 0, { ref: 'F' });
  const [original, made] = copy.doc.collections[0].item;
  assert.equal(made.name, 'F copy');
  assert.notEqual(made.id, original.id);
  assert.notEqual(made.item[0].id, 'r');
  assert.deepEqual(made.item[0].response, [{ name: 'saved' }]);
  assert.equal(copy.sensitive, true);
  assert.equal(ops.copyItem(copy.doc, 0, { ref: 'f' }).doc.collections[0].item[2].name, 'F copy 2');
  assert.throws(() => ops.copyItem(base(), 0, { ref: 'F', name: 'F' }), /already exists/);
});

test('collection and folder auth and scripts are sensitive and say when they replace one', () => {
  const base = () => ({ collections: [{ _id: 'a', info: { name: 'A' }, item: [{ id: 'f', name: 'F', item: [] }] }], environments: [] });
  const first = ops.upsertFolder(base(), 0, { ref: 'f', scripts: { test: 'one()' }, auth: { type: 'bearer', token: '{{t}}' } });
  assert.equal(first.sensitive, true);
  assert.equal(first.doc.collections[0].item[0].auth.type, 'bearer');
  assert.deepEqual(first.changes, ['~ folder "F": auth, test script']);
  const again = ops.upsertFolder(first.doc, 0, { ref: 'f', scripts: { test: '' } });
  assert.deepEqual(again.changes, ['~ folder "F": test script (replaces the existing one)']);
  assert.equal(again.doc.collections[0].item[0].event, undefined);
  assert.equal(ops.upsertFolder(base(), 0, { ref: 'f', description: 'd' }).sensitive, false);
  const col = ops.updateCollection(base(), 0, { auth: { type: 'basic', username: '{{u}}', password: '{{p}}' } });
  assert.equal(col.sensitive, true);
  assert.equal(col.doc.collections[0].auth.type, 'basic');
});

test('upsertRequests applies all or nothing, and refuses two entries for one request', () => {
  const base = { collections: [{ _id: 'a', info: { name: 'A' }, item: [] }], environments: [] };
  const done = ops.upsertRequests(base, 0, { requests: [{ request: { name: 'one', url: '{{u}}/1' } }, { request: { name: 'two' } }] });
  assert.deepEqual(done.doc.collections[0].item.map((i) => i.name), ['one', 'two']);
  assert.equal(done.results.length, 2);
  assert.equal(done.sensitive, true);
  assert.equal(base.collections[0].item.length, 0, 'the input is not modified');
  assert.throws(() => ops.upsertRequests(base, 0, { requests: [{ request: { name: 'one' } }, { request: { name: 'x', method: '!!' } }] }), /requests\[1\].*Nothing was changed/);
  assert.throws(() => ops.upsertRequests(base, 0, { requests: [{ request: { name: 'one' } }, { request: { name: 'ONE' } }] }), /same request as requests\[0\]/);
  assert.throws(() => ops.upsertRequests(base, 0, { requests: Array.from({ length: 26 }, (_, i) => ({ request: { name: `r${i}` } })) }), /1 to 25/);
});
