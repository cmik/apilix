'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Writable } = require('node:stream');
const { parseMcpArgs, checkSecretsFlags, helpText, runEnabled, runMode } = require('./args');
const policyLib = require('./policy');
const { createWorkspaces } = require('./workspace');
const { createAppMirror } = require('./app-mirror');
const { createAppDataWorkspaces, defaultAppDataDir } = require('./app-data');
const { loadSecretsFile, checkSecrets, withSecrets } = require('./secrets');
const { createMcpServer } = require('./server');
const { installHostGuard } = require('./host-guard');

const pkg = require('../package.json');

/** Read the --policy file. Errors never quote its content. */
function readPolicyFile(file) {
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 256 * 1024) throw new Error('not a regular file, or larger than 256 KiB');
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`--policy: cannot read the file (${e.code || e.message})`);
  }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('--policy: the file is not valid JSON'); }
}

/**
 * Entry point of `apilix mcp`. Returns the process exit code once stdin is closed.
 * @param {string[]} argv flags after "mcp"
 * @param {{cwd?:string, stdin?:NodeJS.ReadableStream, stdout?:NodeJS.WritableStream, stderr?:NodeJS.WritableStream}} [io]
 * @param {{extraTools?:Array, session?:object}} [hooks] used by later layers (run/write tools)
 */
