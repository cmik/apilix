'use strict';

/**
 * Rights policy: which rights (read / write / delete / execute, plus create for workspaces) the agent has on each
 * feature, globally and per workspace. Pure data and functions: no I/O. The operator chooses it at start (flags or
 * `--policy <file>`); nothing the agent sends can change it.
 *
 * Rights are independent: `execute` does not imply `read`, `delete` does not imply `write`.
 * `write` requires `read` on the same feature (writing blind makes no sense).
 */

/** Rights that make sense for each feature. */
const FEATURES = {
  workspaces: ['read', 'create', 'write', 'delete'],
  requests: ['read', 'write', 'delete'],
  flows: ['read', 'write', 'delete'], // with requests:read, as a flow names requests
  environments: ['read', 'write', 'delete'],
  runner: ['read', 'execute'],
  databases: ['read', 'write', 'execute'],
  mocks: ['read', 'write', 'execute'],
  history: ['read'],
  docs: ['read'],
};

/** Rights granted when nothing says otherwise: what the server has always allowed (browsing, docs, run results). */
const DEFAULT_RIGHTS = {
  requests: ['read'],
  flows: ['read'],
  environments: ['read'],
  docs: ['read'],
  runner: ['read'],
};

/** Rights that change something (refused with --app-data, which is read-only for now). */
const MUTATING = new Set(['write', 'delete', 'create']);

/** Rights with no tool yet: accepted in a policy, but they open nothing until a later phase. */
const NO_TOOL_YET = {};

/**
 * Rights of a workspace the agent created itself: the `created` block of the policy (it replaces what it lists), or
 * this default, which only ADDS to the global rights: it can fill the workspace (requests and environments read,
 * write, delete) but nothing is run from it (execute is dropped), so that creating + writing never amounts to
 * writing + running.
 */
const createdBlock = (policy) => {
  if (policy.created) return policy.created;
  if (!grantsAnywhere(policy, 'workspaces', 'create')) return null;
  const g = policy.global;
  const plus = (f, extra) => new Set([...(g[f] || []), ...extra]);
  return {
    workspaces: plus('workspaces', ['read']),
    requests: plus('requests', ['read', 'write', 'delete']),
    flows: plus('flows', ['read', 'write', 'delete']),
    environments: plus('environments', ['read', 'write', 'delete']),
    runner: new Set([...(g.runner || [])].filter((r) => r !== 'execute')),
    // nothing is run from a created workspace, so the other execute rights are dropped as well
    ...Object.fromEntries(['databases', 'mocks'].filter((f) => g[f]).map((f) => [f, new Set([...g[f]].filter((r) => r !== 'execute'))])),
  };
};

class PolicyError extends Error {}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

const emptyBlock = () => ({});
const cloneBlock = (b) => Object.fromEntries(Object.entries(b).map(([f, s]) => [f, new Set(s)]));
const defaultBlock = () => Object.fromEntries(Object.entries(DEFAULT_RIGHTS).map(([f, r]) => [f, new Set(r)]));

function checkRights(where, feature, rights) {
  if (!Array.isArray(rights)) throw new PolicyError(`${where}: "${feature}" must be a list of rights`);
  const seen = new Set();
  for (const r of rights) {
    if (typeof r !== 'string' || !FEATURES[feature].includes(r)) {
      throw new PolicyError(`${where}: "${String(r).slice(0, 40)}" is not a right of "${feature}" (allowed: ${FEATURES[feature].join(', ')})`);
    }
    seen.add(r);
  }
  return seen;
}

