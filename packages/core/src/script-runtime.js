'use strict';

const { checkDomain } = require('./domain-allowlist');
const { isSameSite, dropCredentials, restoreCredentials, urlCredentials } = require('./redirect-credentials');
const { nameSet, secretValues, maskText, maskHeaders, omit, sanitizeChildResult } = require('./script-secrets');
const axios = require('axios');
const { redirectingConnections } = require('./connections');
const { validateWithTimeout } = require('./schema-guard');
const { createSandbox } = require('./sandbox/host');
const { variableNameError } = require('./flow-model');

const httpClient = axios.create({
  maxRedirects: 10,
  timeout: 30000,
  validateStatus: null,
});

const SCRIPT_TIMEOUT_MS = 5000;
const LEVELS = new Set(['log', 'warn', 'error', 'info']);

/** The first request with this name (case-sensitive) in the items of a collection. */
function findByName(items, name) {
  for (const it of (items || [])) {
    if (it.name === name && it.request) return it;
    if (it.item) {
      const found = findByName(it.item, name);
      if (found) return found;
    }
  }
  return null;
}

/** What `matchSchema` compares: `schema` is a JSON Schema object or the name of one of the schema registry. */
function checkSchema(schema, value, registry) {
  if (typeof schema === 'string' && !registry.some(r => r && r.name === schema)) {
    const known = registry.map(r => r && r.name).filter(Boolean).sort();
    throw new Error(`matchSchema: unknown schema "${schema}". ${known.length ? `Available schemas: ${known.join(', ')}` : 'No response schemas are defined for this collection.'}`);
  }
  const res = validateWithTimeout(schema, value, { schemas: registry, allErrors: false });
  if (res.timedOut || res.unsafePattern) throw new Error(`matchSchema: ${res.errors[0].message}`);
  if (res.schemaError) throw new Error(`matchSchema: invalid schema: ${res.schemaError}`);
  const err = res.errors[0];
  return { valid: res.valid, detail: `${err && err.path ? err.path : '(root)'} ${err && err.message ? err.message : 'validation failed'}` };
}

const plainHeaders = (headers) => {
  const src = headers && typeof headers.toJSON === 'function' ? headers.toJSON() : headers || {};
  return Object.fromEntries(Object.entries(src).filter(([, v]) => v !== undefined));
};

/**
 * Runs a pre-request or test script. The script runs in a context of its own (see sandbox/host.js) and asks this
 * function for everything that is not computing: the handlers below are all it can reach.
 *
 * deps = { collectionItems, executeRequestFn, context, requestId, iteration, schemaRegistry, schemaCheck,
 *          allowedDomains, blockedSink, tlsConfig, untrustedSink, secretKeys, childDepth, maxChildDepth, dbQueryFn, dbMongoQueryFn,
 *          flowResponses, cookieJar, over }
 * cookieJar: `{ cookies }`, kept up to date with what the requests run by the script receive. over: see sandbox/host.js.
 * flowResponses: given for the Script block of a flow, `[{ id, label, response }]`: the script also gets `apx.flow`, where the
 *          variables are those of `context.dataRow`, and what it does to them comes back as `flow: { set, removed }`.
 */
