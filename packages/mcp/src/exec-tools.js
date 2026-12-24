'use strict';

/**
 * Execution tools. These send real HTTP requests from this machine and run the collection's
 * pre-request / test scripts in the same sandbox as the Apilix app and CLI (unchanged).
 */

const core = require('@apilix/core');
const { findNode, buildRunTree, countRequests } = require('./model');
const { UNTRUSTED, REF, COLLECTION_ID, ENV_ID } = require('./tools');
const { WorkspaceError } = require('./workspace');
const exec = require('./exec');
const { runEnabled } = require('./args');

const RUN_WARNING = ' This tool SENDS REAL HTTP REQUESTS from the machine running the server (only to the hosts the operator allowed with --allow-host, or to ANY host when started with --allow-any-host) and EXECUTES the collection\'s pre-request/test scripts; requests can have side effects. A best-effort check refuses variables/data that would change the host of a request or of an auth URL (OAuth token URL), but it does not cover scripts. Scripts are NOT sandboxed against the host: any collection present in the workspace (even one the operator never reviewed, e.g. from a git clone) executes its scripts with the operator\'s rights as soon as it is run, and a collection written with import_collection is just as trusted.';
const RUN_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
/** Run tools are the only ones that may see the real secret values of --app (see app-mirror.js). */
const RUN_LOAD = { withSecrets: true };
/** Why the run tools are unavailable, and how the operator can enable them. */
const disabledMessage = (o) => (o.noRun
  ? 'Running requests is disabled on this server (started with --no-run).'
  : 'Running requests is not enabled on this server. The operator must restart it with --allow-host <pattern> (recommended: only those hosts are reachable) or --allow-any-host (no host restriction).');

const WARNINGS_NOTE = ' "unresolvedVariables" names the {{placeholders}} sent as is because nothing defined them; "ignoredVariables" names the variables you supplied that the environment or the data rows override; "undecryptableSecrets" names secret variables this server cannot decrypt (they are left undefined).';
const VARIABLES = {
  type: 'object',
  maxProperties: 100,
  propertyNames: { maxLength: 200 },
  additionalProperties: { type: ['string', 'number', 'boolean'], maxLength: 10000 },
  description: 'Optional variable overrides ({{name}} values). Precedence: data > environment > variables > collection variables.',
};
const TIMEOUT = { type: 'integer', minimum: 1000, maximum: 900000, description: 'Wall-clock limit for this call in ms (default: the server --run-timeout).' };

/** Variables of a run besides the agent's: the chosen environment and, with --app-data, what the app stores. */
const SCHEMA_MODE = {
  type: 'string', enum: ['off', 'warn', 'strict'],
  description: 'Response schema checks. "warn" (default): a mismatch is reported in the test\'s `error` but the test still counts as passed. "strict": it fails (a link set to "warn" or "off" keeps its own mode). "off": no check.',
};

/** The response schemas a run checks against: the library of the workspace, else those the collection carries. */
async function librarySchemas(ctx, collectionEntry) {
  if (typeof ctx.workspaces.readWorkspaceFile !== 'function') return undefined; // --app-data: as before
  const f = await ctx.workspaces.readWorkspaceFile(String(collectionEntry.id).split('#')[0]).catch(() => null);
  const library = f && Array.isArray(f.doc.responseSchemas) ? f.doc.responseSchemas : [];
  if (!library.length) return undefined;
  const own = (collectionEntry.value.apilix && collectionEntry.value.apilix.schemas) || [];
  return [...library, ...own.filter((s) => s && !library.some((l) => l.id === s.id))];
}

async function loadVariables(ctx, id, collectionEntry) {
  const rows = id ? (await ctx.loadEnvironment(id, RUN_LOAD)).value.values : [];
  const scope = collectionEntry.scope || { collectionVariables: {}, globalRows: [] };
  const undecryptable = [...rows, ...scope.globalRows].filter((r) => r && r.undecryptable).map((r) => ctx.redactor.text(String(r.key), 200));
  const secretKeys = ctx.opts.allowScriptSecrets ? [] : [...rows, ...scope.globalRows, ...(scope.collectionVariableRows || []), ...((collectionEntry.value && collectionEntry.value.variable) || [])]
    .filter((r) => r && typeof r.key === 'string' && r.enabled !== false && (r.secret === true || (r.type === 'secret' && r.secret !== false)))
    .map((r) => r.key.trim());
  return {
    secretKeys,
    environment: exec.valuesToMap(rows),
    globals: exec.valuesToMap(scope.globalRows),
    scopeVariables: scope.collectionVariables,
    undecryptableSecrets: undecryptable.length ? [...new Set(undecryptable)].slice(0, 50) : undefined,
  };
}