/** One block of a policy file: { feature: [rights] | { rights: [...], allowHosts?, allowAnyHost? } }. */
function parseBlock(where, doc, { allowHostsOk }) {
  if (!isPlainObject(doc)) throw new PolicyError(`${where} must be an object`);
  const rights = {};
  let hosts = [];
  let anyHost = false;
  for (const [feature, value] of Object.entries(doc)) {
    if (!Object.prototype.hasOwnProperty.call(FEATURES, feature)) {
      throw new PolicyError(`${where}: unknown feature "${feature.slice(0, 40)}" (known: ${Object.keys(FEATURES).join(', ')})`);
    }
    if (isPlainObject(value)) {
      if (feature !== 'runner') throw new PolicyError(`${where}: only "runner" takes an object (rights, allowHosts)`);
      for (const k of Object.keys(value)) if (!['rights', 'allowHosts', 'allowAnyHost'].includes(k)) throw new PolicyError(`${where}: runner has no "${k.slice(0, 40)}" setting`);
      rights.runner = checkRights(`${where}.runner`, 'runner', value.rights === undefined ? [] : value.rights);
      if (value.allowHosts !== undefined || value.allowAnyHost !== undefined) {
        if (!allowHostsOk) throw new PolicyError(`${where}.runner: allowHosts / allowAnyHost are only accepted in "global" (the host guard is process-wide)`);
        if (value.allowHosts !== undefined) {
          if (!Array.isArray(value.allowHosts) || value.allowHosts.some((h) => typeof h !== 'string')) throw new PolicyError(`${where}.runner.allowHosts must be a list of strings`);
          hosts = value.allowHosts;
        }
        if (value.allowAnyHost !== undefined) {
          if (typeof value.allowAnyHost !== 'boolean') throw new PolicyError(`${where}.runner.allowAnyHost must be true or false`);
          anyHost = value.allowAnyHost;
        }
      }
    } else {
      rights[feature] = checkRights(where, feature, value);
    }
  }
  return { rights, hosts, anyHost };
}

function parseApproval(doc) {
  if (doc === undefined) return { mode: 'on', timeoutSec: 120 };
  if (doc === 'on' || doc === 'off') return { mode: doc, timeoutSec: 120 };
  if (isPlainObject(doc)) {
    for (const k of Object.keys(doc)) if (!['mode', 'timeoutSec'].includes(k)) throw new PolicyError(`approval: unknown setting "${k.slice(0, 40)}"`);
    const mode = doc.mode === undefined ? 'on' : doc.mode;
    if (mode !== 'on' && mode !== 'off') throw new PolicyError('approval.mode must be "on" or "off"');
    const t = doc.timeoutSec === undefined ? 120 : doc.timeoutSec;
    if (!Number.isInteger(t) || t < 5 || t > 3600) throw new PolicyError('approval.timeoutSec must be an integer between 5 and 3600');
    return { mode, timeoutSec: t };
  }
  throw new PolicyError('approval must be "on", "off" or { mode, timeoutSec }');
}

/**
 * Build a policy from a parsed `--policy` file.
 * A feature listed in a block REPLACES the default for it (`"docs": []` denies it); unlisted features keep it.
 */
function parsePolicyFile(doc) {
  if (!isPlainObject(doc)) throw new PolicyError('the policy must be a JSON object');
  for (const k of Object.keys(doc)) {
    if (!['version', 'global', 'workspaces', 'created', 'approval'].includes(k)) throw new PolicyError(`unknown top-level key "${k.slice(0, 40)}" (known: version, global, workspaces, created, approval)`);
  }
  if (doc.version !== undefined && doc.version !== 1) throw new PolicyError('only "version": 1 is supported');
  const g = parseBlock('global', doc.global === undefined ? {} : doc.global, { allowHostsOk: true });
  const global = { ...defaultBlock(), ...g.rights };
  const overrides = [];
  if (doc.workspaces !== undefined) {
    if (!isPlainObject(doc.workspaces)) throw new PolicyError('"workspaces" must be an object keyed by workspace name or id');
    for (const [key, block] of Object.entries(doc.workspaces)) {
      if (!key) throw new PolicyError('"workspaces": a key is empty');
      const { approval: wsApproval, ...rest } = isPlainObject(block) ? block : {};
      if (wsApproval !== undefined && wsApproval !== 'on' && wsApproval !== 'off') throw new PolicyError(`workspaces["${key.slice(0, 60)}"].approval must be "on" or "off"`);
      overrides.push({ key, rights: parseBlock(`workspaces["${key.slice(0, 60)}"]`, isPlainObject(block) ? rest : block, { allowHostsOk: false }).rights, ...(wsApproval ? { approval: wsApproval } : {}) });
    }
  }
  const created = doc.created === undefined ? null : parseBlock('created', doc.created, { allowHostsOk: false }).rights;
  return finish({ global, overrides, created, allowHosts: g.hosts, allowAnyHost: g.anyHost, approval: parseApproval(doc.approval), source: 'file' });
}