async function runMcp(argv, io = {}, hooks = {}) {
  const stdin = io.stdin || process.stdin;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  const log = (m) => stderr.write(`apilix-mcp: ${m}\n`);

  let opts;
  try {
    opts = parseMcpArgs(argv, cwd);
  } catch (e) {
    stderr.write(`Error: ${e.message}\n\n${helpText()}\n`);
    return 2;
  }
  if (opts.help) { stdout.write(`${helpText()}\n`); return 0; }
  if (opts.version) { stdout.write(`${pkg.version}\n`); return 0; }

  // Rights: from the flags or from --policy. The legacy fields (allowHosts, allowWrite, ...) are then derived from it so
  // that the code which still reads them sees the same truth.
  let policy;
  try {
    policy = opts.policyFile ? policyLib.parsePolicyFile(readPolicyFile(opts.policyFile)) : policyLib.policyFromFlags(opts);
    opts.allowHosts = policy.allowHosts.slice();
    opts.allowAnyHost = policy.allowAnyHost;
    opts.allowWrite = policyLib.grantsAnywhere(policy, 'requests', 'write');
    const { warnings } = policyLib.validate(policy, { appData: opts.appData, unsafeAllowWriteAndRun: opts.unsafeAllowWriteAndRun });
    checkSecretsFlags(opts);
    for (const w of warnings) log(`warning: policy: ${w}`);
  } catch (e) {
    stderr.write(`Error: ${e.message}\n`);
    return 2;
  }

  let workspaces;
  let secrets = null;
  let app = null;
  try {
    if (opts.app) {
      app = await createAppMirror({ dataDir: opts.appDir || defaultAppDataDir(), maxFileBytes: opts.maxFileBytes, log });
      await app.refresh();
      // tell the app which rights this server runs with, for its Settings > Agent screen (best effort)
      app.act('agent.hello', { rights: policyLib.describe(policy), pid: process.pid }).catch(() => {});
    }
    const provider = app ? app.provider : opts.appData
      ? await createAppDataWorkspaces({ dir: opts.appDataDir || defaultAppDataDir(), maxFileBytes: opts.maxFileBytes, only: opts.appDataWorkspaces, activeOnly: opts.appDataActiveOnly })
      : await createWorkspaces({ roots: opts.workspaces, maxFileBytes: opts.maxFileBytes, explicit: opts.workspaceExplicit });
    if (opts.secretsFile) {
      secrets = loadSecretsFile(opts.secretsFile, { forbiddenRoots: provider.rootPaths });
      for (const w of checkSecrets(secrets, await provider.index())) log(`warning: --secrets-file: ${w}`);
    }
    workspaces = withSecrets(provider, secrets);
  } catch (e) {
    stderr.write(`Error: ${e.message}\n`);
    return 2;
  }
  for (const w of workspaces.warnings) log(`warning: ${w}`);
  if (app) log('app: working on the workspace open in the Apilix app (changes are applied by the app, sensitive ones after your approval there)');
  else if (opts.appData) log(`app data (read-only): ${(await workspaces.exposed()).map((w) => w.name).join(', ')}`);
  else if (!opts.workspaceExplicit) log(`no --workspace given: using the current directory (${path.basename(workspaces.rootPaths[0])})`);

  const server = createMcpServer({
    opts, policy, workspaces, version: pkg.version, log,
    extraTools: hooks.extraTools, session: hooks.session, app,
    secretValues: secrets ? secrets.allValues : [],
  });

  // stdout must carry protocol messages only: route every console method (also table/dir/warn/error/trace)
  // from libraries and scripts to stderr, scrubbed of the secrets we know.
  const realStdout = process.stdout;
  const restore = [];
  if (stdout === realStdout) {
    const sink = new Writable({ write(chunk, enc, cb) { stderr.write(server.redactor.scrub(chunk.toString('utf8'))); cb(); } });
    const redirected = new console.Console({ stdout: sink, stderr: sink });
    for (const k of ['log', 'info', 'debug', 'dir', 'dirxml', 'table', 'warn', 'error', 'trace']) {
      const orig = console[k];
      console[k] = (...a) => redirected[k](...a);
      restore.push(() => { console[k] = orig; });
    }
  }

  if (opts.includeCredentials) log('warning: --include-credentials is set: credentials are NOT redacted in what is returned to the agent (secret-flagged environment values stay hidden).');
  const mode = runMode(opts);
  const execution = {
    disabled: 'run tools DISABLED (--no-run)',
    off: 'run tools NOT ENABLED (no --allow-host / --allow-any-host): browsing only, nothing is sent and no script runs',
    restricted: `run tools ENABLED, limited to hosts: ${opts.allowHosts.join(', ')}`,
    any: 'run tools ENABLED FOR ALL HOSTS (--allow-any-host)',
  }[mode];
  log(`execution mode: ${execution}`);
  for (const line of policyLib.describe(policy)) log(`rights (${policy.source}) ${line}`);
  const writes = ['requests', 'environments', 'workspaces'].some((f) => ['write', 'create', 'delete'].some((r) => policyLib.grantsAnywhere(policy, f, r)));
  if (writes && policy.approval.mode === 'on' && !opts.dryRunOnly && !app) log('note: approval is on and this mode has no approval window: changes to scripts, URLs, authentication and variables are refused (dryRun shows them). Start with --no-approval to allow them.');
  if (opts.dryRunOnly) log('--dry-run-only: change tools only describe what they would do; nothing is written.');
  if (app && policy.approval.mode === 'off') log('note: with --app the approval window is decided in the app (Settings > Agent), not by --no-approval: the user can turn it off there.');
  else if (policy.approval.mode === 'off') log('warning: approval window turned off: the agent may change scripts, URLs, authentication and variables without anyone looking. Snapshots (backups) and the stderr log stay on.');
  if (mode === 'any') log('WARNING: --allow-any-host: requests, and the secrets they carry (headers, tokens), can be sent to ANY host this machine can reach, and collection scripts run with your rights. Prefer --allow-host <pattern>.');
  if (opts.unsafeAllowWriteAndRun && !(opts.allowWrite && runEnabled(opts))) log('warning: --unsafe-allow-write-and-run has no effect here: it only matters together with --allow-write AND a run flag (--allow-host / --allow-any-host); nothing was enabled by it.');
  if (opts.allowWrite && runEnabled(opts)) log('WARNING: --unsafe-allow-write-and-run: the agent can WRITE a collection (import_collection) and then RUN it (run_*): that is arbitrary code execution with your rights. The script sandbox is not a security boundary.');
  log(`ready (workspaces: ${workspaces.labels.join(', ')}; write ${opts.allowWrite ? 'ENABLED' : 'disabled'}; run ${mode === 'disabled' || mode === 'off' ? 'disabled' : 'enabled'})`);

  let guard = null;
  if (runEnabled(opts) && opts.allowHosts.length > 0) {
    guard = installHostGuard(opts.allowHosts, { onDeny: (h) => log(`blocked outgoing connection to "${h}" (not in --allow-host)`) });
  }
  // SIGTERM / SIGINT: abort the runs, remove temp files, then end cleanly (only when we own the process streams).
  const onSignal = (sig) => {
    log(`received ${sig}: stopping`);
    workspaces.cleanupTmpSync();
    if (app) app.cleanupTmpSync();
    server.rpc.stop();
  };
  const signalHandlers = [];
  if (stdout === realStdout && !io.noSignals) {
    for (const sig of ['SIGTERM', 'SIGINT']) { const h = () => onSignal(sig); process.on(sig, h); signalHandlers.push([sig, h]); }
  }
  try {
    await server.serve(stdin, stdout);
  } finally {
    for (const [sig, h] of signalHandlers) process.removeListener(sig, h);
    workspaces.cleanupTmpSync();
    if (app) app.cleanupTmpSync();
    if (guard) guard.uninstall();
    for (const r of restore) r();
  }
  await new Promise((resolve) => stdout.write('', resolve));
  return 0;
}

module.exports = { runMcp };
