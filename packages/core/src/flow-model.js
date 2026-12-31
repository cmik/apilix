'use strict';

// Flows: requests of the workspace chained on a canvas, with conditions, loops and variables. A flow is stored in the
// workspace (`workspace.flows`), next to the collections, and points to requests by id: it never holds a copy of them.
//
//   { id, name, description?, version: 1, nodes: [{ id, type, x, y, label?, data }], edges: [{ id, from, out, to }] }
//
// An edge leaves a named output of a block (`out`, see OUTPUTS). An output leads to one block at most: blocks run one
// after the other, but for the branches of a Parallel block. A Cleanup block starts what runs once the rest is over. A Flow block runs another flow of the workspace. Flows come
// from files, imports and remotes: untrusted, so `checkFlow` rebuilds every value and caps the sizes. Pure functions, no Node API: the client shares them.

const { sanitizeAssertion, parsePath, OPS } = require('./assertions');
const { FIELD_TYPES, answerProblem } = require('./flow-ai');

const FLOW_VERSION = 1;
const MAX_FLOWS = 200;
const MAX_NODES = 200;
const MAX_EDGES = 600;
const MAX_NAME = 120;
const MAX_TEXT = 2000;
const MAX_VALUE = 20000;
// what the user writes to explain a flow, a block, an input or an output
const MAX_DESCRIPTION = 10000;
const MAX_NOTE = 2000;
const MAX_VALUE_NOTE = 500;
const MAX_INPUTS = 50;
const MAX_RULES = 20;
const MAX_RETRIES = 10;
const MAX_WAIT_MS = 5 * 60 * 1000;
// a Wait until block sends its request again until its rules are true
const MIN_INTERVAL = 500;
const MAX_UNTIL_MS = 20 * 60 * 1000; // under the time a run may take
const MAX_LOOP = 500; // a flow stops after 1000 steps (see flow-runner.js), the loops themselves not counted
const DEFAULT_LOOP = 100;
const MAX_TOGETHER = 10; // turns of a loop at the same time
const MAX_BRANCHES = 8;
const MAX_CASES = 10; // of a Switch block
const MAX_CASE_NAME = 60;
const MAX_SCRIPT = 100000;
const MAX_FIELDS = 20; // of the answer of an AI block
const MIN_AI_MS = 5000;
const MAX_AI_MS = 5 * 60 * 1000;
const MAX_ANSWER_TOKENS = 8000;
const MAX_FLOW_LEVELS = 5; // a flow that runs a flow that runs a flow...
const MAX_POSITION = 1e6;

const NODE_TYPES = ['start', 'request', 'wait', 'condition', 'switch', 'loop', 'parallel', 'flow', 'script', 'ai', 'variable', 'delay', 'end', 'cleanup'];
/** The outputs of each kind of block, in the order they are drawn. */
const OUTPUTS = {
  start: ['next'],
  request: ['success', 'failure'],
  wait: ['ready', 'timeout', 'failure'],
  condition: ['true', 'false'],
  switch: [...Array.from({ length: MAX_CASES }, (_, i) => `c${i + 1}`), 'other'],
  loop: ['each', 'done'],
  parallel: [...Array.from({ length: MAX_BRANCHES }, (_, i) => `b${i + 1}`), 'done', 'failure'],
  flow: ['success', 'failure'],
  script: ['success', 'failure'],
  ai: ['success', 'failure'],
  variable: ['next'],
  delay: ['next'],
  end: [],
  cleanup: ['next'],
};
/** The blocks a path begins with: nothing leads to them, and a flow has one of each at most. */
const isEntry = (node) => !!node && (node.type === 'start' || node.type === 'cleanup');
/** The ids of the cases of a Switch block as it is stored, in order: each names an output, so that a link follows its case. */
function caseIds(data) {
  const cases = isObject(data) && Array.isArray(data.cases) ? data.cases.slice(0, MAX_CASES) : [];
  return [...new Set(cases.map((c) => (isObject(c) ? c.id : undefined)).filter((c) => c !== 'other' && OUTPUTS.switch.includes(c)))];
}
/** The outputs of one block: those of its kind, less the branches and the cases it does not have. */
function outputsOf(node) {
  if (!node || !Object.prototype.hasOwnProperty.call(OUTPUTS, node.type)) return [];
  if (node.type === 'switch') return [...caseIds(node.data), 'other'];
  if (node.type !== 'parallel') return OUTPUTS[node.type];
  const count = whole(isObject(node.data) ? node.data.branches : undefined, 2, MAX_BRANCHES, 2);
  return OUTPUTS.parallel.filter((out) => !out.startsWith('b') || Number(out.slice(1)) <= count);
}
/** Does this block send a request of a collection, whose response the next ones can read? */
const sendsRequest = (node) => !!node && (node.type === 'request' || node.type === 'wait');
/** Where a value is read in a response. */
const PICKS = ['json', 'header', 'status', 'body'];
const VALUELESS = new Set(['exists', 'not-exists']);
/** How a case of a Switch block compares, and how it is written on its output. */
const CASE_SIGN = { equals: '=', 'not-equals': '≠', contains: 'contains', gt: '>', gte: '≥', lt: '<', lte: '≤' };
const CASE_OPS = Object.keys(CASE_SIGN);
/** Names that would reach the prototype of an object used as a dictionary. */
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null);
const text = (v, max = MAX_TEXT) => (typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
/** A value a user typed: said when it is cut or is not a text, rather than replaced without a word. */
function value(v, max, say, what) {
  if (v !== undefined && !['string', 'number', 'boolean'].includes(typeof v)) say(`${what} that is not a text`);
  else if (String(v === undefined ? '' : v).length > max) say(`${what} longer than ${max} characters`);
  return text(v, max);
}
const coordinate = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-MAX_POSITION, Math.min(MAX_POSITION, v)) : 0);

