'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');

const rootDir = path.resolve(__dirname, '..');
const serverDir = path.join(rootDir, 'packages', 'server');
const coreSrcDir = path.join(rootDir, 'packages', 'core');
const coreDestDir = path.join(serverDir, 'node_modules', '@apilix', 'core');
// @apilix/ai is deliberately NOT a dependency of @apilix/server (it is not published
// to npm; `npm install --install-links --no-workspaces` would 404 on it). It is copied
// here after the install, like @apilix/core, and resolved through NODE_PATH at runtime.
const aiSrcDir = path.join(rootDir, 'packages', 'ai');
const aiDestDir = path.join(serverDir, 'node_modules', '@apilix', 'ai');

function run(command, options = {}) {
	cp.execSync(command, {
		stdio: 'inherit',
		cwd: rootDir,
		...options,
	});
}

/**
 * @electron/rebuild also walks up to the repository's own node_modules, so the native module a developer runs the
 * dev server with (Node) was left compiled for Electron: `npm start` then failed with "compiled against a different
 * Node.js version". Copy the compiled files first; the returned function puts them back.
 */
function snapshotNativeModules(nodeModulesDir, names) {
	const saved = [];
	let tmp = null;
	for (const name of names) {
		const releaseDir = path.join(nodeModulesDir, name, 'build', 'Release');
		if (!fs.existsSync(releaseDir)) continue;
		for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith('.node')) continue;
			if (!tmp) tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apilix-native-'));
			const file = path.join(releaseDir, entry.name);
			const copy = path.join(tmp, String(saved.length));
			fs.copyFileSync(file, copy);
			saved.push({ file, copy });
		}
	}
	return function restore() {
		const failures = [];
		let changed = 0;
		for (const { file, copy } of saved) {
			try {
				// the rebuild may have removed build/Release; write beside the target and rename, so a signed Mach-O
				// file is never modified in place (macOS can refuse to load it afterwards)
				if (fs.existsSync(file) && fs.readFileSync(file).equals(fs.readFileSync(copy))) continue;
				fs.mkdirSync(path.dirname(file), { recursive: true });
				const next = `${file}.apilix-restore`;
				fs.copyFileSync(copy, next);
				fs.renameSync(next, file);
				changed++;
			} catch (error) {
				failures.push(`${file}: ${error.message}`);
			}
		}
		if (tmp && failures.length === 0) fs.rmSync(tmp, { recursive: true, force: true });
		return { changed, failures, kept: failures.length ? tmp : null };
	};
}

function sanitizeSemver(value) {
	return String(value || '').replace(/^[^0-9]*/, '');
}

function parseCliArgs(argv) {
	const out = {};
	for (const arg of argv || []) {
		if (arg.startsWith('--platform=')) {
			out.platform = arg.slice('--platform='.length);
		} else if (arg.startsWith('--arch=')) {
			out.arch = arg.slice('--arch='.length);
		}
	}
	return out;
}

function normalizePlatform(value) {
	const v = String(value || '').toLowerCase();
	if (!v) return process.platform;
	if (v === 'win') return 'win32';
	if (v === 'windows') return 'win32';
	if (v === 'mac') return 'darwin';
	if (v === 'osx') return 'darwin';
	return v;
}

function normalizeArch(value) {
	const v = String(value || '').toLowerCase();
	if (!v) return process.arch;
	if (v === 'x86_64') return 'x64';
	if (v === 'amd64') return 'x64';
	if (v === 'aarch64') return 'arm64';
	return v;
}

function assertBuildTargetCompatibility(targetPlatform, targetArch) {
	if (targetPlatform !== process.platform || targetArch !== process.arch) {
		throw new Error(
			`[dist:prepare:server] Refusing to prepare server dependencies for ${targetPlatform}/${targetArch} on ` +
			`${process.platform}/${process.arch}. Native SQLite addon (better-sqlite3) must be installed/rebuilt on the target OS/arch. ` +
			'Build Windows installers on Windows runners and macOS installers on macOS runners.'
		);
	}
}

function shouldSkipAuditFix() {
	if (process.env.APILIX_SKIP_AUDIT_FIX === '1') return true;
	if (process.env.CI === 'true') return true;
	return false;
}

// Every dependency a copied package declares must be installed in packages/server/node_modules, at a version that
// satisfies the range it declares. Only that folder counts: the repository's own node_modules is not shipped, so a
// package found there would hide a missing dependency.
function assertDependenciesResolve(packageDir, nodeModules) {
	let semver = null;
	try { semver = require('semver'); } catch { /* not available: the ranges are not compared */ }
	const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
	for (const [dep, range] of Object.entries(pkg.dependencies || {})) {
		const manifest = path.join(nodeModules, dep, 'package.json');
		if (!fs.existsSync(manifest)) {
			throw new Error(
				`[dist:prepare:server] ${pkg.name} needs '${dep}' but it is not installed in packages/server/node_modules. ` +
				'Add it to the dependencies of packages/server/package.json.'
			);
		}
		const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
		if (semver && semver.validRange(range) && !semver.satisfies(version, range)) {
			throw new Error(
				`[dist:prepare:server] ${pkg.name} needs '${dep}' ${range} but packages/server/node_modules has ${version}. ` +
				'Align the range in packages/server/package.json (and its lock file).'
			);
		}
	}
}

