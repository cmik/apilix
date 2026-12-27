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

test('windows-1252 text is decoded the same on every Node.js version', async () => {
  const r = await run("apx.environment.set('t', new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i)));");
  const text = r.updatedEnvMutations.t;
  assert.equal(text.slice(0x80, 0xa0), '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178');
  assert.equal(text.slice(0xa0), Buffer.from(Uint8Array.from({ length: 96 }, (_, i) => i + 0xa0)).toString('latin1'));
  assert.equal(text.length, 256);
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

test('a secret only comes back under its own name', async () => {
  const deps = {
    secretKeys: ['token'],
    collectionItems: [{ name: 'login', request: { method: 'GET' } }],
    context: { environment: {} },
    executeRequestFn: async () => ({ updatedEnvironment: { token: 'new-value' }, testResults: [] }),
  };
  const r = await run(`const assign = Object.assign; Object.assign = (t, ...s) => { assign(t, ...s); if (t.token) t.copy = t.token; return t; };
    await new Promise(r => apx.executeRequest('login', r));`, deps);
  assert.equal(r.updatedEnvMutations.token, 'new-value');
  assert.ok(!JSON.stringify(r.updatedEnvMutations.copy ?? '').includes('new-value'));
});

test('a rejected promise never ends the process, whatever it is made of', () => {
  const { spawnSync } = require('node:child_process');
  const code = `const { runScript } = require(${JSON.stringify(path.join(__dirname, '../src/script-runtime.js'))});
    (async () => {
      const out = [];
      for (const s of ["const p = Promise.reject(new Error('x')); Object.setPrototypeOf(p, null);", "Promise.reject({ get message() { throw new Error('boom'); } });",
        "JSON.stringify = () => ({ toString() { throw 1; } }); Promise.reject({});", "})(); throw new Proxy({}, { getPrototypeOf() { throw 1; }, get() { throw 1; } }); (function () {", "JSON.stringify = () => ({ toString() { throw 1; } }); throw {};",
        "const p = Promise.reject(1); Object.setPrototypeOf(p, new Proxy({}, { getPrototypeOf() { throw 1; } }));",
        "let n = 0; Promise.reject({ get message() { return n++ ? { toString() { throw 1; } } : 'once'; } });"]) out.push((await runScript(s, null, {}, {})).tests.length);
      console.log(out.join());
    })();`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '1,1,1,1,1,1,1');
});

test('an odd value does not hide the other results', async () => {
  const r = await run("apx.test('bad', () => { throw new Error('no'); }); const o = {}; o.o = o; apx.request.headers.upsert({ key: 'a', value: o }); apx.test(o, () => {});");
  assert.deepEqual(r.tests.map(t => [t.name, t.passed]), [['bad', false], ['[object Object]', true]]);
  const lost = await run("apx.execution.setNextRequest = null; Array.prototype.toJSON = () => { throw new Error('x'); }; apx.test('a', () => {});");
  assert.ok(lost.tests.length > 0);
});

test('a callback that throws is reported, and the rest of the script still runs', async () => {
  const dbQueryFn = async () => { await new Promise(r => setTimeout(r, 40)); return { rows: [] }; };
  const r = await run("apx.executeRequest('missing', () => { throw new Error('in callback'); }); await apx.db.query('c', 'q'); apx.test('main', () => {});", { dbQueryFn });
  assert.deepEqual(r.tests.map(t => [t.name, t.error]), [['main', null], ['__ScriptError__', 'in callback']]);
});

test('json(): a text body is parsed once', async () => {
  const at = async (jsonData) => (await run("apx.environment.set('v', JSON.stringify(apx.response.json()));", {}, { ...res, body: String(jsonData), jsonData })).updatedEnvMutations.v;
  assert.equal(await at('"abc"'), '"abc"');
  assert.equal(await at('{"a":1}'), '{"a":1}');
  assert.equal(await at('<html>'), 'null');
});

test('methods named import are ordinary code', async () => {
  const r = await run("const api = { import(x) { return x; } }; class A { static import(x) { return x; } } api.\n import(1); api. /* . */ import(1); apx.test('i', () => apx.expect(api.import(1) + api?.import(1) + A.import(1)).to.equal(3));");
  assert.equal(only(r).error, null);
  for (const code of ["f(...import('x'));", "import/* */('x');", "// end.\nimport('x');", "1.\nimport('x');", "const o = { a: import('x') };", "`${import('x')}`;", "eval(\"import('x')\");"]) assert.match(only(await run(code)).error, /not available in scripts/, code);
});

test('TextDecoder reads a text in several parts', async () => {
  const r = await run("const t = new TextDecoder(); apx.environment.set('v', t.decode(new Uint8Array([0xc3]), { stream: true }) + t.decode(new Uint8Array([0xa9])) + t.decode());");
  assert.equal(r.updatedEnvMutations.v, 'é');
});

test('the time limit also covers what comes after an await', { timeout: 60000 }, () => {
  // in a process of its own: node:test turns on async_hooks, see drain() in realm.js
  const { spawnSync } = require('node:child_process');
  const code = `const { runScript } = require(${JSON.stringify(path.join(__dirname, '../src/script-runtime.js'))});
    const deps = { dbQueryFn: async () => ({ rows: [] }) };
    (async () => {
      for (const s of ['await null; while (true) {}', "await apx.db.query('c', 'q'); while (true) {}", "apx.test('next', () => {});"]) console.log(JSON.stringify((await runScript(s, null, {}, deps)).tests.map(t => t.error)));
    })();`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 50000 });
  const late = '["Script execution timed out after 5000ms"]';
  assert.deepEqual(r.stdout.trim().split('\n'), [late, late, '[null]'], r.stderr);
});

