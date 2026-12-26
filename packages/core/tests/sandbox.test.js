'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScript } = require('../src/script-runtime');
const { createSandbox } = require('../src/sandbox/host');
const { createCodec } = require('../src/sandbox/codec');
const { runMongoScript } = require('../src/sandbox/mongo-script');
const { BSON } = require('mongodb');

const res = { code: 200, status: 'OK', headers: {}, body: '{"a":1}', jsonData: { a: 1 } };
const run = (code, deps = {}, response = res, variables = {}) => runScript(code, response, variables, deps);
const only = (r) => { assert.equal(r.tests.length, 1, JSON.stringify(r.tests)); return r.tests[0]; };

test('the generated bundles match their sources (run `npm run build:sandbox` when this fails)', () => {
  const { fingerprint, BUNDLES } = require('../../../scripts/build-sandbox');
  for (const name of Object.keys(BUNDLES)) {
    const written = /^\/\/ source: (\w+)/m.exec(fs.readFileSync(path.join(__dirname, '../src/sandbox/generated', `${name}.js`), 'utf8'));
    assert.equal(written[1], fingerprint(name), name);
  }
});

test('a script has its API and the language, nothing of the app', async () => {
  const r = await run(`apx.environment.set('names', ['process', 'require', 'module', 'global', 'fetch', 'WebAssembly', 'SharedArrayBuffer', 'Atomics'].filter(n => typeof globalThis[n] !== 'undefined').join());
    apx.environment.set('own', [apx, pm.response, console, crypto.subtle, Buffer.from('x'), new TextEncoder().encode('x'), apx.response.json()].every(v => v instanceof Object));`);
  assert.deepEqual(r.tests, []);
  assert.equal(r.updatedEnvMutations.names, '');
  assert.equal(r.updatedEnvMutations.own, 'true');
});

test('modules cannot be loaded; the word import stays usable', async () => {
  assert.match(only(await run("await import('x');")).error, /import\(\) is not available in scripts/);
  assert.equal(only(await run("// import (old)\nconst o = { import: 1 }; apx.test('CSV import (valid file)', () => apx.expect(o.import).to.equal(1));")).passed, true);
});

test('eval and new Function run code with the API, in their own scope', async () => {
  const r = await run(`const add = eval('function add(a, b) { return a + b; } add');
    const twice = new Function('n', 'return apx.response.json().a * n * 2');
    apx.test('eval', () => apx.expect(add(1, 2)).to.equal(3));
    apx.test('Function', () => apx.expect(twice(4)).to.equal(8));
    apx.test('syntax', () => { let e; try { eval('{{'); } catch (x) { e = x; } apx.expect(e instanceof SyntaxError).to.equal(true); });
    apx.test('thrown value', () => { let e; try { eval('throw 5'); } catch (x) { e = x; } apx.expect(e).to.equal(5); });`);
  assert.deepEqual(r.tests.map(t => t.error), [null, null, null, null]);
});

test('nothing is left from one script to the next', async () => {
  await run("globalThis.left = 1; Array.prototype.left = 1; Object.prototype.left = 1;");
  const r = await run("apx.test('clean', () => apx.expect([typeof left, [].left, ({}).left].join()).to.equal('undefined,,'));");
  assert.equal(only(r).error, null);
  assert.equal({}.left, undefined);
});

test('a script that uses up the stack ends with an error, and the app goes on', async () => {
  const r = await run("function f() { try { f(); } catch (e) { apx.expect(1).to.matchSchema({ type: 'number' }); } } f();", { schemaRegistry: [] });
  assert.ok(r.tests.every(t => t.passed === false));
  assert.equal(only(await run("apx.test('next', () => apx.expect(1).to.matchSchema({ type: 'number' }));")).error, null);
});

test('a script that can never end is reported instead of waited for', async () => {
  assert.match(only(await run('await new Promise(() => {});')).error, /never happens/);
});

test('whatever is thrown is reported', async () => {
  assert.equal(only(await run('throw null;')).error, 'null');
  assert.equal(only(await run("throw 'text';")).error, 'text');
  assert.equal(only(await run("apx.test('t', () => { throw undefined; });")).error, 'undefined');
});