function whole(v, min, max, fallback) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

/** Why a text cannot name a variable, or null. */
function variableNameError(name) {
  if (typeof name !== 'string' || !name.trim()) return 'needs a variable name';
  if (name.length > 200 || /[{}\u0000-\u001f]/.test(name) || name.trim().startsWith('$')) return 'has a variable name that cannot be used';
  return FORBIDDEN_NAMES.has(name.trim()) ? 'has a variable name that cannot be used' : null;
}

/**
 * The flows of a workspace, as they are stored. Entries that are not a flow at all are dropped; the content of the others
 * is left alone, so that a flow made by a newer version survives a round trip. `checkFlow` cleans what is used.
 */
function readFlows(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const f of raw) {
    if (!isObject(f) || !id(f.id) || seen.has(f.id) || typeof f.name !== 'string' || !Array.isArray(f.nodes) || !Array.isArray(f.edges)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

/** Every request of the collections, `collectionId → requestId → name`. */
function indexRequests(collections) {
  const byCollection = new Map();
  for (const col of Array.isArray(collections) ? collections : []) {
    if (!col || typeof col._id !== 'string') continue;
    const names = new Map();
    const stack = Array.isArray(col.item) ? [...col.item] : [];
    while (stack.length > 0) {
      const item = stack.pop();
      if (!isObject(item)) continue;
      if (Array.isArray(item.item)) stack.push(...item.item);
      else if (typeof item.id === 'string') names.set(item.id, typeof item.name === 'string' ? item.name : '');
    }
    byCollection.set(col._id, names);
  }
  return byCollection;
}

/** What to read, and in the response of which block (`from`: a request block, or empty for the last response). */
function cleanSource(d, say) {
  if (d.pick !== undefined && !PICKS.includes(d.pick)) say('does not say what to read in the response');
  const pick = PICKS.includes(d.pick) ? d.pick : 'json';
  const out = { from: id(d.from) || '', pick };
  if (pick === 'json') {
    out.path = text(d.path, 300).trim() || '$';
    if (parsePath(out.path) === null) say(`has a JSON path that cannot be read: ${out.path.slice(0, 60)}`);
  }
  if (pick === 'header') {
    out.header = text(d.header, 200).trim();
    if (!out.header) say('needs a header name');
  }
  return out;
}

/** An empty text is something to be equal to; every body contains it, and no number is under it. */
const valueForgotten = (type, op, v) => !VALUELESS.has(op) && String(v).trim() === '' && (type === 'status' || type === 'time' || (op !== 'equals' && op !== 'not-equals'));

function cleanRule(raw, say, n) {
  const r = isObject(raw) ? raw : {};
  if (r.on === 'variable') {
    const nameError = variableNameError(r.name);
    if (nameError) { say(`rule ${n} ${nameError}`); return null; }
    if (!OPS.json.includes(r.op)) { say(`rule ${n} has no comparison`); return null; }
    if (!VALUELESS.has(r.op) && typeof r.value !== 'string' && typeof r.value !== 'number') { say(`rule ${n} has no value to compare with`); return null; }
    if (valueForgotten('json', r.op, r.value)) { say(`rule ${n} has no value to compare with`); return null; }
    const path = text(r.path, 300).trim();
    if (path && parsePath(path) === null) { say(`rule ${n} has a JSON path that cannot be read`); return null; }
    return { on: 'variable', name: r.name.trim(), ...(path ? { path } : {}), op: r.op, ...(VALUELESS.has(r.op) ? {} : { value: value(r.value, MAX_TEXT, say, `rule ${n} has a value`) }) };
  }
  const assertion = sanitizeAssertion(r.assertion);
  if (assertion && typeof r.assertion.value === 'string' && r.assertion.value.length > MAX_TEXT) say(`rule ${n} has a value longer than ${MAX_TEXT} characters`);
  if (!assertion) { say(`rule ${n} is not complete`); return null; }
  if (valueForgotten(assertion.type, assertion.op, assertion.value)) { say(`rule ${n} has no value to compare with`); return null; }
  if (assertion.type === 'status' && assertion.op === 'in') {
    // the codes that cannot be read are dropped: a rule must not check less than it says
    const asked = (Array.isArray(r.assertion.value) ? r.assertion.value : String(r.assertion.value).split(',')).map((c) => String(c).trim()).filter(Boolean);
    const wrong = asked.find((c) => !assertion.value.includes(Number(c)));
    if (wrong !== undefined) { say(`rule ${n} has a status that is not a number from 100 to 599: ${wrong.slice(0, 40)}`); return null; }
  }
  delete assertion.enabled;
  return { on: 'response', from: id(r.from) || '', assertion };
}

/** Names and values: the inputs of a flow, or what it returns. `what` names one of them ("input"). */
function cleanValues(list, say, what) {
  const out = [];
  const names = new Set();
  if (Array.isArray(list) && list.length > MAX_INPUTS) say(`has more than ${MAX_INPUTS} ${what}s`);
  for (const raw of (Array.isArray(list) ? list : []).slice(0, MAX_INPUTS)) {
    if (!isObject(raw) || (!raw.name && !raw.value)) continue; // the empty line of a form
    const nameError = variableNameError(raw.name);
    if (nameError) { say(`an ${what} ${nameError}`); continue; }
    const name = raw.name.trim();
    if (names.has(name)) { say(`the ${what} "${name}" is there twice`); continue; }
    names.add(name);
    const description = typeof raw.description === 'string' ? raw.description.slice(0, MAX_VALUE_NOTE) : '';
    out.push({ name, value: value(raw.value, MAX_VALUE, say, `has an ${what} "${name}"`), ...(description.trim() ? { description } : {}) });
  }
  return out;
}

/** The request a block sends, as it is stored: ids, and the name it had. */
function cleanRequest(d, say, ctx) {
  const collectionId = id(d.collectionId) || '';
  const requestId = id(d.requestId) || '';
  if (!requestId || !collectionId) say('has no request');
  else if (ctx.requests && !(ctx.requests.get(collectionId) && ctx.requests.get(collectionId).has(requestId))) {
    say(`uses a request that no longer exists${typeof d.name === 'string' && d.name ? ` ("${d.name.slice(0, 80)}")` : ''}`);
  }
  return { collectionId, requestId, name: text(d.name, 200) };
}

/** What stands on the output of a case: its name, or what it compares with. */
function caseLabel(c) {
  if (!isObject(c)) return '';
  const name = text(c.name, MAX_CASE_NAME).trim();
  if (name) return name;
  const against = text(c.value, 200).replace(/\s+/g, ' ').trim();
  if (!against) return c.op === 'not-equals' ? 'not empty' : 'empty';
  return `${Object.prototype.hasOwnProperty.call(CASE_SIGN, c.op) ? CASE_SIGN[c.op] : '='} ${against.length > 40 ? `${against.slice(0, 40)}…` : against}`;
}

/** A case that is wrong stays, with its output: its link is not wrong too. */
function cleanCases(list, say) {
  const cases = Array.isArray(list) ? list : [];
  if (cases.length === 0) say('has no case');
  if (cases.length > MAX_CASES) say(`has more than ${MAX_CASES} cases`);
  const seen = new Set();
  const out = [];
  for (const [i, raw] of cases.slice(0, MAX_CASES).entries()) {
    const c = isObject(raw) ? raw : {};
    const n = i + 1;
    if (c.id === 'other' || !OUTPUTS.switch.includes(c.id)) { say(`case ${n} needs an id from c1 to c${MAX_CASES}`); continue; }
    if (seen.has(c.id)) { say(`has two cases with the id ${c.id}`); continue; }
    seen.add(c.id);
    if (!CASE_OPS.includes(c.op)) say(`case ${n} has no comparison`);
    const op = CASE_OPS.includes(c.op) ? c.op : 'equals';
    const name = text(c.name, MAX_CASE_NAME).trim();
    const against = value(c.value, MAX_TEXT, say, `case ${n} has a value`);
    if (valueForgotten('json', op, against)) say(`case ${n} has no value to compare with`);
    out.push({ id: c.id, ...(name ? { name } : {}), op, value: against });
  }
  return out;
}

function cleanRules(d, say) {
  const list = Array.isArray(d.rules) ? d.rules.slice(0, MAX_RULES) : [];
  if (list.length === 0) say('has no rule');
  if (Array.isArray(d.rules) && d.rules.length > MAX_RULES) say(`has more than ${MAX_RULES} rules`);
  return { match: d.match === 'any' ? 'any' : 'all', rules: list.map((r, i) => cleanRule(r, say, i + 1)).filter(Boolean) };
}

/** What came with an import or a sync, and was not read yet. */
const pendingReview = (d) => [d.apilixPendingScript, d.apilixPendingImport].some((s) => typeof s === 'string' && s.trim());

/** The fields of the answer of an AI block. Providers take plain names only. */
function cleanFields(list, say) {
  const all = Array.isArray(list) ? list.filter((f) => isObject(f) && (f.name || f.description)) : []; // not the empty line of a form
  if (all.length === 0) say('has no field to ask for');
  if (all.length > MAX_FIELDS) say(`has more than ${MAX_FIELDS} fields`);
  const out = [];
  for (const [i, f] of all.slice(0, MAX_FIELDS).entries()) {
    const name = typeof f.name === 'string' ? f.name.trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,59}$/.test(name) || FORBIDDEN_NAMES.has(name)) { say(`field ${i + 1} needs a name made of letters, digits, "_" and "-"`); continue; }
    if (out.some((o) => o.name === name)) { say(`the field "${name}" is there twice`); continue; }
    if (f.type !== undefined && !FIELD_TYPES.includes(f.type)) say(`the field "${name}" is of an unknown kind`);
    const description = text(f.description, MAX_VALUE_NOTE).trim();
    out.push({ name, type: FIELD_TYPES.includes(f.type) ? f.type : 'text', ...(description ? { description } : {}) });
  }
  return out;
}

