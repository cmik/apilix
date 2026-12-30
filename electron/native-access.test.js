'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeAccess, knownBrowsers, APPROVALS_FILE } = require('./native-access');

function setup({ answers = [], ...more } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-native-'));
  const asked = [];
  const access = createNativeAccess({
    dataDir: () => dir,
    ask: async (q) => { asked.push(q); return answers.shift() ?? false; },
    writeJson: (file, data) => fs.writeFileSync(file, JSON.stringify(data)),
    ...more,
  });
  return { dir, asked, access, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('the page reaches its own files of the data folder, and no other', () => {
  const { dir, access, done } = setup();
  const files = ['settings.json', 'workspaces.json', 'sync-config.json', 'sync-activity.json', 'ai-config.json', 'mcp-journal.json', 'workspaces/a1.json',
    'workspaces/a1/tab-session.json', 'workspaces/a1/history.json', 'workspaces/a1/snapshots/s1.json', 'workspaces-trash/a1-12.json'];
  for (const f of files) assert.equal(access.jsonFile(`${dir}/${f}`), path.join(dir, f));
  for (const f of ['mcp-access.json', 'mcp-channel.json', 'stored-secrets.json', APPROVALS_FILE, 'Local State', 'Cookies', 'workspaces', 'workspaces/a1', 'workspaces/a1/x.txt',
    'workspaces/../mcp-access.json', 'workspaces/a1/../../mcp-access.json', '../x.json', 'workspaces/.x.json', 'workspaces/a/b/c.json']) {
    assert.throws(() => access.jsonFile(`${dir}/${f}`), /may not use/, f);
  }
  for (const bad of ['', null, undefined, {}, '/etc/passwd', `${dir}/settings.json\0`]) assert.throws(() => access.jsonFile(bad));
  done();
});

test('only the folder of one workspace can be deleted, never the data folder', () => {
  const { dir, access, done } = setup();
  assert.equal(access.deletableFolder(`${dir}/workspaces/a1`), path.join(dir, 'workspaces', 'a1'));
  assert.equal(access.deletableFolder(`${dir}/git-sync/workspaces/a1`), path.join(dir, 'git-sync', 'workspaces', 'a1'));
  for (const d of ['', 'workspaces', 'workspaces/', 'workspaces/.', 'workspaces/..', 'git-sync', 'workspaces/a1/snapshots', '..']) assert.throws(() => access.deletableFolder(`${dir}/${d}`), /may not use/, d);
  assert.ok(access.listedFolder(`${dir}/workspaces/a1/snapshots`));
  assert.ok(access.listedFolder(`${dir}/workspaces/a1`));
  for (const d of ['', 'workspaces', 'workspaces/..', 'workspaces/a1/other', 'git-sync/workspaces/a1']) assert.throws(() => access.listedFolder(`${dir}/${d}`), /may not use/, d);
  assert.equal(access.shownFolder(dir), dir);
  done();
});

test('a file or a folder outside is only used when the user picked it', () => {
  const { access, done } = setup();
  const file = path.resolve('/tmp/picked/ca.pem');
  assert.throws(() => access.pickedFile(file), /not picked/);
  access.filePicked(file);
  assert.equal(access.pickedFile(file), file);
  assert.throws(() => access.pickedFile(path.resolve('/tmp/picked/other.pem')), /not picked/);
  access.folderPicked('/tmp/out');
  assert.equal(access.inPickedFolder('/tmp/out/c.json'), path.resolve('/tmp/out/c.json'));
  for (const f of ['/tmp/out/../x.json', '/tmp/out/sub/x.json', '/tmp/x.json', '/tmp/picked/ca.pem']) assert.throws(() => access.inPickedFolder(f), /not picked/, f);
  done();
});

test('a usual browser starts without a question; another program needs one yes, which is remembered', async () => {
  const { dir, asked, access, done } = setup({ answers: [false, true], platform: 'linux' });
  const program = path.join(dir, 'my-browser');
  fs.writeFileSync(program, '');
  await assert.rejects(access.browser(path.join(dir, 'missing')), /not found/);
  await assert.rejects(access.browser('my-browser'), /not found/);
  await assert.rejects(access.browser('./my-browser'), /not found/);
  await assert.rejects(access.browser(program), /not allowed/);
  assert.deepEqual(await Promise.all([access.browser(program), access.browser(program)]), [program, program]);
  assert.equal(asked.length, 2, 'a second click waits for the same question');
  assert.match(asked[0].detail, new RegExp(program));
  await access.browser(program);
  const byName = createNativeAccess({ dataDir: () => dir, ask: async () => false, writeJson() {}, platform: 'linux', env: { PATH: `.${path.delimiter}${dir}` } });
  assert.equal(await byName.browser('my-browser'), program, 'a bare name is looked up in PATH');
  assert.equal(asked.length, 2);
  assert.throws(() => access.jsonFile(path.join(dir, APPROVALS_FILE)), 'the page cannot write the answers');
  assert.ok(knownBrowsers('darwin', {}).includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  assert.ok(knownBrowsers('win32', { ProgramFiles: 'C:\\Program Files' }).includes('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'));
  assert.ok(knownBrowsers('linux', {}).includes('/usr/bin/google-chrome'));
  done();
});

test('the first terminal asks once; a no opens nothing', async () => {
  const { dir, asked, access, done } = setup({ answers: [false, true] });
  await assert.rejects(access.terminal(), /not allowed/);
  await access.terminal();
  await access.terminal();
  assert.equal(asked.length, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, APPROVALS_FILE), 'utf8')), { terminal: true, programs: [] });
  done();
});