/** What a collection's own request settings may never exceed (see buildRunTree). */
const runLimits = (ctx) => ({ maxRequestTimeoutMs: ctx.opts.requestTimeoutMs, sslVerification: ctx.opts.sslVerification === true });

function commonJob(ctx, args, extra) {
  return {
    timeoutMs: args.timeoutMs || ctx.opts.runTimeoutSec * 1000,
    delayMs: args.delayMs || 0,
    bail: args.bail === true,
    schemaMode: args.schemaMode,
    signal: extra && extra.signal,
    ...extra,
  };
}

function summarize(results) {
  const iterations = exec.toIterations(results);
  const s = core.summarizeRun(iterations);
  return { iterations, summary: { requests: s.requests, testsPassed: s.passed, testsFailed: s.failed, requestErrors: s.errors, testsSkipped: s.skipped } };
}

function budget(ctx) {
  return {
    requestsUsed: ctx.session.requestsUsed,
    requestsRemaining: Math.max(0, ctx.opts.maxRequests - ctx.session.requestsUsed),
    runSecondsRemaining: Math.max(0, Math.round(ctx.opts.maxRunSeconds - ctx.session.msUsed / 1000)),
  };
}

const tools = [
  {
    name: 'run_request',
    title: 'Run one request',
    description: 'Run a single request of a collection (with its collection/folder scripts) and return the redacted response: status, timing, headers, body (truncated), test results and errors.' + WARNINGS_NOTE + RUN_WARNING + UNTRUSTED,
    enabled: runEnabled,
    disabledMessage,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['collection', 'request'],
      properties: {
        collection: COLLECTION_ID,
        request: { ...REF, description: 'Request ref (from list_requests), item id, or "Folder/Name" path.' },
        environment: ENV_ID,
        variables: VARIABLES,
        data: { ...VARIABLES, description: 'Optional data row ({{name}} values with the highest precedence).' },
        includeResponseBody: { type: 'boolean', description: 'Return headers and body (default true).' },
        schemaMode: SCHEMA_MODE,
        maxBodyBytes: { type: 'integer', minimum: 0, maximum: 65536, description: 'Maximum characters of response body returned (default 4096).' },
        timeoutMs: TIMEOUT,
      },
    },
    annotations: RUN_ANNOTATIONS,
    async handler(args, ctx, extra) {
      const c = await ctx.loadCollection(args.collection, RUN_LOAD);
      const entry = findNode(c.value, args.request, { type: 'request' });
      const { collection, skippedNonHttp } = buildRunTree(c.value, entry.pos, runLimits(ctx));
      if (skippedNonHttp.length) throw new exec.ExpectedError('Only HTTP requests can be run through MCP (database/MongoDB requests are not supported).');
      const { environment, globals, scopeVariables, secretKeys, undecryptableSecrets } = await loadVariables(ctx, args.environment, c);
      const variables = exec.stringMap(args.variables);
      const dataRows = args.data ? [exec.stringMap(args.data)] : null;
      const started = new Date().toISOString();
      const run = await exec.runTree(ctx, {
        ...commonJob(ctx, args, extra),
        collection,
        requestCount: countRequests(collection.item),
        iterations: 1,
        environment,
        globals,
        scopeVariables,
        secretKeys,
        schemas: await librarySchemas(ctx, c),
        variables,
        dataRows,
      });
      const warnings = {
        unresolvedVariables: exec.allUnresolvedNames(run.results, ctx.redactor),
        ignoredVariables: exec.ignoredVariables({ variables, environment, dataRows }, ctx.redactor),
        undecryptableSecrets,
      };
      const opts = { includeBody: args.includeResponseBody !== false, maxBodyBytes: args.maxBodyBytes === undefined ? 4096 : args.maxBodyBytes };
      if (ctx.call) { ctx.call.runs = exec.runLog(run.results, ctx.redactor, { collectionId: c.value._id, itemId: entry.node.id }); ctx.call.console = exec.consoleLines(run.results, ctx.redactor); }
      const shaped = run.results.map((r) => exec.shapeResult(r, ctx.redactor, opts));
      const { summary } = summarize(run.results);
      const out = {
        untrustedContent: true,
        runId: run.runId,
        collection: c.id,
        request: ctx.redactor.text(entry.path, 600),
        result: shaped[0] || null,
        summary,
        ...warnings,
        timedOut: run.timedOut || undefined,
        cancelled: run.cancelled || undefined,
        budgetExceeded: run.budgetExceeded || undefined,
        degraded: ctx.session.degraded ? 'A previous run could not be stopped and may still be finishing in the background; results of this session may be incomplete or delayed.' : undefined,
        errors: run.errors.map((e) => ctx.redactor.text(e, 300)),
        budget: budget(ctx),
      };
      exec.recordHistory(ctx.session, {
        runId: run.runId, tool: 'run_request', collection: c.id, startedAt: started, durationMs: run.durationMs, summary, ...warnings,
        failures: shaped.filter((_, i) => exec.isFailure(run.results[i])).slice(0, 5).map((s) => ({ name: s.name, status: s.status, error: s.error, failedTests: s.tests.filter((t) => t.passed === false) })),
      });
      return JSON.parse(JSON.stringify(out));
    },
  },
  {
    name: 'run_collection',
    title: 'Run a collection or folder',
    description: 'Run a whole collection (or one folder) like `apilix run`: returns a summary, the failing requests/tests, and per-request results (bounded). Optional environment, variable overrides, iterations or data rows, delay between requests, and bail-on-first-failure. Response bodies are omitted unless requested.' + WARNINGS_NOTE + RUN_WARNING + UNTRUSTED,
    enabled: runEnabled,
    disabledMessage,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['collection'],
      properties: {
        collection: COLLECTION_ID,
        folder: { ...REF, description: 'Optional folder ref/path: run only this folder.' },
        environment: ENV_ID,
        variables: VARIABLES,
        iterations: { type: 'integer', minimum: 1, maximum: 20, description: 'Iteration count (default 1). Not combinable with data.' },
        data: { type: 'array', maxItems: 50, items: { ...VARIABLES, description: 'One data row.' }, description: 'Optional data rows; one iteration per row.' },
        delayMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'Delay between requests.' },
        bail: { type: 'boolean', description: 'Stop at the first failed test or request error.' },
        reporter: { type: 'string', enum: ['json', 'junit'], description: 'json (default): structured results. junit: JUnit XML in "report" (bounded).' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum per-request results listed (default 50). Failures are always listed separately.' },
        includeResponseBody: { type: 'boolean', description: 'Include headers/body in per-request results (default false).' },
        schemaMode: SCHEMA_MODE,
        maxBodyBytes: { type: 'integer', minimum: 0, maximum: 16384, description: 'Maximum characters of body per result when included (default 1024).' },
        timeoutMs: TIMEOUT,
      },
    },
    annotations: RUN_ANNOTATIONS,
    async handler(args, ctx, extra) {
      if (args.data && args.iterations) throw new exec.ExpectedError('Use either data or iterations, not both');
      const c = await ctx.loadCollection(args.collection, RUN_LOAD);
      let pos = null;
      if (args.folder) pos = findNode(c.value, args.folder, { type: 'folder' }).pos;
      const { collection, skippedNonHttp } = buildRunTree(c.value, pos, runLimits(ctx));
      const { environment, globals, scopeVariables, secretKeys, undecryptableSecrets } = await loadVariables(ctx, args.environment, c);
      const dataRows = args.data ? args.data.map((r) => exec.stringMap(r)) : null;
      const iterations = dataRows ? dataRows.length : (args.iterations || 1);
      if (dataRows && dataRows.length === 0) throw new exec.ExpectedError('data must contain at least one row');
      const variables = exec.stringMap(args.variables);
      const started = new Date().toISOString();
      const run = await exec.runTree(ctx, {
        ...commonJob(ctx, args, extra),
        collection,
        requestCount: countRequests(collection.item),
        iterations,
        environment,
        globals,
        scopeVariables,
        secretKeys,
        schemas: await librarySchemas(ctx, c),
        variables,
        dataRows,
      });
      const warnings = {
        unresolvedVariables: exec.allUnresolvedNames(run.results, ctx.redactor),
        ignoredVariables: exec.ignoredVariables({ variables, environment, dataRows }, ctx.redactor),
        undecryptableSecrets,
      };
      const opts = { includeBody: args.includeResponseBody === true, maxBodyBytes: args.maxBodyBytes === undefined ? 1024 : args.maxBodyBytes };
      if (ctx.call) { ctx.call.runs = exec.runLog(run.results, ctx.redactor); ctx.call.console = exec.consoleLines(run.results, ctx.redactor); }
      const shaped = run.results.map((r) => exec.shapeResult(r, ctx.redactor, opts));
      const { iterations: iters, summary } = summarize(run.results);
      const failures = shaped.filter((_, i) => exec.isFailure(run.results[i])).slice(0, 50).map((s) => ({
        iteration: s.iteration, name: s.name, method: s.method, status: s.status, error: s.error, failedTests: s.tests.filter((t) => t.passed === false), unresolvedVariables: s.unresolvedVariables,
      }));
      const maxResults = args.maxResults || 50;
      const out = {
        untrustedContent: true,
        runId: run.runId,
        collection: c.id,
        folder: args.folder ? ctx.redactor.text(args.folder, 300) : undefined,
        summary,
        ...warnings,
        ok: summary.testsFailed === 0 && summary.requestErrors === 0 && run.errors.length === 0 && !run.timedOut,
        durationMs: run.durationMs,
        stopped: run.stopped || undefined,
        timedOut: run.timedOut || undefined,
        cancelled: run.cancelled || undefined,
        budgetExceeded: run.budgetExceeded || undefined,
        degraded: ctx.session.degraded ? 'A previous run could not be stopped and may still be finishing in the background; results of this session may be incomplete or delayed.' : undefined,
        skippedNonHttpRequests: skippedNonHttp.length ? skippedNonHttp.slice(0, 20).map((n) => ctx.redactor.text(n, 200)) : undefined,
        errors: run.errors.slice(0, 20).map((e) => ctx.redactor.text(e, 300)),
        failures,
        budget: budget(ctx),
      };
      if (args.reporter === 'junit') {
        const xml = core.buildJUnitReport({
          collectionName: ctx.redactor.text(String(c.value.info.name || ''), 200),
          iterations: toRedactedIterations(iters, ctx.redactor),
          errors: out.errors,
        });
        const limit = Math.max(2000, ctx.limits.maxOutputChars - 8000);
        const scrubbed = ctx.redactor.scrub(xml);
        out.report = scrubbed.length > limit ? scrubbed.slice(0, limit) : scrubbed;
        out.reportTruncated = scrubbed.length > limit;
      } else {
        out.results = shaped.slice(0, maxResults);
        out.omittedResults = Math.max(0, shaped.length - maxResults);
      }
      exec.recordHistory(ctx.session, { runId: run.runId, tool: 'run_collection', collection: c.id, startedAt: started, durationMs: run.durationMs, summary, ...warnings, failures: failures.slice(0, 20) });
      return shrinkToFit(JSON.parse(JSON.stringify(out)), ctx.limits.maxOutputChars);
    },
  },
  {
    name: 'get_last_results',
    title: 'Results of the latest runs in this session',
    description: 'Return the summaries and failures of the most recent run_request/run_collection calls made in this server session (newest first, at most 10 kept in memory). Does not execute anything.' + UNTRUSTED,
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Number of runs to return (default 3).' },
        runId: { type: 'string', minLength: 1, maxLength: 100, description: 'Return only this run.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async handler(args, ctx) {
      let runs = ctx.session.history;
      if (args.runId) runs = runs.filter((r) => r.runId === args.runId);
      return { untrustedContent: true, runs: runs.slice(0, args.limit || 3), kept: ctx.session.history.length, budget: budget(ctx) };
    },
  },
];

/** JUnit builds on result objects; give it already-redacted fields. */
function toRedactedIterations(iterations, redactor) {
  return iterations.map((it) => ({
    iteration: it.iteration,
    results: it.results.map((r) => ({
      ...r,
      name: redactor.text(String(r.name || ''), 200),
      error: r.error ? redactor.text(String(r.error), 500) : r.error,
      body: '',
      testResults: (r.testResults || []).map((t) => ({ ...t, name: redactor.text(String(t.name), 300), error: t.error ? redactor.text(String(t.error), 500) : t.error })),
      preChildRequests: [],
      testChildRequests: [],
    })),
  }));
}

/** Drop trailing per-request results until the JSON fits, flagging the omission. */
function shrinkToFit(out, maxChars) {
  if (!out.results) return out;
  while (JSON.stringify(out).length > maxChars && out.results.length > 1) {
    const keep = Math.max(1, Math.floor(out.results.length / 2));
    out.omittedResults = (out.omittedResults || 0) + (out.results.length - keep);
    out.results = out.results.slice(0, keep);
    out.resultsTruncated = true;
  }
  return out;
}

module.exports = { tools, shrinkToFit, WorkspaceError };