const CLEAN = {
  start(d, say) {
    return { inputs: cleanValues(d.inputs, say, 'input'), environmentId: id(d.environmentId) || '' };
  },
  flow(d, say) {
    const flowId = id(d.flowId) || '';
    if (!flowId) say('has no flow');
    return { flowId, name: text(d.name, 200), inputs: cleanValues(d.inputs, say, 'input') };
  },
  request(d, say, ctx) {
    return { ...cleanRequest(d, say, ctx), retries: whole(d.retries, 0, MAX_RETRIES, 0), retryDelay: whole(d.retryDelay, 0, MAX_WAIT_MS, 1000) };
  },
  // the rules read the response it just got, never the one of another block
  wait(d, say, ctx) {
    const { match, rules } = cleanRules(d, say);
    return { ...cleanRequest(d, say, ctx), match, rules: rules.map((r) => (r.on === 'response' ? { ...r, from: '' } : r)), interval: whole(d.interval, MIN_INTERVAL, MAX_WAIT_MS, 2000), timeout: whole(d.timeout, MIN_INTERVAL, MAX_UNTIL_MS, 60000) };
  },
  // `collectionId`: whose variables, domains and protected secrets it goes by; without one it cannot reach the network
  script(d, say, ctx) {
    const collectionId = id(d.collectionId) || '';
    if (collectionId && ctx.requests && !ctx.requests.has(collectionId)) say('uses a collection that no longer exists');
    // one that came with an import or a sync does not run before it was read (see scriptQuarantine.ts in the client)
    const waits = pendingReview(d);
    const script = value(d.script, MAX_SCRIPT, say, 'has a script');
    if (waits) say('has a script that waits for your review');
    else if (!script.trim()) say('has no script');
    return { collectionId, script };
  },
  // a message to the AI of the settings: the model and the key are never in the flow. `saved`: an answer that is used without calling it
  ai(d, say) {
    if (d.mode !== undefined && d.mode !== 'live' && d.mode !== 'saved') say('does not say where its answer comes from');
    if (d.output !== undefined && d.output !== 'text' && d.output !== 'json') say('does not say what kind of answer it wants');
    if (pendingReview(d)) say('waits for your review');
    const nameError = variableNameError(d.name);
    if (nameError) say(nameError);
    const out = {
      mode: d.mode === 'saved' ? 'saved' : 'live',
      system: value(d.system, MAX_VALUE, say, 'has instructions'), prompt: value(d.prompt, MAX_VALUE, say, 'has a message'),
      attach: d.attach === true, ...(d.attach === true ? cleanSource(d, d.mode === 'saved' ? () => {} : say) : {}),
      name: text(d.name, 200).trim(), output: d.output === 'json' ? 'json' : 'text',
      maxTokens: whole(d.maxTokens, 16, MAX_ANSWER_TOKENS, 1024), timeout: whole(d.timeout, MIN_AI_MS, MAX_AI_MS, 60000),
      saved: value(d.saved, MAX_VALUE, say, 'has a saved answer'),
    };
    if (out.output === 'json') out.fields = cleanFields(d.fields, say);
    if (out.mode === 'live') { if (!out.prompt.trim()) say('has no message'); return out; }
    if (!out.saved.trim()) say('has no saved answer');
    else if (out.output === 'json') {
      let data;
      try { data = JSON.parse(out.saved); } catch { /* said below */ }
      const wrong = answerProblem(out.fields, data);
      if (wrong) say(`has a saved answer that cannot be used: ${wrong}`);
    }
    return out;
  },
  condition(d, say) {
    return cleanRules(d, say);
  },
  // what is compared: a text with variables, or a part of a response; the first case that is true gives the way out
  switch(d, say) {
    if (d.mode !== undefined && d.mode !== 'value' && d.mode !== 'response') say('does not say what to compare');
    const compared = d.mode === 'response' ? { mode: 'response', ...cleanSource(d, say) } : { mode: 'value', value: value(d.value, MAX_TEXT, say, 'has a value') };
    if (compared.mode === 'value' && !compared.value.trim()) say('has nothing to compare');
    return { ...compared, cases: cleanCases(d.cases, say) };
  },
  loop(d, say) {
    if (d.mode !== undefined && !['list', 'count', 'variable'].includes(d.mode)) say('does not say what to go through');
    const out = { mode: ['count', 'variable'].includes(d.mode) ? d.mode : 'list', max: whole(d.max, 1, MAX_LOOP, DEFAULT_LOOP), together: whole(d.together, 1, MAX_TOGETHER, 1) };
    for (const [key, fallback] of [['itemVar', 'item'], ['indexVar', 'index']]) {
      const name = typeof d[key] === 'string' && d[key].trim() ? d[key] : fallback;
      const nameError = variableNameError(name);
      if (nameError) say(nameError);
      out[key] = name.trim();
    }
    if (out.itemVar === out.indexVar) say('uses the same name for the item and its position');
    if (out.mode === 'count') out.count = text(d.count === undefined ? '1' : d.count, 200).trim();
    else if (out.mode === 'variable') {
      const nameError = variableNameError(d.variable);
      if (nameError) say(nameError);
      out.variable = text(d.variable, 200).trim();
    } else Object.assign(out, cleanSource({ ...d, pick: 'json' }, say));
    if (out.mode === 'count' && !out.count) say('has no number of turns');
    return out;
  },
  parallel(d) {
    return { branches: whole(d.branches, 2, MAX_BRANCHES, 2), onFailure: d.onFailure === 'wait' ? 'wait' : 'stop' };
  },
  variable(d, say) {
    const nameError = variableNameError(d.name);
    if (nameError) say(nameError);
    const name = text(d.name, 200).trim();
    if (d.mode !== undefined && d.mode !== 'value' && d.mode !== 'response') say('does not say where its value comes from');
    return d.mode === 'response' ? { name, mode: 'response', ...cleanSource(d, say) } : { name, mode: 'value', value: value(d.value, MAX_VALUE, say, 'has a value') };
  },
  delay(d) {
    return { ms: whole(d.ms, 0, MAX_WAIT_MS, 1000) };
  },
  end(d, say) {
    return { status: d.status === 'failure' ? 'failure' : 'success', message: text(d.message, 500), values: cleanValues(d.values, say, 'output') };
  },
  // what hangs from it runs when the flow is over, whatever happened
  cleanup() {
    return {};
  },
};