/**
 * The policy as a document `parsePolicyFile` accepts (so the app can show it and edit it). Approval is left out: with
 * --app it is decided in the app.
 */
function toDoc(p) {
  const block = (b) => Object.fromEntries(Object.entries(b).map(([f, s]) => [f, [...s].sort()]));
  const global = block(p.global);
  if (global.runner || p.allowHosts.length || p.allowAnyHost) {
    global.runner = { rights: [...(p.global.runner || [])].sort(), ...(p.allowHosts.length ? { allowHosts: p.allowHosts.slice() } : {}), ...(p.allowAnyHost ? { allowAnyHost: true } : {}) };
  }
  const doc = { version: 1, global };
  if (p.overrides.length) doc.workspaces = Object.fromEntries(p.overrides.map((o) => [o.key, block(o.rights)]));
  if (p.created) doc.created = block(p.created);
  return doc;
}

/** Nothing granted at all: what an unreadable policy from the app falls back to. */
const denyAll = () => parsePolicyFile({ global: { requests: [], environments: [], docs: [], runner: [] } });

/** Replace what a policy holds without changing the object: whoever kept a reference sees the new rights. */
function replaceInPlace(target, next) {
  for (const k of Object.keys(target)) delete target[k];
  Object.assign(target, next);
  return target;
}

/** `feature:right,right` as given to --allow / --allow-in. */
function parseGrant(text, flag) {
  const m = /^([a-z]+):([a-z]+(?:,[a-z]+)*)$/.exec(String(text));
  if (!m) throw new PolicyError(`${flag}: expected <feature>:<right>[,<right>...], got "${String(text).slice(0, 60)}"`);
  const [, feature, list] = m;
  if (!Object.prototype.hasOwnProperty.call(FEATURES, feature)) throw new PolicyError(`${flag}: unknown feature "${feature}" (known: ${Object.keys(FEATURES).join(', ')})`);
  return { feature, rights: checkRights(flag, feature, list.split(',')) };
}

/**
 * Build a policy from the command-line flags. Flags only GRANT (they add to the default); a policy file is needed to
 * deny. The older flags are shortcuts: --allow-host / --allow-any-host = execute on the runner, --allow-write =
 * write on requests, --no-run = no execution.
 */
function policyFromFlags(o) {
  const global = defaultBlock();
  const add = (block, feature, rights) => { block[feature] = new Set([...(block[feature] || []), ...rights]); };
  if (o.allowWrite) add(global, 'requests', ['write']);
  if (o.allowHosts.length || o.allowAnyHost) add(global, 'runner', ['execute']);
  for (const g of o.grants || []) add(global, g.feature, g.rights);
  const overrides = [];
  for (const a of o.grantsIn || []) {
    let o2 = overrides.find((x) => x.key === a.workspace);
    if (!o2) { o2 = { key: a.workspace, rights: {} }; overrides.push(o2); }
    add(o2.rights, a.feature, a.rights);
  }
  // a workspace block replaces the global rights of the features it names: start it from the global ones
  for (const ov of overrides) for (const f of Object.keys(ov.rights)) ov.rights[f] = new Set([...(global[f] || []), ...ov.rights[f]]);
  if (o.readOnly) {
    const wanted = [...(o.grants || []), ...(o.grantsIn || [])].some((g) => [...g.rights].some((r) => r !== 'read')) || o.allowWrite || o.allowHosts.length || o.allowAnyHost;
    if (wanted) throw new PolicyError('--read-only cannot be combined with a right other than read (--allow-write, --allow-host, --allow-any-host, --allow ...:write|delete|execute)');
  }
  if (o.noRun && [...(o.grants || []), ...(o.grantsIn || [])].some((g) => g.rights.has('execute'))) throw new PolicyError('--no-run cannot be combined with an execute right');
  return finish({
    global, overrides, created: null,
    allowHosts: o.allowHosts.slice(), allowAnyHost: o.allowAnyHost === true,
    approval: { mode: o.noApproval ? 'off' : 'on', timeoutSec: o.approvalTimeoutSec || 120 },
    readOnly: o.readOnly === true, source: 'flags',
  });
}

