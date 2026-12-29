'use strict';

// csv-parse/sync uses package exports subpath — the direct CJS dist file is
// listed in pkg.assets so the snapshot resolver can find it when exports are
// not supported by the bundler.
let parseCsv;
try {
  parseCsv = require('csv-parse/sync').parse;
} catch (_) {
  parseCsv = require('csv-parse/dist/cjs/sync.cjs').parse;
}
const { executeRequest, flattenItemsWithScripts } = require('./request-engine');
const {
  SCHEMA_MODES, normalizeSchemaMode, effectiveSchemaMode, resolveSchemaLink, buildSchemaTest, createSchemaChecker,
} = require('./schema-link');
const { applyInheritedAuth } = require('./inherit-auth');
const { isResultFailed, collectFailedPairs } = require('./rerun-select');
const { BudgetError, normalizeBudgets, buildBudgetTest } = require('./budgets');

const MAX_RUN_RUNTIME_MS = 1800 * 1000;

/**
 * Represents a client input error that should map to HTTP 400.
 * Thrown by prepareCollectionRun for missing/invalid payload fields.
 */
class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

function generateRunId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForResume(runState) {
  while (true) {
    if (!runState || runState.stopped) return 'stopped';
    if (!runState.paused) return 'running';
    await sleep(100);
  }
}

async function awaitDelay(runState, delayMs) {
  const end = Date.now() + delayMs;
  while (Date.now() < end) {
    const check = await waitForResume(runState);
    if (check === 'stopped') return 'stopped';
    await sleep(Math.min(50, Math.max(0, end - Date.now())));
  }
  return 'running';
}

function parseRunDataRows(payload, { csvText, jsonRows } = {}) {
  if (jsonRows !== undefined && jsonRows !== null) {
    if (!Array.isArray(jsonRows) || jsonRows.length === 0)
      throw new InputError('JSON data file must be a non-empty array of objects');
    return jsonRows;
  }
  if (csvText !== null && csvText !== undefined) {
    try {
      return parseCsv(csvText, { columns: true, skip_empty_lines: true, trim: true });
    } catch (csvErr) {
      throw new InputError(`Invalid CSV: ${csvErr.message}`);
    }
  }

  const iterCount = Math.max(1, Math.min(100, parseInt(payload?.iterations, 10) || 1));
  return iterCount > 1 ? Array.from({ length: iterCount }, () => ({})) : [{}];
}

function collectOrderedRequestIds(items) {
  const ids = [];
  function walk(nodes) {
    for (const item of (nodes || [])) {
      if (item.item) {
        walk(item.item);
      } else if (item.request && item.id) {
        ids.push(item.id);
      }
    }
  }
  walk(items);
  return ids;
}

/**
 * Validate the optional "re-run" fields of a run payload:
 *  - `only`: [{ iteration, requestId }] — run only those requests, in those iterations
 *  - `iterationNumbers`: the original iteration number of each data row (same length as the rows)
 */
function validateRerunSelection(payload, dataRows) {
  const { only, iterationNumbers } = payload || {};
  if (only !== undefined) {
    if (!Array.isArray(only)) throw new InputError('"only" must be an array of { iteration, requestId }');
    for (const entry of only) {
      if (!entry || !Number.isInteger(entry.iteration) || entry.iteration < 1 || typeof entry.requestId !== 'string' || !entry.requestId) {
        throw new InputError('Each "only" entry needs an integer iteration (>= 1) and a requestId');
      }
    }
  }
  if (iterationNumbers !== undefined) {
    if (!Array.isArray(iterationNumbers) || iterationNumbers.length !== dataRows.length
      || iterationNumbers.some(n => !Number.isInteger(n) || n < 1)) {
      throw new InputError('"iterationNumbers" must hold one positive integer per data row');
    }
  }
}

