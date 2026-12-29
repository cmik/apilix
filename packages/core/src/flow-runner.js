'use strict';

// Runs a flow (see flow-model.js): walks from block to block, one at a time, and sends the requests with the same engine
// as the Runner (authentication, variables, scripts, assertions, schema checks, databases).
//
// Variables of the flow (inputs, Variable blocks, loop items) live for the run and win over the others, like the columns
// of a data file: `{{name}}` in a request, `apx.iterationData.get("name")` in a script. What scripts write goes on from
// one request to the next: environment and globals for the whole flow, collection variables for their own collection.

const { executeRequest, WIRE_TEXT, flattenItemsWithScripts, buildVariables } = require('./request-engine');
const { resolveVariables } = require('./variable-resolver');
const { InputError, toResultData, generateRunId, waitForResume, awaitDelay, MAX_RUN_RUNTIME_MS } = require('./collection-runner');
const { normalizeSchemaMode, schemaStatus, buildSchemaTest, createSchemaChecker } = require('./schema-link');
const { applyInheritedAuth } = require('./inherit-auth');
const { isResultFailed } = require('./rerun-select');
const { evaluateAssertions, describeAssertion, parsePath, readPath } = require('./assertions');
const { xmlToObject, looksLikeXml } = require('./xml-object');
const { checkFlow, nodeLabel } = require('./flow-model');

/** A flow that goes round in circles (a condition that never changes) stops here. The turns of the loops are not counted... */
const MAX_STEPS = 1000;
/** ...unless there are too many of them: loops that hold nothing but loops. */
const MAX_ALL_STEPS = 5000;
const MAX_ITEM_FIELDS = 100;
const MAX_SHOWN = 200;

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

/**
 * Check a flow and what it needs before anything is sent.
 * @param {object} payload  `{ flow, collections, environment, environments?, collectionVariables: { [collectionId]: {} }, globals, inputs?, ... }`,
 *   the rest as for a collection run (cookies, databases, schemas, secretKeys, allowedDomains, dbQueryFn...)
 */
function prepareFlowRun(payload, options = {}) {
  if (!isObject(payload) || !payload.flow) throw new InputError('Missing flow');
  const collections = (Array.isArray(payload.collections) ? payload.collections : []).filter((c) => isObject(c) && typeof c._id === 'string' && Array.isArray(c.item));
  const { flow, issues } = checkFlow(payload.flow, { collections, ...(Array.isArray(payload.environments) ? { environments: payload.environments } : {}) });
  const errors = issues.filter((i) => i.level === 'error');
  if (!flow || errors.length > 0) {
    const error = new InputError(`The flow cannot run: ${errors.slice(0, 5).map((i) => i.message).join('; ')}${errors.length > 5 ? `; and ${errors.length - 5} more` : ''}`);
    error.issues = errors;
    throw error;
  }
  const used = new Set(flow.nodes.filter((n) => n.type === 'request').map((n) => n.data.collectionId));
  const byCollection = new Map();
  for (const collection of collections) {
    if (!used.has(collection._id)) continue;
    const items = applyInheritedAuth(collection.item, collection.auth);
    byCollection.set(collection._id, { collection, items, requests: new Map(flattenItemsWithScripts(items, collection.event).map((r) => [r.id, r])) });
  }
  return { payload, flow, byCollection, runId: options.runId || generateRunId() };
}

/**
 * @returns {Promise<{ runId, status: 'passed'|'failed'|'stopped', message: string, steps: object[], durationMs: number }>}
 *   Each step: `{ step, nodeId, type, label, loops, out, ok, durationMs, message?, value?, rules?, result?, notes? }`.
 */
