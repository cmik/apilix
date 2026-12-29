'use strict';

const path = require('node:path');
const { parseGrant, PolicyError } = require('./policy');
const { normalizePattern } = require('@apilix/core/domain-allowlist');

const DEFAULTS = {
  maxFileBytes: 8 * 1024 * 1024,
  maxOutputChars: 100000,
  requestTimeoutMs: 30000,
  runTimeoutSec: 120,
  maxRequests: 500,
  maxRunSeconds: 3600,
  maxLineBytes: 4 * 1024 * 1024,
};

function helpText() {
  return [
    'Usage: apilix mcp [options]',
    '',
    'Run the Apilix MCP server on stdio (JSON-RPC 2.0). stdout carries protocol messages only;',
    'diagnostics go to stderr. Intended to be launched by an MCP client, e.g.:',
    '  claude mcp add apilix -- apilix mcp --workspace ./api',
    '',
    'Scope:',
    '  --workspace <dir>        Folder holding collection/environment JSON files (repeatable).',
    '                           Default: the current directory (refused if it is the home dir or "/").',
    '  --max-file-size <bytes>  Largest JSON file read or written (default 8388608)',
    '  --app                    Work on the workspace open in the running Apilix app (Settings > Agent must be on):',
    '                           the app applies the changes, asks you first for sensitive ones, and takes a snapshot',
    '  --app-dir <dir>          Same, with the app data in another folder (where the app writes mcp-channel.json)',
    '  --app-data               Read the desktop app data (read-only) instead of --workspace folders: every workspace',
    '  --app-data-dir <dir>     Same, with the app data in another folder',
    '  --app-data-workspace <name|id>  With --app-data: expose only this workspace (repeatable)',
    '  --app-data-active-only   With --app-data: expose only the workspace that is active when the server starts',
    '  --secrets-file <file>    Values for secret variables (the app encrypts them and this server cannot decrypt).',
    '                           Requires --allow-host. Must be chmod 600 and outside the exposed folders. Any process',
    '                           running as you can still read that file.',
    '',
    'Permissions. Read-only browsing is the default; running requests and writing files are opt-in:',
    '  --allow-host <pattern>   ENABLE run_request / run_collection, restricted to this host (repeatable; "example.com",',
    '                           "*.example.com", optional ":port"). Enforced at the socket layer, so redirects, scripts',
    '                           and OAuth calls are covered. Without --allow-host or --allow-any-host the run tools are',
    '                           not available. Use PRECISE hosts: never a broad "*.domain" for a host an agent can control.',
    '  --allow-any-host         ENABLE the run tools with NO host restriction: requests (and the secrets they carry) can',
    '                           be sent to any host this machine can reach (the check that stops agent variables from',
    '                           redirecting a request is best effort and cannot be relied on here).',
    '                           Cannot be combined with --allow-host.',
    '  --no-run                 Disable run_request / run_collection explicitly (no network, no script execution).',
    '                           Takes priority; cannot be combined with --allow-host / --allow-any-host.',
    '  --allow-script-secrets   Let collection scripts read the variables flagged secret (by default they cannot).',
    '  --allow-write            Enable import_collection (writes inside the workspace; no overwrite without overwrite:true).',
    '                           Refused together with the run tools (write + run = arbitrary code execution with your',
    '                           rights), unless --unsafe-allow-write-and-run is added.',
    '  --unsafe-allow-write-and-run',
    '                           Accept --allow-write together with the run tools. Collection scripts run in a Node "vm"',
    '                           sandbox that is NOT a security boundary: an agent that can write a collection and run it',
    '                           can execute arbitrary code as you. A warning is printed at every start.',
    'Rights (default: read requests, environments and docs; nothing else):',
    '  --policy <file>          JSON policy: rights per feature, globally and per workspace (see the wiki). Exclusive with',
    '                           --allow, --allow-in, --read-only, --allow-write, --allow-host, --allow-any-host and --no-run.',
    '  --allow <feature>:<rights>',
    '                           Grant rights globally, e.g. requests:read,write (repeatable). Features: workspaces, requests,',
    '                           flows, environments, runner, databases, mocks, history, docs. Rights: read, write, delete, execute',
    '                           (and create for workspaces); they are independent of each other.',
    '  --allow-in <workspace> <feature>:<rights>',
    '                           Same, for one workspace (name or id; repeatable). Flags can only grant: use --policy to deny.',
    '  --read-only              Only read rights, everywhere. Cannot be combined with a write/delete/execute grant.',
    '  --dry-run-only           Every change tool only describes what it would do; nothing is written.',
    '  --no-approval            Turn the approval window off (it asks you before a script, URL, auth or variable is changed;',
    '                           working on files there is no window, so sensitive changes are refused unless this flag is given).',
    '  --approval-timeout <sec> How long the approval window waits before refusing (default 120).',
    '',
    '  --no-ssl-verification    Do not check the TLS certificates of outgoing requests (they are checked by default)',
    '  --insecure-host <host>   Accept the certificate of this server as it is (repeatable: host:port, host or *.domain)',
    '  --ca-cert <file>         PEM file with the authorities of your own servers, trusted in addition to the usual ones',
    '  --include-credentials    Do NOT redact credentials in what is returned to the agent (secret-flagged env values stay hidden)',
    '',
    'Limits:',
    '  --run-timeout <sec>      Default wall-clock limit per run tool call (default 120, max 900)',
    '  --request-timeout <ms>   Per-request timeout (default 30000)',
    '  --max-requests <n>       Total requests the session may execute (default 500)',
    '  --max-run-seconds <sec>  Total run time the session may consume (default 3600)',
    '  --max-output <chars>     Maximum size of one tool result (default 100000)',
    '',
    '  -h, --help               Show this help',
    '  --version                Print the version',
  ].join('\n');
}

