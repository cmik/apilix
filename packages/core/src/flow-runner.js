'use strict';

// Runs a flow (see flow-model.js): walks from block to block and sends the requests with the same engine as the Runner
// (authentication, variables, scripts, assertions, schema checks, databases).
//
// A "lane" is one walk with its own variables. A flow is one lane, until a Parallel block, or a loop that does several
// turns at the same time, starts others from a copy of what it knows. When they are over, what each one changed is
// brought back, in the order of the branches: the last one wins, and the step says so.
//
// A Flow block runs another flow in a lane of its own: it sees its inputs, not the variables or the responses of the
// flow that runs it, which gets the values its End block returns. Environment, globals and cookies are common to all.
//
// Variables of the flow (inputs, Variable blocks, loop items) live for the run and win over the others, like the columns
// of a data file: `{{name}}` in a request, `apx.iterationData.get("name")` in a script. What scripts write goes on from
// one request to the next: environment and globals for the whole flow, collection variables for their own collection.
//
// What hangs from the Cleanup block runs last, in the same lane, whatever ended the flow (its end, a failure, a limit, a
// Stop), with limits of its own: only a second Stop cuts it (see `stopFlow` in flow-model.js). A block that fails there does not keep
// the next ones from running.

const { executeRequest, scriptLimits, WIRE_TEXT, flattenItemsWithScripts, buildVariables, mergeCookies } = require('./request-engine');
const { resolveVariables } = require('./variable-resolver');
const { InputError, toResultData, generateRunId, waitForResume, awaitDelay, MAX_RUN_RUNTIME_MS } = require('./collection-runner');
const { normalizeSchemaMode, schemaStatus, buildSchemaTest, createSchemaChecker } = require('./schema-link');
const { untrustedList } = require('./tls-trust');
const { runScript, without } = require('./script-runtime');
const { encodedForms } = require('./script-secrets');
const { isSecretInput, isSensitiveHeader } = require('./docs/doc-redact');
const { isCredentialIn, redactReceived } = require('./docs/flow-text');
const { applyInheritedAuth } = require('./inherit-auth');
const { isResultFailed } = require('./rerun-select');
const { evaluateAssertions, describeAssertion, parsePath, readPath } = require('./assertions');
const { xmlToObject, looksLikeXml } = require('./xml-object');
const { MAX_AI_CALLS, MAX_ANSWER, answerSchema, answerProblem } = require('./flow-ai');
const { caseLabel, checkFlow, reachedNodes, subFlows, nodeLabel, outputsOf, sendsRequest, variableNameError } = require('./flow-model');

/** A flow that goes round in circles (a condition that never changes) stops here. The turns of the loops are not counted... */
const MAX_STEPS = 1000;
/** ...unless there are too many of them: loops that hold nothing but loops. */
const MAX_ALL_STEPS = 5000;
/** A cleanup has its own limits: the flow may have used up those it had. Without the loops, with them, and all the cleanups of a run. */
const MAX_CLEANUP_STEPS = 100;
const MAX_CLEANUP_ALL_STEPS = 500;
const MAX_CLEANUPS_STEPS = 5000;
const MAX_CLEANUP_MS = 2 * 60 * 1000;
/** Where a cleanup goes on after a block that failed. */
const ONWARD = { request: 'success', wait: 'ready', flow: 'success', script: 'success', ai: 'success', parallel: 'done', loop: 'done', variable: 'next', delay: 'next', switch: 'other', condition: 'false' };
/** Requests of a flow being sent at the same time, whatever its branches and loops. */
const MAX_AT_ONCE = 10;
/** What a request has left to end its scripts once its time is over, before it is no longer waited for. */
const GIVE_UP_MS = 2000;
const MAX_ITEM_FIELDS = 100;
const MAX_SHOWN = 200;
/** Variables told with each step: characters of a value, names in a step, characters in the whole run. */
const MAX_TOLD_VALUE = 500;
const MAX_TOLD_NAMES = 200;
/** Values made from secrets that are recognised wherever they go. */
const MAX_QUIET = 500;
const MAX_TOLD = 8_000_000;
/** Values hidden from the AI: past that, it is no longer called. */
const MAX_AI_SECRETS = 10000;
/** About a credential without being one: `tokenUrl`, `authMode`. */
/** Whatever is under one of these is one. */
const STRONG_NAME = /passw|pwd|secret|token|credential/i;
/** Values of a response that are looked at. */
const MAX_HEARD = 50000;
const SETTING_NAME = /(?:url|uri|endpoint|mode|type|expir\w{0,10})$/i;
/** Words and addresses are only hidden where the variable stands: elsewhere they can be there by themselves. */
const ORDINARY = /^(?:[A-Za-z]{1,40}(?: [A-Za-z]{1,40}){0,10}|https?:\/\/.*)$/;
const DOTS = '••••••';

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const asText = (v) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v));
const shown = (v) => (v.length > MAX_SHOWN ? `${v.slice(0, MAX_SHOWN)}…` : v);

/** A block that cannot do its work: the flow stops there and fails. */
class BlockError extends Error {}

/** JSON as it was sent: an integer too long for a number (an id) stays a text with all its digits. */
function parseJson(body) {
  return JSON.parse(body, (_key, value, context) => (
    typeof value === 'number' && !Number.isSafeInteger(value) && context && /^-?\d+$/.test(context.source) ? context.source : value
  ));
}

/** The body as it was received: `body` has been through JSON once already. */
const received = (result) => (typeof result[WIRE_TEXT] === 'string' ? result[WIRE_TEXT] : typeof result.body === 'string' ? result.body : '');

function bodyData(result) {
  const body = received(result);
  try { return parseJson(body); } catch {
    const xml = looksLikeXml(body) ? xmlToObject(body) : null;
    if (xml && xml.ok) return xml.data;
    throw new BlockError('the response is not JSON');
  }
}

const isXml = (result) => { try { parseJson(received(result)); return false; } catch { return looksLikeXml(received(result)); } };

function pickValue(source, result) {
  if (!result) throw new BlockError('there is no response to read yet');
  // the body of a request that failed on the way is the text of the error
  if (result.error) throw new BlockError(`the request got no response (${shown(String(result.error))})`);
  if (source.pick === 'status') {
    const status = schemaStatus(result);
    if (status === null || status === undefined) throw new BlockError('the response has no status');
    return status;
  }
  if (source.pick === 'body') return received(result);
  if (source.pick === 'header') {
    const wanted = source.header.toLowerCase();
    const key = Object.keys(result.headers || {}).find((k) => k.toLowerCase() === wanted);
    if (key === undefined) throw new BlockError(`the response has no header "${source.header}"`);
    const value = result.headers[key];
    return Array.isArray(value) ? value.join(', ') : String(value);
  }
  const hit = readPath(bodyData(result), parsePath(source.path));
  if (!hit.found) throw new BlockError(`"${source.path}" is not in the response`);
  return hit.value;
}

/** A variable rule, with the comparisons of the JSON assertions. A variable is a text, unless a path reads inside it. */
function checkVariable(rule, vars, resolve) {
  const name = `Variable ${rule.name}${rule.path ? ` ${rule.path}` : ''}`;
  const known = Object.prototype.hasOwnProperty.call(vars, rule.name) && vars[rule.name] !== undefined && vars[rule.name] !== null;
  let body = known ? JSON.stringify(String(vars[rule.name])) : '';
  if (known) {
    // a list or an object is one for its length and what it contains; "12" stays a text there, and a number for "greater than"
    const asJson = rule.path || ['gt', 'gte', 'lt', 'lte', 'type'].includes(rule.op);
    const asList = rule.op.startsWith('length-') || rule.op === 'contains' || rule.op === 'not-contains';
    if (asJson || asList) {
      try { const value = JSON.parse(vars[rule.name]); if (asJson || (value && typeof value === 'object')) body = String(vars[rule.name]); } catch { /* a plain text */ }
    }
  }
  const assertion = { type: 'json', path: rule.path || '$', op: rule.op, value: rule.value };
  const label = describeAssertion(assertion).replace(/^JSON \S*/, () => name);
  if (!known) return { name: label, passed: rule.op === 'not-exists', error: rule.op === 'not-exists' ? null : 'The variable is not set' };
  const [checked] = evaluateAssertions([assertion], { body }, { resolve });
  return { name: label, passed: checked.passed, error: checked.error };
}

/** `size` places; the others wait for their turn. */
function createSlots(size) {
  let free = size;
  const waiting = [];
  return {
    take: () => (free > 0 ? (free--, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve))),
    give: () => { const next = waiting.shift(); if (next) next(); else free++; },
  };
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Add to `names` those whose value is not the same in both dictionaries. */
function noteChanges(names, before, after) {
  for (const k of Object.keys(after)) if (k !== '__proto__' && (!has(before, k) || before[k] !== after[k])) names.add(k);
  for (const k of Object.keys(before)) if (!has(after, k)) names.add(k);
}

/** What a dictionary now holds under these names: a name set again to the value it had is a change too. */
function changesOf(names, after) {
  return { set: [...names].filter((k) => has(after, k)).map((k) => [k, after[k]]), removed: [...names].filter((k) => !has(after, k)) };
}

/** The cookies of `after` that `before` does not have as they are. */
function newCookies(before, after) {
  return Object.keys(after).flatMap((domain) => {
    const known = new Set((has(before, domain) && Array.isArray(before[domain]) ? before[domain] : []).map((c) => JSON.stringify(c)));
    return (Array.isArray(after[domain]) ? after[domain] : []).filter((c) => c && !known.has(JSON.stringify(c)));
  });
}

/**
 * Check a flow and what it needs before anything is sent.
 * @param {object} payload  `{ flow, flows?, collections, environment, environments?, collectionVariables: { [collectionId]: {} }, globals, inputs?, ... }`,
 *   `flows`: those of the workspace, or at least the ones the flow runs; the rest as for a collection run (cookies, databases, schemas, secretKeys, allowedDomains, dbQueryFn...).
 *   `aiFn`: calls the AI for the AI blocks (the input of `runFlowPrompt` of @apilix/ai); without it a flow that needs one is refused, `aiUnavailable` says why
 */
function prepareFlowRun(payload, options = {}) {
  if (!isObject(payload) || !payload.flow) throw new InputError('Missing flow');
  const collections = (Array.isArray(payload.collections) ? payload.collections : []).filter((c) => isObject(c) && typeof c._id === 'string' && Array.isArray(c.item));
  const { flow, issues } = checkFlow(payload.flow, { collections, flows: Array.isArray(payload.flows) ? payload.flows : [], ...(Array.isArray(payload.environments) ? { environments: payload.environments } : {}) });
  const errors = issues.filter((i) => i.level === 'error');
  if (!flow || errors.length > 0) {
    const error = new InputError(`The flow cannot run: ${errors.slice(0, 5).map((i) => i.message).join('; ')}${errors.length > 5 ? `; and ${errors.length - 5} more` : ''}`);
    error.issues = errors;
    throw error;
  }
  const subs = subFlows(flow, payload.flows).flows.map((f) => checkFlow(f).flow);
  const used = new Set([flow, ...subs].flatMap((f) => f.nodes).filter((n) => n.data.collectionId).map((n) => n.data.collectionId));
  const byCollection = new Map();
  for (const collection of collections) {
    if (!used.has(collection._id)) continue;
    const items = applyInheritedAuth(collection.item, collection.auth);
    byCollection.set(collection._id, { collection, items, requests: new Map(flattenItemsWithScripts(items, collection.event).map((r) => [r.id, r])) });
  }
  if (typeof payload.aiFn !== 'function') {
    // said before anything is sent, not halfway
    const byId = new Map(subs.map((f) => [f.id, f]));
    const toRun = new Set([flow]);
    for (const f of toRun) { // a Set is walked while it grows
      const { reached } = reachedNodes(f);
      for (const n of f.nodes) if (n.type === 'flow' && reached.has(n.id) && byId.has(n.data.flowId)) toRun.add(byId.get(n.data.flowId));
      const node = f.nodes.find((n) => n.type === 'ai' && n.data.mode === 'live' && reached.has(n.id));
      if (!node) continue;
      const error = new InputError(`The flow cannot run: "${nodeLabel(node)}" calls the AI. ${typeof payload.aiUnavailable === 'string' ? payload.aiUnavailable : 'It cannot be called from here'}`);
      error.issues = [{ level: 'error', ...(f === flow ? { nodeId: node.id } : {}), message: error.message }];
      throw error;
    }
  }
  return { payload, flow, subs, byCollection, ai: { calls: 0 }, runId: options.runId || generateRunId() };
}

