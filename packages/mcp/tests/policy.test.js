'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/policy');
const { parseMcpArgs } = require('../src/args');

const ws = (id, name, ambiguousName = false) => ({ id, name, ambiguousName });
const flags = (argv) => parseMcpArgs(argv, '/tmp');
const fromFlags = (argv) => P.policyFromFlags(flags(argv));
const rights = (policy, w) => Object.fromEntries(Object.entries(P.rightsFor(policy, w)).map(([f, s]) => [f, [...s].sort()]));

test('default policy: read requests, environments, docs and run results; nothing else', () => {
  const p = fromFlags([]);
  assert.deepEqual(rights(p, ws('a', 'A')), { requests: ['read'], flows: ['read'], environments: ['read'], docs: ['read'], runner: ['read'] });
  assert.equal(P.can(p, ws('a', 'A'), 'requests', 'write'), false);
  assert.equal(P.grantsAnywhere(p, 'runner', 'execute'), false);
});

test('legacy flags are shortcuts of the policy', () => {
  const p = fromFlags(['--allow-host', 'api.example.com']);
  assert.equal(P.can(p, ws('a', 'A'), 'runner', 'execute'), true);
  assert.deepEqual(p.allowHosts, ['api.example.com']);
  const w = fromFlags(['--allow-write']);
  assert.equal(P.can(w, ws('a', 'A'), 'requests', 'write'), true);
  assert.equal(P.can(w, ws('a', 'A'), 'requests', 'read'), true);
});

test('--allow grants globally; --allow-in grants for one workspace only', () => {
  const p = fromFlags(['--allow-in', 'Test', 'requests:write']);
  assert.equal(P.can(p, ws('t1', 'Test'), 'requests', 'write'), true);
  assert.equal(P.can(p, ws('t1', 'Test'), 'requests', 'read'), true, 'the workspace block starts from the global rights');
  assert.equal(P.can(p, ws('d1', 'Default'), 'requests', 'write'), false);
  assert.equal(P.grantsAnywhere(p, 'requests', 'write'), true);
});

test('a workspace block replaces the global rights of the features it names, by name or by id', () => {
  const p = P.parsePolicyFile({
    global: { requests: ['read'], docs: [] },
    workspaces: { Test: { requests: ['read', 'write', 'delete'] }, w9: { requests: [] } },
  });
  assert.equal(P.can(p, ws('t1', 'Test'), 'requests', 'delete'), true);
  assert.equal(P.can(p, ws('t1', 'Test'), 'docs', 'read'), false, 'global "docs": [] denies it');
  assert.equal(P.can(p, ws('w9', 'Nine'), 'requests', 'read'), false, 'a block by id can close a workspace');
  assert.equal(P.can(p, ws('x', 'Other'), 'requests', 'read'), true);
});

test('a name shared by several workspaces never matches a block by name; the id still does', () => {
  const p = P.parsePolicyFile({ workspaces: { Test: { requests: ['read', 'write'] }, t2: { requests: ['read', 'write'] } } });
  assert.equal(P.can(p, ws('t1', 'Test', true), 'requests', 'write'), false);
  assert.equal(P.can(p, ws('t2', 'Test', true), 'requests', 'write'), true);
});

test('execute is independent of read', () => {
  const p = P.parsePolicyFile({ global: { requests: [], runner: { rights: ['execute'], allowHosts: ['api.example.com'] } } });
  assert.equal(P.can(p, ws('a', 'A'), 'runner', 'execute'), true);
  assert.equal(P.can(p, ws('a', 'A'), 'requests', 'read'), false);
  assert.deepEqual(P.validate(p).warnings, []);
});

test('--read-only keeps read rights only, and refuses to be mixed with a grant', () => {
  const p = fromFlags(['--read-only']);
  assert.deepEqual(rights(p, ws('a', 'A')), { requests: ['read'], flows: ['read'], environments: ['read'], docs: ['read'], runner: ['read'] });
  assert.throws(() => fromFlags(['--read-only', '--allow-write']), /--read-only cannot be combined/);
  assert.throws(() => fromFlags(['--read-only', '--allow', 'requests:write']), /--read-only cannot be combined/);
  assert.throws(() => fromFlags(['--read-only', '--allow-host', 'a.example.com']), /--read-only cannot be combined/);
});