test('crypto, encodings and Buffer', async () => {
  const r = await run(`
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('héllo'));
    apx.environment.set('sig', Buffer.from(sig).toString('hex'));
    apx.environment.set('type', key.type + sig.byteLength + (sig instanceof ArrayBuffer));
    apx.environment.set('valid', await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode('héllo')));
    apx.environment.set('text', new TextDecoder().decode(new Uint8Array([0xc3, 0xa9])) + new TextDecoder('windows-1252').decode(new Uint8Array([0x80])));
    apx.environment.set('url', Buffer.from('a?>é').toString('base64url') + Buffer.from('YT8-w6k', 'base64url').toString());
    apx.environment.set('b64', btoa('é') + atob('w6k='));
    apx.environment.set('uuid', crypto.randomUUID().length);
    apx.environment.set('random', crypto.getRandomValues(new Uint16Array(8)).some(n => n > 0));`);
  assert.deepEqual(r.tests, []);
  const { sig, ...rest } = r.updatedEnvMutations;
  assert.equal(sig, require('node:crypto').createHmac('sha256', 'secret').update('héllo').digest('hex'));
  assert.deepEqual(rest, { type: 'secret32true', valid: 'true', text: 'é€', url: 'YT8-w6ka?>é', b64: 'w6k=é', uuid: '36', random: 'true' });
});

test('database rows keep their types', async () => {
  const dbQueryFn = async (_id, _sql, params) => ({ rows: [{ at: new Date(5), bytes: Buffer.from('ab'), big: 12n, none: undefined, sent: params[0] }] });
  const r = await run(`const { success, rows: [row] } = await apx.db.query('c', 'q', [new Date(7)]);
    apx.test('types', () => apx.expect([success, row.at.getTime(), row.bytes.toString(), row.big === 12n, row.none, row.sent.getTime()].join()).to.equal('true,5,ab,true,,7'));`, { dbQueryFn });
  assert.equal(only(r).error, null);
});

test('a secret changed by a child request goes through the script unseen', async () => {
  const deps = {
    secretKeys: ['token'],
    collectionItems: [{ name: 'login', request: { method: 'GET' } }],
    context: { environment: { token: 'old-value' } },
    executeRequestFn: async () => ({ updatedEnvironment: { token: 'new-value', user: 'ada' }, testResults: [] }),
  };
  const r = await run(`await new Promise(r => apx.executeRequest('login', r));
    apx.test('unseen', () => apx.expect([apx.environment.get('token'), apx.environment.get('user'), JSON.stringify(apx.environment.toObject())].join()).to.equal(',ada,{"user":"ada"}'));`, deps);
  assert.equal(only(r).error, null);
  assert.deepEqual(r.updatedEnvMutations, { token: 'new-value', user: 'ada' });
});

test('codec: what crosses comes back the same', () => {
  const codec = createCodec({ Buffer });
  const back = (v) => codec.unpack(codec.pack(v));
  for (const v of [null, 1, 'é ', true, [1, [2]], { a: { b: [null] } }, undefined, NaN, -0, Infinity, 5n, [undefined], { d: new Date(3), r: /a+/gi }]) assert.deepEqual(back(v), v);
  assert.equal(Object.is(back(-0), -0), true);
  assert.equal(back(new Uint8Array([1, 2]))[1], 2);
  assert.equal(back({ f() {}, x: 1 }).f, undefined);
  for (const text of ['{"__proto__":{"x":1},"a":1}', '{"\\u005f_proto__":{"x":1},"a":1}']) {
    const out = codec.unpack(`J${text}`);
    assert.equal(out.x, undefined);
    assert.deepEqual(Object.keys(out), ['a']);
  }
  assert.equal(codec.unpack('C["o","__proto__",["o","x",1],"a",1]').x, undefined);
  const loop = {}; loop.self = loop;
  assert.throws(() => codec.pack(loop), /refers to itself/);
});