/**
 * @returns {Promise<{ runId, status: 'passed'|'failed'|'stopped', message: string, steps: object[], durationMs: number, failedStep?: number }>}
 *   Each step: `{ step, nodeId, type, label, path, out, ok, durationMs, message?, value?, returned?, rules?, result?, notes? }`.
 *   `path`: the loops and branches it runs in, outermost first (`{ nodeId, turn, of }`, `{ nodeId, branch }`, or
 *   `{ nodeId, flow: name }` for the steps of a flow it runs), with the `step` that started it when others run at the same time.
 *   Steps are numbered as they start; `failedStep` is the one that made the flow fail.
 *   With `options.tellVariables`, a step also has `variables`: those of the flow after it, and what it changed elsewhere
 *   (`{ name, scope, text?, change?: 'added'|'changed'|'removed', was? }`), or `variablesCut` once the run told too many.
 *   Protected values and those of `payload.hiddenKeys` (names) are not told.
 *   With `options.hideAsked`, the secret variables and what the inputs with the name of a secret were given are masked in what an alert tells of each request.
 *   `ranMs`: `durationMs` without the pauses. `payload.variables`: variables the flow has from the start (see flow-data-runner.js).
 *   `ai`: what the AI blocks used (`{ calls, inputTokens, outputTokens }`), when one ran. Their steps have it too, with the `model` and what was `sent`, masked.
 *   `cleanup`: how the Cleanup block went (`{ status, message? }`), when there is one.
 *   `options.runState`: `paused` and `stopped`, read all along, and `cut` for the cleanup (see `stopFlow` in flow-model.js); `breakpoints` (`{ [flowId]: [nodeId] }`): the run pauses before
 *   these blocks; `step: 'asked'` with `paused: false`: do one block, then pause again. Each of these pauses sends a `paused`
 *   event with the block that comes next (`{ nodeId, type, label, path, reason: 'breakpoint'|'step', variables? }`).
 */