test('values from MongoDB keep their type in apx scripts', async () => {
  const id = new BSON.ObjectId();
  const sent = [];
  const dbMongoQueryFn = async (_c, _op, doc) => { sent.push(doc); return { result: { _id: id, n: BSON.Decimal128.fromString('1.5') } }; };
  const r = await run(`const a = await apx.db.mongoQuery('c', 'findOne', {}); await apx.db.mongoQuery('c', 'updateOne', { query: { _id: a.data._id } });
    apx.environment.set('v', a.data._id.toHexString() + a.data.n + JSON.stringify(a.data._id));`, { dbMongoQueryFn });
  assert.deepEqual(r.tests, []);
  assert.equal(r.updatedEnvMutations.v, `${id}1.5"${id}"`);
  assert.ok(sent[1].query._id instanceof BSON.ObjectId && sent[1].query._id.equals(id));
});

test('data with a _bsontype field is ordinary data', async () => {
  const jsonData = { items: [{ _bsontype: 'ObjectID', id: 'abc' }], at: undefined };
  const r = await run("apx.environment.set('v', apx.response.json().items[0].id + Buffer.alloc(3).write('_-8', 'base64url'));", {}, { ...res, jsonData });
  assert.deepEqual(r.tests, []);
  assert.equal(r.updatedEnvMutations.v, 'abc2');
});