async function runScript(code, response, variables, deps) {
  deps = deps || {};
  const execContext = deps.context || {};
  const schemaRegistry = deps.schemaRegistry || execContext.schemaRegistry || [];
  // (item, result) => synthetic `Schema: <status>` test | null, set when the run checks response schemas.
  const schemaCheck = typeof deps.schemaCheck === 'function' ? deps.schemaCheck : null;
  const allowedDomains = Array.isArray(deps.allowedDomains) ? deps.allowedDomains : null;
  // the refused domains are collected even when the caller gave no set of its own
  const blockedSink = deps.blockedSink || new Set();
  const untrustedSink = deps.untrustedSink || new Map(); // host:port -> why its certificate was refused
  const consoleLogs = [];
  const childRequests = [];

  // Secret variables: their values stay here, the script only knows the names.
  const hidden = nameSet(deps.secretKeys);
  const isHidden = (key) => hidden.has(key);
  const visible = (scope) => (hidden.size ? omit(scope || {}, isHidden) : scope || {});
  const hiddenValues = hidden.size
    ? secretValues(hidden, [variables, execContext.environment, execContext.collectionVariables, execContext.globals,
      Object.fromEntries((execContext.collVars || []).filter(v => v && v.key).map(v => [v.key, v.value]))])
    : [];

  // What the script hands back without being able to read or change it: it gets a number instead. A secret only comes
  // back under its own name.
  const kept = [];
  const keep = (value) => kept.push(value) - 1;
  const sealed = [];
  const sealSecrets = (scope) => Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, isHidden(k.trim()) ? [sealed.push({ name: k, value: v }) - 1] : v]));
  const unseal = (scope) => {
    const out = {};
    for (const [k, v] of Object.entries(scope || {})) {
      if (k === '__proto__') continue;
      if (!isHidden(k.trim()) || !Array.isArray(v)) out[k] = v;
      else if (sealed[v[0]] && sealed[v[0]].name === k) out[k] = sealed[v[0]].value;
    }
    return out;
  };

  const flowResponses = Array.isArray(deps.flowResponses) ? deps.flowResponses : null;
  const about = (r) => ({ code: r.code, status: r.status, responseTime: r.responseTime, headers: plainHeaders(r.headers), hasBody: typeof r.body === 'string' });

  async function send(request) {
    const { method, body, form } = request;
    const url = String(request.url); // once: what is checked is what is sent
    const reqHeaders = { ...request.headers };
    checkDomain(url, allowedDomains, blockedSink);
    let hopUrl = url;
    let urlAuth = urlCredentials(url);
    const namedHeaders = { ...reqHeaders };
    const connections = redirectingConnections(deps.tlsConfig);
    const res = await httpClient.request({ method: String(method), url, headers: reqHeaders, ...connections.first(url), data: Array.isArray(form) ? new URLSearchParams(form).toString() : body,
      // Node follows redirects itself: each one is checked (a browser does not let a page do that)
      beforeRedirect: (options, _response, previous) => {
        checkDomain(options.href, allowedDomains, blockedSink);
        // Host and Proxy-Authorization are those of the new hop: axios has just set them
        if (!isSameSite(hopUrl, options.href)) {
          urlAuth = undefined;
          const keep = ['host', 'proxy-authorization'];
          dropCredentials(options.headers, { keep });
          // axios may have removed some before this: the names come from the script's own headers, once
          const dropped = dropCredentials(namedHeaders, { keep });
          if (dropped.length) consoleLogs.push({ level: 'warn', args: [`sendRequest was redirected to another site: ${dropped.join(', ')} not sent to it.`] });
        } else restoreCredentials(options, previous.headers, urlAuth);
        connections.onRedirect(options);
        hopUrl = options.href;
      } }).catch((err) => { throw connections.error(err, untrustedSink); });
    const isText = typeof res.data === 'string';
    return { code: res.status, status: res.statusText, headers: plainHeaders(res.headers), body: isText ? res.data : JSON.stringify(res.data) };
  }

  async function runChild(requestName, changed) {
    const tests = [];
    const refuse = (message) => ({ tests, error: message });
    const item = findByName(deps.collectionItems, requestName);
    if (!item) return refuse(`apx.executeRequest: request "${requestName}" not found in collection`);

    // A request that launches itself (or two that launch each other) would never end: stop at the depth set in Settings (0 = no limit).
    const depth = deps.childDepth || 0;
    const maxDepth = Number.isInteger(deps.maxChildDepth) ? deps.maxChildDepth : 10;
    if (maxDepth > 0 && depth >= maxDepth) {
      const message = `apx.executeRequest: "${String(requestName).slice(0, 80)}" not run, requests launched by requests may go ${maxDepth} levels deep at most (a request that calls itself?). The limit is in Settings > Requests (0 = no limit).`;
      tests.push({ kept: keep({ name: 'apx.executeRequest depth limit', passed: false, error: message, skipped: false, depthLimit: true }) });
      return refuse(message);
    }
    if (!deps.executeRequestFn) return refuse('apx.executeRequest: executor not available');

    // Changes made through the generic `variables` store have no scope: they go to the collection variables,
    // like an unknown key in request-engine.js.
    const env = unseal(changed.environment);
    const collVars = unseal(changed.collectionVariables);
    const globals = unseal(changed.globals);
    const unscoped = omit(unseal(changed.variables), (k) => [env, collVars, globals].some(scope => Object.hasOwn(scope, k)));
    // in a flow they go to the environment that has the name, or to the flow (as flow-runner.js keeps them)
    const toFlow = {};
    if (flowResponses) {
      for (const [k, v] of Object.entries(unscoped)) {
        if (variableNameError(k) !== null) continue;
        delete unscoped[k];
        if (Object.hasOwn(execContext.environment || {}, k) && !Object.hasOwn(execContext.dataRow || {}, k)) env[k] = v; else toFlow[k] = v;
      }
    }

    const gone = removedIn(changed.removed);
    const childEnv = { ...without(execContext.environment, gone.environment), ...env };
    const childCollVars = { ...without(execContext.collectionVariables, gone.collectionVariables), ...collVars, ...unscoped };
    const childGlobals = { ...without(execContext.globals, gone.globals), ...globals };

    const flow = flowChanges(changed.flow);
    const result = await deps.executeRequestFn(item, {
      environment: childEnv,
      collectionVariables: childCollVars,
      globals: childGlobals,
      dataRow: { ...without(execContext.dataRow || {}, flow.removed), ...flow.set, ...toFlow },
      collVars: execContext.collVars || [],
      cookies: (deps.cookieJar ? deps.cookieJar.cookies : execContext.cookies) || {},
      collectionItems: deps.collectionItems || [],
      childDepth: depth + 1,
      mockBase: execContext.mockBase || null,
      mongoConnections: execContext.mongoConnections || {},
      databases: execContext.databases || [],
      dbQueryFn: deps.dbQueryFn || null,
      dbMongoQueryFn: deps.dbMongoQueryFn || null,
      dbRedisCommandFn: deps.dbRedisCommandFn || null,
      dbDynamoOperationFn: deps.dbDynamoOperationFn || null,
      schemaRegistry,
      schemaCheck,
      secretKeys: [...hidden],
      allowedDomains,
      ...(deps.writtenSink ? { writtenSink: deps.writtenSink } : {}),
    });

    if (deps.cookieJar && result && result.updatedCookies) deps.cookieJar.cookies = result.updatedCookies;
    for (const host of (result && result.blockedHosts) || []) blockedSink.add(host);
    for (const { host, reason } of (result && result.untrustedHosts) || []) untrustedSink.set(host, reason);

    // A child request is checked against the schema linked to it, like a request of the run. The violation
    // also counts as a test of the calling request, otherwise a strict mismatch would fail nothing.
    if (result && schemaCheck) {
      let schemaTest = null;
      try { schemaTest = schemaCheck(item, result); } catch (_) { schemaTest = null; }
      if (schemaTest) {
        result.testResults = [...(result.testResults || []), schemaTest];
        if (schemaTest.skipped !== true) {
          tests.push({ kept: keep({ ...schemaTest, name: `${schemaTest.name} (${String(requestName).slice(0, 80)})` }) });
        }
      }
    }

    // The depth limit hit further down is reported by every level up to the request of the run.
    if (result && Array.isArray(result.testResults)) {
      for (const t of result.testResults) if (t && t.depthLimit === true) tests.push({ kept: keep({ ...t, propagated: true }) });
    }

    // What the child request changed (a token stored by "Get token") goes back to this script, and through it to
    // the request it belongs to.
    const lost = (after, before) => (after ? Object.keys(before).filter((k) => !Object.hasOwn(after, k)) : []);
    const changes = (after, before) => sealSecrets(Object.fromEntries(Object.entries(after || {}).filter(([k, v]) => before[k] !== v)));

    // Record the child request so it appears in the console
    childRequests.push({ name: requestName, method: (item.request && item.request.method) || 'GET', result });

    // the child run may have filled or changed a secret: mask what it holds now too
    const childValues = hidden.size ? [...new Set([...hiddenValues, ...secretValues(hidden, [childEnv, childCollVars, childGlobals,
      result && result.updatedEnvironment, result && result.updatedCollectionVariables, result && result.updatedGlobals])])].sort((a, b) => b.length - a.length) : [];
    return {
      tests,
      changes: {
        environment: changes(result && result.updatedEnvironment, childEnv),
        collectionVariables: changes(result && result.updatedCollectionVariables, childCollVars),
        globals: changes(result && result.updatedGlobals, childGlobals),
        removed: {
          environment: lost(result && result.updatedEnvironment, childEnv),
          collectionVariables: lost(result && result.updatedCollectionVariables, childCollVars),
          globals: lost(result && result.updatedGlobals, childGlobals),
        },
      },
      result: hidden.size ? sanitizeChildResult(result, isHidden, childValues) : result,
    };
  }

  const sandbox = createSandbox({
    kind: 'apx',
    ...(typeof deps.over === 'function' ? { over: deps.over } : {}),
    input: {
      variables: visible(variables),
      environment: visible(execContext.environment),
      collectionVariables: visible(execContext.collectionVariables),
      globals: visible(execContext.globals),
      defaults: visible(Object.fromEntries((execContext.collVars || []).filter(v => v && v.key && !v.disabled).map(v => [v.key, v.value]))),
      dataRow: execContext.dataRow || {},
      hidden: [...hidden],
      requestId: deps.requestId || '',
      iteration: deps.iteration || 1,
      url: maskText(execContext.url || '', hiddenValues),
      method: execContext.method || '',
      requestHeaders: maskHeaders(execContext.requestHeaders || {}, hiddenValues, hidden.size > 0),
      requestBody: typeof execContext.requestBody === 'string' ? maskText(execContext.requestBody, hiddenValues) : null,
      response: response ? about(response) : null,
      flow: flowResponses ? { responses: flowResponses.map(({ id, label, response: r }) => ({ id, label, ...about(r) })) } : null,
    },
    texts: {
      body: () => response.body,
      json: () => sandbox.codec.pack(response.jsonData),
      ...Object.fromEntries((flowResponses || []).flatMap(({ response: r }, i) => [[`body ${i}`, () => r.body], [`json ${i}`, () => sandbox.codec.pack(r.jsonData)]])),
    },
    now: {
      warn: (message) => { consoleLogs.push({ level: 'warn', args: [String(message)] }); },
      log: (level, args) => {
        if (!LEVELS.has(level) || !Array.isArray(args)) return;
        consoleLogs.push({ level, args });
        console[level]('[script]', ...args);
      },
      schema: (schema, value) => checkSchema(schema, value, Array.isArray(schemaRegistry) ? schemaRegistry : []),
    },
    later: {
      send,
      child: async (requestName, changed) => {
        const reply = await runChild(requestName, changed);
        if (reply.error) reply.changes = {};
        return reply;
      },
      sqlQuery: async (connectionId, sql, params) => {
        if (!deps.dbQueryFn) return { success: false, error: 'apx.db.query: database support not available in this context' };
        try {
          return { success: true, ...await deps.dbQueryFn(connectionId, sql, params, execContext) };
        } catch (err) { return { success: false, error: err.message }; }
      },
      mongoQuery: async (connectionId, operation, document, options) => {
        if (!deps.dbMongoQueryFn) return { success: false, error: 'apx.db.mongoQuery: database support not available in this context' };
        try {
          return { success: true, data: (await deps.dbMongoQueryFn(connectionId, operation, document, options, execContext)).result };
        } catch (err) { return { success: false, error: err.message }; }
      },
    },
  });

  const errors = await sandbox.runToEnd(`(async function(){\n'use strict';\n${code}\n})();`, SCRIPT_TIMEOUT_MS);

  let left = {};
  try { left = await sandbox.finishLater() || {}; } catch (e) { errors.push(`The results of the script could not be read: ${String(e.message)}`); }
  const tests = (Array.isArray(left.tests) ? left.tests : []).map((t) => {
    if (Number.isInteger(t && t.kept) && kept[t.kept]) return kept[t.kept];
    const { name, passed, error, skipped } = t || {};
    return { name: String(name), passed: passed === true ? true : passed === false ? false : null, error: error == null ? null : String(error), skipped: skipped === true };
  });
  for (const error of errors) tests.push({ name: '__ScriptError__', passed: false, error });

  // headers added with apx.request.headers.upsert()
  if (deps.context && left.headers && Object.keys(left.headers).length) deps.context.headers = { ...deps.context.headers, ...left.headers };

  return {
    tests,
    updatedVariables: unseal(left.updatedVariables),
    updatedEnvMutations: unseal(left.updatedEnvMutations),
    updatedCollVarMutations: unseal(left.updatedCollVarMutations),
    updatedGlobalMutations: unseal(left.updatedGlobalMutations),
    /** Names removed from each scope with unset() or clear(). */
    removed: removedIn(left.removed),
    ...(flowResponses ? { flow: flowChanges(left.flow) } : {}),
    consoleLogs,
    childRequests,
    skipRequest: left.skipRequest === true,
    nextRequest: left.nextRequest,
    nextRequestById: left.nextRequestById,
    ...(blockedSink.size ? { blockedHosts: [...blockedSink] } : {}),
  };
}