function finish(p) {
  if (p.readOnly) {
    // only read survives, everywhere
    for (const block of [p.global, ...p.overrides.map((x) => x.rights), ...(p.created ? [p.created] : [])]) {
      for (const f of Object.keys(block)) block[f] = new Set([...block[f]].filter((r) => r === 'read'));
    }
  }
  return p;
}

const sameWorkspace = (block, ws) => block.key === ws.id || (!ws.ambiguousName && block.key === ws.name);

/**
 * Rights of one workspace: the global ones, overlaid by the blocks that name it. A block naming the workspace by
 * name is applied first, then one naming it by id; a name shared by several workspaces never matches.
 * @param {{id:string, name:string, ambiguousName?:boolean}} ws
 * @returns {Object<string, Set<string>>}
 */
function rightsFor(policy, ws) {
  const out = cloneBlock(policy.global);
  if (!ws) return out;
  const created = ws.created === true ? createdBlock(policy) : null; // a workspace this session created
  if (created) {
    // only the `created` block applies: a block naming the new workspace (it chose the name) must not add rights on top
    for (const [f, s] of Object.entries(created)) out[f] = new Set(s);
    return out;
  }
  // broadest first: the folder the workspace file lives in, then its name, then its id
  const byGroup = ws.group ? policy.overrides.filter((b) => b.key === ws.group && b.key !== ws.id && b.key !== ws.name) : [];
  const byName = policy.overrides.filter((b) => b.key !== ws.id && sameWorkspace(b, ws));
  const byId = policy.overrides.filter((b) => b.key === ws.id);
  for (const b of [...byGroup, ...byName, ...byId]) for (const [f, s] of Object.entries(b.rights)) out[f] = new Set(s);
  // validate() checks each block alone; two blocks can name the same workspace (by name and by id) and add up
  if (!policy.unsafeAllowWriteAndRun && has(out, 'requests', 'write')) {
    for (const f of ['runner', 'databases']) if (has(out, f, 'execute')) out[f].delete('execute');
  }
  return out;
}

/** Approval mode for one workspace: the global one, overlaid by the blocks that name it (same order as the rights). */
function approvalFor(policy, ws) {
  let mode = policy.approval.mode;
  if (!ws) return mode;
  const byGroup = ws.group ? policy.overrides.filter((b) => b.key === ws.group && b.key !== ws.id && b.key !== ws.name) : [];
  const byName = policy.overrides.filter((b) => b.key !== ws.id && sameWorkspace(b, ws));
  const byId = policy.overrides.filter((b) => b.key === ws.id);
  for (const b of [...byGroup, ...byName, ...byId]) if (b.approval) mode = b.approval;
  return mode;
}

const can = (policy, ws, feature, right) => !!(rightsFor(policy, ws)[feature] || new Set()).has(right);

/** True when some scope (global or a workspace block) grants the right: used to decide whether a tool is listed. */
function grantsAnywhere(policy, feature, right) {
  if ((policy.global[feature] || new Set()).has(right)) return true;
  return policy.overrides.some((b) => (b.rights[feature] || new Set()).has(right));
}