function prepareCollectionRun(payload, options = {}) {
  if (!payload?.collection || !payload.collection.item) {
    throw new InputError('Missing collection in body');
  }

  const dataRows = parseRunDataRows(payload, { csvText: options.csvText, jsonRows: options.jsonRows });
  validateRerunSelection(payload, dataRows);
  try { normalizeBudgets(payload.budgets); } catch (e) { if (e instanceof BudgetError) throw new InputError(e.message); throw e; }
  // inherited authentication, also for requests a script starts (allCollectionItems)
  const inherit = (items) => applyInheritedAuth(items, payload.collection.auth);
  payload = {
    ...payload,
    collection: { ...payload.collection, item: inherit(payload.collection.item) },
    ...(Array.isArray(payload.allCollectionItems) ? { allCollectionItems: inherit(payload.allCollectionItems) } : {}),
  };
  const baseItems = Array.isArray(payload.allCollectionItems) && payload.allCollectionItems.length > 0
    ? payload.allCollectionItems
    : payload.collection.item;

  const mergedRequests = flattenItemsWithScripts(baseItems, payload.collection.event);
  const orderedIds = collectOrderedRequestIds(payload.collection.item);

  let requests = mergedRequests;
  if (orderedIds.length > 0) {
    const byId = new Map(mergedRequests.map(req => [req.id, req]));
    // Build the ordered list of ID-bearing requests the caller selected.
    const orderedById = orderedIds
      .map(id => byId.get(id))
      .filter(req => req !== undefined);
    // Preserve any ID-less requests (uncommon, but valid in hand-crafted
    // Postman collections) by appending them after the ordered set.
    const noIdRequests = mergedRequests.filter(req => !req.id);
    requests = [...orderedById, ...noIdRequests];
  }

  return {
    payload,
    dataRows,
    requests,
    runId: options.runId || generateRunId(),
  };
}

function toResultData(item, result, iteration) {
  const isMongo = result.protocol === 'mongodb' || item.request?.requestType === 'mongodb' || !!item.request?.mongodb;
  const isGrpc = result.protocol === 'grpc' || item.request?.requestType === 'grpc';
  const isSql = result.protocol === 'sql' || item.request?.requestType === 'sql' || !!item.request?.sql || item.request?.method === 'MYSQL' || item.request?.method === 'POSTGRESQL';
  const mongoOperation = item.request?.mongodb?.operation || result.mongoOperation;
  const sqlDialect = result.sqlDialect || item.request?.sql?.dialect || (item.request?.method === 'POSTGRESQL' ? 'postgres' : item.request?.method === 'MYSQL' ? 'mysql' : undefined);
  const methodLabel = isGrpc
    ? `GRPC:${String(item.request?.grpc?.method || 'call')}`
    : isMongo
    ? `MONGO:${String(mongoOperation || 'op').toUpperCase()}`
    : isSql
      ? `SQL:${String(sqlDialect || 'dialect').toUpperCase()}`
      : (item.request?.method || 'GET');
  return {
    iteration,
    // Stable identity of the request (names are not unique). Absent for items without an id,
    // and in runs recorded before this field existed.
    requestId: item.id || undefined,
    name: item.name,
    method: methodLabel,
    protocol: isGrpc ? 'grpc' : isMongo ? 'mongodb' : isSql ? 'sql' : 'http',
    mongoOperation,
    mongoStatus: result.mongoStatus,
    ...(isGrpc ? { grpcCode: result.grpcCode, grpcStatus: result.grpcStatus, grpcMessage: result.grpcMessage, grpcStream: result.grpcStream, grpcMessageCount: result.grpcMessageCount } : {}),
    sqlDialect,
    sqlConnectionId: result.sqlConnectionId || item.request?.sql?.connectionId,
    url: typeof item.request?.url === 'string'
      ? item.request.url
      : item.request?.url?.raw || '',
    resolvedUrl: result.resolvedUrl,
    // set only when redirected: the URL that was first sent (resolvedUrl is then the last hop)
    initialUrl: result.redirectChain?.[0]?.url,
    requestHeaders: result.requestHeaders,
    requestBody: result.requestBody,
    status: result.status,
    statusText: result.statusText,
    responseTime: result.responseTime,
    headers: result.headers,
    body: result.body,
    size: result.size,
    testResults: result.testResults,
    scriptLogs: result.scriptLogs,
    preChildRequests: result.preChildRequests || [],
    testChildRequests: result.testChildRequests || [],
    skipped: result.skipped || false,
    warnings: result.warnings || [],
    ...(result.blockedHosts ? { blockedHosts: result.blockedHosts } : {}),
    ...(result.untrustedHosts ? { untrustedHosts: result.untrustedHosts } : {}),
    ...(result.certificateRefused ? { certificateRefused: true } : {}),
    error: result.error,
    retryAttempts: result._retryAttempts || 0,
  };
}