test('mock scripts: request, database and answer', () => {
  const calls = [];
  const sandbox = createSandbox({ kind: 'mock', input: { req: { method: 'GET', query: { n: '2' } } }, now: { mockDb: (name, args) => { calls.push([name, args]); return [1, 2]; } } });
  sandbox.runNow("const l = db.list('k'); respond(201, { n: req.query.n, l }, [{ key: 'X-A', value: 1 }]);", 1000);
  assert.deepEqual(sandbox.finish(), { status: 201, body: '{"n":"2","l":[1,2]}', headers: [{ key: 'X-A', value: '1' }] });
  assert.deepEqual(calls, [['list', ['k']]]);
});

// ─── MongoDB scripts ─────────────────────────────────────────────────────────

function fakeMongo(docs) {
  const log = [];
  const collection = (db) => (name) => ({
    find(filter, options) {
      log.push([db, name, 'find', filter, options]);
      let i = 0;
      const cursor = {
        sort(s) { log.push(['sort', s]); return cursor; },
        limit(n) { docs = docs.slice(0, n); return cursor; },
        toArray: async () => docs,
        hasNext: async () => i < docs.length,
        next: async () => docs[i++] ?? null,
        close: async () => { log.push(['close']); },
      };
      return cursor;
    },
    insertOne: async (doc) => { log.push(['insertOne', doc]); return { acknowledged: true, insertedId: doc._id }; },
    countDocuments: async () => { throw Object.assign(new Error('not allowed'), { code: 13 }); },
  });
  const api = { collection: collection('main'), getSiblingDB: (n) => ({ collection: collection(n) }) };
  return { log, go: (script) => runMongoScript(script, { api, BSON, timeout: 1000 }) };
}

test('MongoDB scripts: filters, types, cursors and results', async () => {
  const id = new BSON.ObjectId('0123456789abcdef01234567');
  const { log, go } = fakeMongo([{ _id: id, at: new Date(1), price: BSON.Decimal128.fromString('1.5') }, { _id: 2 }, { _id: 3 }]);
  const out = await go("(async () => { const d = await db.collection('c').find({ _id: ObjectId.createFromHexString('0123456789abcdef01234567'), n: { $gt: 1 }, t: /x/i }).sort({ a: -1 }).limit(2).toArray(); return { same: d[0]._id.toHexString(), d }; })()");
  assert.equal(out.same, String(id));
  assert.ok(out.d[0]._id instanceof BSON.ObjectId && out.d[0].at instanceof Date);
  assert.equal(String(out.d[0].price), '1.5');
  assert.equal(out.d.length, 2);
  assert.ok(log[0][3]._id instanceof BSON.ObjectId);
  assert.deepEqual([log[0][3].n, String(log[0][3].t), log[1]], [{ $gt: 1 }, '/x/i', ['sort', { a: -1 }]]);
});

test('MongoDB scripts: reading one by one, the `result` variable, another database, a cursor given back', async () => {
  const one = fakeMongo([{ v: 1 }, { v: 2 }]);
  assert.deepEqual(await one.go("(async () => { const got = []; for await (const d of db.getSiblingDB('other').collection('c').find()) got.push(d.v); result = got; })()"), [1, 2]);
  assert.equal(one.log[0][0], 'other');
  assert.deepEqual(one.log.at(-1), ['close']);
  assert.deepEqual(await fakeMongo([{ v: 1 }]).go("db.collection('c').find()"), [{ v: 1 }]);
});

test('MongoDB scripts: inserted documents get their _id, errors keep their message', async () => {
  const { log, go } = fakeMongo([]);
  const out = await go("(async () => { const doc = { a: 1 }; const r = await db.collection('c').insertOne(doc); return [r.insertedId.equals(doc._id), r.acknowledged]; })()");
  assert.deepEqual(out, [true, true]);
  assert.ok(log[0][1]._id instanceof BSON.ObjectId);
  await assert.rejects(go("db.collection('c').countDocuments()"), /not allowed/);
  await assert.rejects(go("db.getSiblingDB('')"), /non-empty database name/);
});