async function executePreparedFlowRun(prepared, options = {}) {
  const { payload, flow, subs, byCollection, runId } = prepared;
  const startedAt = Date.now();
  const runState = options.runState || { paused: false, stopped: false };
  const collectSteps = options.collectSteps !== false;
  const maxSteps = Math.min(MAX_STEPS, options.maxSteps || MAX_STEPS);
  /** With `tellVariables`, the secret values seen so far come before the step: whoever keeps the results has to hide them. */
  let secretsSent = 0;
  const send = (event, data) => {
    if (typeof options.onEvent !== 'function') return;
    if ((event === 'step-end' || event === 'flow-end') && untold.size > secretsSent) {
      const values = [...untold].slice(secretsSent).filter((value) => value.length >= 4);
      secretsSent = untold.size;
      if (values.length > 0) options.onEvent('secrets', { values });
    }
    options.onEvent(event, data);
  };

  const graphOf = (f) => {
    const nodes = new Map(f.nodes.map((n) => [n.id, n]));
    const links = new Map(f.edges.map((e) => [`${e.out} ${e.from}`, e.to]));
    const outputs = new Set(f.nodes.filter((n) => n.type === 'end').flatMap((n) => n.data.values.map((v) => v.name)));
    return { id: f.id, name: f.name, nodes, outputs, start: f.nodes.find((n) => n.type === 'start'), cleanup: f.nodes.find((n) => n.type === 'cleanup'), nextOf: (node, out) => nodes.get(links.get(`${out} ${node.id}`)) };
  };
  const mainGraph = graphOf(flow);
  const graphs = new Map(subs.map((f) => [f.id, graphOf(f)]));

  const schemaMode = normalizeSchemaMode(payload.schemaMode);
  const schemas = Array.isArray(payload.schemas) ? payload.schemas : [];
  const schemaRegistry = schemas.filter((s) => s && typeof s.name === 'string' && s.schema).map((s) => ({ name: s.name, schema: s.schema }));
  const schemaCtx = { registry: schemaRegistry, timedOut: new Map() };
  const schemaCheck = createSchemaChecker({ schemas, links: {}, mode: schemaMode, ctx: schemaCtx });

  /** One list for the whole flow, or one per collection (`{ [collectionId]: patterns | null }`, null: any domain). One left out may call none. */
  const domainsOf = (collectionId) => (collectionId === '' ? [] : isObject(payload.allowedDomains)
    ? (Object.prototype.hasOwnProperty.call(payload.allowedDomains, collectionId) ? payload.allowedDomains[collectionId] : [])
    : payload.allowedDomains ?? null);
  /** Names scripts cannot read: one list, or one per collection. A collection without a list, or no collection (''), gets every name of the others. */
  const secretsOf = (collectionId) => (isObject(payload.secretKeys)
    ? (collectionId !== '' && Object.prototype.hasOwnProperty.call(payload.secretKeys, collectionId) ? payload.secretKeys[collectionId] : Object.values(payload.secretKeys).flat())
    : payload.secretKeys || []);

  const startCollectionVariables = new Map([...byCollection.keys()].map((key) => {
    const all = isObject(payload.collectionVariables) ? payload.collectionVariables : {};
    return [key, has(all, key) ? { ...all[key] } : {}];
  }));

  const slots = createSlots(MAX_AT_ONCE);
  const steps = [];
  /** The variables whose value is not told, and the values they have or had in this run, also as they are written in JSON, a URL or a form. */
  const secretNames = new Set([...(isObject(payload.secretKeys) ? Object.values(payload.secretKeys).flat() : payload.secretKeys || []), ...(Array.isArray(payload.hiddenKeys) ? payload.hiddenKeys : [])]);
  const untold = new Set();
  let longest = 0; // of these values
  const note = (secret) => {
    for (const form of secret.length < 4 ? [secret] : encodedForms(secret)) { untold.add(form); longest = Math.max(longest, form.length); }
  };
  /** For the AI blocks: every value the secrets have, or had before a script renewed them. A response can still hold an old one. */
  const forTheAi = new Set();
  const callsAi = typeof payload.aiFn === 'function' && [flow, ...subs].some((f) => f.nodes.some((n) => n.type === 'ai'));
  /** What an AI block answered is no secret, whatever its fields are called: it was not given any. The values, by variable. */
  const answered = new Map();
  const isAnswer = (name, value) => answered.has(name) && answered.get(name).has(value);
  const fieldsOf = new Map(); // variable of a JSON answer -> those of its fields
  const noteAnswer = (name, value) => { if (!answered.has(name)) answered.set(name, new Set()); answered.get(name).add(value); };
  /** By its name: `password`, `login.token`; not `ticket.key` with PROJ-12. */
  const byName = (name, value) => !SETTING_NAME.test(name) && name.split('.').some((part, i, all) => isCredentialIn(part, value, all[i - 1]));
  /** Where a value was read tells more than the variable it is kept in: `access_token` in `x`, the `code` of one of the `errors` in `item.code`. */
  const judged = new Map(); // variable -> value -> is it a secret? Only when its own name says otherwise
  const judge = (name, value, secret) => {
    if (!callsAi) return;
    if (!judged.has(name)) judged.set(name, new Map());
    if (secret === byName(name, value)) judged.get(name).delete(value); else judged.get(name).set(value, secret);
  };
  const soundsSecret = (name, value) => !isAnswer(name, value) && (judged.get(name)?.get(value) ?? byName(name, value));
  /** The values that sound like a secret by the name of their variable: a script that copies one does not say so. */
  const heard = new Set();
  /** The name a value was read under: a `code` read in `error` is the one of an error. */
  const readUnder = new Map(); // variable -> value -> name
  const keepForAi = (name, value, secret = secretNames.has(name)) => {
    if (!callsAi || forTheAi.size > MAX_AI_SECRETS) return;
    const text = asText(value);
    if (!secret && text.length >= 6 && soundsSecret(name, text)) heard.add(text);
    // known by its name only: a short value would be found in ordinary words
    if (secret ? text.length >= 4 : text.length >= 8 && !ORDINARY.test(text) && soundsSecret(name, text)) for (const form of encodedForms(text)) forTheAi.add(form);
  };
  const keepAllForAi = (scope) => { if (callsAi) for (const name of Object.keys(scope)) keepForAi(name, scope[name]); };
  const noteSecret = (name, value) => {
    keepForAi(name, value);
    const secret = String(value ?? '');
    if (options.tellVariables && secret !== '' && secretNames.has(name) && !untold.has(secret)) note(secret);
  };
  /** What the inputs with the name of a secret were given: not in the messages of the run, which alerts repeat. */
  const askedSecrets = new Set();
  const askedNames = new Set();
  const askSecret = (name, value) => {
    const text = asText(value);
    if (text === '' || !isSecretInput(name)) return;
    askedNames.add(name);
    if (!isAnswer(name, value)) keepForAi(name, value, !SETTING_NAME.test(name) && !ORDINARY.test(text));
    if (text.trim().length >= 4) for (const form of encodedForms(text)) askedSecrets.add(form).add(form.toLowerCase()); // a host is told in lower case
  };
  /** By its name in the template (a value can be short, or cut), or by its value, unless that is a word the author wrote. */
  const quotesInput = (text, template) => {
    const asked = String(template ?? '');
    if ((asked.match(/\{\{[^{}]*\}\}/g) || []).some((ref) => askedNames.has(ref.slice(2, -2).trim()))) return true;
    const written = asked.replace(/\{\{[^{}]*\}\}/g, '\n');
    // by its beginning: the end of a long one can be cut
    return [...askedSecrets].some((value) => text.includes(value.slice(0, 16)) && !written.includes(value));
  };
  /** What was made from a secret, or taken out of one: known by its value too, unless it can be a plain word or a number. */
  let quietNoted = 0;
  const noteQuiet = (value) => {
    if (!options.tellVariables || quietNoted >= MAX_QUIET || value.length > 2000 || untold.has(value)) return;
    if (value.length < 20 && !(value.length >= 6 && /\d/.test(value) && /[A-Za-z]/.test(value))) return;
    quietNoted++;
    note(value);
  };
  /** A value as it is told. Only what is shown is searched for secrets: a variable can hold a whole response. */
  const asTold = (value) => {
    const full = asText(value);
    const seen = full.length > MAX_TOLD_VALUE + longest ? full.slice(0, MAX_TOLD_VALUE + longest) : full;
    const words = new Set(seen.split(/[^A-Za-z0-9]+/));
    // as in "Basic …": what base64 holds is as good as written
    const decoded = (seen.match(/[A-Za-z0-9+/_-]{8,}/g) || []).map((run) => Buffer.from(run, 'base64').toString('utf8')).join('\n');
    for (const secret of untold) {
      if (secret.length < 3 ? full === secret : secret.length === 3 ? full === secret || words.has(secret) : seen.includes(secret) || decoded.includes(secret)) return DOTS;
    }
    return full.length > MAX_TOLD_VALUE ? `${full.slice(0, MAX_TOLD_VALUE)}…` : full;
  };
  let told = 0;
  const collectionDefaults = new Map([...byCollection].map(([key, { collection }]) => [key, buildVariables({}, {}, {}, {}, Array.isArray(collection.variable) ? collection.variable.filter(isObject) : [])]));
  let count = 0;
  let aiUsed = null;
  /** Set by what ends the whole flow, from any lane: an End block, a limit. */
  let over = null;
  const finish = (status, message, step) => { if (!over) over = { status, message, ...(status === 'failed' && step ? { failedStep: step } : {}) }; };
  /** How long the run was paused: it does not count in the time it may take. Read by all that waits for the end of a pause. */
  let pausedMs = 0;
  let pausedAt = null;
  const pausedNow = () => {
    if (runState.paused) pausedAt ??= Date.now();
    else if (pausedAt !== null) { pausedMs += Date.now() - pausedAt; pausedAt = null; }
    return runState.paused;
  };
  const root = { get paused() { return pausedNow(); }, get stopped() { return !!runState.stopped || over !== null; } };
  /** How long the run took, without its pauses. */
  const ranFor = () => { pausedNow(); return Date.now() - startedAt - pausedMs - (pausedAt === null ? 0 : Date.now() - pausedAt); };
  /** What the flow may use, or one of its cleanups: `end` is called with why it is over, and `isOver` says so. */
  function createBudget({ maxMs, maxSteps: max, maxAll, isOver, end: stop, tooLong, tooMany, signal, limitsRequests }) {
    const from = ranFor();
    let all = 0;
    let counted = 0; // without the loops
    const budget = {
      signal,
      outOfTime() { if (!isOver() && ranFor() - from > maxMs) stop(tooLong); return isOver(); },
      atLimit() { if (!budget.outOfTime() && (counted >= max || all >= maxAll)) stop(tooMany(all)); return isOver(); },
      step(node) { all++; if (node.type !== 'loop') counted++; },
      /** What a request may take at most. */
      left: () => (limitsRequests ? Math.max(1000, maxMs - (ranFor() - from)) : Infinity),
    };
    return budget;
  }
  const mainBudget = createBudget({
    maxMs: options.maxRuntimeMs || MAX_RUN_RUNTIME_MS, maxSteps, maxAll: MAX_ALL_STEPS, isOver: () => over !== null, end: (why) => finish('failed', why), signal: options.signal,
    tooLong: `The flow ran for more than ${MAX_RUN_RUNTIME_MS / 60000} minutes`, tooMany: (n) => `The flow was stopped after ${n} steps: it goes round in circles, or its loops have too many turns`,
  });
  let cleanupSteps = 0; // of the cleanups of the flows it runs, all together
  /** A cleanup that failed in a flow the run did not wait for: no block tells it. */
  let unseen = null;
  function begin(node, path, outs, budget) {
    count++;
    budget.step(node);
    const base = { step: count, nodeId: node.id, type: node.type, label: nodeLabel(node), path };
    send('step-start', outs ? { ...base, outs } : base);
    return { base, from: Date.now() };
  }
  function end({ base, from }, done, variables) {
    if (done.notes && done.notes.length === 0) delete done.notes;
    const { end: _end, failed: _failed, cause: _cause, goTo: _goTo, values: _values, ...rest } = done;
    void [_end, _failed, _cause, _goTo, _values];
    const step = { ...base, ok: true, ...rest, ...variables, durationMs: Date.now() - from };
    if (collectSteps) steps.push(step);
    send('step-end', step);
  }

  /** Breakpoints and steps. `stepLane`: the lane that does the step, or the one that was stopped last. `waiting`: lanes about to do a block. */
  let laneCount = 0;
  let stepLane = 0;
  const waiting = new Set();
  /** The lane whose block was told at the pause, and whether it was stopped meanwhile: another one then tells its own. */
  let announced = 0;
  let orphan = false;
  const isBreakpoint = (graph, node) => {
    if (runState.stopped) return false; // its cleanup goes to the end
    const all = runState.breakpoints;
    return isObject(all) && has(all, graph.id) && Array.isArray(all[graph.id]) && all[graph.id].includes(node.id);
  };
  /**
   * Wait until a lane may do its next block. 'stopped', or 'go'.
   * A step is 'asked', then 'running' in one lane, until this lane or one it started comes to its next block, or is 'over'
   * when the lane ended first: the next lane that comes to a block pauses the run. Meanwhile the others wait.
   * `visit.seen`: the run was already paused before this block, for this turn.
   */
  async function gate({ family, halt, graph }, visit, told) {
    const { node } = visit;
    const me = family[family.length - 1];
    const pause = (reason) => { runState.paused = true; runState.step = null; stepLane = me; announced = me; orphan = false; visit.seen = true; send('paused', { ...told(), reason }); };
    waiting.add(me);
    try {
      for (;;) {
        if (halt.stopped) { if (halt.paused && announced === me) orphan = true; return 'stopped'; }
        if (halt.paused) { if (orphan) pause('step'); await new Promise((resolve) => setTimeout(resolve, 50)); continue; }
        orphan = false;
        if (runState.step === 'asked' && (stepLane === me || !waiting.has(stepLane))) { runState.step = 'running'; stepLane = me; return 'go'; }
        if (!runState.step) {
          if (visit.seen || !isBreakpoint(graph, node)) return 'go';
          pause('breakpoint');
        } else if (runState.step === 'over' || (runState.step === 'running' && family.includes(stepLane))) pause('step');
        else await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally { waiting.delete(me); }
  }

  /** Not when the run was paused since the gate, nor while another lane does its step. */
  const mayGo = ({ family, halt }) => !halt.paused && (!runState.step || (runState.step === 'running' && stepLane === family[family.length - 1]));

  /** Another lane does its step, or is about to: a request that is tried again waits. Not when no other can take the step. */
  const stepElsewhere = (family) => (runState.step === 'running' && !family.includes(stepLane)) || (runState.step === 'asked' && waiting.size > 0);

  /**
   * One walk. `init`: what it knows when it starts (`snapshot()` of the lane it comes from), `halt` (paused, stopped) and
   * `around`, the loops and branches it is in: a link to one of these blocks ends it, as the end of its path does.
   * `budget`: the steps and the time it may use. `graph` is the flow it walks in, `call` the run of that flow (its inputs, `finish` for its End blocks, `trail`: where it runs).
   */
  function createLane(init) {
    let environment = { ...init.environment };
    let globals = { ...init.globals };
    let cookies = { ...init.cookies };
    const collectionVariables = new Map([...init.collectionVariables].map(([key, vars]) => [key, { ...vars }]));
    const flowVars = { ...init.flowVars };
    let { halt, call, budget } = init; // its cleanup has its own
    const { graph } = init;
    let began = false;
    const { nextOf } = graph;
    const family = [...(init.family || []), ++laneCount]; // the lanes it comes from, and itself
    const around = init.around.map((f) => ({ ...f, vars: { ...f.vars }, hidden: new Set(f.hidden), untold: new Set(f.untold), written: new Set() }));
    /** The names given a value in this lane, by where they are. */
    const written = { environment: new Set(), globals: new Set(), vars: new Set(), collections: new Map([...collectionVariables.keys()].map((key) => [key, new Set()])) };
    /** The loops being run in this lane, outermost first. */
    const frames = [];
    const allFrames = () => [...around, ...frames];
    const pathOf = (list) => [...call.trail, ...list.map((f) => ({ nodeId: f.nodeId, ...(f.items ? { turn: f.index + 1, of: f.items.length } : { branch: f.branch }), ...(f.step ? { step: f.step } : {}) }))];
    const branchesOf = (node) => outputsOf(node).filter((out) => out.startsWith('b') && nextOf(node, out));
    /** The number of the turn, for scripts. */
    const turnNow = () => { const loop = allFrames().reverse().find((f) => f.items); return loop ? loop.index + 1 : 1; };
    const responses = new Map(init.responses);
    let last = init.last; // the last response
    let lastCollection = init.lastCollection; // and its collection, whose variables the other blocks can use

    const row = () => Object.assign({}, flowVars, ...allFrames().map((f) => f.vars));
    /** The innermost loop that gives a value to this name, if any: it wins over the variable of the flow. */
    const frameOf = (name) => allFrames().reverse().find((f) => Object.prototype.hasOwnProperty.call(f.vars, name));
    const variables = () => {
      const at = byCollection.get(lastCollection);
      return buildVariables(environment, collectionVariables.get(lastCollection) || {}, globals, row(), at ? at.collection.variable : []);
    };
    const resolve = (text) => resolveVariables(String(text), variables());
    const responseOf = (from) => (from ? responses.get(from) : last);

    /** Flow variables that hold a value scripts cannot read: they cannot read them either, and they are not shown. */
    const hidden = new Set(init.hidden);
    const hiddenNow = () => Object.keys(row()).filter((name) => { const frame = frameOf(name); return frame ? frame.hidden.has(name) : hidden.has(name); });
    const protectedNames = () => new Set([...(isObject(payload.secretKeys) ? Object.values(payload.secretKeys).flat() : payload.secretKeys || []), ...hiddenNow()]);
    const isProtected = (name) => protectedNames().has(name);
    const holdsSecret = (template, value) => {
      const vars = variables();
      return [...protectedNames()].some((name) => {
        const secret = Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name] ?? '') : '';
        // a very short value would be found everywhere: only a direct use counts
        return secret !== '' && value.includes(secret) && (secret.length >= 4 || template.includes(name));
      });
    };
    /**
     * Flow variables made from one of `secretNames`: scripts may read them, but they are not shown. Kept apart from
     * `hidden`. A plain word taken from a secret list is not a secret in another variable (see noteQuiet).
     */
    const quiet = new Set(init.quiet);
    const quietNow = () => Object.keys(row()).filter((name) => { const frame = frameOf(name); return (frame ? frame.untold : quiet).has(name); });
    const isQuiet = (template, value) => {
      if (!options.tellVariables || (template && !template.includes('{{'))) return false;
      const vars = variables();
      const uses = (name) => template.includes(name) && has(vars, name) && String(vars[name] ?? '') !== '' && value.includes(String(vars[name]));
      return asTold(value) === DOTS || quietNow().some(uses) || [...secretNames].some((name) => {
        const secret = has(vars, name) ? String(vars[name] ?? '') : '';
        return secret.length >= 4 ? value.includes(secret) : uses(name);
      });
    };
    /** An error quotes the values, sometimes cut: not when one of them is protected. `template` is what was compared or read. */
    const withoutSecret = (text, template, instead) => {
      const asked = String(template ?? '');
      const names = [...protectedNames(), ...(options.tellVariables ? [...secretNames, ...quietNow()] : [])];
      return holdsSecret('', text) || isQuiet('', text) || quotesInput(text, template) || (asked.includes('{{') && names.some((name) => asked.includes(name))) ? instead : text;
    };
    /** Which of these variables are not told to the AI: secrets, and those that go by the name of one. */
    const hiddenForAi = (vars) => {
      const names = new Set([...protectedNames(), ...secretNames, ...quietNow(), ...[...askedNames].filter((name) => !SETTING_NAME.test(name) && !isAnswer(name, vars[name]))]);
      return (name) => names.has(name) || soundsSecret(name, asText(vars[name]));
    };
    /** `{{answer}}` alone: an answer copied as it is, or given to another flow, is still one. By what is written, not by an equal value. */
    const isAnswerRef = (template) => {
      const ref = /^\s*\{\{([^{}]*)\}\}\s*$/.exec(String(template ?? ''));
      if (!callsAi || !ref) return false;
      const name = ref[1].trim();
      const vars = variables();
      return has(vars, name) && isAnswer(name, vars[name]);
    };
    /** Is this text made from one of them? What is copied from it is not told either. */
    const madeFromHidden = (template) => {
      if (!callsAi || !String(template ?? '').includes('{{')) return false;
      const vars = variables();
      const isHidden = hiddenForAi(vars);
      return (String(template).match(/\{\{[^{}]*\}\}/g) || []).map((ref) => ref.slice(2, -2).trim()).some((name) => has(vars, name) && isHidden(name));
    };
    /**
     * Texts for the AI. A variable that is a secret, or has the name of one, is never put in; `secretValues` are those to
     * mask wherever else they are, in a response for example.
     */
    const forAi = (...texts) => {
      const vars = { ...variables() };
      const isHidden = hiddenForAi(vars);
      for (const name of [...protectedNames(), ...secretNames, ...quietNow()]) if (has(vars, name)) keepForAi(name, vars[name], true);
      const asked = new Set(texts.flatMap((text) => (text.match(/\{\{[^{}]*\}\}/g) || []).map((ref) => ref.slice(2, -2).trim())));
      const leftOut = [];
      const answers = {}; // put in place once the rest is masked: `key: {{answer.key}}` is not a credential
      for (const name of Object.keys(vars)) if (isHidden(name)) { vars[name] = '<redacted>'; if (asked.has(name)) leftOut.push(name); } else if (asked.has(name) && isAnswer(name, vars[name])) { answers[name] = vars[name]; delete vars[name]; } else if (asked.has(name)) vars[name] = redactReceived(asText(vars[name]), readUnder.get(name)?.get(vars[name])); // a JSON, a YAML or an XML is read alone, not in the middle of a sentence
      return { resolved: texts.map((text) => resolveVariables(text, vars)), leftOut, answers, secretValues: [...forTheAi] };
    };
    const SECRET_RULE = 'The rule is not met (a value is a secret)';
    const setVariable = (name, value, secret, untoldToo) => {
      // in a loop, its item or its position when they go by this name: until the next turn, as the requests will see it
      const frame = frameOf(name);
      (frame ? frame.vars : flowVars)[name] = value;
      const kept = secret || untoldToo || secretNames.has(name);
      keepForAi(name, value, kept);
      (frame ? frame.written : written.vars)?.add(name);
      const names = frame ? frame.hidden : hidden;
      if (secret) names.add(name); else names.delete(name);
      const shy = frame ? frame.untold : quiet;
      if (secret || untoldToo) { shy.add(name); noteQuiet(asText(value)); } else shy.delete(name);
    };
    /** Take away a variable of the flow: the innermost one of this name. */
    const dropVariable = (name) => {
      const frame = frameOf(name);
      delete (frame ? frame.vars : flowVars)[name];
      (frame ? frame.written : written.vars)?.add(name);
      (frame ? frame.hidden : hidden).delete(name);
      (frame ? frame.untold : quiet).delete(name);
    };

    /** The variables as they are now, to tell what a step changed. */
    const look = () => {
      const names = new Set([...secretNames, ...hiddenNow(), ...quietNow()]);
      const collections = new Map([...collectionVariables].map(([key, vars]) => [key, { ...collectionDefaults.get(key), ...vars }]));
      const vars = row();
      for (const place of [environment, globals, ...collections.values(), vars]) for (const name of secretNames) if (has(place, name)) noteSecret(name, place[name]);
      return { names, vars, inLoop: new Set(allFrames().flatMap((f) => Object.keys(f.vars))), environment, globals, collections };
    };
    /** What is told of a step: the variables of the flow after it, and those it changed in the environment, the globals or a collection. */
    const tell = (before, after) => {
      if (told > MAX_TOLD) return { variablesCut: true };
      const text = (name, value) => (before.names.has(name) || after.names.has(name) ? DOTS : asTold(value));
      const list = [];
      const compare = (scopeOf, was, now, all) => {
        if (was === now) return;
        for (const name of new Set([...Object.keys(now), ...Object.keys(was)])) {
          const change = !has(was, name) ? 'added' : !has(now, name) ? 'removed' : was[name] !== now[name] ? 'changed' : null;
          if (!change && !all) continue;
          list.push({ name, scope: scopeOf(name), now, was, change });
        }
      };
      compare((name) => (after.inLoop.has(name) || (before.inLoop.has(name) && !has(after.vars, name)) ? 'loop' : 'flow'), before.vars, after.vars, true);
      compare(() => 'environment', before.environment, after.environment, false);
      compare(() => 'globals', before.globals, after.globals, false);
      for (const [key, vars] of after.collections) compare(() => 'collection', before.collections.get(key) || {}, vars, false);
      const variables = list.sort((a, b) => Number(!a.change) - Number(!b.change)).slice(0, MAX_TOLD_NAMES).map(({ name, scope, now, was, change }) => (
        { name: shown(name), scope, ...(has(now, name) ? { text: text(name, now[name]) } : {}), ...(change ? { change } : {}), ...(change && has(was, name) ? { was: text(name, was[name]) } : {}) }));
      told += variables.reduce((sum, v) => sum + v.name.length + (v.text || '').length + (v.was || '').length + 40, 0);
      return { variables, ...(list.length > variables.length ? { variablesCut: true } : {}) };
    };

    /** Look now; the function it gives tells what changed since. */
    const watch = () => { const before = options.tellVariables ? look() : null; return () => (before ? tell(before, look()) : undefined); };

    /** What a request or a script of a collection sees and may use. `kept`: the variables of the flow scripts cannot read. '': no collection. */
    const contextOf = (collectionId) => {
      const at = byCollection.get(collectionId);
      const collVars = at ? at.collection.variable || [] : [];
      const rowVars = row();
      // given as variables of the environment: scripts read the columns of a data row, but not a protected variable
      const kept = {};
      for (const name of hiddenNow()) { kept[name] = rowVars[name]; delete rowVars[name]; }
      // A connection sees the variables as the request does: these functions put the globals before the environment, which
      // would hide a protected variable of the flow. The variables of the moment come after the `count` first arguments.
      const connected = (fn, count) => (typeof fn !== 'function' || !at ? null : (...args) => {
        const now = args[count] || context;
        const all = buildVariables(now.environment || {}, now.collectionVariables || {}, now.globals || {}, now.dataRow || {}, collVars);
        return fn(...Array.from({ length: count }, (_, i) => args[i]), { environment: all });
      });
      const context = {
        environment: { ...environment, ...kept }, globals, cookies,
        collectionVariables: collectionVariables.get(collectionId) || {},
        dataRow: rowVars,
        collVars,
        collectionItems: at ? at.items : [],
        conditionalExecution: true, // apx.execution.skipRequest(); jumps to another request are not followed
        mockBase: payload.mockBase || null,
        iteration: turnNow(),
        mongoConnections: (at && payload.mongoConnections) || {},
        databases: (at && payload.databases) || [],
        dbQueryFn: connected(payload.dbQueryFn, 3),
        dbMongoQueryFn: connected(payload.dbMongoQueryFn, 4),
        dbRedisCommandFn: connected(payload.dbRedisCommandFn, 3),
        dbDynamoOperationFn: connected(payload.dbDynamoOperationFn, 3),
        schemaRegistry, schemaCheck,
        secretKeys: [...secretsOf(collectionId), ...Object.keys(kept)],
        allowedDomains: domainsOf(collectionId),
        ...(budget.signal ? { signal: budget.signal } : {}), // web version: Stop also ends the request being sent
      };
      return { context, kept };
    };
    /** Keep the environment that came back, but for the variables of the flow that were lent to it. */
    /** What a script keeps of a response goes by where it was: `access_token` in `t`. */
    const hearResponse = (result) => {
      if (!callsAi || !result || result.error) return;
      for (const [name, value] of Object.entries(result.headers || {})) if (isSensitiveHeader(name)) for (const v of [value].flat()) heard.add(String(v));
      let data;
      try { data = bodyData(result); } catch { return; }
      const next = [[data, '', '', false]];
      for (let i = 0; i < next.length && i < MAX_HEARD; i++) {
        const [v, name, parent, inSecret] = next[i];
        if (v && typeof v === 'object') {
          const inside = inSecret || (STRONG_NAME.test(name) && isCredentialIn(name, 'x-0'));
          // an item of a list goes by the name of the list
          for (const [key, x] of Object.entries(v)) if (next.length < MAX_HEARD) next.push(Array.isArray(v) ? [x, name, parent, inside] : [x, key, name, inside]);
        // a `key` or a `code` that is a plain word is most often the one of a thing
        } else if (typeof v === 'string' && v.length >= 6 && (inSecret || (isCredentialIn(name, v, parent) && (!/^(?:key|code)$/i.test(name) || /\d/.test(v))))) heard.add(v);
      }
    };
    const judgeCopies = (before, next) => { if (heard.size > 0) for (const [name, value] of Object.entries(next)) if ((before || {})[name] !== value && heard.has(asText(value))) judge(name, value, true); };
    const takeEnvironment = (next, kept) => {
      judgeCopies(environment, next);
      const own = environment;
      environment = { ...next };
      for (const name of Object.keys(kept)) if (has(own, name)) environment[name] = own[name]; else delete environment[name];
      noteChanges(written.environment, own, environment);
      keepAllForAi(environment);
    };
    const takeCollectionVariables = (collectionId, next) => {
      judgeCopies(collectionVariables.get(collectionId), next);
      noteChanges(written.collections.get(collectionId), collectionVariables.get(collectionId), next);
      collectionVariables.set(collectionId, next);
      keepAllForAi(next);
    };
    const takeGlobals = (next) => { judgeCopies(globals, next); noteChanges(written.globals, globals, next); globals = next; keepAllForAi(next); };

    const newSink = () => ({ environment: new Set(), collectionVariables: new Set(), globals: new Set(), onValue: noteSecret });
    /** The names scripts wrote, even with the value they had. */
    const noteWritten = (sink, kept, collectionId) => {
      for (const name of sink.environment) if (!has(kept, name)) written.environment.add(name);
      for (const name of sink.globals) written.globals.add(name);
      if (collectionId) for (const name of sink.collectionVariables) written.collections.get(collectionId).add(name);
    };

    /** `limit`: what the block that waits sets, the time left (`maxTimeout`) and the tokens it keeps. */
    const sendRequest = async (node, request, limit) => {
      const { context, kept } = contextOf(node.data.collectionId);
      let writtenSink = newSink();
      let result;
      let late;
      let gaveUp;
      try {
        const sending = executeRequest(request, { ...context, writtenSink, requestId: request.id || '', ...limit });
        // a database, or a script of the request, does not know the limit: its answer is no longer waited for
        result = limit ? await Promise.race([sending, new Promise((_, no) => { late = setTimeout(() => no(gaveUp = new Error(`No answer within ${limit.maxTimeout} ms`)), limit.maxTimeout + GIVE_UP_MS); })]) : await sending;
      } catch (e) {
        if (e === gaveUp) writtenSink = newSink(); // what its scripts wrote is not taken: it must not count as a change
        // no token for the request, for example: it failed like one that got no answer (another attempt, the failure path)
        const error = String((e && e.message) || e);
        result = { status: 0, statusText: 'Error', responseTime: 0, headers: {}, body: '', size: 0, testResults: [], scriptLogs: [], error, ...(e && e.domainBlocked ? { domainBlocked: true } : {}) };
      } finally { clearTimeout(late); }
      hearResponse(result);
      if (result.updatedEnvironment) takeEnvironment(result.updatedEnvironment, kept);
      if (result.updatedCollectionVariables) takeCollectionVariables(node.data.collectionId, result.updatedCollectionVariables);
      if (result.updatedGlobals) takeGlobals(result.updatedGlobals);
      noteWritten(writtenSink, kept, node.data.collectionId);
      if (result.updatedCookies) cookies = result.updatedCookies;
      if (schemaMode !== 'off') {
        const schemaTest = buildSchemaTest(result, request.request?.apilix?.schemaLinks, schemas, schemaMode, schemaCtx);
        if (schemaTest) result.testResults = [...(result.testResults || []), schemaTest];
      }
      return result;
    };

    /** A request that has checks succeeds when they pass, whatever its status; without any (a schema is not one), an HTTP error status is a failure. */
    const succeeded = (result) => {
      if (isResultFailed(result)) return false;
      if (result.skipped || (result.testResults || []).some((t) => t && t.passed === true && !t.synthetic)) return true;
      const status = schemaStatus(result);
      return !(typeof status === 'number' && status >= 400);
    };

    /** The variables of a turn of a loop. */
    function startTurn(d, frame) {
      const item = frame.items[frame.index];
      frame.hidden = new Set(); // that of the turn before
      frame.untold = new Set();
      frame.vars = { [d.itemVar]: asText(item), [d.indexVar]: String(frame.index) };
      // {{item.id}}: the plain fields of an item
      if (isObject(item)) for (const key of Object.keys(item).slice(0, MAX_ITEM_FIELDS)) frame.vars[`${d.itemVar}.${key}`] = asText(item[key]);
      const values = Object.entries(frame.vars).filter(([name]) => name !== d.indexVar);
      const from = frame.from || []; // the names that lead to the list
      const inSecrets = from.some((n) => STRONG_NAME.test(n) && isCredentialIn(n, 'x-0')); // `passwords.list`: whatever its fields are called
      if (frame.fromAnswer) for (const [name, value] of values) noteAnswer(name, value);
      else if (from.length > 0) for (const [name, value] of values) {
        const own = name === d.itemVar ? null : name.slice(d.itemVar.length + 1);
        judge(name, value, frame.fromHidden || inSecrets || (own === null ? !isObject(item) && from.some((n, i) => isCredentialIn(n, value, from[i - 1])) : isCredentialIn(own, value, from[from.length - 1])));
        if (callsAi && own === null && isObject(item)) readUnder.set(name, (readUnder.get(name) || new Map()).set(value, from[from.length - 1]));
      }
      frame.hidden = new Set(values.filter(([, value]) => frame.secret || holdsSecret('', value)).map(([name]) => name));
      const untoldNames = values.filter(([name, value]) => frame.hidden.has(name) || frame.quiet || isQuiet('', value)).map(([name]) => name);
      frame.untold = new Set(untoldNames);
      for (const [name, value] of values) keepForAi(name, value, frame.hidden.has(name) || frame.untold.has(name));
      for (const [name, value] of values) if (frame.untold.has(name)) noteQuiet(asText(value));
    }

    /** What a lane that starts here knows. */
    const snapshot = () => ({ environment, globals, cookies, collectionVariables: new Map(collectionVariables), flowVars: { ...flowVars }, hidden: new Set(hidden), quiet: new Set(quiet), responses: new Map(responses), last, lastCollection, graph, call, budget, family });
    const copyFrames = (list) => list.map((f) => ({ ...f, vars: { ...f.vars }, hidden: new Set(f.hidden), untold: new Set(f.untold) }));
    /** What this lane changed since `before`, the snapshot it was made from. */
    const changesSince = (before) => ({
      environment: changesOf(written.environment, environment),
      globals: changesOf(written.globals, globals),
      collections: [...collectionVariables].map(([key, vars]) => [key, changesOf(written.collections.get(key), vars)]),
      vars: changesOf(written.vars, flowVars), hidden, quiet,
      around: around.map((f) => ({ vars: changesOf(f.written, f.vars), hidden: f.hidden, untold: f.untold })),
      cookies: newCookies(before.cookies, cookies),
      responses: [...responses].filter(([key, result]) => before.responses.get(key) !== result),
      ...(last !== before.last ? { last } : {}),
      ...(lastCollection !== before.lastCollection || last !== before.last ? { lastCollection } : {}),
    });

    /**
     * Bring back what lanes changed, in their order whatever the order they end in. `what` names them ("branch", "turn").
     * The names that several of them gave different values to are told.
     */
    function createReturn(what, frameCount) {
      const ready = new Map();
      const changed = new Map();
      const several = new Map();
      let next = 0;
      const note = (scope, name, value, by) => {
        const key = `${scope} ${name}`;
        if (changed.has(key) && changed.get(key) !== value) several.set(name, by);
        changed.set(key, value);
      };
      const into = (target, scope, { set, removed }, by, names) => {
        for (const name of [...set.map(([key]) => key), ...removed]) names?.add(name);
        for (const [name, value] of set) { target[name] = value; note(scope, name, value, by); }
        for (const name of removed) { delete target[name]; note(scope, name, undefined, by); }
      };
      const flags = (target, from, { set, removed }) => {
        for (const [name] of set) if (from.has(name)) target.add(name); else target.delete(name);
        for (const name of removed) target.delete(name);
      };
      function bring({ by, changes: c }) {
        environment = { ...environment }; globals = { ...globals };
        into(environment, 'environment', c.environment, by, written.environment);
        into(globals, 'globals', c.globals, by, written.globals);
        for (const [key, change] of c.collections) { const vars = { ...collectionVariables.get(key) }; into(vars, `collection ${key}`, change, by, written.collections.get(key)); collectionVariables.set(key, vars); }
        into(flowVars, 'flow', c.vars, by, written.vars);
        flags(hidden, c.hidden, c.vars);
        flags(quiet, c.quiet, c.vars);
        const own = allFrames();
        c.around.slice(0, frameCount).forEach((f, i) => { into(own[i].vars, `loop ${i}`, f.vars, by, own[i].written); flags(own[i].hidden, f.hidden, f.vars); flags(own[i].untold, f.untold, f.vars); });
        cookies = mergeCookies(cookies, c.cookies);
        for (const [key, result] of c.responses) responses.set(key, result);
        if (c.last) last = c.last;
        if (c.lastCollection) lastCollection = c.lastCollection;
      }
      return {
        add(index, by, changes) { ready.set(index, { by, changes }); while (ready.has(next)) { bring(ready.get(next)); ready.delete(next); next++; } },
        notes() {
          const names = [...several];
          return names.slice(0, 5).map(([name, by]) => `"${shown(name)}" is given different values by several ${what}: the one of ${by} is kept`)
            .concat(names.length > 5 ? [`and ${names.length - 5} more variables`] : []);
        },
      };
    }

    /** Lanes that go on together. `halt` is theirs: stopped with this lane, or by a failure of one of them. */
    function createGroup() {
      let first = null;
      let stopped = false;
      return {
        stop() { stopped = true; },
        fail(failure, stop) { if (!first) first = failure; if (stop) stopped = true; },
        failure: () => first,
        halt: { get paused() { return halt.paused; }, get stopped() { return halt.stopped || stopped; }, get failure() { return first || halt.failure; } },
      };
    }

    /** The Parallel block: its branches at the same time, then one way on. */
    async function branchesTogether(node, step) {
      const group = createGroup();
      const outer = copyFrames(allFrames());
      const before = snapshot();
      const back = createReturn('branches', outer.length);
      let failures = 0;
      const branches = branchesOf(node);
      await Promise.all(branches.map(async (out, i) => {
        const branch = Number(out.slice(1));
        const from = { ...before, halt: group.halt, around: [...outer, { nodeId: node.id, branch, step, vars: {}, hidden: new Set(), untold: new Set() }] };
        const lane = createLane(from);
        const ended = await lane.walk(nextOf(node, out));
        if (ended.status === 'failed') {
          failures++;
          group.fail({ ...ended, branch, message: `branch ${branch}: ${ended.message}` }, node.data.onFailure !== 'wait');
        }
        back.add(i, `branch ${branch}`, lane.changesSince(from));
      }));
      const notes = back.notes();
      if (halt.stopped) return { out: null, notes, message: 'the flow ended before its branches' };
      const first = group.failure();
      if (!first) return { out: 'done', notes, message: `${branches.length} branch${branches.length === 1 ? '' : 'es'}` };
      return { out: 'failure', ok: false, notes, cause: first.step, message: `${first.message}${failures > 1 ? ` (${failures} branches failed)` : ''}` };
    }

    /** A loop that does several turns at the same time. */
    async function turnsTogether(node, frame, notes) {
      const group = createGroup();
      const outer = copyFrames(allFrames());
      const before = snapshot();
      const back = createReturn('turns', outer.length);
      let next = 0;
      let left = null; // a turn went to a block further out: the loop ends there, as when turns come one after the other
      const worker = async () => {
        while (next < frame.items.length && (await waitForResume(group.halt)) !== 'stopped' && next < frame.items.length && !budget.atLimit()) {
          const turn = { ...frame, index: next++ };
          const from = { ...before, halt: group.halt, around: [...outer, turn] };
          const mark = begin(node, pathOf(outer), undefined, budget);
          turn.step = mark.base.step;
          const lane = createLane(from);
          const changes = lane.watch();
          lane.startTurn(node.data); // with the variables this turn sees, not those the turns already over changed
          end(mark, { out: 'each', message: `turn ${turn.index + 1} of ${frame.items.length}` }, changes());
          const ended = await lane.walk(nextOf(node, 'each'));
          if (ended.status === 'failed') group.fail(ended, true);
          if (ended.at && ended.at !== node.id && !left) { left = { to: ended.at, turn: turn.index + 1 }; group.stop(); }
          back.add(turn.index, `turn ${turn.index + 1}`, lane.changesSince(from));
        }
      };
      await Promise.all(Array.from({ length: Math.min(node.data.together, frame.items.length) }, worker));
      notes.push(...back.notes());
      // as a loop that does one turn after the other: what fails in a turn fails the flow
      if (halt.stopped) return { out: null, notes, message: 'the flow ended before its turns' };
      const first = group.failure();
      if (first) return { out: null, ok: false, failed: true, notes, cause: first, message: first.message };
      if (left) return { out: null, goTo: left.to, notes, message: `left at turn ${left.turn} of ${frame.items.length}` };
      return { out: 'done', notes, message: `${frame.items.length} turns, ${node.data.together} at the same time` };
    }

    /** How long it was held, once ready to send again: no free place, or the step of another lane. */
    let heldMs = 0;
    /** Between two sendings of the same request: false when the run ended meanwhile. The place of the block is free for another request until then. */
    async function waitToSendAgain(ms) {
      slots.give();
      const waited = await awaitDelay(halt, ms);
      const from = ranFor();
      await slots.take();
      while (waited !== 'stopped' && (halt.paused || stepElsewhere(family)) && !halt.stopped) { slots.give(); await new Promise((resolve) => setTimeout(resolve, 50)); await slots.take(); }
      heldMs += ranFor() - from;
      return !(waited === 'stopped' || halt.stopped || budget.outOfTime());
    }

    /** The response the next blocks read, and the last one of all. */
    function keepResponse(node, result) {
      responses.delete(node.id); // the last one sent comes last
      responses.set(node.id, result);
      last = result;
      lastCollection = node.data.collectionId;
    }
    const JUMPS = 'setNextRequest() has no effect in a flow: the links decide what runs next';
    const jumps = (result) => (result.nextRequest !== undefined || result.nextRequestById !== undefined ? [JUMPS] : []);

    function checkRules({ rules: wanted, match }) {
      const rules = wanted.map((rule) => {
        if (rule.on === 'variable') {
          const checked = checkVariable(rule, variables(), resolve);
          if (!checked.error) return checked;
          return { ...checked, error: isProtected(rule.name) || askedNames.has(rule.name) || (options.tellVariables && (secretNames.has(rule.name) || quietNow().includes(rule.name))) ? SECRET_RULE : withoutSecret(checked.error, rule.value, SECRET_RULE) };
        }
        const result = responseOf(rule.from);
        if (!result) return { name: describeAssertion(rule.assertion), passed: false, error: 'There is no response to read yet' };
        const [checked] = evaluateAssertions([rule.assertion], { status: schemaStatus(result), headers: result.headers || {}, responseTime: result.responseTime, body: result.error ? '' : received(result) }, { resolve });
        return { name: checked.name, passed: checked.passed, error: checked.error ? withoutSecret(checked.error, rule.assertion.value, SECRET_RULE) : checked.error };
      });
      return { rules, passed: match === 'any' ? rules.some((r) => r.passed) : rules.every((r) => r.passed) };
    }

    /** A case of a Switch block, with the comparisons of a Condition: on a part of a response, on the whole body, or on a text. */
    function isCase(d, { op, value: against }, text, found) {
      const passes = (assertion, res) => evaluateAssertions([{ ...assertion, value: against }], res, { resolve })[0].passed;
      const response = d.mode === 'response';
      if (response && d.pick === 'body' && (op === 'equals' || op === 'not-equals')) return passes({ type: 'body', op: 'equals' }, { body: text }) === (op === 'equals');
      let asList = Array.isArray(found);
      if (!response) { try { asList = Array.isArray(JSON.parse(text)); } catch { /* a plain text */ } }
      // what a list has is looked for as an item, the rest in its text
      if (op === 'contains' && !asList) return passes({ type: 'body', op }, { body: text });
      // a number, an object...: not by the way it is written. A text stays one, a long id too
      if (response && typeof found !== 'string') return passes({ type: 'json', path: '$', op }, { body: asText(found) });
      return checkVariable({ name: 'value', op, value: against }, { value: text }, resolve).passed;
    }

    const run = {
      start(node) {
        for (const input of node.data.inputs) {
          const given = call.inputs.get(input.name);
          const value = given ? given.value : resolve(input.value);
          if (given && given.fromAnswer) noteAnswer(input.name, value);
          if (given ? given.fromHidden : madeFromHidden(input.value)) judge(input.name, value, true);
          askSecret(input.name, value);
          setVariable(input.name, value, (given && given.secret) || holdsSecret(input.value, value), (given && given.quiet) || isQuiet(input.value, value));
        }
        return { out: 'next' };
      },
      async request(node) {
        const at = byCollection.get(node.data.collectionId);
        const request = at.requests.get(node.data.requestId);
        const limit = () => (budget.left() === Infinity ? undefined : { maxTimeout: budget.left() }); // a cleanup does not wait for ever
        let result = await sendRequest(node, request, limit());
        let attempts = 0;
        while (attempts < node.data.retries && !succeeded(result) && !result.domainBlocked && !result.certificateRefused) {
          if (!(await waitToSendAgain(node.data.retryDelay))) break;
          attempts++;
          result = await sendRequest(node, request, limit());
        }
        result._retryAttempts = attempts;
        keepResponse(node, result);
        const ok = succeeded(result);
        const notes = jumps(result);
        const failedTests = (result.testResults || []).filter((t) => t && t.passed === false).length;
        return {
          out: ok ? 'success' : 'failure', ok, notes,
          ...(ok ? {} : { message: (result.error && withoutSecret(String(result.error), '', 'the request failed (the error quotes a secret)')) || (failedTests > 0 ? `${failedTests} failed test${failedTests > 1 ? 's' : ''}` : `status ${result.status}`) }),
          result: { ...toResultData(request, result, turnNow()), collectionId: node.data.collectionId },
        };
      },
      /** The same request, until the rules are true. An error status or a failed test is no reason to stop: that is what is waited for. */
      async wait(node) {
        const d = node.data;
        const request = byCollection.get(d.collectionId).requests.get(d.requestId);
        const from = ranFor() - heldMs;
        const leftOf = () => d.timeout - (ranFor() - heldMs - from);
        const tokens = new Map();
        let answer = null;
        let answered = false;
        for (let sent = 1; ; sent++) {
          // the last one, sent when the time is over, still has a second
          const result = await sendRequest(node, request, { maxTimeout: Math.max(1000, Math.min(leftOf(), budget.left())), tokens });
          if (result.status === 401) tokens.clear();
          if (result.grpcCode === 4 && !result.error && !(result.grpcMessageCount > 0)) result.error = 'No answer in the time left'; // its body only says so
          result._retryAttempts = sent - 1;
          const blocked = result.domainBlocked || result.certificateRefused; // the same the next time
          // an answer that came before stays the one to read when this sending got none
          if (!result.error || !answer || blocked) { answer = result; keepResponse(node, result); }
          const told = (out, message, extra = {}) => ({ out, ok: out === 'ready', message, notes: jumps(answer), result: { ...toResultData(request, answer, turnNow()), collectionId: d.collectionId }, ...extra });
          if (result.skipped) return told('ready', 'the script of the request skipped it: nothing to wait for');
          answered ||= !result.error;
          const { rules, passed: all } = checkRules(d);
          const passed = all && !result.error; // "does not contain" is true of an answer that did not come
          const left = leftOf();
          if (!passed && !blocked && left > 0 && !halt.stopped && await waitToSendAgain(Math.min(d.interval, left))) continue;
          const why = result.error && withoutSecret(String(result.error), '', 'the request failed (the error quotes a secret)');
          const times = `${sent} request${sent === 1 ? '' : 's'}`;
          if (passed) return told('ready', `ready after ${times}`, { rules });
          if (halt.stopped && !blocked) return told(null, 'the run ended before it was ready', { rules });
          // it answered before: it is late, not lost
          return told(blocked || !answered ? 'failure' : 'timeout', blocked || !answered ? why : `not ready after ${d.timeout / 1000} s and ${times}${why ? ` (the last one: ${why})` : ''}`, { rules });
        }
      },
      condition(node) {
        const { rules, passed } = checkRules(node.data);
        return { out: passed ? 'true' : 'false', rules };
      },
      async script(node) {
        const { collectionId, script } = node.data;
        const { context, kept } = contextOf(collectionId);
        const vars = buildVariables(context.environment, context.collectionVariables, context.globals, context.dataRow, context.collVars);
        const response = (r) => ({ code: r.status, status: r.statusText, responseTime: r.responseTime, headers: r.headers || {}, body: r.error ? '' : received(r), get jsonData() { try { return parseJson(this.body); } catch { return this.body; } } });
        const untrustedSink = new Map();
        const writtenSink = newSink(); // for the requests it sends
        const cookieJar = { cookies };
        const over = () => (halt.stopped || budget.outOfTime() ? 'The flow ended before the script did' : null);
        const { schemaRegistry: registry, schemaCheck: check, secretKeys, allowedDomains, dbQueryFn, dbMongoQueryFn, dbRedisCommandFn, dbDynamoOperationFn, iteration, collectionItems } = context;
        const from = Date.now();
        const r = await runScript(script, last ? response(last) : null, vars, {
          collectionItems, executeRequestFn: executeRequest, context, requestId: node.id, iteration, schemaRegistry: registry, schemaCheck: check,
          secretKeys, allowedDomains, dbQueryFn, dbMongoQueryFn, dbRedisCommandFn, dbDynamoOperationFn, untrustedSink, writtenSink, cookieJar, over, signal: budget.signal, ...scriptLimits(),
          flowResponses: [...responses].map(([key, result]) => ({ id: key, label: nodeLabel(graph.nodes.get(key)), response: response(result) })),
        });
        takeEnvironment({ ...without(environment, r.removed.environment), ...r.updatedEnvMutations }, kept);
        takeGlobals({ ...without(globals, r.removed.globals), ...r.updatedGlobalMutations });
        cookies = cookieJar.cookies;
        if (collectionId) lastCollection = collectionId; // {{variables}} of the next blocks: those of this collection
        const notes = [];
        if (collectionId) takeCollectionVariables(collectionId, { ...without(collectionVariables.get(collectionId), r.removed.collectionVariables), ...r.updatedCollVarMutations });
        else if (Object.keys(r.updatedCollVarMutations).length > 0) notes.push('Collection variables are not kept: the block has no collection');
        if (!collectionId && r.blockedHosts) notes.push('A script without a collection cannot send requests: choose one in the block');
        noteWritten(writtenSink, kept, collectionId);
        noteWritten({ environment: Object.keys(r.updatedEnvMutations), collectionVariables: Object.keys(r.updatedCollVarMutations), globals: Object.keys(r.updatedGlobalMutations) }, kept, collectionId);
        // apx.variables.set() says no scope: the variable of the environment that has this name, or one of the flow
        const scoped = [r.updatedEnvMutations, r.updatedCollVarMutations, r.updatedGlobalMutations];
        const flowChanges = { set: { ...r.flow.set }, removed: r.flow.removed };
        for (const [name, value] of Object.entries(r.updatedVariables)) {
          if (scoped.some((s) => has(s, name))) continue;
          if (has(environment, name) && !has(row(), name)) { takeEnvironment({ ...environment, [name]: value }, {}); written.environment.add(name); }
          else if (variableNameError(name) === null) flowChanges.set[name] = value;
        }
        for (const name of flowChanges.removed) dropVariable(name);
        for (const [name, value] of Object.entries(flowChanges.set)) { if (heard.has(asText(value))) judge(name, value, true); setVariable(name, value, holdsSecret('', value), isQuiet('', value)); }
        if (r.skipRequest || r.nextRequest !== undefined || r.nextRequestById !== undefined) notes.push('skipRequest() and setNextRequest() have no effect in a flow: the links decide what runs next');
        const failed = r.tests.filter((t) => t.passed === false);
        const broken = failed.find((t) => t.name === '__ScriptError__');
        const why = broken ? broken.error : `${failed.length} failed test${failed.length > 1 ? 's' : ''}`;
        return {
          out: failed.length === 0 ? 'success' : 'failure', ok: failed.length === 0, notes,
          ...(failed.length === 0 ? {} : { message: withoutSecret(String(why), '', 'the script failed (the error quotes a secret)') }),
          // read like the result of a request: its tests, its logs, the requests it sent
          result: {
            iteration, name: nodeLabel(node), method: 'SCRIPT', url: '', resolvedUrl: '', responseTime: Date.now() - from, headers: {}, body: '', size: 0, error: null,
            testResults: r.tests, scriptLogs: r.consoleLogs, preChildRequests: r.childRequests, testChildRequests: [],
            ...(collectionId ? { collectionId } : {}), ...(r.blockedHosts && collectionId ? { blockedHosts: r.blockedHosts } : {}),
            ...(untrustedSink.size > 0 ? { untrustedHosts: untrustedList(untrustedSink) } : {}),
          },
        };
      },
      /** The answer goes in a variable, and each field of a JSON one in `name.field`. */
      async ai(node) {
        const d = node.data;
        const used = { calls: 0, inputTokens: 0, outputTokens: 0 };
        aiUsed ??= { ...used };
        // the answer of an earlier turn is not the one of this block
        const forget = (own) => { for (const [name, value] of Object.entries(row())) if ((name === d.name ? own : fieldsOf.get(d.name)?.has(name)) && isAnswer(name, value)) dropVariable(name); };
        const failed = (message, extra = {}) => { forget(true); return { out: 'failure', ok: false, message, ...extra }; };
        let answer;
        let told = { saved: true };
        const notes = [];
        if (d.mode === 'saved') answer = d.output === 'json' ? JSON.parse(d.saved) : d.saved;
        else {
          let attachment;
          if (d.attach) {
            let text;
            try { text = asText(pickValue(d, responseOf(d.from))); } catch (e) {
              if (!(e instanceof BlockError)) throw e;
              return failed(withoutSecret(e.message, '', 'the response has no such value'));
            }
            attachment = { pick: d.pick, names: d.pick === 'header' ? [d.header] : d.pick === 'json' ? parsePath(d.path).filter((k) => typeof k === 'string') : [], text };
          }
          const { resolved, leftOut, answers, secretValues } = forAi(d.system, d.prompt);
          if (leftOut.length > 0) notes.push(`Not sent, as a secret or by its name: ${leftOut.slice(0, 10).map((name) => `{{${shown(name)}}}`).join(', ')}`);
          const count = (usage) => { used.inputTokens += (usage && usage.inputTokens) || 0; used.outputTokens += (usage && usage.outputTokens) || 0; };
          const ac = new AbortController();
          let ended = null;
          const until = Date.now() + Math.min(d.timeout, budget.left());
          let watching;
          if (forTheAi.size > MAX_AI_SECRETS) return failed('the run has seen too many secret values to hide them all from the AI');
          // one more call of the run, if it has any left: other branches may call too
          let spent; // by the first try, when the second does not end
          const take = (usage) => { spent = usage; if (ended || prepared.ai.calls >= MAX_AI_CALLS) return false; prepared.ai.calls++; used.calls++; return true; };
          if (!take()) return failed(`the run has made its ${MAX_AI_CALLS} calls to the AI`);
          try {
            const calling = payload.aiFn({
              system: resolved[0], prompt: resolved[1], variables: `${d.system}${d.prompt}`.includes('{{'), attachment, answers, secretValues, maxTokens: d.maxTokens, timeoutMs: d.timeout, mayRetry: take, signal: ac.signal,
              ...(d.output === 'json' ? { schema: answerSchema(d.fields), validate: (data) => answerProblem(d.fields, data) } : {}),
            });
            const r = await Promise.race([calling, new Promise((_, no) => {
              watching = setInterval(() => {
                if (halt.stopped || budget.outOfTime()) ended = 'the run ended before the AI answered';
                else if (Date.now() >= until) ended = `the AI did not answer within ${Math.round(d.timeout / 1000)} s`;
                if (ended) { no(new Error(ended)); ac.abort(); }
              }, 50);
            })]);
            count(r.usage);
            answer = r.answer;
            notes.push(...(r.notes || []));
            if (r.truncated) notes.push('The answer was cut: raise its length in the block');
            told = { model: r.model, sent: r.sent };
          } catch (e) {
            count(ended ? spent : e && e.usage);
            if (!ended && e && e.notSent) { used.calls--; prepared.ai.calls--; }
            const message = ended || withoutSecret(String((e && e.message) || e), '', 'the AI could not answer (the error quotes a secret)');
            return { ...failed(message, { ai: used, notes }), ...(halt.stopped ? { out: null } : {}) };
          } finally {
            clearInterval(watching);
            for (const key of Object.keys(used)) aiUsed[key] += used[key];
          }
        }
        const extra = { ai: { ...told, ...used }, notes };
        if (d.output === 'json') { const wrong = answerProblem(d.fields, answer); if (wrong) return failed(`the answer cannot be used: ${wrong}`, extra); }
        const text = d.output === 'json' ? JSON.stringify(answer) : String(answer ?? '').trim();
        if (text === '') return failed('the AI gave an empty answer', extra);
        if (text.length > MAX_ANSWER) return failed(`the answer is longer than ${MAX_ANSWER} characters`, extra);
        forget(false);
        if (d.fields) fieldsOf.set(d.name, new Set([...(fieldsOf.get(d.name) || []), ...d.fields.map((f) => `${d.name}.${f.name}`)]));
        const show = [[d.name, text], ...(d.fields || []).map((f) => [`${d.name}.${f.name}`, asText(answer[f.name])])].map(([name, value]) => {
          const secret = holdsSecret('', value);
          const untoldToo = isQuiet('', value);
          noteAnswer(name, value);
          setVariable(name, value, secret, untoldToo);
          return { name, text: secret || untoldToo || quotesInput(value, '') ? DOTS : shown(value) };
        });
        // in full for the app, which can keep it in the block: a run has few of them
        if (options.tellVariables && d.mode !== 'saved' && !show.some((v) => v.text === DOTS)) extra.ai.answer = text;
        return { out: 'success', value: show[0], ...(show.length > 1 ? { returned: show.slice(1) } : {}), ...extra };
      },
      async parallel(node, step) {
        return branchesTogether(node, step);
      },
      async flow(node, step) {
        const d = node.data;
        const inner = graphs.get(d.flowId);
        let result = null; // set by its End block
        const inputs = new Map(d.inputs.map((i) => { const value = resolve(i.value); return [i.name, { value, secret: holdsSecret(i.value, value), quiet: isQuiet(i.value, value), fromHidden: madeFromHidden(i.value), fromAnswer: isAnswerRef(i.value) }]; }));
        const lane = createLane({
          ...snapshot(), flowVars: {}, hidden: new Set(), quiet: new Set(), responses: new Map(), last: undefined, lastCollection: undefined, around: [], graph: inner,
          halt: { get paused() { return halt.paused; }, get stopped() { return halt.stopped || result !== null; } },
          call: { inputs, trail: [...pathOf(allFrames()), { nodeId: node.id, flow: inner.name, step }], finish: (status, message, at, values) => { if (!result) result = { status, message, step: at, values }; } },
        });
        const ended = await lane.walk(inner.start);
        const cleaned = await lane.clean(result ? result.status : ended.status === 'done' ? 'passed' : ended.status);
        const known = lane.snapshot();
        environment = known.environment; globals = known.globals; cookies = known.cookies;
        for (const [key, vars] of known.collectionVariables) collectionVariables.set(key, vars);
        for (const name of lane.written.environment) written.environment.add(name);
        for (const name of lane.written.globals) written.globals.add(name);
        for (const [key, names] of lane.written.collections) for (const name of names) written.collections.get(key).add(name);
        const dirty = cleaned && cleaned.status !== 'passed' ? cleaned : null;
        if (halt.stopped) {
          if (!dirty) return { out: null, message: 'the run ended before this flow' };
          unseen ??= { ...dirty, message: dirty.message.replace('The cleanup', () => `The cleanup of "${inner.name}"`) };
          return { out: null, ok: false, message: `the run ended before this flow. ${dirty.message}` };
        }
        const { status, message, step: at, values = [] } = result || { ...ended, status: ended.status === 'failed' ? 'failed' : 'passed' };
        // an output this end does not give must not keep the value of an earlier call
        for (const name of inner.outputs) if (!values.some((v) => v.name === name)) dropVariable(name);
        for (const v of values) { if (v.fromAnswer) noteAnswer(v.name, v.value); if (v.fromHidden) judge(v.name, v.value, true); setVariable(v.name, v.value, v.secret, v.quiet); }
        const returned = values.map((v) => ({ name: v.name, text: v.secret || v.quiet ? DOTS : shown(v.value) }));
        const more = returned.length > 0 ? { returned } : {};
        if (dirty && status === 'passed') return { out: 'failure', ok: false, ...more, message: dirty.message, cause: dirty.step };
        if (dirty) more.notes = [dirty.message];
        if (status === 'passed') return { out: 'success', ...more, ...(message ? { message } : {}) };
        return { out: 'failure', ok: false, ...more, message: message || `the flow "${inner.name}" ended as a failure`, cause: at };
      },
      async loop(node) {
        const d = node.data;
        let frame = frames.find((f) => f.nodeId === node.id);
        const notes = [];
        if (frame) {
          frames.length = frames.indexOf(frame) + 1; // the loops inside are over
          frame.index++;
        } else {
          let items;
          let total;
          if (d.mode === 'count') {
            const asked = resolve(d.count).trim();
            total = Number(asked);
            if (asked === '' || !Number.isInteger(total) || total < 0) throw new BlockError(withoutSecret(`"${shown(asked)}" is not a number of turns`, d.count, `"${d.count}" is not a number of turns`));
            items = Array.from({ length: Math.min(total, d.max) }, (_, i) => i + 1);
          } else {
            let list;
            if (d.mode === 'variable') {
              const vars = variables();
              if (!Object.prototype.hasOwnProperty.call(vars, d.variable)) throw new BlockError(`the variable "${d.variable}" is not set`);
              try { list = parseJson(String(vars[d.variable])); } catch { list = undefined; }
            } else {
              const from = responseOf(d.from);
              list = pickValue({ pick: 'json', path: d.path }, from);
              if (!Array.isArray(list) && isXml(from)) list = [list]; // XML does not tell a list of one from a plain element
            }
            if (!Array.isArray(list)) throw new BlockError(d.mode === 'variable' ? `the variable "${d.variable}" is not a JSON list` : `"${d.path}" is not a list`);
            total = list.length;
            items = list.slice(0, d.max);
          }
          if (total > items.length) notes.push(`${total} turns asked, limited to ${items.length} by the block`);
          const from = d.mode === 'variable' ? d.variable.split('.') : d.mode === 'count' ? [] : parsePath(d.path).filter((k) => typeof k === 'string');
          frame = { nodeId: node.id, from, fromHidden: d.mode === 'variable' && madeFromHidden(`{{${d.variable}}}`), fromAnswer: d.mode === 'variable' && isAnswerRef(`{{${d.variable}}}`), index: 0, items, vars: {}, hidden: new Set(), untold: new Set(), secret: d.mode === 'variable' && isProtected(d.variable), quiet: d.mode === 'variable' && (secretNames.has(d.variable) || quietNow().includes(d.variable)) };
          frames.push(frame);
        }
        if (frame.index === 0 && d.together > 1 && frame.items.length > 1 && nextOf(node, 'each')) {
          frames.length = frames.indexOf(frame);
          return turnsTogether(node, frame, notes);
        }
        if (frame.index >= frame.items.length || !nextOf(node, 'each')) {
          frames.length = frames.indexOf(frame);
          return { out: 'done', notes, message: `${frame.items.length} turn${frame.items.length === 1 ? '' : 's'}` };
        }
        startTurn(d, frame);
        return { out: 'each', notes, message: `turn ${frame.index + 1} of ${frame.items.length}` };
      },
      /** The first case that is true. No value (a field that is not there, a variable that is not set) is no failure: it goes to "other". */
      switch(node) {
        const d = node.data;
        const template = d.mode === 'response' ? '' : d.value;
        let value;
        let found; // before it is made a text
        let missing = null;
        if (d.mode === 'response') {
          try { found = pickValue(d, responseOf(d.from)); value = asText(found); } catch (e) {
            if (!(e instanceof BlockError)) throw e;
            missing = withoutSecret(e.message, '', 'the response has no such value');
          }
        } else {
          value = resolve(template);
          if (value === template && /^\s*\{\{[^{}]*\}\}\s*$/.test(template)) missing = `${template.trim()} is not set`;
        }
        const untold = missing === null && (holdsSecret(template, value) || isQuiet(template, value) || quotesInput(value, template));
        const chosen = missing === null ? d.cases.find((c) => isCase(d, c, value, found)) : undefined;
        // without a name, a case says what the value is
        const way = !chosen ? 'other' : untold && !chosen.name ? `case ${d.cases.indexOf(chosen) + 1}` : withoutSecret(caseLabel(chosen), '', `case ${d.cases.indexOf(chosen) + 1}`);
        return { out: chosen ? chosen.id : 'other', message: `${missing ?? (untold ? DOTS : value === '' ? '(empty)' : shown(value))} → ${way}` };
      },
      variable(node) {
        const d = node.data;
        const value = d.mode === 'response' ? asText(pickValue(d, responseOf(d.from))) : resolve(d.value);
        const secret = holdsSecret(d.mode === 'response' ? '' : d.value, value);
        const untoldToo = isQuiet(d.mode === 'response' ? '' : d.value, value);
        if (d.mode === 'response') {
          const names = d.pick === 'header' ? [d.header] : d.pick === 'json' ? parsePath(d.path).filter((k) => typeof k === 'string') : [];
          // its own name counts too: a response read in `password`
          judge(d.name, value, byName(d.name, value) || names.some((name, i) => isCredentialIn(name, value, names[i - 1])) || (d.pick === 'header' && isSensitiveHeader(d.header)));
          if (callsAi && names.length > 0) readUnder.set(d.name, (readUnder.get(d.name) || new Map()).set(value, names[names.length - 1]));
        } else if (isAnswerRef(d.value)) noteAnswer(d.name, value);
        else if (madeFromHidden(d.value)) judge(d.name, value, true);
        setVariable(d.name, value, secret, untoldToo);
        return { out: 'next', value: { name: d.name, text: secret || untoldToo ? DOTS : shown(value) } };
      },
      cleanup() {
        return { out: 'next' };
      },
      async delay(node) {
        await awaitDelay(halt, node.data.ms);
        return { out: 'next' };
      },
      end(node) {
        const text = resolve(node.data.message);
        const message = holdsSecret(node.data.message, text) || isQuiet(node.data.message, text) || quotesInput(text, node.data.message) ? node.data.message : text;
        const values = node.data.values.map((v) => { const value = resolve(v.value); return { name: v.name, value, secret: holdsSecret(v.value, value), quiet: isQuiet(v.value, value), fromHidden: madeFromHidden(v.value), fromAnswer: isAnswerRef(v.value) }; });
        return { out: null, end: node.data.status, values, ok: node.data.status === 'success', ...(message ? { message } : {}) };
      },
    };

    /** Walk from a block to the end of the path. A failure nothing takes care of ends the lane: the one that made it decides. */
    async function walk(first) {
      try { return await walkFrom(first); } finally { if (runState.step === 'running' && stepLane === family[family.length - 1]) runState.step = 'over'; }
    }
    async function walkFrom(first) {
      let visit = null; // of the block that comes next
      const inside = new Set(around.map((f) => f.nodeId));
      let node = first;
      while (node && !inside.has(node.id)) {
        if (options.breathe) await options.breathe(); // web version: the page draws and answers between two blocks
        const at = pathOf(allFrames().filter((f) => f.nodeId !== node.id)).slice(0, node.type === 'cleanup' ? -1 : undefined);
        visit ??= { node, seen: false };
        if ((await gate({ family, halt, graph }, visit, () => ({ nodeId: node.id, type: node.type, label: nodeLabel(node), path: at, ...(options.tellVariables ? tell(look(), look()) : {}) }))) === 'stopped') return { status: 'stopped' };
        if (halt.stopped || budget.atLimit()) return { status: 'stopped' };
        const sends = sendsRequest(node) || node.type === 'script' || node.type === 'ai';
        if (sends) {
          await slots.take();
          if (halt.stopped || budget.atLimit() || !mayGo({ family, halt })) { slots.give(); continue; }
        } else if (!mayGo({ family, halt })) continue;
        visit = null;
        const step = begin(node, at, node.type === 'parallel' ? branchesOf(node) : undefined, budget);
        began = true;
        const { label } = step.base;
        const changes = watch();
        let done;
        try { done = await run[node.type](node, step.base.step); } catch (e) {
          done = { out: null, ok: false, failed: true, message: withoutSecret(e instanceof BlockError ? e.message : `it could not run (${shown(String(e && e.message))})`, '', 'it could not run (the error quotes a secret)') };
        } finally { if (sends) slots.give(); }
        end(step, done, changes());

        if (call.cleanup && (done.failed || ((done.out === 'failure' || done.out === 'timeout') && !nextOf(node, done.out)))) {
          call.cleanup.fail(`"${label}": ${done.message}`, step.base.step);
          done.out = ONWARD[node.type];
        } else if (done.failed) return done.cause || { status: 'failed', message: `"${label}": ${done.message}`, step: step.base.step };
        if (done.end === 'success' && halt.failure) { call.finish('failed', halt.failure.message, halt.failure.step, done.values); return { status: 'stopped' }; } // a branch that failed meanwhile is not forgotten
        if (done.end) { call.finish(done.end === 'success' ? 'passed' : 'failed', done.message || '', step.base.step, done.values); return { status: 'stopped' }; }
        if (halt.stopped) return { status: 'stopped' };
        if (done.goTo) { node = graph.nodes.get(done.goTo); continue; }
        const next = nextOf(node, done.out);
        if (!next && (done.out === 'failure' || done.out === 'timeout')) return { status: 'failed', message: `"${label}" failed: ${done.message}`, step: done.cause || step.base.step };
        // the end of a path inside a loop goes back to the loop
        node = next || (frames.length > 0 ? graph.nodes.get(frames[frames.length - 1].nodeId) : undefined);
      }
      return { status: 'done', ...(node ? { at: node.id } : {}) };
    }

    /**
     * What hangs from the Cleanup block of this flow, once the lane is over: null when there is nothing to do.
     * @param {'passed'|'failed'|'stopped'} status  How the flow ended.
     */
    async function clean(status) {
      const first = graph.cleanup;
      if (!first || !began || runState.cut || !nextOf(first, 'next')) return null;
      if (runState.stopped) { runState.paused = false; runState.step = null; orphan = false; } // the Stop also ends the pause
      const outermost = graph === mainGraph;
      const shared = outermost ? Infinity : MAX_CLEANUPS_STEPS - cleanupSteps;
      let closed = false; // by an End block, or a limit
      const failures = [];
      const fail = (message, step) => { failures.push({ message, step }); };
      frames.length = 0;
      budget = createBudget({
        maxMs: options.maxCleanupMs || MAX_CLEANUP_MS, maxSteps: MAX_CLEANUP_STEPS, maxAll: Math.min(MAX_CLEANUP_ALL_STEPS, shared), limitsRequests: true, signal: options.cutSignal,
        isOver: () => closed, end: (why) => { closed = true; fail(why); },
        tooLong: `it ran for more than ${MAX_CLEANUP_MS / 60000} minutes`, tooMany: (n) => (n >= shared ? `the cleanups of the flows it runs took more than ${MAX_CLEANUPS_STEPS} steps` : `it was stopped after ${n} steps`),
      });
      const { step } = budget;
      budget.step = (node) => { if (!outermost) cleanupSteps++; step(node); };
      const { outOfTime } = budget;
      halt = { get paused() { return pausedNow(); }, get stopped() { return !!runState.cut || outOfTime(); } };
      call = {
        inputs: new Map(), trail: [...call.trail, { nodeId: first.id, cleanup: true }], cleanup: { fail },
        finish: (ended, message, at) => { if (closed) return; closed = true; if (ended === 'failed') fail(message || 'it ended as a failure', at); },
      };
      setVariable('flowStatus', status, false, false);
      await walk(first);
      if (runState.cut) return { status: 'stopped', message: 'The cleanup was stopped' };
      if (failures.length === 0) return { status: 'passed' };
      const { message, step: at } = failures[0];
      return { status: 'failed', message: `The cleanup failed: ${message}${failures.length > 1 ? ` (${failures.length} failures)` : ''}`, step: at };
    }

    return { walk, clean, watch, changesSince, snapshot, written, startTurn: (d) => startTurn(d, around[around.length - 1]) };
  }

  // of a preview: the variables an AI block had answered
  for (const name of options.aiAnswers || []) if (isObject(payload.variables) && has(payload.variables, name)) noteAnswer(name, payload.variables[name]);
  for (const scope of [payload.environment, payload.globals, payload.variables, ...startCollectionVariables.values(), ...collectionDefaults.values()]) if (isObject(scope)) keepAllForAi(scope);
  send('run-id', { runId });
  const given = isObject(payload.inputs) ? payload.inputs : {};
  for (const [name, value] of Object.entries(isObject(payload.variables) ? payload.variables : {})) askSecret(name, value);
  const lane = createLane({
    environment: payload.environment || {}, globals: payload.globals || {}, cookies: payload.cookies || {}, collectionVariables: startCollectionVariables,
    flowVars: isObject(payload.variables) ? payload.variables : {}, hidden: new Set(), quiet: new Set(), responses: new Map(), last: options.lastResponse, lastCollection: undefined, halt: root, budget: mainBudget, around: [], graph: mainGraph,
    call: { inputs: new Map(Object.entries(given).map(([name, value]) => [name, { value: String(value) }])), trail: [], finish },
  });
  const ended = await lane.walk(mainGraph.start);
  if (!over) {
    if (ended.status === 'failed') finish('failed', ended.message, ended.step);
    else finish(ended.status === 'done' ? 'passed' : 'stopped', ended.status === 'done' ? '' : 'Stopped');
  }
  runState.cleaning = true;
  const own = await lane.clean(over.status);
  const cleaned = own && own.status !== 'passed' ? own : unseen || own;
  runState.cleaning = false;
  // what the flow failed for stays what is said first
  if (cleaned && cleaned.status !== 'passed' && over.status === 'passed') over = { status: cleaned.status, message: cleaned.message, ...(cleaned.step ? { failedStep: cleaned.step } : {}) };
  const outcome = { runId, ...over, ...(cleaned ? { cleanup: { status: cleaned.status, ...(cleaned.message ? { message: cleaned.message } : {}) } } : {}), stepCount: count, ...(aiUsed ? { ai: aiUsed } : {}), durationMs: Date.now() - startedAt };
  send('flow-end', outcome);
  if (options.hideAsked) {
    // with the secret variables: a request can use one without any input
    const scopes = [payload.environment, payload.globals, ...startCollectionVariables.values(), ...collectionDefaults.values()].filter(isObject);
    const known = scopes.flatMap((vars) => [...secretNames].filter((name) => has(vars, name)).map((name) => asText(vars[name]))).filter((value) => value.trim().length >= 4);
    const secrets = [...new Set([...askedSecrets, ...known.flatMap(encodedForms).flatMap((form) => [form, form.toLowerCase()])])].sort((a, b) => b.length - a.length);
    const mask = (v) => (typeof v === 'string' ? secrets.reduce((text, secret) => text.split(secret).join(DOTS), v) : v);
    for (const { result } of steps) {
      if (!result) continue;
      for (const key of ['name', 'url', 'error']) if (key in result) result[key] = mask(result[key]);
      if (Array.isArray(result.testResults)) result.testResults = result.testResults.map((t) => ({ ...t, name: mask(t.name), error: mask(t.error) }));
    }
  }
  return { ...outcome, ranMs: ranFor(), steps: steps.sort((a, b) => a.step - b.step) };
}

module.exports = { MAX_STEPS, MAX_AT_ONCE, prepareFlowRun, executePreparedFlowRun };