/** Run tools are available only when explicitly enabled: at least one --allow-host, or --allow-any-host; --no-run wins. */
function runEnabled(o) {
  return !o.noRun && ((Array.isArray(o.allowHosts) && o.allowHosts.length > 0) || o.allowAnyHost === true);
}

/** 'disabled' (--no-run), 'off' (not enabled), 'restricted' (--allow-host) or 'any' (--allow-any-host). */
function runMode(o) {
  if (o.noRun) return 'disabled';
  if (!runEnabled(o)) return 'off';
  return o.allowAnyHost ? 'any' : 'restricted';
}

function parseGrantArg(flag, text) {
  try { return parseGrant(text, flag); } catch (e) { if (e instanceof PolicyError) throw new Error(e.message); throw e; }
}

/** --secrets-file needs run hosts and no write; checked again once a policy file has filled in the rights. */
function checkSecretsFlags(o) {
  if (o.secretsFile && o.allowAnyHost) throw new Error('--secrets-file is refused with --allow-any-host: list the hosts that may receive the secrets with --allow-host');
  if (o.secretsFile && o.allowWrite) throw new Error('--secrets-file is refused with --allow-write');
  if (o.secretsFile && !runEnabled(o)) throw new Error('--secrets-file requires --allow-host: secret values are only used to run requests');
}

function intFlag(name, value, { min, max }) {
  if (value === undefined || !/^\d+$/.test(String(value))) throw new Error(`${name} expects a non-negative integer`);
  const n = parseInt(value, 10);
  if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return n;
}

/**
 * Parse `apilix mcp` flags. `cwd` is used to resolve relative --workspace values.
 * @returns {object} options (never reads the environment: nothing is taken from env vars)
 */