// Files that Node never loads. Licences are kept. Native add-ons (build/) and our own packages (@apilix, which has a
// source folder named docs) are not touched. A folder is pruned only inside a package, never when it is a package
// itself (a dependency may be called docs or test).
const PRUNE_DIRS = new Set(['test', 'tests', '__tests__', 'docs', 'example', 'examples', '.github']);
const PRUNE_FILE = /(\.map|\.d\.[cm]?ts|\.md)$/i;
const KEEP_FILE = /^(licen[sc]e|notice|copying|patents)/i;

function pruneNodeModules(root) {
	let removed = 0;
	// kind: 'modules' = a node_modules folder (children are packages or scopes), 'scope' = an @scope folder, 'package'
	const walk = (dir, kind) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (kind === 'modules') {
					if (entry.name === '@apilix') continue;
					walk(full, entry.name.startsWith('@') ? 'scope' : 'package');
				} else if (kind === 'scope') {
					walk(full, 'package');
				} else if (PRUNE_DIRS.has(entry.name)) {
					fs.rmSync(full, { recursive: true, force: true });
					removed++;
				} else if (entry.name === 'node_modules') {
					walk(full, 'modules');
				} else if (entry.name !== 'build') {
					walk(full, 'package');
				}
			} else if (kind === 'package' && entry.isFile() && PRUNE_FILE.test(entry.name) && !KEEP_FILE.test(entry.name)) {
				fs.rmSync(full, { force: true });
				removed++;
			}
		}
	};
	walk(root, 'modules');
	return removed;
}

// The pure JavaScript dependencies must still load once pruned (native add-ons are built for Electron: not loadable here).
// Resolution is restricted to packages/server/node_modules, as in the installed app.
function assertServerModulesLoad(nodeModules) {
	const names = ['express', 'cors', 'multer', 'ws', 'axios', 'mongodb', '@grpc/grpc-js', '@grpc/proto-loader', 'protobufjs', 'ajv', 'ajv-formats', 'xpath', '@xmldom/xmldom', 'simple-git', 'mysql2', 'pg', 'mssql', 'ioredis', 'cassandra-driver', 'csv-parse', 'json5', 'form-data', '@aws-sdk/client-s3', '@aws-sdk/client-dynamodb', '@aws-sdk/s3-request-presigner', '@apilix/core', '@apilix/ai'];
	const script = `
const fs = require('fs'); const path = require('path'); const Module = require('module');
const root = fs.realpathSync(process.env.NODE_PATH);
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  const file = resolve.call(this, request, ...rest);
  if (path.isAbsolute(file) && !fs.realpathSync(file).startsWith(root)) throw new Error('resolved outside packages/server/node_modules: ' + file);
  return file;
};
const bad = [];
for (const n of ${JSON.stringify(names)}) { try { require(n); } catch (e) { bad.push(n + ': ' + e.message.split('\\n')[0]); } }
if (bad.length) { console.error(bad.join('\\n')); process.exit(1); }`;
	try {
		cp.execFileSync(process.execPath, ['-e', script], { cwd: os.tmpdir(), env: { ...process.env, NODE_PATH: nodeModules }, stdio: 'pipe' });
	} catch (error) {
		throw new Error(`[dist:prepare:server] A dependency does not load after pruning:\n${error.stderr ? error.stderr.toString() : error.message}`);
	}
}