const TYPE_LABEL = { start: 'Start', request: 'Request', wait: 'Wait until', condition: 'Condition', switch: 'Switch', loop: 'Loop', parallel: 'Parallel', flow: 'Flow', script: 'Script', ai: 'AI', variable: 'Variable', delay: 'Delay', end: 'End', cleanup: 'Cleanup' };

/** The name a block goes by: its label, the name of its request or flow, or its kind. */
function nodeLabel(node) {
  const own = typeof node.label === 'string' ? node.label.trim() : '';
  const request = (sendsRequest(node) || node.type === 'flow') && node.data && typeof node.data.name === 'string' ? node.data.name.trim() : '';
  return own || request || TYPE_LABEL[node.type] || 'Block';
}

/** Does this flow, or one it runs, have a script that goes by no collection? It is kept from every secret of the workspace. */
function hasLooseScript(flow, flows) {
  return [flow, ...subFlows(flow, flows).flows].some((f) => (Array.isArray(f.nodes) ? f.nodes : []).some((n) => isObject(n) && n.type === 'script' && !(isObject(n.data) && id(n.data.collectionId))));
}

/**
 * The first block that calls the AI when this flow runs, in it or in a flow it runs: neither one with a saved answer, nor one no link leads to.
 * @returns {{ flowId: string, node: object } | null}
 */
