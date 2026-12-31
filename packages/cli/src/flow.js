'use strict';

/** Pieces of `apilix flow` that need no network: reading a workspace file, the inputs, the text of a run. */

const { looksEncrypted } = require('@apilix/core/stored-secrets');
const { isFlowPackage, readFlowPackage } = require('@apilix/core/flow-package');
const { normalizePattern } = require('@apilix/core/domain-allowlist');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

const someNames = (names) => `${names.slice(0, 10).join(', ')}${names.length > 10 ? '…' : ''}`;

/** What is asked for by {{name}} in a flow file, and nothing in it gives. */
function namesToGive(file) {
  const given = new Set(file.collections.flatMap((c) => (Array.isArray(c.variable) ? c.variable : []).filter((v) => isObject(v) && !v.disabled).map((v) => v.key)));
  const items = [];
  for (const node of file.flows.flatMap((f) => f.nodes)) {
    const d = isObject(node) && isObject(node.data) ? node.data : {};
    for (const v of [...(Array.isArray(d.inputs) ? d.inputs : []), ...(Array.isArray(d.values) ? d.values : [])]) if (isObject(v)) given.add(v.name);
    if (node.type === 'variable') given.add(d.name);
    if (node.type === 'loop') { given.add(d.indexVar || 'index').add(d.itemVar || 'item'); items.push(`${d.itemVar || 'item'}.`); }
  }
  const asked = [...JSON.stringify([file.flows, file.collections]).matchAll(/\{\{([^{}"\\]{1,200})\}\}/g)].map((m) => m[1].trim());
  return [...new Set(asked)].filter((name) => name && !name.startsWith('$') && !given.has(name) && !items.some((start) => name.startsWith(start)));
}

/** The scripts of the requests that wait for a review: they do not run. */
function countPending(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 100) return 0;
  if (Array.isArray(v)) return v.reduce((n, x) => n + countPending(x, depth + 1), 0);
  return Object.entries(v).reduce((n, [key, x]) => n + (key === 'apilixPendingEvent' && Array.isArray(x) ? x.length : key === 'apilixPendingScript' && typeof x === 'string' && x.trim() ? 1 : countPending(x, depth + 1)), 0);
}

/** The variables flagged secret, which the export empties. */
const emptySecrets = (o) => [...(Array.isArray(o.variable) ? o.variable : []).filter((v) => isObject(v) && (v.type === 'secret' || v.secret === true) && !v.value && !v.disabled).map((v) => v.key), ...(Array.isArray(o.item) ? o.item : []).filter(isObject).flatMap(emptySecrets)];

/** What a flow file holds, as a workspace. It has neither the values of its environment nor the database connections. */
function fromFlowFile(json) {
  const file = readFlowPackage(json);
  if (file.collections.length === 0 && file.links.length > 0) throw new Error('This flow was exported without its requests: export it again with "Include the requests", or use an export of the workspace');
  const notes = [];
  const start = file.flow.nodes.find((n) => isObject(n) && n.type === 'start');
  const environment = file.environments.find((e) => isObject(start) && isObject(start.data) && e._id === start.data.environmentId);
  if (environment) notes.push({ about: 'environment', text: `the values of the environment "${environment.name}" are not in a flow file: pass them with --environment.` });
  const secrets = [...new Set(file.collections.flatMap(emptySecrets))];
  if (secrets.length > 0) notes.push({ about: 'environment', text: `the secret variables are empty in a flow file: give ${someNames(secrets)} a value with --environment.` });
  const unknown = namesToGive(file);
  if (unknown.length > 0 && !environment) notes.push({ about: 'environment', orGlobals: true, text: `nothing in the file gives a value to ${someNames(unknown)}: unless a script does, pass it with --environment or --globals.` });
  const pending = countPending(file.collections);
  if (pending > 0) notes.push({ text: `${pending} script(s) of the requests waited for a review when the flow was exported: they do not run, nor do their tests. Enable them in the app and export the flow again.` });
  if (file.masked > 0) notes.push({ text: `${file.masked} value(s) were masked by the export: replace each <redacted> in the file, or the requests are sent with it.` });
  if (file.databases.length > 0) notes.push({ text: `the database connections are not in a flow file (${file.databases.map((d) => d.name).join(', ')}): use an export of the workspace for the requests that need them.` });
  return { flows: file.flows, collections: file.collections, environments: file.environments.map((e) => ({ ...e, values: [] })), responseSchemas: file.responseSchemas, ...(json.allowedDomains === undefined ? {} : { allowedDomains: json.allowedDomains }), mainFlow: file.flow.id, notes };
}

/** The workspace of an export of the app (`{ apilixWorkspaceExport, data }`), of a workspace file or of a flow file. */
function readWorkspace(json) {
  if (isFlowPackage(json)) return fromFlowFile(json);
  const data = isObject(json) && isObject(json.data) ? json.data : json;
  if (!isObject(data) || !Array.isArray(data.collections)) {
    throw new Error('This is not a workspace file: export the workspace (Workspaces > Export) or the flow (Flows > Export) from Apilix');
  }
  return data;
}

/** "name=value" options as an object. The value may hold other "=", and so may a name the flow has (`names`). */
function parseInputs(list, names = []) {
  const out = Object.create(null);
  for (const text of list || []) {
    const known = names.filter((n) => text.startsWith(`${n}=`)).sort((a, b) => b.length - a.length)[0];
    const at = known === undefined ? text.indexOf('=') : known.length;
    if (at <= 0) throw new Error(`Invalid --var "${text}": expected name=value`);
    out[text.slice(0, at).trim()] = text.slice(at + 1);
  }
  return { ...out };
}

/** The environment to use: the one named on the command line, else the one of the Start block, else the one that was open in the app. */
function chooseEnvironment(workspace, flow, wanted) {
  const list = Array.isArray(workspace.environments) ? workspace.environments.filter(isObject) : [];
  if (wanted !== undefined) {
    const found = list.find((e) => e._id === wanted) || list.find((e) => e.name === wanted);
    if (!found) throw new Error(`No environment named "${wanted}" in the workspace${list.length > 0 ? ` (${list.map((e) => e.name).join(', ')})` : ''}`);
    return found;
  }
  const start = flow.nodes.find((n) => isObject(n) && n.type === 'start');
  const id = (start && isObject(start.data) && start.data.environmentId) || workspace.activeEnvironmentId;
  return id ? list.find((e) => e._id === id) || null : null;
}

/**
 * Values the desktop app encrypted with the key of a computer cannot be read here: they are left empty, and counted.
 * One that `given` has is left out instead: it would hide the value the user passed.
 */
function withoutEncrypted(vars, given = {}) {
  let count = 0;
  const out = {};
  for (const [key, value] of Object.entries(vars)) {
    if (!looksEncrypted(value)) out[key] = value;
    else if (!given[key]) { count++; out[key] = ''; }
  }
  return { vars: out, count };
}

/**
 * The domains each collection may call. A workspace exported for a server carries those chosen in the app
 * (`allowedDomains: { [collectionId]: patterns }`); `given` (--allow-domain) takes their place: whoever
 * runs the file decides, and a file from someone else cannot add domains to those.
 */
function flowDomains(workspace, given) {
  const own = workspace.allowedDomains;
  if (given || own === undefined) return given;
  if (!isObject(own)) throw new Error('allowedDomains must be an object keyed by collection id');
  const out = [];
  for (const c of workspace.collections) {
    if (!isObject(c) || typeof c._id !== 'string') continue;
    const list = Object.prototype.hasOwnProperty.call(own, c._id) ? own[c._id] : null;
    if (list !== null && !(Array.isArray(list) && list.every((d) => normalizePattern(d)))) throw new Error(`allowedDomains of "${c._id}" must be a list of domains`);
    out.push([c._id, list]);
  }
  return Object.fromEntries(out);
}

const MARK = { true: '✓', false: '✗' };

/** One line per block, indented in the loops. Values of variables are not printed. */
function formatStep(step, chalk) {
  const status = step.result && !step.result.error && step.result.status !== undefined ? ` ${step.result.status}` : '';
  const branch = step.path.slice(step.path.findLastIndex((p) => p.flow) + 1).filter((p) => p.branch).map((p) => p.branch).join('.');
  const where = branch ? ` [branch ${branch}]` : '';
  // a Switch block says the value it compared: only the way it took is printed
  const told = step.type === 'condition' ? ` → ${step.out}` : step.type === 'switch' && step.ok ? ` → ${String(step.message).split(' → ').pop()}` : step.message ? `  ${step.message}` : '';
  const line = `${'  '.repeat(step.path.length)}${MARK[step.ok]} ${step.label}${where}${status}${told}${['request', 'wait', 'script', 'ai', 'delay'].includes(step.type) ? `  (${step.durationMs} ms)` : ''}`;
  return step.ok ? line : chalk.red(line);
}

function formatOutcome(run, name, chalk) {
  const word = run.status === 'passed' ? chalk.green('passed') : chalk.red(run.status);
  return `Flow "${name}" ${word}: ${run.stepCount === undefined ? '' : `${run.stepCount} step${run.stepCount === 1 ? '' : 's'}, `}${run.durationMs} ms${run.message ? `. ${run.message}` : ''}${run.cleanup && run.cleanup.message && run.cleanup.message !== run.message ? `. ${run.cleanup.message}` : ''}`;
}

module.exports = { flowDomains, readWorkspace, parseInputs, chooseEnvironment, withoutEncrypted, formatStep, formatOutcome };