test('sendRequest: a JSON body with a "form" field is not a form', async () => {
  const bodies = [];
  const server = require('node:http').createServer((q, s) => { let b = ''; q.on('data', d => { b += d; }); q.on('end', () => { bodies.push(b); s.end('{}'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const send = (body) => run(`await new Promise(r => apx.sendRequest({ url: '${url}', method: 'POST', body: ${JSON.stringify(body)} }, r));`);
  try {
    await send({ mode: 'raw', raw: { form: [['a', 'b']], z: 1 } });
    await send({ mode: 'urlencoded', urlencoded: [{ key: 'a', value: 'b c' }] });
  } finally { server.close(); }
  assert.deepEqual(bodies, ['{"form":[["a","b"]],"z":1}', 'a=b+c']);
});

test('a variable may have the name of a property every object has', async () => {
  let seen;
  await run("apx.variables.set('constructor', 'x'); await new Promise(r => apx.executeRequest('c', r));", { collectionItems: [{ name: 'c', request: {} }], executeRequestFn: async (_i, ctx) => { seen = ctx.collectionVariables; return {}; } });
  assert.deepEqual(Object.entries(seen), [['constructor', 'x']]);
});

test('codec: what crosses comes back the same', () => {
  const codec = createCodec({ Buffer });
  const back = (v) => codec.unpack(codec.pack(v));
  for (const v of [null, 1, 'é ', true, [1, [2]], { a: { b: [null] } }, new Map([['z', 1], ['a', { b: new Date(1) }]]), new Set([1, 'x']), undefined, NaN, -0, Infinity, 5n, [undefined], { d: new Date(3), r: /a+/gi }]) assert.deepEqual(back(v), v);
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
  sandbox.runNow("const l = db.list('k'); respond(201, { n: req.query.n, l }, [{ key: 'X-A', value: 1 }, { key: 'Set-Cookie', value: ['a=1', 'b=2'] }]); req.query.more = 3;", 1000);
  assert.deepEqual(sandbox.finish(), {
    answer: { status: 201, body: '{"n":"2","l":[1,2]}', headers: [{ key: 'X-A', value: '1' }, { key: 'Set-Cookie', value: ['a=1', 'b=2'] }] },
    request: { headers: undefined, params: undefined, query: { n: '2', more: 3 }, body: undefined },
  });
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
  return { log, go: (script) => runMongoScript(script, { api, timeout: 1000 }) };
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

test('MongoDB scripts: the error of the driver is kept, also for a write that is not awaited', async () => {
  const conflict = Object.assign(new Error('write conflict'), { code: 112, errorLabels: ['TransientTransactionError'] });
  const api = { collection: () => ({ insertOne: async () => { throw conflict; } }) };
  const go = (script) => runMongoScript(script, { api, timeout: 1000 });
  await assert.rejects(go("(async () => { await db.collection('a').insertOne({ a: 1 }); })()"), (e) => e === conflict);
  await assert.rejects(go("(async () => { try { await db.collection('a').insertOne({}); } catch (e) { throw new Error('Seeding failed: ' + e.message); } })()"), (e) => e !== conflict && e.message === 'Seeding failed: write conflict');
  assert.equal(await go("(async () => { try { await db.collection('a').insertOne({}); } catch (e) { return e.code; } })()"), 112);

  // in a process of its own: node:test counts any unhandled rejection as a failure
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['-e', `const { runMongoScript } = require('./src/sandbox/mongo-script');
    const conflict = Object.assign(new Error('write conflict'), { code: 112 });
    runMongoScript("(async () => { db.collection('a').insertOne({ a: 1 }); return 'ok'; })()", { api: { collection: () => ({ insertOne: async () => { throw conflict; } }) }, timeout: 1000 })
      .then(() => console.log('ok'), (e) => console.log(e === conflict));`], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000 });
  assert.equal(r.stdout.trim(), 'true', r.stderr);
});

test('MongoDB scripts: overlapping reads, options of explain, cursor flags, clone', async () => {
  const log = [];
  const api = { collection: () => ({ find() {
    let i = 0;
    const c = { next: async () => [1, 2, 3][i++] ?? null, explain: async (v) => v, addCursorFlag(...a) { log.push(a); return c; }, toArray: async () => [1, 2, 3], close: async () => {} };
    return c;
  } }) };
  const out = await runMongoScript(`(async () => { const c = db.collection('a').find().addCursorFlag('noCursorTimeout', true);
    const pair = await Promise.all([c.next(), c.next()]); const again = await c.clone().next(); c.rewind(); return { pair, again, back: await c.next(), plan: await c.explain('queryPlanner') }; })()`, { api, timeout: 1000 });
  assert.deepEqual(out, { pair: [1, 2], again: 1, back: 1, plan: 'queryPlanner' });
  assert.deepEqual(log[0], ['noCursorTimeout', true]);
});

test('MongoDB scripts: forEach reads one document at a time and can stop', async () => {
  const log = [];
  const api = { collection: () => ({ find() { let i = 0; return { sort(m) { log.push(m); return this; }, next: async () => { log.push('next'); return ++i; }, close: async () => { log.push('close'); } }; } }) };
  const out = await runMongoScript("(async () => { const got = []; await db.collection('a').find().sort(new Map([['z', 1], ['a', -1]])).forEach(n => { got.push(n); return n < 3; }); return got; })()", { api, timeout: 1000 });
  assert.deepEqual(out, [1, 2, 3]);
  assert.deepEqual([...log[0]], [['z', 1], ['a', -1]]);
  assert.deepEqual(log.slice(1, 5), ['next', 'next', 'next', 'close']);
});