function liveAiBlock(flow, flows) {
  const byId = new Map(subFlows(flow, flows).flows.map((f) => [f.id, f]));
  const toRun = new Set([flow]);
  for (const raw of toRun) { // a Set is walked while it grows
    const f = checkFlow(raw).flow;
    if (!f) continue;
    const { reached } = reachedNodes(f);
    const node = f.nodes.find((n) => n.type === 'ai' && n.data.mode === 'live' && reached.has(n.id));
    if (node) return { flowId: f.id, node };
    for (const n of f.nodes) if (n.type === 'flow' && reached.has(n.id) && byId.has(n.data.flowId)) toRun.add(byId.get(n.data.flowId));
  }
  return null;
}

/** The names of the inputs of a flow as it is stored. */
function inputNames(raw) {
  const start = isObject(raw) && Array.isArray(raw.nodes) ? raw.nodes.find((n) => isObject(n) && n.type === 'start') : undefined;
  const inputs = start && isObject(start.data) && Array.isArray(start.data.inputs) ? start.data.inputs : [];
  return inputs.filter((i) => isObject(i) && typeof i.name === 'string' && i.name.trim()).map((i) => i.name.trim());
}

/**
 * The flows a flow runs, and those they run: each once, as they are stored, without the flow itself.
 * `problems` name the block of the flow that leads to them.
 * @returns {{ flows: object[], via: Map<string, string>, problems: Array<{ nodeId: string, message: string }> }}
 */