function parseMcpArgs(argv, cwd = process.cwd()) {
  const o = {
    help: false,
    version: false,
    workspaces: [],
    workspaceExplicit: false,
    app: false,
    appDir: null,
    appData: false,
    appDataDir: null,
    appDataWorkspaces: [],
    appDataActiveOnly: false,
    secretsFile: null,
    allowWrite: false,
    policyFile: null,
    grants: [],
    grantsIn: [],
    readOnly: false,
    noApproval: false,
    dryRunOnly: false,
    approvalTimeoutSec: 120,
    unsafeAllowWriteAndRun: false,
    noRun: false,
    allowAnyHost: false,
    allowScriptSecrets: false,
    allowHosts: [],
    sslVerification: true,
    insecureHosts: [],
    caCertFile: null,
    includeCredentials: false,
    maxFileBytes: DEFAULTS.maxFileBytes,
    maxOutputChars: DEFAULTS.maxOutputChars,
    requestTimeoutMs: DEFAULTS.requestTimeoutMs,
    runTimeoutSec: DEFAULTS.runTimeoutSec,
    maxRequests: DEFAULTS.maxRequests,
    maxRunSeconds: DEFAULTS.maxRunSeconds,
    maxLineBytes: DEFAULTS.maxLineBytes,
  };
  const args = Array.isArray(argv) ? argv.slice() : [];
  const take = (flag, i) => {
    const v = args[i + 1];
    if (v === undefined || (v.startsWith('--') && v.length > 2)) throw new Error(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    let inline;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    const value = (i2) => { if (inline !== undefined) return inline; const v = take(a, i2); i += 1; return v; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--version': o.version = true; break;
      case '--workspace': {
        const v = value(i);
        if (v.includes('\0')) throw new Error('--workspace contains a NUL byte');
        o.workspaces.push(path.resolve(cwd, v));
        o.workspaceExplicit = true;
        break;
      }
      case '--app': o.app = true; break;
      case '--app-dir': o.app = true; o.appDir = path.resolve(cwd, value(i)); break;
      case '--app-data': o.appData = true; break;
      case '--app-data-dir': o.appData = true; o.appDataDir = path.resolve(cwd, value(i)); break;
      case '--app-data-workspace': o.appDataWorkspaces.push(value(i)); break;
      case '--app-data-active-only': o.appDataActiveOnly = true; break;
      case '--secrets-file': o.secretsFile = path.resolve(cwd, value(i)); break;
      case '--policy': o.policyFile = path.resolve(cwd, value(i)); break;
      case '--allow': o.grants.push(parseGrantArg(a, value(i))); break;
      case '--allow-in': {
        const ws = take(a, i);
        const spec = args[i + 2];
        if (spec === undefined || (spec.startsWith('--') && spec.length > 2)) throw new Error('--allow-in requires a workspace and <feature>:<rights>');
        i += 2;
        o.grantsIn.push({ workspace: ws, ...parseGrantArg(a, spec) });
        break;
      }
      case '--read-only': o.readOnly = true; break;
      case '--no-approval': o.noApproval = true; break;
      case '--dry-run-only': o.dryRunOnly = true; break;
      case '--approval-timeout': o.approvalTimeoutSec = intFlag(a, value(i), { min: 5, max: 3600 }); break;
      case '--allow-write': o.allowWrite = true; break;
      case '--unsafe-allow-write-and-run': o.unsafeAllowWriteAndRun = true; break;
      case '--no-run': o.noRun = true; break;
      case '--allow-any-host': o.allowAnyHost = true; break;
      case '--allow-script-secrets': o.allowScriptSecrets = true; break;
      case '--allow-host': {
        const v = value(i).trim().toLowerCase();
        if (!/^(\*\.)?[a-z0-9._\-\[\]:]+$/.test(v) || v === '*' || v.includes('/')) throw new Error(`--allow-host: invalid pattern "${v}" (use host, *.domain or host:port; a bare "*" is not accepted)`);
        const colons = (v.match(/:/g) || []).length;
        if ((colons === 1 && !/:\d{1,5}$/.test(v)) || /\]:(?!\d{1,5}$)/.test(v) || /^\[[^\]]*$/.test(v)) throw new Error(`--allow-host: invalid pattern "${v}" (an empty or non-numeric port is refused: write host:port, or just host for every port)`);
        const bare = v.startsWith('[') ? v.slice(1, v.indexOf(']')) : (colons === 1 ? v.slice(0, v.indexOf(':')) : v);
        if (bare.replace(/^\*\./, '').replace(/\.$/, '') === '') throw new Error(`--allow-host: invalid pattern "${v}" (the host part is empty: write host, *.domain or host:port)`);
        o.allowHosts.push(v);
        break;
      }
      case '--ssl-verification': o.sslVerification = true; break;
      case '--no-ssl-verification': o.sslVerification = false; break;
      case '--ca-cert': o.caCertFile = path.resolve(cwd, value(i)); break;
      case '--insecure-host': {
        const v = value(i);
        const pattern = normalizePattern(v);
        if (!pattern) throw new Error(`--insecure-host: "${v}" is not a server (host:port, host or *.domain)`);
        o.insecureHosts.push(pattern);
        break;
      }
      case '--include-credentials': o.includeCredentials = true; break;
      case '--max-file-size': o.maxFileBytes = intFlag(a, value(i), { min: 1024, max: 256 * 1024 * 1024 }); break;
      case '--max-output': o.maxOutputChars = intFlag(a, value(i), { min: 1000, max: 2000000 }); break;
      case '--request-timeout': o.requestTimeoutMs = intFlag(a, value(i), { min: 100, max: 300000 }); break;
      case '--run-timeout': o.runTimeoutSec = intFlag(a, value(i), { min: 1, max: 900 }); break;
      case '--max-requests': o.maxRequests = intFlag(a, value(i), { min: 1, max: 100000 }); break;
      case '--max-run-seconds': o.maxRunSeconds = intFlag(a, value(i), { min: 1, max: 86400 }); break;
      case '--max-line-bytes': o.maxLineBytes = intFlag(a, value(i), { min: 4096, max: 64 * 1024 * 1024 }); break;
      default:
        throw new Error(`Unknown option: ${args[i]}`);
    }
  }
  if (o.policyFile) {
    const clash = [['--allow', o.grants.length], ['--allow-in', o.grantsIn.length], ['--read-only', o.readOnly], ['--allow-write', o.allowWrite], ['--allow-host', o.allowHosts.length], ['--allow-any-host', o.allowAnyHost], ['--no-run', o.noRun], ['--no-approval', o.noApproval]].find(([, v]) => v);
    if (clash) throw new Error(`--policy cannot be combined with ${clash[0]}: put it in the policy file`);
  }
  if (o.noRun && o.allowHosts.length > 0) throw new Error('--allow-host has no effect with --no-run');
  if (o.noRun && o.allowAnyHost) throw new Error('--allow-any-host has no effect with --no-run');
  if (o.allowAnyHost && o.allowHosts.length > 0) throw new Error('--allow-any-host and --allow-host are mutually exclusive: either restrict the run tools to some hosts or explicitly allow every host');
  if (o.allowWrite && runEnabled(o) && !o.unsafeAllowWriteAndRun) {
    throw new Error('--allow-write together with the run tools (--allow-host / --allow-any-host) is refused: write + run = arbitrary code execution with your rights: an agent that can write a collection and run it controls what runs (the script sandbox is not a security boundary). Drop --allow-write, or drop the run flags (--allow-host / --allow-any-host), or add --unsafe-allow-write-and-run if you accept that risk.');
  }
  if (!o.appData && (o.appDataWorkspaces.length || o.appDataActiveOnly)) throw new Error('--app-data-workspace / --app-data-active-only require --app-data');
  if (o.appDataWorkspaces.length && o.appDataActiveOnly) throw new Error('--app-data-workspace and --app-data-active-only are mutually exclusive');
  if (o.app && (o.appData || o.workspaces.length)) throw new Error('--app cannot be combined with --app-data or --workspace');
  if (o.appData && o.workspaces.length) throw new Error('--app-data cannot be combined with --workspace');
  if (o.appData && o.allowWrite) throw new Error('--allow-write is refused with --app-data: the app owns and rewrites those files');
  if (!o.policyFile) checkSecretsFlags(o); // with a policy file the hosts and rights are known only once it is read
  if (!o.appData && !o.app && o.workspaces.length === 0) o.workspaces.push(path.resolve(cwd));
  return o;
}

module.exports = { checkSecretsFlags, parseMcpArgs, helpText, runEnabled, runMode, DEFAULTS };