/** A copy of a scope without some names. */
function without(scope, names) {
  const out = { ...scope };
  for (const name of names) if (Object.hasOwn(out, name)) delete out[name];
  return out;
}

/** The names a script says it removed: only text is believed. */
const removedIn = (removed) => Object.fromEntries(['environment', 'collectionVariables', 'globals'].map((scope) => {
  const names = removed && removed[scope];
  return [scope, Array.isArray(names) ? names.filter((n) => typeof n === 'string') : []];
}));

/** What a script did to the variables of its flow: only texts under names that can be used. */
function flowChanges(changes) {
  const fine = (name) => variableNameError(name) === null;
  const set = Object.fromEntries(Object.entries((changes && changes.set) || {}).filter(([name, value]) => fine(name) && typeof value === 'string'));
  return { set, removed: (Array.isArray(changes && changes.removed) ? changes.removed : []).filter((name) => typeof name === 'string' && !Object.hasOwn(set, name)) };
}

/** The `apx` object with no app behind it: for tools that describe the API (@apilix/ai). It must not run scripts. */
function describeApx() {
  const none = () => { throw new Error('Not available'); };
  const io = { call: none, request: async () => none(), text: () => 'Jnull', unpack: () => null, library: none, fail() {} };
  const input = { hidden: [], requestId: '', iteration: 1, response: { code: 200, status: 'OK', responseTime: 1, headers: {}, hasBody: false } };
  return require('./sandbox/guest/apx').createApx(input, io).globals.apx;
}

module.exports = { runScript, describeApx, without };