function subFlows(flow, flows) {
  const byId = new Map(readFlows(flows).map((f) => [f.id, f]));
  const problems = [];
  const via = new Map(); // flow id -> the block of `flow` that leads to it
  const nameOf = (f) => text(f.name, MAX_NAME).trim() || 'Untitled flow';
  let level = [{ flow, ids: [flow.id], names: [nameOf(flow)] }];
  for (let depth = 1; level.length > 0; depth++) {
    const next = new Map();
    for (const at of level) {
      for (const n of Array.isArray(at.flow.nodes) ? at.flow.nodes : []) {
        if (!isObject(n) || n.type !== 'flow' || !isObject(n.data) || !id(n.data.flowId)) continue;
        const nodeId = at.nodeId || n.id;
        const where = at.nodeId ? `the flow "${at.names[at.names.length - 1]}"` : `"${nodeLabel(n)}"`;
        const child = byId.get(n.data.flowId);
        if (!child) { problems.push({ nodeId, message: `${where} uses a flow that no longer exists${typeof n.data.name === 'string' && n.data.name ? ` ("${n.data.name.slice(0, 80)}")` : ''}` }); continue; }
        if (at.ids.includes(child.id)) { problems.push({ nodeId, message: `The flows run each other in circles: ${[...at.names, nameOf(child)].map((x) => `"${x}"`).join(' → ')}` }); continue; }
        const known = new Set(inputNames(child));
        const lost = (Array.isArray(n.data.inputs) ? n.data.inputs : []).find((i) => isObject(i) && typeof i.name === 'string' && i.name.trim() && !known.has(i.name.trim()));
        if (lost) problems.push({ nodeId, message: `${where} gives a value to "${lost.name.trim().slice(0, 80)}", which is not an input of the flow "${nameOf(child)}"` });
        if (!next.has(child.id)) next.set(child.id, { flow: child, nodeId, ids: [...at.ids, child.id], names: [...at.names, nameOf(child)] });
      }
    }
    if (next.size > 0 && depth > MAX_FLOW_LEVELS) {
      problems.push({ nodeId: [...next.values()][0].nodeId, message: `Flows can run each other on ${MAX_FLOW_LEVELS} levels at most` });
      break;
    }
    for (const [key, at] of next) if (!via.has(key)) via.set(key, at.nodeId);
    level = [...next.values()];
  }
  const seen = new Set();
  return { flows: [...via.keys()].map((key) => byId.get(key)), via, problems: problems.filter((p) => { const key = `${p.nodeId} ${p.message}`; return !seen.has(key) && seen.add(key); }).slice(0, 20) };
}

/** The ids of the blocks that can run: those the Start and Cleanup blocks lead to. `alone`: Start leads to none. */
function reachedNodes({ nodes, edges }) {
  const next = new Map();
  for (const e of edges) next.set(e.from, [...(next.get(e.from) || []), e.to]);
  const reached = new Set(nodes.filter((n) => n.type === 'start').map((n) => n.id));
  for (const at of reached) for (const to of next.get(at) || []) reached.add(to); // a Set is walked while it grows
  const alone = reached.size === 1;
  for (const n of nodes) if (n.type === 'cleanup') reached.add(n.id);
  for (const at of reached) for (const to of next.get(at) || []) reached.add(to);
  return { reached, next, alone };
}

/**
 * A flow rebuilt from trusted pieces, and what keeps it from running.
 * @param {unknown} raw
 * @param {{ collections?: object[], environments?: object[], flows?: object[], checked?: Map }} [context] when given, the
 *   requests, the environment and the flows it runs must exist in it. `checked`: kept from one call to the next, for a list of flows
 * @returns {{ flow: object|null, issues: Array<{ level: 'error'|'warning', nodeId?: string, message: string }> }}
 *   `flow` is null when the value is not a flow this version can read. A flow with an `error` must not be run.
 */
