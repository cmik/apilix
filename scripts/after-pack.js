'use strict';

// electron-builder hook, run for each architecture before signing. The macOS build makes an Apple Silicon and an Intel
// app from one packages/server/node_modules, whose better-sqlite3 is compiled for the machine that builds: the Intel app
// was shipped with an arm64 module, and SQLite could not load. Compile it again inside the app when it does not match,
// and stop the build when a native module still has the wrong architecture.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { snapshotNativeModules } = require('./prepare-server-dist');

const rootDir = path.resolve(__dirname, '..');
const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }; // builder-util's Arch enum

/** The platform and architecture a compiled module was built for, or null when its header is not recognised. */
function binaryTarget(file) {
	const b = fs.readFileSync(file);
	if (b.length < 64) return null;
	if (b.readUInt32LE(0) === 0xfeedfacf) {
		return { platform: 'darwin', arch: { 0x01000007: 'x64', 0x0100000c: 'arm64' }[b.readUInt32LE(4)] || 'other' };
	}
	if (b.readUInt32BE(0) === 0x7f454c46) {
		return { platform: 'linux', arch: { 62: 'x64', 183: 'arm64' }[b.readUInt16LE(18)] || 'other' };
	}
	if (b.toString('latin1', 0, 2) === 'MZ') {
		const pe = b.readUInt32LE(0x3c);
		if (pe + 6 > b.length || b.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null;
		return { platform: 'win32', arch: { 0x8664: 'x64', 0xaa64: 'arm64' }[b.readUInt16LE(pe + 4)] || 'other' };
	}
	return null;
}

const matches = (file, platform, arch) => {
	const target = binaryTarget(file);
	return !!target && target.platform === platform && target.arch === arch;
};

function rebuildSqlite(moduleDir, electronVersion, arch) {
	// @electron/rebuild also replaces the copies it finds in the repository, above the app being packed
	const restores = [rootDir, path.join(rootDir, 'packages', 'server')]
		.map((dir) => snapshotNativeModules(path.join(dir, 'node_modules'), ['better-sqlite3']));
	try {
		cp.execSync(`npx --yes @electron/rebuild -f -w better-sqlite3 -v ${electronVersion} -a ${arch} -m ${JSON.stringify(moduleDir)}`, {
			stdio: 'inherit',
			cwd: rootDir,
			env: { ...process.env, npm_config_arch: arch },
		});
	} finally {
		for (const { failures, kept } of restores.map((restore) => restore())) {
			if (failures.length) console.error(`[after-pack] Could not put back the repository's better-sqlite3 (${failures.join('; ')}). The saved copy is in ${kept}.`);
		}
	}
}

module.exports = async function afterPack(context) {
	const platform = context.electronPlatformName;
	const arch = ARCH_NAMES[context.arch];
	const resources = context.packager.getResourcesDir(context.appOutDir);
	const serverDir = path.join(resources, 'packages', 'server');
	const sqlite = path.join(serverDir, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
	const ptyDir = path.join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty');
	const compiledPty = path.join(ptyDir, 'build', 'Release', 'pty.node');
	// without a compiled copy, node-pty loads its prebuilt file for this target (there is none for Linux)
	const pty = fs.existsSync(compiledPty) ? compiledPty : path.join(ptyDir, 'prebuilds', `${platform}-${arch}`, 'pty.node');

	for (const [name, file] of [['better-sqlite3', sqlite], ['node-pty', pty]]) {
		if (!fs.existsSync(file)) throw new Error(`[after-pack] ${name} is missing from the app (expected ${file}).`);
	}
	if (!matches(sqlite, platform, arch) && platform === process.platform) {
		console.log(`[after-pack] Compiling better-sqlite3 for ${platform}/${arch}...`);
		rebuildSqlite(serverDir, context.packager.config.electronVersion || require('electron/package.json').version, arch);
	}
	for (const file of [sqlite, pty]) {
		if (!matches(file, platform, arch)) {
			const found = binaryTarget(file);
			throw new Error(`[after-pack] ${path.basename(file)} was built for ${found ? `${found.platform}/${found.arch}` : 'an unknown target'}, the app is ${platform}/${arch}.`);
		}
	}
};
module.exports.binaryTarget = binaryTarget;
