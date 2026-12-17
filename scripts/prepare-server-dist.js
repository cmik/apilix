'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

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

// Every dependency a copied package declares must resolve from its folder (that is, from packages/server/node_modules).
function assertDependenciesResolve(packageDir) {
	const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
	for (const dep of Object.keys(pkg.dependencies || {})) {
		try {
			require.resolve(`${dep}/package.json`, { paths: [packageDir] });
		} catch (error) {
			if (error && error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') continue; // installed, but hides its package.json
			throw new Error(
				`[dist:prepare:server] ${pkg.name} needs '${dep}' but it is not installed next to it. ` +
				'Add it to the dependencies of packages/server/package.json.'
			);
		}
	}
}

// Files that Node never loads. Licences are kept. Native add-ons (build/) and our own packages (@apilix, which has a
// source folder named docs) are not touched.
const PRUNE_DIRS = new Set(['test', 'tests', '__tests__', 'docs', 'example', 'examples', '.github']);
const PRUNE_FILE = /(\.map|\.d\.[cm]?ts|\.md)$/i;
const KEEP_FILE = /^(licen[sc]e|notice|copying|patents)/i;

function pruneNodeModules(root) {
	let removed = 0;
	const walk = (dir, depth) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				// depth 0 holds packages and scopes: only look for these folders inside a package
				if (depth > 0 && PRUNE_DIRS.has(entry.name)) {
					fs.rmSync(full, { recursive: true, force: true });
					removed++;
				} else if (entry.name !== 'build' && !(depth === 0 && entry.name === '@apilix')) {
					walk(full, depth + 1);
				}
			} else if (entry.isFile() && PRUNE_FILE.test(entry.name) && !KEEP_FILE.test(entry.name)) {
				fs.rmSync(full, { force: true });
				removed++;
			}
		}
	};
	walk(root, 0);
	return removed;
}

// The pure JavaScript dependencies must still load once pruned (native add-ons are built for Electron: not loadable here).
function assertServerModulesLoad(nodeModules) {
	const names = ['express', 'cors', 'multer', 'ws', 'axios', 'mongodb', '@grpc/grpc-js', '@grpc/proto-loader', 'protobufjs', 'ajv', 'ajv-formats', 'xpath', '@xmldom/xmldom', 'simple-git', 'mysql2', 'pg', 'mssql', 'ioredis', 'cassandra-driver', 'csv-parse', 'json5', 'form-data', '@apilix/core', '@apilix/ai'];
	const script = `const bad = [];for (const n of ${JSON.stringify(names)}) { try { require(n); } catch (e) { bad.push(n + ': ' + e.message.split('\\n')[0]); } } if (bad.length) { console.error(bad.join('\\n')); process.exit(1); }`;
	try {
		cp.execFileSync(process.execPath, ['-e', script], { cwd: path.dirname(nodeModules), env: { ...process.env, NODE_PATH: nodeModules }, stdio: 'pipe' });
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
		assertDependenciesResolve(dest);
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

	console.log('[dist:prepare:server] Removing files that are never loaded (maps, typings, docs, tests)...');
	console.log(`[dist:prepare:server] Removed ${pruneNodeModules(serverNodeModules)} files or folders.`);
	assertServerModulesLoad(serverNodeModules);
}

main();