function checkFlow(raw, context = {}) {
  const issues = [];
  const problem = (message, nodeId, level = 'error') => issues.push({ level, ...(nodeId ? { nodeId } : {}), message });
  if (!isObject(raw) || !id(raw.id) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    problem('This is not a flow');
    return { flow: null, issues };
  }
  if (raw.version !== undefined && raw.version !== FLOW_VERSION) {
    problem('This flow was made with a newer version of Apilix');
    return { flow: null, issues };
  }
  if (raw.nodes.length > MAX_NODES) problem(`A flow holds ${MAX_NODES} blocks at most`);
  if (raw.edges.length > MAX_EDGES) problem(`A flow holds ${MAX_EDGES} links at most`);

  const ctx = { requests: context.collections ? indexRequests(context.collections) : null };
  const nodes = [];
  const byId = new Map();
  for (const n of raw.nodes.slice(0, MAX_NODES)) {
    if (!isObject(n) || !id(n.id)) { problem('A block has no id'); continue; }
    if (byId.has(n.id)) { problem('Two blocks have the same id', n.id); continue; }
    if (!NODE_TYPES.includes(n.type)) { problem('A block is of an unknown kind', n.id); continue; }
    const node = { id: n.id, type: n.type, x: coordinate(n.x), y: coordinate(n.y) };
    if (typeof n.label === 'string' && n.label.trim()) node.label = n.label.trim().slice(0, MAX_NAME);
    if (typeof n.note === 'string' && n.note.trim()) node.note = n.note.slice(0, MAX_NOTE);
    const found = [];
    node.data = CLEAN[n.type](isObject(n.data) ? n.data : {}, (m) => found.push(m), ctx);
    byId.set(node.id, node);
    nodes.push(node);
    for (const m of found) problem(`"${nodeLabel(node)}" ${m}`, node.id);
  }

  const edges = [];
  const taken = new Set();
  for (const e of raw.edges.slice(0, MAX_EDGES)) {
    const from = isObject(e) ? byId.get(e.from) : undefined;
    const to = isObject(e) ? byId.get(e.to) : undefined;
    if (!from || !to || !outputsOf(from).includes(e.out) || isEntry(to)) { problem('A link does not join two blocks', from && from.id); continue; }
    const key = `${e.out} ${from.id}`;
    if (taken.has(key)) { problem(`"${nodeLabel(from)}" has two links on the same output`, from.id); continue; }
    taken.add(key);
    edges.push({ id: id(e.id) || key, from: from.id, out: e.out, to: to.id });
  }

  const starts = nodes.filter((n) => n.type === 'start');
  if (starts.length !== 1) problem(starts.length === 0 ? 'The flow has no Start block' : 'The flow has more than one Start block', starts[1] && starts[1].id);
  const cleanups = nodes.filter((n) => n.type === 'cleanup');
  if (cleanups.length > 1) problem('The flow has more than one Cleanup block', cleanups[1].id);
  for (const n of nodes) {
    // a value can only be read in the response of a request block of this flow
    const sources = n.type === 'condition' ? n.data.rules.map((r) => r.from) : n.type === 'ai' && n.data.mode === 'saved' ? [] : [n.data.from];
    if (sources.some((s) => s && !sendsRequest(byId.get(s)))) problem(`"${nodeLabel(n)}" reads the response of a block that is not there`, n.id);
  }
  if (Array.isArray(context.flows) && nodes.some((n) => n.type === 'flow')) {
    const subs = subFlows({ id: raw.id, name: raw.name, nodes }, context.flows);
    for (const p of subs.problems) problem(p.message, p.nodeId);
    const checked = context.checked || new Map();
    for (const f of subs.flows) {
      // what it runs itself is already in `subs`
      if (!checked.has(f.id)) checked.set(f.id, checkFlow(f, { collections: context.collections }).issues.find((i) => i.level === 'error') || null);
      const wrong = checked.get(f.id);
      if (wrong) problem(`The flow "${text(f.name, MAX_NAME).trim()}" cannot run: ${wrong.message}`, subs.via.get(f.id));
    }
  }
  if (starts.length === 1) {
    const environmentId = starts[0].data.environmentId;
    if (environmentId && Array.isArray(context.environments) && !context.environments.some((e) => e && e._id === environmentId)) {
      problem(`"${nodeLabel(starts[0])}" uses an environment that no longer exists`, starts[0].id);
    }
    const { reached, next, alone } = reachedNodes({ nodes, edges });
    for (const n of cleanups) if (!next.has(n.id)) problem(`Nothing is linked to "${nodeLabel(n)}"`, n.id, 'warning');
    for (const n of nodes) if (!reached.has(n.id)) problem(`"${nodeLabel(n)}" is not linked to the start: it will not run`, n.id, 'warning');
    for (const n of nodes) {
      if (n.type !== 'parallel' || !reached.has(n.id)) continue;
      const branches = edges.filter((e) => e.from === n.id && e.out.startsWith('b'));
      if (branches.length === 0) problem(`"${nodeLabel(n)}" has no branch`, n.id, 'warning');
      // the usual mistake: joining the branches on the next block, which then runs once for each
      const seen = new Set();
      const before = new Set([n.id]); // a link to one of these goes back: it ends the branch
      for (const at of before) for (const e of edges) if (e.to === at) before.add(e.from);
      let joined;
      for (const { to: first } of branches) {
        const mine = new Set(before.has(first) ? [] : [first]);
        for (const at of mine) {
          if (seen.has(at) && !joined && byId.get(at).type !== 'end') joined = at;
          for (const to of next.get(at) || []) if (!before.has(to)) mine.add(to);
        }
        for (const at of mine) seen.add(at);
      }
      if (joined) problem(`"${nodeLabel(byId.get(joined))}" is reached by several branches of "${nodeLabel(n)}": it runs once for each. To run it once, link it to "when done" instead`, joined, 'warning');
    }
    if (alone) problem('Nothing is linked to the Start block', starts[0].id, 'warning');
  }

  const flow = { id: raw.id, name: text(raw.name, MAX_NAME).trim() || 'Untitled flow', version: FLOW_VERSION, nodes, edges };
  if (typeof raw.description === 'string' && raw.description.trim()) flow.description = raw.description.slice(0, MAX_DESCRIPTION);
  return { flow, issues };
}