async function executePreparedFlowRun(prepared, options = {}) {
  const { payload, flow, byCollection, runId } = prepared;
  const startedAt = Date.now();
  const runState = options.runState || { paused: false, stopped: false };
  const collectSteps = options.collectSteps !== false;
  const maxSteps = Math.min(MAX_STEPS, options.maxSteps || MAX_STEPS);
  const send = (event, data) => { if (typeof options.onEvent === 'function') options.onEvent(event, data); };

  const nodes = new Map(flow.nodes.map((n) => [n.id, n]));
  const links = new Map(flow.edges.map((e) => [`${e.out} ${e.from}`, e.to]));
  const nextOf = (node, out) => (links.has(`${out} ${node.id}`) ? nodes.get(links.get(`${out} ${node.id}`)) : undefined);

  const schemaMode = normalizeSchemaMode(payload.schemaMode);
  const schemas = Array.isArray(payload.schemas) ? payload.schemas : [];
  const schemaRegistry = schemas.filter((s) => s && typeof s.name === 'string' && s.schema).map((s) => ({ name: s.name, schema: s.schema }));
  const schemaCtx = { registry: schemaRegistry, timedOut: new Map() };
  const schemaCheck = createSchemaChecker({ schemas, links: {}, mode: schemaMode, ctx: schemaCtx });

  let environment = { ...(payload.environment || {}) };
  let globals = { ...(payload.globals || {}) };
  let cookies = { ...(payload.cookies || {}) };
  const collectionVariables = new Map([...byCollection.keys()].map((key) => {
    const all = isObject(payload.collectionVariables) ? payload.collectionVariables : {};
    return [key, Object.prototype.hasOwnProperty.call(all, key) ? { ...all[key] } : {}];
  }));
  const flowVars = {};
  /** The loops being run, outermost first. */
  const frames = [];
  const responses = new Map();
  let last; // the last response
  let lastCollection; // and its collection, whose variables the other blocks can use

  const row = () => Object.assign({}, flowVars, ...frames.map((f) => f.vars));
  /** The innermost loop that gives a value to this name, if any: it wins over the variable of the flow. */
  const frameOf = (name) => [...frames].reverse().find((f) => Object.prototype.hasOwnProperty.call(f.vars, name));
  const variables = () => {
    const at = byCollection.get(lastCollection);
    return buildVariables(environment, collectionVariables.get(lastCollection) || {}, globals, row(), at ? at.collection.variable : []);
  };
  const resolve = (text) => resolveVariables(String(text), variables());
  const responseOf = (from) => (from ? responses.get(from) : last);

  /** One list for the whole flow, or one per collection (`{ [collectionId]: patterns | null }`, null: any domain). One left out may call none. */
  const domainsOf = (collectionId) => (isObject(payload.allowedDomains)
    ? (Object.prototype.hasOwnProperty.call(payload.allowedDomains, collectionId) ? payload.allowedDomains[collectionId] : [])
    : payload.allowedDomains ?? null);
  /** Names scripts cannot read: one list, or one per collection. A collection without a list gets every name of the others. */
  const secretsOf = (collectionId) => (isObject(payload.secretKeys)
    ? (Object.prototype.hasOwnProperty.call(payload.secretKeys, collectionId) ? payload.secretKeys[collectionId] : Object.values(payload.secretKeys).flat())
    : payload.secretKeys || []);

  /** Flow variables that hold a value scripts cannot read: they cannot read them either, and they are not shown. */
  const hidden = new Set();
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
  /** An error quotes the values, sometimes cut: not when one of them is protected. `template` is what was compared or read. */
  const withoutSecret = (text, template, instead) => {
    const asked = String(template ?? '');
    return holdsSecret('', text) || (asked.includes('{{') && [...protectedNames()].some((name) => asked.includes(name))) ? instead : text;
  };
  const SECRET_RULE = 'The rule is not met (a value is a secret)';
  const setVariable = (name, value, secret) => {
    // in a loop, its item or its position when they go by this name: until the next turn, as the requests will see it
    const frame = frameOf(name);
    (frame ? frame.vars : flowVars)[name] = value;
    const names = frame ? frame.hidden : hidden;
    if (secret) names.add(name); else names.delete(name);
  };

  const sendRequest = async (node, request, at) => {
    const rowVars = row();
    // given as variables of the environment: scripts read the columns of a data row, but not a protected variable
    const kept = {};
    for (const name of hiddenNow()) { kept[name] = rowVars[name]; delete rowVars[name]; }
    const own = environment;
    // A connection sees the variables as the request does: these functions put the globals before the environment, which
    // would hide a protected variable of the flow. The variables of the moment come after the `count` first arguments.
    const connected = (fn, count) => (typeof fn !== 'function' ? null : (...args) => {
      const now = args[count] || context;
      const all = buildVariables(now.environment || {}, now.collectionVariables || {}, now.globals || {}, now.dataRow || {}, at.collection.variable || []);
      return fn(...Array.from({ length: count }, (_, i) => args[i]), { environment: all });
    });
    const context = {
      environment: { ...own, ...kept }, globals, cookies,
      collectionVariables: collectionVariables.get(node.data.collectionId),
      dataRow: rowVars,
      collVars: at.collection.variable || [],
      collectionItems: at.items,
      conditionalExecution: true, // apx.execution.skipRequest(); jumps to another request are not followed
      mockBase: payload.mockBase || null,
      iteration: frames.length > 0 ? frames[frames.length - 1].index + 1 : 1,
      requestId: request.id || '',
      mongoConnections: payload.mongoConnections || {},
      databases: payload.databases || [],
      dbQueryFn: connected(payload.dbQueryFn, 3),
      dbMongoQueryFn: connected(payload.dbMongoQueryFn, 4),
      dbRedisCommandFn: connected(payload.dbRedisCommandFn, 3),
      dbDynamoOperationFn: connected(payload.dbDynamoOperationFn, 3),
      schemaRegistry, schemaCheck,
      secretKeys: [...secretsOf(node.data.collectionId), ...Object.keys(kept)],
      allowedDomains: domainsOf(node.data.collectionId),
    };
    let result;
    try { result = await executeRequest(request, context); } catch (e) {
      // no token for the request, for example: it failed like one that got no answer (another attempt, the failure path)
      const error = String((e && e.message) || e);
      result = { status: 0, statusText: 'Error', responseTime: 0, headers: {}, body: '', size: 0, testResults: [], scriptLogs: [], error, ...(e && e.domainBlocked ? { domainBlocked: true } : {}) };
    }
    if (result.updatedEnvironment) {
      environment = { ...result.updatedEnvironment };
      for (const name of Object.keys(kept)) {
        if (Object.prototype.hasOwnProperty.call(own, name)) environment[name] = own[name]; else delete environment[name];
      }
    }
    if (result.updatedCollectionVariables) collectionVariables.set(node.data.collectionId, result.updatedCollectionVariables);
    if (result.updatedGlobals) globals = result.updatedGlobals;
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

  const run = {
    start(node) {
      const given = isObject(payload.inputs) ? payload.inputs : {};
      for (const input of node.data.inputs) {
        const value = Object.prototype.hasOwnProperty.call(given, input.name) ? String(given[input.name]) : resolve(input.value);
        setVariable(input.name, value, holdsSecret(input.value, value));
      }
      return { out: 'next' };
    },
    async request(node) {
      const at = byCollection.get(node.data.collectionId);
      const request = at.requests.get(node.data.requestId);
      let result = await sendRequest(node, request, at);
      let attempts = 0;
      while (attempts < node.data.retries && !succeeded(result) && !result.domainBlocked && !result.certificateRefused) {
        if ((await awaitDelay(runState, node.data.retryDelay)) === 'stopped' || runState.stopped) break;
        attempts++;
        result = await sendRequest(node, request, at);
      }
      result._retryAttempts = attempts;
      responses.set(node.id, result);
      last = result;
      lastCollection = node.data.collectionId;
      const ok = succeeded(result);
      const notes = [];
      if (result.nextRequest !== undefined || result.nextRequestById !== undefined) notes.push('setNextRequest() has no effect in a flow: the links decide what runs next');
      const failedTests = (result.testResults || []).filter((t) => t && t.passed === false).length;
      return {
        out: ok ? 'success' : 'failure', ok, notes,
        ...(ok ? {} : { message: result.error || (failedTests > 0 ? `${failedTests} failed test${failedTests > 1 ? 's' : ''}` : `status ${result.status}`) }),
        result: { ...toResultData(request, result, frames.length > 0 ? frames[frames.length - 1].index + 1 : 1), collectionId: node.data.collectionId },
      };
    },
    condition(node) {
      const rules = node.data.rules.map((rule) => {
        if (rule.on === 'variable') {
          const checked = checkVariable(rule, variables(), resolve);
          if (!checked.error) return checked;
          return { ...checked, error: isProtected(rule.name) ? SECRET_RULE : withoutSecret(checked.error, rule.value, SECRET_RULE) };
        }
        const result = responseOf(rule.from);
        if (!result) return { name: describeAssertion(rule.assertion), passed: false, error: 'There is no response to read yet' };
        const [checked] = evaluateAssertions([rule.assertion], { status: schemaStatus(result), headers: result.headers || {}, responseTime: result.responseTime, body: result.error ? '' : received(result) }, { resolve });
        return { name: checked.name, passed: checked.passed, error: checked.error ? withoutSecret(checked.error, rule.assertion.value, SECRET_RULE) : checked.error };
      });
      const passed = node.data.match === 'any' ? rules.some((r) => r.passed) : rules.every((r) => r.passed);
      return { out: passed ? 'true' : 'false', rules };
    },
    loop(node) {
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
        frame = { nodeId: node.id, index: 0, items, vars: {}, hidden: new Set(), secret: d.mode === 'variable' && isProtected(d.variable) };
        frames.push(frame);
      }
      if (frame.index >= frame.items.length || !nextOf(node, 'each')) {
        frames.length = frames.indexOf(frame);
        return { out: 'done', notes, message: `${frame.items.length} turn${frame.items.length === 1 ? '' : 's'}` };
      }
      const item = frame.items[frame.index];
      frame.hidden = new Set(); // that of the turn before
      frame.vars = { [d.itemVar]: asText(item), [d.indexVar]: String(frame.index) };
      // {{item.id}}: the plain fields of an item
      if (isObject(item)) for (const key of Object.keys(item).slice(0, MAX_ITEM_FIELDS)) frame.vars[`${d.itemVar}.${key}`] = asText(item[key]);
      const values = Object.entries(frame.vars).filter(([name]) => name !== d.indexVar);
      frame.hidden = new Set(values.filter(([, value]) => frame.secret || holdsSecret('', value)).map(([name]) => name));
      return { out: 'each', notes, message: `turn ${frame.index + 1} of ${frame.items.length}` };
    },
    variable(node) {
      const d = node.data;
      const value = d.mode === 'response' ? asText(pickValue(d, responseOf(d.from))) : resolve(d.value);
      const secret = holdsSecret(d.mode === 'response' ? '' : d.value, value);
      setVariable(d.name, value, secret);
      return { out: 'next', value: { name: d.name, text: secret ? '••••••' : shown(value) } };
    },
    async delay(node) {
      await awaitDelay(runState, node.data.ms);
      return { out: 'next' };
    },
    end(node) {
      const text = resolve(node.data.message);
      const message = holdsSecret(node.data.message, text) ? node.data.message : text;
      return { out: null, end: node.data.status, ok: node.data.status === 'success', ...(message ? { message } : {}) };
    },
  };

  send('run-id', { runId });
  const steps = [];
  let status = 'passed';
  let message = '';
  let node = flow.nodes.find((n) => n.type === 'start');
  let count = 0;
  let counted = 0; // without the loops
  while (node) {
    if ((await waitForResume(runState)) === 'stopped') { status = 'stopped'; message = 'Stopped'; break; }
    if (Date.now() - startedAt > MAX_RUN_RUNTIME_MS) { status = 'failed'; message = `The flow ran for more than ${MAX_RUN_RUNTIME_MS / 60000} minutes`; break; }
    if (counted >= maxSteps || count >= MAX_ALL_STEPS) { status = 'failed'; message = `The flow was stopped after ${count} steps: it goes round in circles, or its loops have too many turns`; break; }
    count++;
    if (node.type !== 'loop') counted++;
    const base = { step: count, nodeId: node.id, type: node.type, label: nodeLabel(node), loops: frames.filter((f) => f.nodeId !== node.id).map((f) => ({ nodeId: f.nodeId, turn: f.index + 1, of: f.items.length })) };
    send('step-start', base);
    const from = Date.now();
    let done;
    try { done = await run[node.type](node); } catch (e) {
      done = { out: null, ok: false, failed: true, message: e instanceof BlockError ? e.message : `it could not run (${shown(String(e && e.message))})` };
    }
    if (done.notes && done.notes.length === 0) delete done.notes;
    const { end, failed, ...told } = done;
    const step = { ...base, ok: true, ...told, durationMs: Date.now() - from };
    if (collectSteps) steps.push(step);
    send('step-end', step);

    if (failed) { status = 'failed'; message = `"${base.label}": ${done.message}`; break; }
    if (end) { status = end === 'success' ? 'passed' : 'failed'; message = done.message || ''; break; }
    if (runState.stopped) { status = 'stopped'; message = 'Stopped'; break; }
    const next = nextOf(node, done.out);
    if (!next && done.out === 'failure') { status = 'failed'; message = `"${base.label}" failed: ${done.message}`; break; }
    // the end of a path inside a loop goes back to the loop
    node = next || (frames.length > 0 ? nodes.get(frames[frames.length - 1].nodeId) : undefined);
  }

  const outcome = { runId, status, message, stepCount: count, durationMs: Date.now() - startedAt };
  send('flow-end', outcome);
  return { ...outcome, steps };
}

module.exports = { MAX_STEPS, prepareFlowRun, executePreparedFlowRun };
