'use strict';

// The server keeps its idle memory low by loading the large libraries on first use. These tests load the modules
// in a fresh process and check which libraries ended up in the module cache.

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const core = file => JSON.stringify(path.join(__dirname, '..', 'core', 'src', file));

function loadedAfter(code, names) {
  const script = `${code};\nconst c = Object.keys(require.cache);\nconsole.log(JSON.stringify(${JSON.stringify(names)}.filter(n => c.some(f => f.split(require('path').sep).join('/').includes('/node_modules/' + n + '/')))));`;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: __dirname, encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop());
}

test('loading the request engine and the script runtime does not load MongoDB or the XML libraries', () => {
  const loaded = loadedAfter(`require(${core('index.js')}); require(${core('script-runtime.js')}); require(${core('mongo-engine.js')}); require(${core('mongo-json.js')})`, ['mongodb', 'xpath', '@xmldom/xmldom']);
  assert.deepStrictEqual(loaded, []);
});

test('the AI and gRPC routes do not load their libraries until used', () => {
  const loaded = loadedAfter(`require(${JSON.stringify(path.join(__dirname, 'ai-routes'))}).createAiRouter({}); require(${JSON.stringify(path.join(__dirname, 'grpc-routes'))})`, ['@grpc/grpc-js', 'protobufjs']);
  assert.deepStrictEqual(loaded, []);
});

test('every @apilix/ai export used by the AI routes exists', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, 'ai-routes.js'), 'utf8');
  const used = [...new Set([...src.matchAll(/\bai\.(\w+)/g)].map(m => m[1]))];
  const ai = require(path.join(__dirname, '..', 'ai', 'src', 'index.js'));
  assert.ok(used.length > 10);
  assert.deepStrictEqual(used.filter(n => ai[n] === undefined), []);
});

test('the lazy engines are loaded when they are used', () => {
  const out = execFileSync(process.execPath, ['-e', `
    const { parseExtendedJson } = require(${core('mongo-json.js')});
    const before = Object.keys(require.cache).some(f => f.includes('/node_modules/mongodb/'));
    parseExtendedJson('{"_id": {"$oid": "507f1f77bcf86cd799439011"}}');
    const after = Object.keys(require.cache).some(f => f.includes('/node_modules/mongodb/'));
    console.log(JSON.stringify({ before, after }));
  `], { cwd: __dirname, encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(out.trim().split('\n').pop()), { before: false, after: true });
});

test('the lazy loaders still work', () => {
  const out = execFileSync(process.execPath, ['-e', `
    const { parseExtendedJson } = require(${core('mongo-json.js')});
    const v = parseExtendedJson('{"_id": {"$oid": "507f1f77bcf86cd799439011"}}');
    const grpc = require(${JSON.stringify(path.join(__dirname, 'grpc-routes'))});
    console.log(JSON.stringify({ oid: String(v._id), hasRoutes: typeof grpc.registerGrpcRoutes }));
  `], { cwd: __dirname, encoding: 'utf8' });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.oid, '507f1f77bcf86cd799439011');
  assert.strictEqual(r.hasRoutes, 'function');
});

test('the simple-git loader returns a callable factory (version 4 exports it as `simpleGit`)', () => {
  const { loadSimpleGit } = require('./simple-git-loader');
  const factory = loadSimpleGit();
  assert.strictEqual(typeof factory, 'function');
  assert.strictEqual(typeof factory(__dirname).listRemote, 'function');
  assert.strictEqual(loadSimpleGit(), factory);
});