/** The beginning of a description on one line, without the marks of Markdown. */
function firstWords(markdown, max = 160) {
  if (typeof markdown !== 'string') return '';
  const lines = markdown.slice(0, 2000).split('\n').map((l) => l.trim()).filter((l) => l && !/^(?:[-=*_ ]{3,}|```.*|<.*|\|.*)$/.test(l));
  const words = lines.map((l) => l.replace(/^(?:#{1,6}|>|[-*+]|\d{1,3}[.)])\s+/, '').replace(/!?\[([^\[\]]{0,300})\]\([^()\s]{0,300}\)/g, '$1').replace(/\*\*|__|`/g, '')).join(' ');
  return words.length > max ? `${words.slice(0, max).trimEnd()}…` : words;
}

/** The values of a workspace that are flagged secret, those of a computer or a session included. The short ones are left out: they would be found everywhere. */
function workspaceSecrets(workspace) {
  const secrets = new Set();
  const add = (v) => { const s = typeof v === 'number' ? String(v) : v; if (typeof s === 'string' && s.length >= 4) secrets.add(s); };
  const isSecret = (v) => v.secret === true || (v.type === 'secret' && v.secret !== false);
  const rows = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
  const own = (o, key) => (isObject(o) && Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);
  for (const v of rows(workspace.environments).flatMap((e) => rows(e.values))) if (isSecret(v)) add(v.value);
  for (const [name, meta] of Object.entries(isObject(workspace.globalVariableMeta) ? workspace.globalVariableMeta : {})) if (isObject(meta) && meta.secret) add(own(workspace.globalVariables, name));
  for (const c of rows(workspace.collections)) {
    for (const v of rows(c.variable)) if (isSecret(v)) { add(v.value); add(own(own(workspace.collectionVariables, c._id), v.key)); }
  }
  return secrets;
}

/** The flow a user names, by id or by name. Two flows of the same name must be told apart by id. */
function findFlow(flows, wanted) {
  const list = readFlows(flows);
  const byIdFound = list.find((f) => f.id === wanted);
  if (byIdFound) return { flow: byIdFound };
  const named = list.filter((f) => f.name === wanted);
  const alike = named.length > 0 ? named : list.filter((f) => f.name.trim().toLowerCase() === String(wanted).trim().toLowerCase());
  if (alike.length === 1) return { flow: alike[0] };
  return { flow: null, error: alike.length > 1 ? `Several flows are named "${wanted}": use the id (${alike.map((f) => f.id).join(', ')})` : `No flow named "${wanted}"` };
}

/**
 * Stop a run: its cleanup still runs. Asked again, or while the cleanup runs, it cuts that too.
 * @param {object} runState  `options.runState` of the run.
 */
function stopFlow(runState) {
  // with a data file, the first one means the rows that are left: the cleanup of this one goes on
  if (runState.stopped || (runState.cleaning && !runState.byRow)) runState.cut = true;
  runState.stopped = true;
  runState.paused = false;
  runState.step = null; // no more one block at a time
}

/** What counts as a change of a flow when two copies are compared: not where the blocks stand, nor the date. */
function flowContent(flow) {
  if (!isObject(flow)) return flow;
  const { updatedAt: _at, nodes, ...rest } = flow;
  void _at;
  return { ...rest, nodes: Array.isArray(nodes) ? nodes.map((n) => { if (!isObject(n)) return n; const { x: _x, y: _y, ...node } = n; void [_x, _y]; return node; }) : nodes };
}

module.exports = {
  FLOW_VERSION, MAX_FLOWS, MAX_NODES, MAX_EDGES, MAX_NAME, MAX_RULES, MAX_INPUTS, MAX_LOOP, DEFAULT_LOOP, MAX_TOGETHER, MAX_BRANCHES, MAX_CASES, MAX_CASE_NAME, MAX_FLOW_LEVELS, MAX_SCRIPT, MAX_RETRIES, MAX_WAIT_MS, MIN_INTERVAL, MAX_UNTIL_MS, MAX_DESCRIPTION, MAX_NOTE, MAX_VALUE, MAX_VALUE_NOTE, MAX_FIELDS, MIN_AI_MS, MAX_AI_MS, MAX_ANSWER_TOKENS, FIELD_TYPES,
  NODE_TYPES, OUTPUTS, isEntry, outputsOf, CASE_OPS, caseLabel, sendsRequest, PICKS, TYPE_LABEL,
  readFlows, reachedNodes, checkFlow, subFlows, hasLooseScript, liveAiBlock, findFlow, flowContent, firstWords, workspaceSecrets, nodeLabel, variableNameError, indexRequests, stopFlow,
};