/** Scopes to check at start: the global one and each workspace block, as effective rights. */
function scopes(policy) {
  const list = [{ label: 'global', rights: cloneBlock(policy.global) }];
  for (const b of policy.overrides) {
    const r = cloneBlock(policy.global);
    for (const [f, s] of Object.entries(b.rights)) r[f] = new Set(s);
    list.push({ label: `workspace "${b.key}"`, rights: r });
  }
  const created = createdBlock(policy);
  if (created) {
    const r = cloneBlock(policy.global);
    for (const [f, s] of Object.entries(created)) r[f] = new Set(s);
    list.push({ label: 'created workspaces', rights: r });
  }
  return list;
}

const has = (rights, feature, right) => !!(rights[feature] && rights[feature].has(right));

/**
 * Refuse what cannot work or is too dangerous, and list what deserves a warning. Throws PolicyError.
 * @param {object} policy
 * @param {{appData?:boolean, unsafeAllowWriteAndRun?:boolean}} ctx
 * @returns {{warnings:string[]}}
 */
function validate(policy, { appData = false, unsafeAllowWriteAndRun = false } = {}) {
  const warnings = [];
  policy.unsafeAllowWriteAndRun = unsafeAllowWriteAndRun; // rightsFor() applies the same rule to what blocks add up to
  for (const { label, rights } of scopes(policy)) {
    for (const feature of Object.keys(rights)) {
      if (has(rights, feature, 'write') && !has(rights, feature, 'read')) {
        throw new PolicyError(`${label}: "${feature}" has write without read; add read (writing blind is refused)`);
      }
    }
    if (appData) {
      for (const [feature, set] of Object.entries(rights)) {
        for (const r of set) if (MUTATING.has(r)) throw new PolicyError(`${label}: ${feature}:${r} is refused with --app-data: the desktop app owns and rewrites those files`);
      }
    }
    const runs = has(rights, 'runner', 'execute') || has(rights, 'databases', 'execute');
    if (has(rights, 'requests', 'write') && runs && !unsafeAllowWriteAndRun) {
      throw new PolicyError(`${label}: requests:write together with execute is refused: write + run = arbitrary code execution with your rights: an agent that can write a collection and run it controls what runs (the script sandbox is not a security boundary). Drop one of them, or add --unsafe-allow-write-and-run if you accept that risk.`);
    }
    if (has(rights, 'environments', 'write') && runs) {
      warnings.push(`${label}: environments:write together with execute lets the agent change a base URL or a token that a later run will send; keep the approval window on.`);
    }
  }
  if (policy.created && !grantsAnywhere(policy, 'workspaces', 'create')) warnings.push('"created" is set but nothing grants workspaces:create, so it never applies');
  const anyRun = grantsAnywhere(policy, 'runner', 'execute');
  if (anyRun && policy.allowHosts.length === 0 && !policy.allowAnyHost) {
    throw new PolicyError('runner:execute needs the hosts it may reach: --allow-host <pattern> (or "allowHosts" in the policy), or an explicit --allow-any-host');
  }
  if (!anyRun && (policy.allowHosts.length || policy.allowAnyHost)) {
    throw new PolicyError('hosts are listed but nothing grants runner:execute');
  }
  if (policy.allowAnyHost && policy.allowHosts.length) throw new PolicyError('allowHosts and allowAnyHost are mutually exclusive: either restrict the run tools to some hosts or explicitly allow every host');
  for (const [feature, rights] of Object.entries(NO_TOOL_YET)) {
    for (const r of rights) if (scopes(policy).some((s) => has(s.rights, feature, r)) && !(DEFAULT_RIGHTS[feature] || []).includes(r)) warnings.push(`${feature}:${r} is accepted but no tool uses it yet`);
  }
  return { warnings };
}