test('write without read is refused; delete does not need write', () => {
  assert.throws(() => P.validate(P.parsePolicyFile({ global: { requests: ['write'] } })), /write without read/);
  assert.doesNotThrow(() => P.validate(P.parsePolicyFile({ global: { requests: ['read', 'delete'] } })));
  assert.throws(() => P.validate(P.parsePolicyFile({ workspaces: { Test: { environments: ['write'] } } })), /workspace "Test".*write without read/);
});

test('write + execute is refused per scope unless the unsafe flag is given', () => {
  const doc = { global: { requests: ['read', 'write'], runner: { rights: ['execute'], allowHosts: ['api.example.com'] } } };
  assert.throws(() => P.validate(P.parsePolicyFile(doc)), /write together with execute is refused/);
  assert.doesNotThrow(() => P.validate(P.parsePolicyFile(doc), { unsafeAllowWriteAndRun: true }));
  // write in one workspace, run in another: no scope has both
  const split = { global: { runner: { rights: ['execute'], allowHosts: ['api.example.com'] } }, workspaces: { Scratch: { requests: ['read', 'write'], runner: [] } } };
  assert.doesNotThrow(() => P.validate(P.parsePolicyFile(split)));
  // ... but the same workspace with both is refused
  const same = { global: { runner: { rights: ['execute'], allowHosts: ['api.example.com'] } }, workspaces: { Scratch: { requests: ['read', 'write'] } } };
  assert.throws(() => P.validate(P.parsePolicyFile(same)), /workspace "Scratch"/);
  assert.throws(() => P.validate(fromFlags(['--allow', 'requests:write', '--allow-host', 'a.example.com'])), /write together with execute/);
});

test('environments:write with execute is only a warning', () => {
  const p = P.parsePolicyFile({ global: { environments: ['read', 'write'], runner: { rights: ['execute'], allowHosts: ['a.example.com'] } } });
  const { warnings } = P.validate(p);
  assert.ok(warnings.some((w) => /environments:write together with execute/.test(w)));
});

test('execute needs hosts; hosts need execute; any-host excludes a host list', () => {
  assert.throws(() => P.validate(P.parsePolicyFile({ global: { runner: ['execute'] } })), /needs the hosts/);
  assert.throws(() => P.validate(P.parsePolicyFile({ global: { runner: { rights: ['read'], allowHosts: ['a.example.com'] } } })), /nothing grants runner:execute/);
  assert.throws(() => P.validate(P.parsePolicyFile({ global: { runner: { rights: ['execute'], allowHosts: ['a.example.com'], allowAnyHost: true } } })), /mutually exclusive/);
  assert.throws(() => P.parsePolicyFile({ workspaces: { T: { runner: { rights: ['execute'], allowHosts: ['a.example.com'] } } } }), /only accepted in "global"/);
});

test('--app-data refuses every mutating right', () => {
  assert.throws(() => P.validate(P.parsePolicyFile({ global: { requests: ['read', 'write'] } }), { appData: true }), /refused with --app-data/);
  assert.throws(() => P.validate(P.parsePolicyFile({ global: { workspaces: ['read', 'create'] } }), { appData: true }), /workspaces:create is refused/);
  assert.doesNotThrow(() => P.validate(P.parsePolicyFile({ global: { runner: { rights: ['execute'], allowHosts: ['a.example.com'] } } }), { appData: true }));
});

test('policy file: unknown keys, features and rights are refused', () => {
  assert.throws(() => P.parsePolicyFile([]), /JSON object/);
  assert.throws(() => P.parsePolicyFile({ globl: {} }), /unknown top-level key/);
  assert.throws(() => P.parsePolicyFile({ global: { cookies: ['read'] } }), /unknown feature "cookies"/);
  assert.throws(() => P.parsePolicyFile({ global: { docs: ['write'] } }), /not a right of "docs"/);
  assert.throws(() => P.parsePolicyFile({ global: { requests: 'read' } }), /list of rights/);
  assert.throws(() => P.parsePolicyFile({ version: 2 }), /version/);
  assert.throws(() => P.parsePolicyFile({ approval: 'maybe' }), /approval/);
  assert.throws(() => P.parsePolicyFile({ global: { requests: { rights: ['read'] } } }), /only "runner" takes an object/);
});

test('approval is on by default and can be turned off or given a timeout', () => {
  assert.deepEqual(P.parsePolicyFile({}).approval, { mode: 'on', timeoutSec: 120 });
  assert.deepEqual(P.parsePolicyFile({ approval: 'off' }).approval.mode, 'off');
  assert.deepEqual(P.parsePolicyFile({ approval: { timeoutSec: 30 } }).approval, { mode: 'on', timeoutSec: 30 });
  assert.equal(fromFlags(['--no-approval']).approval.mode, 'off');
  assert.equal(fromFlags(['--approval-timeout', '60']).approval.timeoutSec, 60);
});