async function executePreparedCollectionRun(prepared, options = {}) {
  const { payload, dataRows, requests, runId } = prepared;
  const runStart = Date.now();
  const {
    collection,
    environment,
    collectionVariables,
    globals,
    delay,
    cookies,
    executeChildRequests,
    conditionalExecution,
    bail,
    allCollectionItems,
    mockBase,
    mongoConnections,
    databases,
    dbQueryFn,
    dbMongoQueryFn,
    dbRedisCommandFn,
    dbDynamoOperationFn,
    secretKeys,
    allowedDomains,
  } = payload;
  const schemaMode = normalizeSchemaMode(payload.schemaMode);
  const budgets = normalizeBudgets(payload.budgets);
  const schemas = Array.isArray(payload.schemas)
    ? payload.schemas
    : (Array.isArray(collection?.apilix?.schemas) ? collection.apilix.schemas : []);
  const linksByRequestId = (payload.links && typeof payload.links === 'object' && !Array.isArray(payload.links)) ? payload.links : {};
  const schemaRegistry = schemas.filter(s => s && typeof s.name === 'string' && s.schema).map(s => ({ name: s.name, schema: s.schema }));
  const schemaCtx = { registry: schemaRegistry, timedOut: new Map() };
  // Same checks for the requests a script launches with apx.executeRequest().
  const schemaCheck = createSchemaChecker({ schemas, links: linksByRequestId, mode: schemaMode, ctx: schemaCtx });
  const maxRetries = Math.max(0, Math.min(10, parseInt(payload.maxRetries, 10) || 0));
  const _rawRetryDelay = parseInt(payload.retryDelay, 10);
  const retryDelay = Math.max(0, Math.min(30000, Number.isNaN(_rawRetryDelay) ? 1000 : _rawRetryDelay));
  const retryBackoff = payload.retryBackoff === 'exponential' ? 'exponential' : 'fixed';
  const retryOn = ['failures', 'errors', 'both'].includes(payload.retryOn) ? payload.retryOn : 'both';
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const runState = options.runState || { paused: false, stopped: false };
  const collectIterations = options.collectIterations !== false;
  const collectResults = options.collectResults !== false;
  const sendEvent = (event, data) => {
    if (onEvent) onEvent(event, data);
  };

  sendEvent('run-id', { runId });

  const iterations = [];
  const errors = [];
  const delayMs = Math.min(parseInt(delay, 10) || 0, 5000);
  // "Re-run" runs: only the listed (iteration, request) pairs are executed. The original
  // iteration numbers are kept so results can still be compared with the first run.
  const onlyByIteration = Array.isArray(payload.only)
    ? payload.only.reduce((map, entry) => {
        if (!map.has(entry.iteration)) map.set(entry.iteration, new Set());
        map.get(entry.iteration).add(entry.requestId);
        return map;
      }, new Map())
    : null;

  let stopped = false;
  outer: for (let i = 0; i < dataRows.length; i++) {
    if (Date.now() - runStart > MAX_RUN_RUNTIME_MS) {
      errors.push(`Run timed out after ${MAX_RUN_RUNTIME_MS}ms`);
      sendEvent('error', { error: `Run timed out after ${MAX_RUN_RUNTIME_MS}ms` });
      stopped = true;
      break;
    }
    const dataRow = dataRows[i];
    const iterNo = Array.isArray(payload.iterationNumbers) ? payload.iterationNumbers[i] : i + 1;
    // Requests of this iteration. Jumps (setNextRequest) stay inside this list: a target
    // that was filtered out behaves like a target that does not exist.
    const reqs = onlyByIteration
      ? requests.filter(request => request.id && onlyByIteration.get(iterNo)?.has(request.id))
      : requests;
    if (onlyByIteration && reqs.length === 0) continue;
    const requestIdToIndex = new Map(reqs.map((request, index) => [request.id, index]));
    let currentEnv = { ...(environment || {}) };
    let currentCollVars = { ...(collectionVariables || {}) };
    let currentGlobals = { ...(globals || {}) };
    let currentCookies = { ...(cookies || {}) };
    const iterationRecord = collectIterations
      ? { iteration: iterNo, dataRow, results: [] }
      : null;
    if (iterationRecord) iterations.push(iterationRecord);

    sendEvent('iteration-start', { iteration: iterNo, dataRow });

    let reqIdx = 0;
    const perRequestCount = new Array(reqs.length).fill(0);
    const maxPerRequest = reqs.length + 1;

    while (reqIdx < reqs.length) {
      if (Date.now() - runStart > MAX_RUN_RUNTIME_MS) {
        errors.push(`Run timed out after ${MAX_RUN_RUNTIME_MS}ms`);
        sendEvent('error', { error: `Run timed out after ${MAX_RUN_RUNTIME_MS}ms` });
        stopped = true;
        break outer;
      }
      perRequestCount[reqIdx]++;
      if (perRequestCount[reqIdx] > maxPerRequest) {
        const loopName = reqs[reqIdx].name;
        const error = `Iteration ${iterNo} aborted: "${loopName}" was reached ${perRequestCount[reqIdx]} times — circular conditional execution detected (setNextRequest() or setNextRequestById()).`;
        errors.push(error);
        sendEvent('error', { error });
        break;
      }

      const item = reqs[reqIdx];
      if ((await waitForResume(runState)) === 'stopped') {
        stopped = true;
        break outer;
      }

      let result = await executeRequest(item, {
        environment: currentEnv,
        collectionVariables: currentCollVars,
        globals: currentGlobals,
        dataRow,
        collVars: collection.variable || [],
        cookies: currentCookies,
        collectionItems: executeChildRequests ? (allCollectionItems || collection.item || []) : [],
        conditionalExecution: conditionalExecution !== false,
        mockBase: mockBase || null,
        iteration: iterNo,
        requestId: item.id || '',
        mongoConnections: mongoConnections || {},
        databases: databases || [],
        dbQueryFn: dbQueryFn || null,
        dbMongoQueryFn: dbMongoQueryFn || null,
        dbRedisCommandFn: dbRedisCommandFn || null,
        dbDynamoOperationFn: dbDynamoOperationFn || null,
        schemaRegistry,
        schemaCheck,
        secretKeys: secretKeys || [],
        allowedDomains: allowedDomains ?? null,
      });

      if (result.updatedEnvironment) currentEnv = result.updatedEnvironment;
      if (result.updatedCollectionVariables) currentCollVars = result.updatedCollectionVariables;
      if (result.updatedGlobals) currentGlobals = result.updatedGlobals;
      if (result.updatedCookies) currentCookies = result.updatedCookies;

      let retryAttempts = 0;
      if (maxRetries > 0 && result.protocol !== 'mongodb') {
        while (retryAttempts < maxRetries) {
          const hasError = !!result.error;
          const hasFailed = Array.isArray(result.testResults)
            && result.testResults.some(t => t && t.passed === false);
          const shouldRetry =
            retryOn === 'errors'   ? hasError :
            retryOn === 'failures' ? hasFailed :
            /* both */               (hasError || hasFailed);
          if (!shouldRetry || result.domainBlocked || result.certificateRefused) break; // what is allowed or trusted does not change during the run
          retryAttempts++;
          const backoffMs = retryBackoff === 'exponential'
            ? Math.min(30000, retryDelay * Math.pow(2, retryAttempts - 1))
            : retryDelay;
          if (backoffMs > 0 && (await awaitDelay(runState, backoffMs)) === 'stopped') {
            stopped = true;
            break outer;
          }
          result = await executeRequest(item, {
            environment: currentEnv,
            collectionVariables: currentCollVars,
            globals: currentGlobals,
            dataRow,
            collVars: collection.variable || [],
            cookies: currentCookies,
            collectionItems: executeChildRequests ? (allCollectionItems || collection.item || []) : [],
            conditionalExecution: conditionalExecution !== false,
            mockBase: mockBase || null,
            iteration: iterNo,
            requestId: item.id || '',
            mongoConnections: mongoConnections || {},
            databases: databases || [],
            dbQueryFn: dbQueryFn || null,
            dbMongoQueryFn: dbMongoQueryFn || null,
            dbRedisCommandFn: dbRedisCommandFn || null,
            dbDynamoOperationFn: dbDynamoOperationFn || null,
            schemaRegistry,
            schemaCheck,
            secretKeys: secretKeys || [],
            allowedDomains: allowedDomains ?? null,
          });
          if (result.updatedEnvironment) currentEnv = result.updatedEnvironment;
          if (result.updatedCollectionVariables) currentCollVars = result.updatedCollectionVariables;
          if (result.updatedGlobals) currentGlobals = result.updatedGlobals;
          if (result.updatedCookies) currentCookies = result.updatedCookies;
        }
      }
      result._retryAttempts = retryAttempts;

      if (schemaMode !== 'off') {
        const links = (item.id && Array.isArray(linksByRequestId[item.id]))
          ? linksByRequestId[item.id]
          : item.request?.apilix?.schemaLinks;
        const schemaTest = buildSchemaTest(result, links, schemas, schemaMode, schemaCtx);
        if (schemaTest) result.testResults = [...(result.testResults || []), schemaTest];
      }

      const budgetTest = buildBudgetTest(result, budgets && budgets.maxMs);
      if (budgetTest) result.testResults = [...(result.testResults || []), budgetTest];

      const resultData = toResultData(item, result, iterNo);
      if (collectResults && iterationRecord) iterationRecord.results.push(resultData);
      sendEvent('result', resultData);

      const hasFailedTests = Array.isArray(result.testResults)
        && result.testResults.some(test => test && test.passed === false);
      const shouldBail = bail === true && (result.error || hasFailedTests);
      if (shouldBail) {
        runState.stopped = true;
        stopped = true;
        break outer;
      }

      if (conditionalExecution !== false && result.nextRequestById !== undefined) {
        if (result.nextRequestById !== null) {
          const targetIdx = requestIdToIndex.has(result.nextRequestById) ? requestIdToIndex.get(result.nextRequestById) : -1;
          if (targetIdx >= 0) {
            const targetName = reqs[targetIdx].name;
            if (iterationRecord) {
              iterationRecord.jumps = [
                ...(iterationRecord.jumps || []),
                { afterName: item.name, to: targetName, via: 'id', targetId: result.nextRequestById },
              ];
            }
            sendEvent('next-request', { from: item.name, to: targetName, via: 'id', targetId: result.nextRequestById });
            if (delayMs > 0 && (await awaitDelay(runState, delayMs)) === 'stopped') {
              stopped = true;
              break outer;
            }
            reqIdx = targetIdx;
            continue;
          }

          const flowRecord = { from: item.name, via: 'id', reason: 'target-not-found', attemptedTarget: result.nextRequestById };
          if (iterationRecord) {
            iterationRecord.conditionalFlowRecords = [
              ...(iterationRecord.conditionalFlowRecords || []),
              { afterName: item.name, via: 'id', reason: 'target-not-found', attemptedTarget: result.nextRequestById },
            ];
          }
          sendEvent('conditional-flow', flowRecord);
          break;
        }

        if (iterationRecord) {
          iterationRecord.conditionalFlowRecords = [
            ...(iterationRecord.conditionalFlowRecords || []),
            { afterName: item.name, via: 'id', reason: 'stopped-by-script' },
          ];
        }
        sendEvent('conditional-flow', { from: item.name, via: 'id', reason: 'stopped-by-script' });
        break;
      }

      if (conditionalExecution !== false && result.nextRequest !== undefined) {
        if (result.nextRequest !== null) {
          const forwardIdx = reqs.findIndex((request, index) => index > reqIdx && request.name === result.nextRequest);
          const targetIdx = forwardIdx >= 0
            ? forwardIdx
            : reqs.findIndex(request => request.name === result.nextRequest);
          if (targetIdx >= 0) {
            if (iterationRecord) {
              iterationRecord.jumps = [
                ...(iterationRecord.jumps || []),
                { afterName: item.name, to: result.nextRequest, via: 'name' },
              ];
            }
            sendEvent('next-request', { from: item.name, to: result.nextRequest, via: 'name' });
            if (delayMs > 0 && (await awaitDelay(runState, delayMs)) === 'stopped') {
              stopped = true;
              break outer;
            }
            reqIdx = targetIdx;
            continue;
          }

          if (iterationRecord) {
            iterationRecord.conditionalFlowRecords = [
              ...(iterationRecord.conditionalFlowRecords || []),
              { afterName: item.name, via: 'name', reason: 'target-not-found', attemptedTarget: result.nextRequest },
            ];
          }
          sendEvent('conditional-flow', { from: item.name, via: 'name', reason: 'target-not-found', attemptedTarget: result.nextRequest });
          break;
        }

        if (iterationRecord) {
          iterationRecord.conditionalFlowRecords = [
            ...(iterationRecord.conditionalFlowRecords || []),
            { afterName: item.name, via: 'name', reason: 'stopped-by-script' },
          ];
        }
        sendEvent('conditional-flow', { from: item.name, via: 'name', reason: 'stopped-by-script' });
        break;
      }

      if (delayMs > 0 && (await awaitDelay(runState, delayMs)) === 'stopped') {
        stopped = true;
        break outer;
      }

      reqIdx++;
    }

    sendEvent('iteration-end', { iteration: iterNo });
  }

  if (stopped) sendEvent('stopped', {});
  else sendEvent('done', {});

  return { runId, iterations, errors, stopped };
}

module.exports = {
  InputError,
  // shared with the flow runner
  toResultData,
  generateRunId,
  waitForResume,
  awaitDelay,
  MAX_RUN_RUNTIME_MS,
  prepareCollectionRun,
  executePreparedCollectionRun,
  isResultFailed,
  collectFailedPairs,
  resolveSchemaLink,
  buildSchemaTest,
  effectiveSchemaMode,
  normalizeSchemaMode,
  SCHEMA_MODES,
};