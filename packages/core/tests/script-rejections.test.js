'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The scripts run in a child process: node:test treats any unhandled rejection of its own process as a failure
// of the running test, which is exactly what these scripts provoke.
const DRIVER = `
const { runScript, createScriptContext } = require(process.argv[1]);
const deps = { dbQueryFn: async (id, sql) => { if (/FAIL/.test(sql)) throw new Error('db down'); if (/SLOW/.test(sql)) await new Promise(r => setTimeout(r, 60)); return { rows: [], columns: [], rowCount: 1 }; } };
const cases = JSON.parse(process.argv[2]);
(async () => {
  const out = [];
  for (const code of cases) {
    const r = await runScript(code, { status: 200, headers: {}, body: '' }, {}, deps);
    out.push(r.tests.map(t => [t.name, t.passed, t.error || null]));
  }
  console.log(JSON.stringify(out));
})();
`;

function runScripts(cases) {
  const result = spawnSync(process.execPath, ['-e', DRIVER, path.resolve(__dirname, '../src/script-runtime.js'), JSON.stringify(cases)], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, `the process must survive: ${result.stderr}`);
  return JSON.parse(result.stdout.trim().split('\n').pop());
}

test('a rejected promise nobody listens to is reported as a failed test of the script, and the process lives on', () => {
  const [a, b, c, d] = runScripts([
    "Promise.resolve(1).then(() => { throw new Error('rejected in a then'); });",
    "Promise.reject('plain text');",
    "apx.db.query('c', 'INSERT x').then(o => { throw new Error('after the insert'); });",
    "apx.test('fine', () => {});",
  ]);
  assert.deepEqual(a, [['__ScriptError__', false, 'Unhandled promise rejection: rejected in a then']]);
  assert.deepEqual(b, [['__ScriptError__', false, 'Unhandled promise rejection: plain text']]);
  assert.deepEqual(c, [['__ScriptError__', false, 'Unhandled promise rejection: after the insert']]);
  assert.deepEqual(d, [['fine', true, null]]); // the next script is not affected
});

test('a rejection that is handled stays a normal result', () => {
  const [a, b] = runScripts([
    "Promise.reject(new Error('x')).catch(e => apx.test('caught ' + e.message, () => {}));",
    // a database error is a resolved value ({ success: false }), so catch() is not reached
    "apx.db.query('c', 'FAIL').then(o => apx.test('success is ' + o.success, () => {})).catch(() => apx.test('catch reached', () => {}));",
  ]);
  assert.deepEqual(a, [['caught x', true, null]]);
  assert.deepEqual(b, [['success is false', true, null]]);
});

function runDriver(body) {
  const driver = `const { runScript, createScriptContext } = require(process.argv[1]);
const deps = { dbQueryFn: async (id, sql) => { if (/SLOW/.test(sql)) await new Promise(r => setTimeout(r, 60)); return { rows: [], columns: [], rowCount: 1 }; } };
const res = { status: 200, headers: {}, body: '' };
const names = r => r.tests.map(t => [t.name, t.passed, t.error || null]);
(async () => { ${body} })();`;
  return spawnSync(process.execPath, ['-e', driver, path.resolve(__dirname, '../src/script-runtime.js')], { encoding: 'utf8', timeout: 30000 });
}

test('with several scripts at once, the failure reaches the script that caused it', () => {
  const r = runDriver(`
    const [a, b] = await Promise.all([
      runScript("apx.db.query('c', 'INSERT x').then(() => { throw 'text from A'; });", res, {}, deps),
      runScript("apx.test('B is fine', () => {});", res, {}, deps),
    ]);
    console.log(JSON.stringify([names(a), names(b)]));`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [[['__ScriptError__', false, 'Unhandled promise rejection: text from A']], [['B is fine', true, null]]]);
});

test('collection runs reuse a context: the same report', () => {
  const r = runDriver(`
    const ctx = createScriptContext();
    const a = await runScript("Promise.reject(new Error('in the reused context'));", res, {}, deps, ctx);
    const b = await runScript("apx.test('next', () => {});", res, {}, deps, ctx);
    console.log(JSON.stringify([names(a), names(b)]));`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [[['__ScriptError__', false, 'Unhandled promise rejection: in the reused context']], [['next', true, null]]]);
});

test('a rejection after a slow database call is still reported on its script', () => {
  const r = runDriver(`
    const a = await runScript("apx.db.query('c', 'SLOW').then(() => { throw new Error('too late'); }); ", res, {}, deps);
    console.log(JSON.stringify(names(a)));`);
  assert.equal(r.status, 0, r.stderr);
  // the run waits for the database call it started, so the error is still reported on it
  assert.deepEqual(JSON.parse(r.stdout), [['__ScriptError__', false, 'Unhandled promise rejection: too late']]);
});

test('an unhandled rejection that is not a script\'s still ends the process, as in Node', () => {
  const r = runDriver(`
    await runScript("apx.test('x', () => {});", res, {}, deps);
    Promise.reject(new Error('host bug'));`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /host bug/);
});
