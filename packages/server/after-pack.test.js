'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const afterPack = require('../../scripts/after-pack.js');

const { binaryTarget } = afterPack;

function machO(cpu) { const b = Buffer.alloc(64); b.writeUInt32LE(0xfeedfacf, 0); b.writeUInt32LE(cpu, 4); return b; }
function elf(machine) { const b = Buffer.alloc(64); b.writeUInt32BE(0x7f454c46, 0); b.writeUInt16LE(machine, 18); return b; }
function pe(machine) { const b = Buffer.alloc(160); b.write('MZ', 0, 'latin1'); b.writeUInt32LE(128, 0x3c); b.write('PE\0\0', 128, 'latin1'); b.writeUInt16LE(machine, 132); return b; }
const X64 = 0x01000007, ARM64 = 0x0100000c;

const made = [];
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function appWith(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-pack-'));
  made.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}
const SQLITE = 'packages/server/node_modules/better-sqlite3/build/Release/better_sqlite3.node';
const PTY = 'app.asar.unpacked/node_modules/node-pty/build/Release/pty.node';
const PREBUILT = `app.asar.unpacked/node_modules/node-pty/prebuilds/${process.platform === 'linux' ? 'win32' : 'linux'}-x64/pty.node`;
const pack = (root, electronPlatformName, arch) => afterPack({ electronPlatformName, arch, appOutDir: root, packager: { getResourcesDir: (d) => d, config: {} } });
// a platform this machine cannot compile for, so that no test starts a compilation
const other = process.platform === 'linux' ? { name: 'win32', x64: pe(0x8664), arm64: pe(0xaa64) } : { name: 'linux', x64: elf(62), arm64: elf(183) };

test('reads the target of a compiled module from its header', () => {
  const read = (content) => binaryTarget(path.join(appWith({ f: content }), 'f'));
  assert.deepEqual(read(machO(X64)), { platform: 'darwin', arch: 'x64' });
  assert.deepEqual(read(machO(ARM64)), { platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(read(elf(62)), { platform: 'linux', arch: 'x64' });
  assert.deepEqual(read(pe(0x8664)), { platform: 'win32', arch: 'x64' });
  assert.equal(read(Buffer.from('MZ')), null);
  assert.equal(read(Buffer.alloc(200)), null);
});

test('accepts an app whose native modules match it', async () => {
  await pack(appWith({ [SQLITE]: other.x64, [PTY]: other.x64 }), other.name, 1);
  await pack(appWith({ [SQLITE]: other.x64, [PREBUILT]: other.x64 }), other.name, 1);
});

test('stops the build when a native module is for another architecture, or missing', async () => {
  await assert.rejects(pack(appWith({ [SQLITE]: other.arm64, [PTY]: other.x64 }), other.name, 1), /better_sqlite3\.node was built for \w+\/arm64, the app is \w+\/x64/);
  await assert.rejects(pack(appWith({ [SQLITE]: other.x64, [PTY]: other.arm64 }), other.name, 1), /pty\.node was built for/);
  await assert.rejects(pack(appWith({}), other.name, 1), /better-sqlite3 is missing/);
  await assert.rejects(pack(appWith({ [SQLITE]: other.x64 }), other.name, 1), /node-pty is missing/);
});