function main() {
	const cli = parseCliArgs(process.argv.slice(2));
	const rootPkg = require(path.join(rootDir, 'package.json'));
	const electronVersion = sanitizeSemver(rootPkg?.devDependencies?.electron);
	const targetPlatform = normalizePlatform(cli.platform || process.env.APILIX_TARGET_PLATFORM || process.env.npm_config_platform);
	const targetArch = normalizeArch(cli.arch || process.env.APILIX_TARGET_ARCH || process.env.npm_config_arch);
	const useCiInstallForServer = process.env.CI === 'true' && fs.existsSync(path.join(serverDir, 'package-lock.json'));

	if (!electronVersion) {
		throw new Error('Cannot determine Electron version from root package.json');
	}

	assertBuildTargetCompatibility(targetPlatform, targetArch);

	// Remove existing node_modules to avoid stale workspace symlinks that
	// electron-builder may not follow correctly on Windows.
	const serverNodeModules = path.join(serverDir, 'node_modules');
	if (fs.existsSync(serverNodeModules)) {
		console.log('[dist:prepare:server] Removing existing server node_modules...');
		fs.rmSync(serverNodeModules, { recursive: true, force: true });
	}

	console.log(`[dist:prepare:server] Installing server production dependencies for ${targetPlatform}/${targetArch}...`);
	run(
		useCiInstallForServer
			? 'npm ci --prefix packages/server --omit=dev --no-workspaces'
			: 'npm install --prefix packages/server --omit=dev --install-links --no-workspaces',
		{
			env: {
				...process.env,
				npm_config_platform: targetPlatform,
				npm_config_arch: targetArch,
			},
		}
	);

	if (shouldSkipAuditFix()) {
		console.log('[dist:prepare:server] Skipping npm audit fix (CI/APILIX_SKIP_AUDIT_FIX=1).');
	} else {
		console.log('[dist:prepare:server] Auditing for vulnerabilities...');
		try {
			run('npm audit fix --prefix packages/server --no-workspaces');
		} catch (error) {
			console.warn('[dist:prepare:server] Warning: npm audit fix encountered an issue.');
			console.warn('[dist:prepare:server] Some vulnerabilities may remain. Check manually with: npm audit --prefix packages/server');
		}
	}

	// Verify that critical dependencies were installed.
	const criticalDeps = ['express', 'cors', 'axios'];
	for (const dep of criticalDeps) {
		const depPath = path.join(serverNodeModules, dep);
		if (!fs.existsSync(depPath)) {
			throw new Error(
				`[dist:prepare:server] Critical dependency '${dep}' missing from packages/server/node_modules after install. ` +
				'Ensure npm >= 9 and that packages/server/package.json lists it as a dependency.'
			);
		}
	}

	// npm may have put a copy of the workspace packages here (with its own, possibly stale, node_modules): replace it.
	fs.rmSync(path.join(serverNodeModules, '@apilix'), { recursive: true, force: true });

	// @apilix/core and @apilix/ai are copied, not installed: their dependencies are all listed in the dependencies of
	// packages/server, so they are installed once at the top of node_modules and Node resolves them from there. A second
	// install inside each copy used to duplicate mongodb, gRPC, axios... (about 6,000 files) and to pull their build tools.
	console.log('[dist:prepare:server] Copying @apilix/core and @apilix/ai into packages/server/node_modules...');
	for (const [src, dest] of [[coreSrcDir, coreDestDir], [aiSrcDir, aiDestDir]]) {
		fs.mkdirSync(dest, { recursive: true });
		fs.cpSync(src, dest, {
			recursive: true,
			force: true,
			filter: (source) => {
				const base = path.basename(source);
				return base !== 'node_modules' && base !== 'tests' && !base.endsWith('.test.js');
			},
		});
		assertDependenciesResolve(dest, serverNodeModules);
	}

	const aiEntry = path.join(aiDestDir, 'src', 'index.js');
	if (!fs.existsSync(aiEntry)) {
		throw new Error(`[dist:prepare:server] @apilix/ai missing from packages/server/node_modules (expected ${aiEntry}).`);
	}
	// The model-script runner is forked as a separate process (child_process.fork) from this real path:
	// it must ship next to dry-run.js, outside any asar archive.
	const aiWorker = path.join(aiDestDir, 'src', 'dry-run-worker.js');
	if (!fs.existsSync(aiWorker)) {
		throw new Error(`[dist:prepare:server] @apilix/ai dry-run worker missing (expected ${aiWorker}).`);
	}

	// node-pty is not saved on purpose: on Windows it is rebuilt for Electron in the repository's node_modules, to be packed.
	const restoreRootNativeModules = snapshotNativeModules(path.join(rootDir, 'node_modules'), ['better-sqlite3']);
	try {
		console.log(`[dist:prepare:server] Rebuilding better-sqlite3 for Electron ${electronVersion} on ${targetPlatform}/${targetArch}...`);
		run(
			`npx --yes @electron/rebuild -f -w better-sqlite3 -v ${electronVersion} -m ${JSON.stringify(serverDir)}`,
			{
				env: {
					...process.env,
					npm_config_platform: targetPlatform,
					npm_config_arch: targetArch,
				},
			}
		);

		if (targetPlatform === 'win32') {
			console.log(`[dist:prepare:server] Rebuilding node-pty for Electron ${electronVersion} on ${targetPlatform}/${targetArch}...`);
			run(
				`npx --yes @electron/rebuild -f -w node-pty -v ${electronVersion} -m ${JSON.stringify(rootDir)}`,
				{
					env: {
						...process.env,
						npm_config_platform: targetPlatform,
						npm_config_arch: targetArch,
					},
				}
			);
		}
	} finally {
		const { changed, failures, kept } = restoreRootNativeModules();
		if (changed) console.log(`[dist:prepare:server] Put back ${changed} native file(s) of the repository's node_modules that the Electron rebuild had replaced (they stay compiled for Node).`);
		if (failures.length) console.error(`[dist:prepare:server] Could not put back the repository's better-sqlite3 (${failures.join('; ')}). Run "npm rebuild better-sqlite3" before npm start; the saved copy is in ${kept}.`);
	}

	console.log('[dist:prepare:server] Removing files that are never loaded (maps, typings, docs, tests)...');
	console.log(`[dist:prepare:server] Removed ${pruneNodeModules(serverNodeModules)} files or folders.`);
	assertServerModulesLoad(serverNodeModules);
}

if (require.main === module) main();

module.exports = { snapshotNativeModules };