test('rights with no tool yet are reported, not silently accepted', () => {
  const { warnings } = P.validate(P.parsePolicyFile({ global: { databases: ['read', 'execute'], mocks: ['read'] } }));
  assert.ok(!warnings.some((w) => /no tool uses it yet/.test(w)), 'databases:execute has a tool now');
  assert.ok(!P.validate(P.parsePolicyFile({ global: { mocks: ['read', 'execute'] } })).warnings.some((w) => /mocks:execute is accepted/.test(w)), 'mocks:execute has tools now');
  // workspaces, requests and environments now have tools
  assert.deepEqual(P.validate(P.parsePolicyFile({ global: { workspaces: ['read', 'create', 'write', 'delete'], requests: ['read', 'write', 'delete'], environments: ['read', 'write', 'delete'] } })).warnings, []);
});

test('tool visibility follows the rights granted somewhere', () => {
  const none = P.parsePolicyFile({ global: { requests: [], environments: [], docs: [], runner: [] } });
  for (const t of ['list_collections', 'list_requests', 'get_request', 'export_docs', 'get_last_results', 'run_request', 'import_collection']) assert.equal(P.toolVisible(none, t), false, t);
  const execOnly = P.parsePolicyFile({ global: { requests: [], runner: { rights: ['execute'], allowHosts: ['a.example.com'] } } });
  assert.equal(P.toolVisible(execOnly, 'list_requests'), true);
  assert.equal(P.toolVisible(execOnly, 'get_request'), false);
  assert.equal(P.toolVisible(execOnly, 'run_request'), true);
  const docsNoRead = P.parsePolicyFile({ global: { requests: [] } });
  assert.equal(P.toolVisible(docsNoRead, 'export_docs'), false, 'docs derive from requests: both are needed');
  assert.equal(P.toolVisible(none, 'unknown_future_tool'), true);
});

test('flag syntax: --allow, --allow-in, --policy exclusivity', () => {
  assert.deepEqual(flags(['--allow', 'requests:read,write']).grants[0].rights, new Set(['read', 'write']));
  assert.throws(() => flags(['--allow', 'requests']), /expected <feature>:<right>/);
  assert.throws(() => flags(['--allow', 'cookies:read']), /unknown feature/);
  assert.throws(() => flags(['--allow', 'docs:write']), /not a right of "docs"/);
  assert.throws(() => flags(['--allow-in', 'Test']), /requires a workspace and/);
  assert.equal(flags(['--allow-in', 'Test', 'requests:write']).grantsIn[0].workspace, 'Test');
  for (const other of [['--allow', 'requests:write'], ['--allow-write'], ['--read-only'], ['--no-run'], ['--allow-host', 'a.example.com'], ['--no-approval']]) {
    assert.throws(() => flags(['--policy', 'p.json', ...other]), /--policy cannot be combined/, other.join(' '));
  }
  assert.doesNotThrow(() => flags(['--policy', 'p.json', '--run-timeout', '30']));
  assert.doesNotThrow(() => flags(['--policy', 'p.json', '--secrets-file', 's.json']), 'secrets checks wait for the policy');
});

test('toDoc: a policy goes out as a document parsePolicyFile reads back to the same rights', () => {
  const flags = P.policyFromFlags({ allowHosts: ['a.test'], allowAnyHost: false, allowWrite: false, grants: [{ feature: 'databases', rights: new Set(['read']) }], grantsIn: [{ workspace: 'W', feature: 'requests', rights: new Set(['read', 'write']) }] });
  const doc = P.toDoc(flags);
  assert.deepEqual(P.toDoc(P.parsePolicyFile(doc)), doc);
  assert.deepEqual(doc.global.runner, { rights: ['execute', 'read'], allowHosts: ['a.test'] });
  assert.deepEqual(doc.workspaces, { W: { requests: ['read', 'write'] } });
  const nothing = P.denyAll();
  assert.equal(P.grantsAnywhere(nothing, 'requests', 'read'), false);
  const held = { policy: flags };
  P.replaceInPlace(flags, nothing);
  assert.equal(P.grantsAnywhere(held.policy, 'runner', 'execute'), false, 'whoever kept the object sees the new rights');
});