/** Tool name -> rights of which at least one scope must grant ALL of the listed pairs (any list = alternatives). */
const TOOL_VISIBILITY = {
  list_collections: [[['requests', 'read']], [['environments', 'read']], [['runner', 'execute']]],
  list_requests: [[['requests', 'read']], [['runner', 'execute']]],
  get_request: [[['requests', 'read']]],
  export_docs: [[['requests', 'read'], ['docs', 'read']]],
  get_last_results: [[['runner', 'read']]],
  run_request: [[['runner', 'execute']]],
  run_collection: [[['runner', 'execute']]],
  import_collection: [[['requests', 'write']]],
  list_workspaces: [[['workspaces', 'read']]],
  create_workspace: [[['workspaces', 'create']]],
  rename_workspace: [[['workspaces', 'write']]],
  duplicate_workspace: [[['workspaces', 'read'], ['workspaces', 'create']]],
  delete_workspace: [[['workspaces', 'delete']]],
  create_collection: [[['requests', 'write']]],
  upsert_folder: [[['requests', 'write']]],
  upsert_request: [[['requests', 'write']]],
  upsert_requests: [[['requests', 'write']]],
  move_item: [[['requests', 'write']]],
  delete_collection: [[['requests', 'delete']]],
  delete_item: [[['requests', 'delete']]],
  set_collection_variables: [[['environments', 'write']]],
  upsert_environment: [[['environments', 'write']]],
  set_globals: [[['environments', 'write']]],
  delete_environment: [[['environments', 'delete']]],
  update_collection: [[['requests', 'write']]],
  copy_item: [[['requests', 'write']]],
  list_databases: [[['databases', 'read']]],
  upsert_database: [[['databases', 'write']]],
  delete_database: [[['databases', 'write']]],
  list_mocks: [[['mocks', 'read']]],
  upsert_mock_collection: [[['mocks', 'write']]],
  upsert_mock_route: [[['mocks', 'write']]],
  delete_mock: [[['mocks', 'write']]],
  list_history: [[['history', 'read']]],
  run_database_query: [[['databases', 'execute']]],
  start_mock_server: [[['mocks', 'execute']]],
  stop_mock_server: [[['mocks', 'execute']]],
  set_active_environment: [[['environments', 'write']]],
  list_examples: [[['requests', 'read']]],
  add_example: [[['requests', 'write']]],
  delete_example: [[['requests', 'delete']]],
  list_schemas: [[['requests', 'read']]],
  list_flows: [[['flows', 'read'], ['requests', 'read']]],
  get_flow: [[['flows', 'read'], ['requests', 'read']]],
  upsert_flow: [[['flows', 'write'], ['requests', 'read']]],
  patch_flow: [[['flows', 'write'], ['requests', 'read']]],
  delete_flow: [[['flows', 'delete'], ['requests', 'read']]],
  upsert_schema: [[['requests', 'write']]],
  set_request_schemas: [[['requests', 'write']]],
};

/** Is the tool worth listing? (A call is still checked against the workspace it targets.) */
function toolVisible(policy, name) {
  const alternatives = TOOL_VISIBILITY[name];
  if (!alternatives) return true;
  return alternatives.some((pairs) => scopesGrant(policy, pairs));
}

function scopesGrant(policy, pairs) {
  // the scope of the workspaces this session creates counts too: the agent can create one, then fill it
  return scopes(policy).some((s) => pairs.every(([f, r]) => has(s.rights, f, r)));
}

const fmt = (rights) => Object.entries(rights).filter(([, s]) => s.size).map(([f, s]) => `${f}:${[...s].join(',')}`).join(' ') || '(nothing)';

/** One line per scope, for the start-up log. */
function describe(policy) {
  return scopes(policy).map((s) => `${s.label}: ${fmt(s.rights)}`);
}

module.exports = { toDoc, denyAll, replaceInPlace,
  FEATURES, DEFAULT_RIGHTS, PolicyError,
  parsePolicyFile, parseGrant, policyFromFlags, validate,
  rightsFor, approvalFor, can, grantsAnywhere, toolVisible, describe,
};
