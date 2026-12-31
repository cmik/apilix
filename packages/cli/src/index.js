'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { normalizePattern } = require('@apilix/core/domain-allowlist');
const Chalk = require('chalk');
const { Command, Option } = require('commander');

const pkg = require('../package.json');
const {
  setExecutorConfig,
  prepareCollectionRun,
  executePreparedCollectionRun,
  summarizeRun,
  buildJsonReport,
  buildJUnitReport,
  buildHtmlReport,
  resolveVariables,
  prepareFlowRun,
  executePreparedFlowRun,
  executeFlowDataRun,
  readFlowData,
  buildFlowJUnitReport,
  findFlow,
  checkFlow,
  readFlows,
  generateDocs,
  generateFlowDocs,
  buildDocModel,
  setSchemaValidationTimeoutMs,
  getSchemaTimeoutWarning,
} = require('@apilix/core');
const { CLI_SNIPPET_LANGUAGES } = require('./docs-curl');
const { planRerun } = require('./rerun');
const { readDataSource } = require('./dataset');
const { compareReports, parseReport } = require('./compare');
const { analyzeReports } = require('./flaky');
const { loadMonitorConfig, runMonitor } = require('./monitor');
const { runCoverageAnalysis } = require('./coverage');
const { runSpecDiff } = require('./spec-diff');
const { runConformance } = require('./conformance');
const { planPreset } = require('./preset');
const { planTags } = require('./tags');
const { parseSteps, formatLoadSummary, formatProgress } = require('./load');
const { createPoolLeases } = require('@apilix/core/pool-leases');
const { flowDomains, readWorkspace, parseInputs, chooseEnvironment, withoutEncrypted, formatStep, formatOutcome } = require('./flow');

const { hasLooseScript, liveAiBlock, stopFlow, subFlows, workspaceSecrets } = require('@apilix/core/flow-model');
const { looksEncrypted, unreadableDatabase } = require('@apilix/core/stored-secrets');
const { dbTlsOptions, mysqlKeyOptions, normalizeBudgets, evaluateBudgets, runLoad, selectLoadItems, buildLoadReportHtml, LoadGuardError, LoadInputError } = require('@apilix/core');

/** commander parser for a repeatable option: collect every value. */
function collectOption(value, previous) {
  return [...(previous || []), value];
}

let schemaTimeoutWarningShown = false;
const DEFAULT_REQUEST_TIMEOUT = 30000;
const MAX_REQUEST_NAME_WIDTH = 72;
const SUPPORTED_DATABASE_TYPES = new Set([
  'mysql',
  'postgres',
  'mongodb',
  'sqlite',
  'cassandra',
  'oracle',
  'mssql',
  'redis',
  'dynamodb',
]);

function usage() {
  return [
    'Usage:',
    '  apilix run <collection-file> [options]',
    '  apilix run --collection <collection-file> [options]',
    '  apilix docs <collection-file> [docs options]',
    '  apilix docs <workspace-file> --flow <name> [--format html|md] [--theme <theme>] [--no-images] [--out <file>]',
    '  apilix load <collection> [--users <n>] [--duration <time>] [--ramp <time>] [--steps <u:d,...>] [--budget-p95-ms <ms>] [--reporter table|json|html|all]   Load test with virtual users (50 users / 60 s by default; see: apilix load --help)',
    '  apilix flow run <workspace-file> --flow <name|id> [--var <name=value>] [--env <name>] [--reporter table|json|junit] [--out <file>]   Run a flow of a workspace (exit 1 when it fails; see: apilix flow run --help)',
    '  apilix flow list <workspace-file>   The flows of a workspace',
    '  apilix report <report.json> [--out <file>] [--theme dark|light|auto] [--include-credentials]   Build the HTML report from a JSON report',
    '  apilix conformance <run.json> --spec <openapi.json|yaml> [--fail-on-violation] [--format text|json] [--out <file>]   Do the responses of a run match the schemas of an OpenAPI spec',
    '  apilix spec-diff <old-spec> <new-spec> [--fail-on breaking|warning] [--format text|json] [--out <file>]   What changed between two versions of an OpenAPI spec and what would break a client',
    '  apilix coverage <collection> --spec <openapi.json|yaml> [--report <run.json>] [--min-coverage <pct>] [--format text|json|html] [--out <file>] [--ignore-deprecated]   Which operations of an OpenAPI spec the collection covers',
    '  apilix monitor <config.json|yaml> [--once] [--out-dir <dir>]   Run collections on a schedule, keep their reports and alert (webhook) when one fails or recovers',
    '  apilix flaky <report.json|dir>... [--min-runs <n>] [--format text|json] [--out <file>] [--fail-on-flaky]   Find the unstable requests across several JSON reports',
    '  apilix compare <base-report.json> <head-report.json> [--format text|json] [--out <file>]   Compare two JSON reports (exit 1 on a new failure)',
    '  apilix mcp [--workspace <dir>] [mcp options]   Start the MCP server on stdio (see: apilix mcp --help)',
    '',
    'Options:',
    '  -e, --environment <file>     Environment JSON file with values[]',
    '  --globals <file>             Globals JSON file or key/value map',
    '  --collection-vars <file>     Collection variables JSON file or key/value map',
    '  --databases <file>           Database connections JSON file (array or { databases: [] })',
    '  --csv <file>                 CSV data file for per-row iterations',
    '  --preset <name|id>           Run a preset stored in the collection (requests and options); options typed here win',
    '  --tag <tags>                 Run only the requests with one of these tags (comma-separated, repeatable)',
    '  --exclude-tag <tags>         Skip the requests with any of these tags (comma-separated, repeatable)',
    '  --rerun-failed <report.json> Re-run only the requests that failed in a previous JSON report',
    '  --data <file>                JSON data file (array of objects) for per-row iterations',
    '  --data-source <file>         Read the data rows from a database connection of --databases (JSON file: connectionId, mode table|collection|query, ...), read-only',
    '  --iterations <n>             Iteration count when no data file is provided (max 100)',
    '  --budget-max-ms <ms>         Fail any request slower than this (exit code 3 when it is the only kind of failure)',
    '  --budget-p95-ms <ms>         Fail the run when the 95th percentile of the response times is above this (exit code 3)',
    '  --delay <ms>                 Delay between requests (max 5000)',
    '  --execute-child-requests     Allow apx.sendRequest()/pm.sendRequest() child calls',
    '  --no-conditional-execution   Disable setNextRequest() flow overrides',
    '  --reporter <table|json|junit|html|all>  Output format (default: table; all = json + junit + html, needs --out-dir)',
    '  --out <file>                 Output file for a single json/junit/html reporter',
    '  --out-dir <dir>              Output directory for json/junit/html artifacts',
    '  --report-theme <dark|light|auto>  Theme of the html report (default: dark)',
    '  --include-credentials        html report: keep literal credentials (default: masked)',
    '  --timeout <ms>               Request timeout in milliseconds (default: 30000)',
    '  --http-proxy <url>           HTTP proxy URL (e.g., http://proxy.example.com:8080)',
    '  --https-proxy <url>          HTTPS proxy URL (e.g., http://proxy.example.com:8080)',
    '  --proxy-bypass <hosts>       Comma-separated hosts to bypass proxy (e.g., localhost,127.0.0.1)',
    '  --bail                       Stop execution on first test failure or request error',
    '  --schema-mode <off|warn|strict>  Run-level ceiling for response-schema checks (default: warn). off disables all; warn downgrades strict links to warn; strict lets each link\'s own mode apply (a link set to off stays off)',
    '  --schema-timeout <ms>        Time limit for one schema validation, 100-10000 (default: 2000; env APILIX_SCHEMA_TIMEOUT_MS)',
    '  --max-child-depth <n>        Levels deep apx.executeRequest() may go: a request that calls itself stops there (0 = no limit, default 10)',
    '  --allow-domain <pattern>     Only call these domains (repeatable; run, load, monitor). Default: any domain',
    '  --allow-script-secrets       Let scripts read the variables flagged secret (run, load, monitor; by default they cannot)',
    '  --retry <n>                  Max retries per request on failure (0–10, default 0)',
    '  --retry-delay <ms>           Base delay between retries in ms (default 1000)',
    '  --retry-backoff <fixed|exponential>  Backoff strategy (default: fixed)',
    '  --retry-on <failures|errors|both>    What triggers a retry (default: both)',
    '  --mongo-uri <uri>            Override MongoDB URI for mongodb requests',
    '  --mongo-db <db>              Override MongoDB database for mongodb requests',
    '  --no-ssl-verification        Do not check TLS certificates (checked by default; run, load)',
    '  --insecure-host <host>       Accept the certificate of this server as it is (repeatable: host:port, host or *.domain; run, load)',
    '  --ca-cert <file>             PEM CA certificate(s) to add to the trust store',
    '  --client-cert <file>         PEM client certificate for mTLS',
    '  --client-key <file>          PEM private key for --client-cert',
    '  --client-key-passphrase <pass>  Passphrase for an encrypted --client-key',
    '  --client-cert-host <pattern> Hostname / *.wildcard scope for the client cert (default: * = all hosts)',
    '  --no-follow-redirects        Disable automatic redirect following',
    '  --no-color                   Disable ANSI colors in terminal output',
    '  -h, --help                   Show this help',
    '',
    'Docs options (apilix docs):',
    '  --format <html|md|openapi>   Output format (default: html)',
    '  --openapi-format <json|yaml> Serialization for --format openapi (default: json)',
    '  --openapi-version <3.0.3|3.1.0>  OpenAPI version (default: 3.0.3)',
    '  --folder <id|name|A/B>       Document only this folder',
    '  -e, --environment <file>     Environment JSON file (used with --resolve-variables)',
    '  --resolve-variables          Substitute non-secret environment values instead of keeping {{var}}',
    '  --include-credentials        Keep literal credentials in the output (default: redacted)',
    '  --snippets <list>            Comma-separated snippet languages (CLI supports: curl)',
    '  --theme <dark|light|auto>    HTML theme (default: dark)',
    '  --no-examples                Omit saved examples',
    '  --no-images                  HTML: do not render images; show them as text links and block image loading (default: render)',
    '  --ai-describe                Fill missing descriptions with an LLM (marked as AI-generated; data is redacted first).',
    '                               Configure with APILIX_AI_MODEL, APILIX_AI_API_KEY, APILIX_AI_PROVIDER (anthropic|openai-compat),',
    '                               APILIX_AI_BASE_URL. If the AI call fails, the docs are still generated.',
    '  --ai-language <lang>         Language of AI-written descriptions (e.g. French)',
    '  --ai-shape-only              Send only the structure: URLs without query values, bodies and saved responses as types, no example values',
    '  --no-ai-mark                 Do not mark AI-written descriptions in the output',
    '  --ai-strict                  Exit with code 1 when the AI step fails or is incomplete (docs are still written)',
    '  --flow <name|id>             Document a flow of a workspace file (html or md) instead of a collection',
    '  --out <file>                 Write to a file instead of stdout',
  ].join('\n');
}

function createIo(overrides = {}) {
  return {
    cwd: overrides.cwd || process.cwd(),
    stdout: overrides.stdout || process.stdout,
    stderr: overrides.stderr || process.stderr,
    stdin: overrides.stdin || process.stdin,
    env: overrides.env || process.env,
    loadMcp: overrides.loadMcp,
    fetch: overrides.fetch,
    monitor: overrides.monitor,
  };
}

function resolvePath(io, filePath) {
  return path.resolve(io.cwd, filePath);
}

async function readJsonFile(io, filePath, label) {
  const absolutePath = resolvePath(io, filePath);
  let text;
  try {
    text = await fs.readFile(absolutePath, 'utf8');
  } catch {
    throw new Error(`Unable to read ${label} file: ${absolutePath}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${label} file: ${absolutePath}`);
  }
}

async function readTextFile(io, filePath, label) {
  const absolutePath = resolvePath(io, filePath);
  try {
    return await fs.readFile(absolutePath, 'utf8');
  } catch {
    throw new Error(`Unable to read ${label} file: ${absolutePath}`);
  }
}

function valuesArrayToMap(values) {
  return values.reduce((acc, entry) => {
    if (!entry || typeof entry.key !== 'string' || entry.key.length === 0) return acc;
    if (entry.enabled === false || entry.disabled === true) return acc;
    acc[entry.key] = entry.value == null ? '' : String(entry.value);
    return acc;
  }, {});
}

function normalizeCollection(input) {
  const collection = input && input.collection && input.collection.item ? input.collection : input;
  if (!collection || !collection.info || !Array.isArray(collection.item)) {
    throw new Error('Collection file must contain a Postman/Apilix collection with info and item[]');
  }
  return collection;
}

function normalizeVariableMap(input, label) {
  if (input == null) return {};

  if (Array.isArray(input.values)) return valuesArrayToMap(input.values);
  if (Array.isArray(input.variable)) return valuesArrayToMap(input.variable);

  if (typeof input === 'object' && !Array.isArray(input)) {
    return Object.entries(input).reduce((acc, entry) => {
      const key = entry[0];
      const value = entry[1];
      if (value === undefined) return acc;
      acc[key] = value == null ? '' : String(value);
      return acc;
    }, {});
  }

  throw new Error(`${label} file must be an object map or contain values[]/variable[]`);
}

function normalizeEnvironment(input) {
  if (input == null) return { name: null, vars: {} };
  const environment = input && input.environment && input.environment.values ? input.environment : input;
  if (environment && Array.isArray(environment.values)) {
    return { name: environment.name || null, vars: valuesArrayToMap(environment.values) };
  }
  return { name: null, vars: normalizeVariableMap(environment, 'environment') };
}

/** Names of the rows flagged secret in environment / globals files: what scripts must not read. */
function secretVariableNames(...files) {
  const names = new Set();
  for (const file of files) {
    const doc = file && file.environment && file.environment.values ? file.environment : file;
    const rows = doc && (Array.isArray(doc.values) ? doc.values : doc.variable);
    for (const row of (Array.isArray(rows) ? rows : [])) {
      if (row && typeof row.key === 'string' && row.enabled !== false && (row.secret === true || (row.type === 'secret' && row.secret !== false))) names.add(row.key.trim());
    }
  }
  return [...names];
}

/** The servers ([host:port, reason] pairs) whose certificate was refused, and what to do about it. */
function certificateHint(pairs) {
  const untrusted = [...pairs];
  const lines = untrusted.slice(0, 20).map(([host, reason]) => `  ! ${host}: ${reason}\n`);
  return `\nCertificates not trusted (${untrusted.length}):\n${lines.join('')}Add the authority with --ca-cert or NODE_EXTRA_CA_CERTS, or accept a server as it is with --insecure-host <host:port>.\n\n`;
}

/** Values of --allow-domain or --insecure-host, checked: undefined when none was given. */
function parseHostPatterns(values, option) {
  if (!values || values.length === 0) return undefined;
  return values.map((value) => {
    const pattern = normalizePattern(value);
    if (!pattern) throw new Error(`${option}: "${value}" is not a domain (host, host:port or *.domain)`);
    return pattern;
  });
}

function ensureReporter(value) {
  if (value === 'both') {
    throw new Error("The 'both' reporter was removed. Use 'all' (json, junit and html) with --out-dir, or pick one of: table, json, junit, html");
  }
  if (!['table', 'json', 'junit', 'html', 'all'].includes(value)) {
    throw new Error('Reporter must be one of: table, json, junit, html, all');
  }
  return value;
}

function parseChildDepth(value) {
  const text = String(value).trim();
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n > 1000) throw new Error('--max-child-depth must be an integer from 0 (no limit) to 1000');
  return n;
}

function normalizeDatabases(input) {
  if (input == null) return [];
  const databases = Array.isArray(input)
    ? input
    : (input && Array.isArray(input.databases) ? input.databases : null);

  if (!databases) {
    throw new Error('databases file must be an array or an object with databases[]');
  }

  return databases.map((db, index) => {
    if (!db || typeof db !== 'object') {
      throw new Error(`databases[${index}] must be an object`);
    }
    const id = typeof db._id === 'string' ? db._id.trim() : '';
    const type = typeof db.type === 'string' ? db.type.trim().toLowerCase() : '';
    if (!id) throw new Error(`databases[${index}] is missing _id`);
    if (!SUPPORTED_DATABASE_TYPES.has(type)) {
      throw new Error(`databases[${index}] has unsupported type "${type}"`);
    }

    if ((type === 'mysql' || type === 'postgres')) {
      if (!db.host || !db.username || !db.database) {
        throw new Error(`databases[${index}] (${type}) must include host, username, and database`);
      }
      const port = Number(db.port ?? (type === 'postgres' ? 5432 : 3306));
      if (!Number.isFinite(port) || port <= 0 || port > 65535) {
        throw new Error(`databases[${index}] (${type}) has invalid port`);
      }
    }

    if (db.connectionTimeout !== undefined) {
      const timeout = Number(db.connectionTimeout);
      if (!Number.isInteger(timeout) || timeout < 100 || timeout > 120000) {
        throw new Error(`databases[${index}] connectionTimeout must be an integer between 100 and 120000`);
      }
    }

    if (db.queryTimeout !== undefined) {
      const timeout = Number(db.queryTimeout);
      if (!Number.isInteger(timeout) || timeout < 100 || timeout > 600000) {
        throw new Error(`databases[${index}] queryTimeout must be an integer between 100 and 600000`);
      }
    }

    if (db.maxConnections !== undefined) {
      const maxConnections = Number(db.maxConnections);
      if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 50) {
        throw new Error(`databases[${index}] maxConnections must be an integer between 1 and 50`);
      }
    }

    if (type === 'mongodb' && (!db.connectionUri || typeof db.connectionUri !== 'string')) {
      throw new Error(`databases[${index}] (mongodb) must include connectionUri`);
    }

    return { ...db, type };
  });
}

function buildRuntimeVars(scriptContext, defaultRuntimeVars = {}) {
  const ctx = scriptContext && typeof scriptContext === 'object' ? scriptContext : {};
  return {
    ...defaultRuntimeVars,
    ...(ctx.environment || {}),
    ...(ctx.collectionVariables || {}),
    ...(ctx.globals || {}),
    ...(ctx.dataRow || {}),
  };
}

function resolveDatabaseConfigTemplates(config, runtimeVars) {
  // e.g. a workspace file of the desktop app given to --databases
  const unreadable = unreadableDatabase(config);
  if (unreadable) throw new Error(unreadable);
  const vars = runtimeVars || {};
  const resolved = { ...config };
  const fields = [
    'host', 'username', 'password', 'database', 'sslCert',
    'connectionUri', 'sslCertPath', 'sslKeyPath', 'sslCAPath',
  ];

  fields.forEach((field) => {
    if (typeof resolved[field] === 'string') {
      resolved[field] = resolveVariables(resolved[field], vars);
    }
  });

  return resolved;
}

function poolKeyFor(connectionId, resolvedConfig) {
  const hash = crypto
    .createHash('sha1')
    .update(JSON.stringify(resolvedConfig || {}))
    .digest('hex')
    .slice(0, 12);
  return `cli_${connectionId}_${hash}`;
}

function createCliDbQueryFn(databases, defaultRuntimeVars = {}) {
  const sqlPools = new Map(); // poolKey -> { type, client }
  const activePoolByConnection = new Map(); // connectionId -> poolKey

  async function closePool(poolKey) {
    const entry = sqlPools.get(poolKey);
    if (!entry) return;
    try {
      await entry.client.end();
    } finally {
      sqlPools.delete(poolKey);
    }
  }

  const leases = createPoolLeases({ open: ensurePool, close: closePool });

  async function ensurePool(poolKey, resolvedConfig) {
    if (sqlPools.has(poolKey)) return sqlPools.get(poolKey);

    const timeout = resolvedConfig.connectionTimeout ?? 10000;
    const maxConns = resolvedConfig.maxConnections ?? 5;

    if (resolvedConfig.type === 'mysql') {
      const mysql = require('mysql2/promise');
      const pool = mysql.createPool({
        host: resolvedConfig.host,
        port: resolvedConfig.port ?? 3306,
        user: resolvedConfig.username,
        password: resolvedConfig.password,
        database: resolvedConfig.database,
        ssl: dbTlsOptions(resolvedConfig),
        ...mysqlKeyOptions(resolvedConfig),
        connectTimeout: timeout,
        connectionLimit: maxConns,
        waitForConnections: true,
        enableKeepAlive: true,
      });
      sqlPools.set(poolKey, { type: 'mysql', client: pool, config: resolvedConfig });
    } else if (resolvedConfig.type === 'postgres') {
      const { Pool } = require('pg');
      const pool = new Pool({
        host: resolvedConfig.host,
        port: resolvedConfig.port ?? 5432,
        user: resolvedConfig.username,
        password: resolvedConfig.password,
        database: resolvedConfig.database,
        ssl: dbTlsOptions(resolvedConfig) || false,
        connectionTimeoutMillis: timeout,
        max: maxConns,
      });
      pool.on('error', (err) => {
        console.error(`[cli-db] Postgres pool error for ${resolvedConfig._id}:`, err.message);
      });
      sqlPools.set(poolKey, { type: 'postgres', client: pool, config: resolvedConfig });
    } else {
      throw new Error(`Unsupported SQL database type: ${resolvedConfig.type}`);
    }

    return sqlPools.get(poolKey);
  }

  async function query(connectionId, sql, params = [], scriptContext) {
    if (!Array.isArray(databases) || databases.length === 0) {
      throw new Error('No database connections are configured for this run. Provide --databases <file>.');
    }
    const config = databases.find(d => d && d._id === connectionId);
    if (!config) throw new Error(`Database connection "${connectionId}" not found`);
    if (config.type !== 'mysql' && config.type !== 'postgres') {
      throw new Error(`Database connection "${connectionId}" is not an SQL connection`);
    }

    const runtimeVars = buildRuntimeVars(scriptContext, defaultRuntimeVars);
    const resolvedConfig = resolveDatabaseConfigTemplates(config, runtimeVars);
    return leases.use(activePoolByConnection, connectionId, poolKeyFor(connectionId, resolvedConfig), resolvedConfig, (entry) => runQuery(entry, sql, params));
  }

  async function runQuery(entry, sql, params) {
    if (entry.type === 'mysql') {
      const [rows] = await entry.client.query({ sql, timeout: entry.config.queryTimeout ?? 30000 }, params);
      const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      return { rows, columns, rowCount: rows.length };
    }

    const result = await entry.client.query(sql, params);
    const columns = result.fields ? result.fields.map(f => f.name) : [];
    return {
      rows: result.rows,
      columns,
      rowCount: result.rowCount ?? result.rows.length,
    };
  }

  async function closeAll() {
    const keys = [...sqlPools.keys()];
    for (const key of keys) {
      await closePool(key);
    }
  }

  return { query, closeAll };
}

function createCliMongoQueryFn(databases, defaultRuntimeVars = {}) {
  const mongoClients = new Map(); // clientKey -> MongoClient
  const activeClientByConnection = new Map(); // connectionId -> clientKey

  async function closeClient(clientKey) {
    const client = mongoClients.get(clientKey);
    if (!client) return;
    try {
      await client.close();
    } finally {
      mongoClients.delete(clientKey);
    }
  }

  const leases = createPoolLeases({ open: ensureClient, close: closeClient });

  async function ensureClient(clientKey, resolvedConfig) {
    if (mongoClients.has(clientKey)) return mongoClients.get(clientKey);

    const timeout = resolvedConfig.connectionTimeout ?? 10000;
    const maxConns = resolvedConfig.maxConnections ?? 5;
    // TLS settings go through the URI (options already in it win), like the server.
    const mongoEngine = require('@apilix/core/mongo-engine');
    const mongoUri = mongoEngine.applyTlsToUri(resolvedConfig.connectionUri, resolvedConfig);
    const client = mongoEngine.createClient(mongoUri, {
      maxPoolSize: maxConns,
      connectTimeoutMS: timeout,
      serverSelectionTimeoutMS: timeout,
      authMechanism: resolvedConfig.authMechanism || undefined,
    });
    mongoClients.set(clientKey, client); // before connecting: two first queries at the same time share it
    try {
      await client.connect();
    } catch (error) {
      if (mongoClients.get(clientKey) === client) mongoClients.delete(clientKey);
      throw error;
    }
    return client;
  }

  async function mongoQuery(connectionId, operation, document, options = {}, scriptContext) {
    if (!Array.isArray(databases) || databases.length === 0) {
      throw new Error('No database connections are configured for this run. Provide --databases <file>.');
    }
    const config = databases.find(d => d && d._id === connectionId);
    if (!config) throw new Error(`Database connection "${connectionId}" not found`);
    if (config.type !== 'mongodb') {
      throw new Error(`Database connection "${connectionId}" is not a MongoDB connection`);
    }

    const runtimeVars = buildRuntimeVars(scriptContext, defaultRuntimeVars);
    const resolvedConfig = resolveDatabaseConfigTemplates(config, runtimeVars);
    return leases.use(activeClientByConnection, connectionId, poolKeyFor(connectionId, resolvedConfig), resolvedConfig, (client) => runOperation(client, resolvedConfig, operation, document, options));
  }

  async function runOperation(client, resolvedConfig, operation, document, options) {
    const doc = (document && typeof document === 'object') ? document : {};
    const dbName = doc.database
      ? doc.database
      : resolvedConfig.database;
    if (!dbName) throw new Error('MongoDB operation requires a database name');
    const db = client.db(dbName);
    const collectionName = doc.collection;
    if (!collectionName && operation !== 'aggregate') {
      throw new Error('MongoDB operation requires collection');
    }

    if (operation === 'aggregate') {
      const col = db.collection(collectionName || '_aggregate');
      const cursor = col.aggregate(doc.pipeline || [], options);
      return { result: await cursor.toArray() };
    }

    const collection = db.collection(collectionName);

    switch (operation) {
      case 'findOne':
        return { result: await collection.findOne(document.query || {}, options) };
      case 'find': {
        const cursor = collection.find(document.query || {}, options);
        if (options.sort) cursor.sort(options.sort);
        if (options.skip) cursor.skip(options.skip);
        if (options.limit) cursor.limit(options.limit);
        return { result: await cursor.toArray() };
      }
      case 'insertOne':
        return { result: await collection.insertOne(document.document || document.data || {}, options) };
      case 'insertMany':
        return { result: await collection.insertMany(document.documents || document.data || [], options) };
      case 'updateOne':
        return { result: await collection.updateOne(document.query || {}, document.update || {}, options) };
      case 'updateMany':
        return { result: await collection.updateMany(document.query || {}, document.update || {}, options) };
      case 'deleteOne':
        return { result: await collection.deleteOne(document.query || {}, options) };
      case 'deleteMany':
        return { result: await collection.deleteMany(document.query || {}, options) };
      case 'countDocuments':
        return { result: await collection.countDocuments(document.query || {}, options) };
      case 'distinct':
        return { result: await collection.distinct(document.field || '_id', document.query || {}, options) };
      default:
        throw new Error(`Unsupported MongoDB operation: ${operation}`);
    }
  }

  async function closeAll() {
    const keys = [...mongoClients.keys()];
    for (const key of keys) {
      await closeClient(key);
    }
  }

  return { mongoQuery, closeAll };
}

function createProgram(io) {
  const parsed = {
    command: null,
    help: false,
    reporter: 'table',
    followRedirects: true,
    conditionalExecution: true,
    executeChildRequests: false,
    sslVerification: true,
    color: true,
    timeout: DEFAULT_REQUEST_TIMEOUT,
    httpProxy: '',
    httpsProxy: '',
    proxyBypass: '',
    bail: false,
    schemaMode: 'warn',
    schemaTimeout: undefined,
    caCertPath: null,
    clientCertPath: null,
    clientKeyPath: null,
    clientKeyPassphrase: '',
    clientCertHost: '*',
    databasesPath: null,
    mongoUri: '',
    mongoDb: '',
  };

  const program = new Command();
  program
    .name('apilix')
    .description('Apilix CLI runner')
    .showHelpAfterError()
    .configureOutput({
      writeOut: chunk => io.stdout.write(chunk),
      writeErr: chunk => io.stderr.write(chunk),
    })
    .exitOverride();

  program
    .command('run [collectionPath]')
    .description('Execute a Postman/Apilix collection file')
    .option('--collection <file>', 'Collection JSON file (legacy alternative to positional argument)')
    .option('-e, --environment <file>', 'Environment JSON file with values[]')
    .option('--globals <file>', 'Globals JSON file or key/value map')
    .option('--collection-vars <file>', 'Collection variables JSON file or key/value map')
    .option('--databases <file>', 'Database connections JSON file (array or { databases: [] })')
    .option('--csv <file>', 'CSV data file for per-row iterations')
    .option('--iterations <n>', 'Iteration count when CSV is not provided')
    .option('--preset <name|id>', 'Run a preset stored in the collection (selected requests and run options). Options typed on the command line win over the preset')
    .option('--tag <tags>', 'Run only the requests with one of these tags (comma-separated, repeatable; folder tags apply to their requests)', collectOption)
    .option('--exclude-tag <tags>', 'Skip the requests with any of these tags (comma-separated, repeatable)', collectOption)
    .option('--rerun-failed <report.json>', 'Re-run only the requests that failed in a previous JSON report (--reporter json)')
    .option('--budget-max-ms <ms>', 'Performance budget: fail any request whose response time is above this (exit code 3 when it is the only failure)')
    .option('--budget-p95-ms <ms>', 'Performance budget: fail the run when the 95th percentile of the response times is above this (exit code 3)')
    .option('--delay <ms>', 'Delay between requests (max 5000)')
    .option('--execute-child-requests', 'Allow apx.sendRequest()/pm.sendRequest() child calls')
    .option('--no-conditional-execution', 'Disable setNextRequest() flow overrides')
    .option('--reporter <table|json|junit|html|all>', 'Output format (all = json + junit + html, needs --out-dir)', 'table')
    .option('--out <file>', 'Output file for a single json/junit/html reporter')
    .option('--out-dir <dir>', 'Output directory for json/junit/html artifacts')
    .option('--report-theme <dark|light|auto>', 'Theme of the html report', 'dark')
    .option('--include-credentials', 'html report: keep literal credentials (default: masked)')
    .option('--timeout <ms>', 'Request timeout in milliseconds', String(DEFAULT_REQUEST_TIMEOUT))
    .option('--http-proxy <url>', 'HTTP proxy URL (e.g., http://proxy.example.com:8080)')
    .option('--https-proxy <url>', 'HTTPS proxy URL (e.g., http://proxy.example.com:8080)')
    .option('--proxy-bypass <hosts>', 'Comma-separated hosts to bypass proxy (e.g., localhost,127.0.0.1)')
    .option('--bail', 'Stop execution on first test failure or request error')
    .option('--data <file>', 'JSON data file (array of objects) for per-row iterations')
    .option('--data-source <file>', 'Read the data rows from a database connection of --databases (JSON file describing the table, collection or query), read-only')
    .option('--allow-script-secrets', 'Let scripts read the variables flagged secret (by default they cannot; the request still uses them)')
    .option('--allow-domain <pattern>', 'Only call these domains (repeatable: host, host:port or *.domain); without it any domain may be called', (value, list) => [...(list || []), value])
    .option('--schema-mode <off|warn|strict>', 'Run-level ceiling for schema checks: off disables all, warn (default) downgrades strict links, strict applies each link\'s own mode', 'warn')
    .option('--schema-timeout <ms>', 'Time limit for one schema validation in ms (100-10000, default 2000; env APILIX_SCHEMA_TIMEOUT_MS)')
    .option('--max-child-depth <n>', 'Levels deep apx.executeRequest() may go: a request that calls itself stops there (0 = no limit, default 10)')
    .option('--retry <n>', 'Max retries per request on failure (0–10)', '0')
    .option('--retry-delay <ms>', 'Base delay between retries in ms', '1000')
    .option('--retry-backoff <fixed|exponential>', 'Backoff strategy (fixed or exponential)', 'fixed')
    .option('--retry-on <failures|errors|both>', 'What triggers a retry', 'both')
    .option('--mongo-uri <uri>', 'Override MongoDB URI for mongodb requests')
    .option('--mongo-db <db>', 'Override MongoDB database for mongodb requests')
    .option('--ssl-verification', 'Check TLS certificates (the default)')
    .option('--no-ssl-verification', 'Do not check TLS certificates')
    .option('--insecure-host <host>', 'Accept the certificate of this server as it is (repeatable: host:port, host or *.domain)', (value, list) => [...(list || []), value])
    .option('--ca-cert <file>', 'PEM CA certificate(s) to add to the trust store')
    .option('--client-cert <file>', 'PEM client certificate for mTLS')
    .option('--client-key <file>', 'PEM private key for --client-cert')
    .option('--client-key-passphrase <pass>', 'Passphrase for an encrypted --client-key')
    .option('--client-cert-host <pattern>', 'Hostname / *.wildcard scope for the client cert (default: * = all hosts)')
    .option('--no-follow-redirects', 'Disable automatic redirect following')
    .option('--no-color', 'Disable ANSI colors in terminal output')
    .action((collectionPath, opts, cmd) => {
      parsed.command = 'run';
      parsed.cliSet = new Set(Object.keys(opts).filter(key => cmd.getOptionValueSource(key) === 'cli'));
      parsed.presetRef = opts.preset;
      parsed.tags = opts.tag;
      parsed.excludeTags = opts.excludeTag;
      parsed.collectionPath = collectionPath || opts.collection;
      parsed.usedLegacyCollectionFlag = !collectionPath && !!opts.collection;
      parsed.environmentPath = opts.environment;
      parsed.globalsPath = opts.globals;
      parsed.collectionVarsPath = opts.collectionVars;
      parsed.databasesPath = opts.databases || null;
      parsed.csvPath = opts.csv;
      parsed.dataPath = opts.data;
      parsed.dataSourcePath = opts.dataSource;
      parsed.maxChildDepth = opts.maxChildDepth;
      parsed.iterations = opts.iterations;
      parsed.rerunFailedPath = opts.rerunFailed;
      parsed.budgetMaxMs = opts.budgetMaxMs;
      parsed.budgetP95Ms = opts.budgetP95Ms;
      parsed.maxRetries = opts.retry;
      parsed.retryDelay = opts.retryDelay;
      parsed.retryBackoff = opts.retryBackoff;
      parsed.retryOn = opts.retryOn;
      parsed.mongoUri = opts.mongoUri || '';
      parsed.mongoDb = opts.mongoDb || '';
      parsed.delay = opts.delay;
      parsed.reporter = opts.reporter;
      parsed.outPath = opts.out;
      parsed.outDir = opts.outDir;
      parsed.reportTheme = opts.reportTheme;
      parsed.includeCredentials = opts.includeCredentials === true;
      parsed.timeout = opts.timeout;
      parsed.httpProxy = opts.httpProxy || '';
      parsed.httpsProxy = opts.httpsProxy || '';
      parsed.proxyBypass = opts.proxyBypass || '';
      parsed.bail = opts.bail === true;
      parsed.schemaMode = opts.schemaMode;
      parsed.schemaTimeout = opts.schemaTimeout;
      parsed.followRedirects = opts.followRedirects !== false;
      parsed.conditionalExecution = opts.conditionalExecution !== false;
      parsed.executeChildRequests = opts.executeChildRequests === true;
      parsed.allowScriptSecrets = opts.allowScriptSecrets === true;
      parsed.allowDomains = opts.allowDomain;
      parsed.sslVerification = opts.sslVerification !== false;
      parsed.insecureHosts = opts.insecureHost;
      parsed.color = opts.color !== false;
      parsed.caCertPath          = opts.caCert             || null;
      parsed.clientCertPath      = opts.clientCert         || null;
      parsed.clientKeyPath       = opts.clientKey          || null;
      parsed.clientKeyPassphrase = opts.clientKeyPassphrase || '';
      parsed.clientCertHost      = opts.clientCertHost     || '*';
    });

  program
    .command('docs [collectionPath]')
    .description('Generate API documentation (HTML, Markdown or OpenAPI) from a collection file')
    .option('--format <html|md|openapi>', 'Output format', 'html')
    .option('--openapi-format <json|yaml>', 'Serialization for openapi output', 'json')
    .option('--openapi-version <3.0.3|3.1.0>', 'OpenAPI version', '3.0.3')
    .option('--folder <folder>', 'Document only this folder (id, name or A/B path)')
    .option('-e, --environment <file>', 'Environment JSON file (used with --resolve-variables)')
    .option('--resolve-variables', 'Substitute non-secret environment values')
    .option('--flow <name>', 'Document this flow (id or name) of a workspace file instead of a collection')
    .option('--include-credentials', 'Keep literal credentials in the output')
    .option('--snippets <list>', 'Comma-separated snippet languages (curl)')
    .option('--theme <dark|light|auto>', 'HTML theme', 'dark')
    .option('--no-examples', 'Omit saved examples')
    .option('--no-images', 'HTML only: render images as text links instead of loading them')
    .option('--ai-describe', 'Fill missing descriptions with an LLM (configure with APILIX_AI_* env vars)')
    .option('--ai-language <lang>', 'Language of AI-written descriptions')
    .option('--ai-shape-only', 'Send only the structure of requests and saved responses (no values) to the model')
    .option('--no-ai-mark', 'Do not mark AI-written descriptions in the output')
    .option('--ai-strict', 'Exit with code 1 when the AI step fails or is incomplete (the docs are still written)')
    .option('--out <file>', 'Write output to a file instead of stdout')
    .action((collectionPath, opts) => {
      parsed.command = 'docs';
      parsed.collectionPath = collectionPath;
      parsed.docs = {
        format: opts.format,
        openapiFormat: opts.openapiFormat,
        openapiVersion: opts.openapiVersion,
        folder: opts.folder,
        flow: opts.flow,
        environmentPath: opts.environment,
        resolveVariables: opts.resolveVariables === true,
        includeCredentials: opts.includeCredentials === true,
        snippets: opts.snippets,
        theme: opts.theme,
        includeExamples: opts.examples !== false,
        renderImages: opts.images !== false,
        aiDescribe: opts.aiDescribe === true,
        aiLanguage: opts.aiLanguage,
        aiShapeOnly: opts.aiShapeOnly === true,
        aiMark: opts.aiMark !== false,
        aiStrict: opts.aiStrict === true,
        outPath: opts.out,
      };
    });

  program
    .command('compare <base> <head>')
    .description('Compare two JSON reports of the same collection (apilix run --reporter json). Exit code 1 when a request that passed in the base report fails in the head report')
    .option('--format <text|json>', 'Output format', 'text')
    .option('--time-min-ms <ms>', 'Report a request as slower/faster only when it changed by at least this many ms (default 100)')
    .option('--time-min-pct <pct>', 'and by at least this percentage (default 25)')
    .option('--out <file>', 'Write the comparison to a file instead of stdout')
    .action((base, head, opts) => {
      parsed.command = 'compare';
      parsed.compare = {
        basePath: base,
        headPath: head,
        format: opts.format,
        timeMinMs: opts.timeMinMs,
        timeMinPct: opts.timeMinPct,
        outPath: opts.out,
      };
    });

  program
    .command('coverage <collection>')
    .description('Which operations of an OpenAPI 3.x / Swagger 2.0 specification the collection exercises, and which documented responses it never tests. Exit code 1 when --min-coverage is not reached')
    .requiredOption('--spec <file>', 'OpenAPI / Swagger specification (JSON or YAML)')
    .option('--report <run.json>', 'JSON report of a run of the collection (apilix run --reporter json): adds the statuses really returned')
    .option('--min-coverage <pct>', 'Exit with code 1 when less than this percentage of the operations is covered')
    .option('--ignore-deprecated', 'Leave deprecated operations out of the percentage')
    .option('--format <text|json|html>', 'Output format (html: a self-contained page, credentials in URLs masked)', 'text')
    .option('--out <file>', 'Write the analysis to a file instead of stdout')
    .action((collection, opts) => {
      parsed.command = 'coverage';
      parsed.coverage = {
        collectionPath: collection,
        specPath: opts.spec,
        reportPath: opts.report,
        minCoverage: opts.minCoverage,
        ignoreDeprecated: opts.ignoreDeprecated === true,
        format: opts.format,
        outPath: opts.out,
      };
    });

  program
    .command('conformance <report>')
    .description('Check the response bodies of a run (apilix run --reporter json) against the schemas of an OpenAPI 3.x / Swagger 2.0 specification. Reports only, unless --fail-on-violation is given')
    .requiredOption('--spec <file>', 'OpenAPI / Swagger specification (JSON or YAML)')
    .option('--fail-on-violation', 'Exit with code 1 when a response does not match its schema')
    .option('--format <text|json>', 'Output format', 'text')
    .option('--out <file>', 'Write the result to a file instead of stdout')
    .action((report, opts) => {
      parsed.command = 'conformance';
      parsed.conformance = { reportPath: report, specPath: opts.spec, failOnViolation: opts.failOnViolation === true, format: opts.format, outPath: opts.out };
    });

  program
    .command('spec-diff <old> <new>')
    .description('Compare two versions of an OpenAPI 3.x / Swagger 2.0 specification (JSON or YAML) and list what would break a client: removed operations and responses, new required parameters or properties, changed types, enum values. Reports only, unless --fail-on is given')
    .option('--fail-on <level>', 'Exit with code 1 when a change of this level (breaking, or warning and breaking) is found')
    .option('--format <text|json>', 'Output format', 'text')
    .option('--out <file>', 'Write the comparison to a file instead of stdout')
    .action((oldSpec, newSpec, opts) => {
      parsed.command = 'spec-diff';
      parsed.specDiff = { oldPath: oldSpec, newPath: newSpec, failOn: opts.failOn, format: opts.format, outPath: opts.out };
    });

  program
    .command('flaky <reports...>')
    .description('Find the unstable (flaky) requests and tests across several JSON reports of the same collection (apilix run --reporter json). Arguments are report files or directories of reports')
    .option('--min-runs <n>', 'Observations needed before a request is judged (default 3)')
    .option('--format <text|json>', 'Output format', 'text')
    .option('--out <file>', 'Write the analysis to a file instead of stdout')
    .option('--fail-on-flaky', 'Exit with code 1 when a request is flaky')
    .action((reports, opts) => {
      parsed.command = 'flaky';
      parsed.flaky = {
        paths: reports,
        minRuns: opts.minRuns,
        format: opts.format,
        outPath: opts.out,
        failOnFlaky: opts.failOnFlaky === true,
      };
    });

  program
    .command('monitor <config>')
    .description('Run the collections of a configuration file on a schedule, keep their JSON reports, and send a webhook alert when a target starts failing and when it recovers')
    .option('--allow-script-secrets', 'Let scripts read the variables flagged secret (by default they cannot; the request still uses them)')
    .option('--allow-domain <pattern>', 'Only call these domains (repeatable: host, host:port or *.domain); without it any domain may be called', (value, list) => [...(list || []), value])
    .option('--once', 'Run every target once and exit (code 1 when one of them fails): for cron or a CI schedule')
    .option('--out-dir <dir>', 'Where reports and the state are kept (default: monitor-reports next to the configuration, or "outDir")')
    .action((config, opts) => {
      parsed.command = 'monitor';
      parsed.monitor = { configPath: config, once: opts.once === true, outDir: opts.outDir, allowScriptSecrets: opts.allowScriptSecrets === true, allowDomains: opts.allowDomain };
    });

  program
    .command('load <collection>')
    .description('Load test: virtual users run the collection in a loop (constant, ramp or steps) and the command reports throughput, latency percentiles and errors. Up to 50 users and 60 s by default; HTTP requests only. Exit code 3 when a threshold is breached')
    .option('-e, --environment <file>', 'Environment JSON file with values[]')
    .option('--globals <file>', 'Globals JSON file or key/value map')
    .option('--collection-vars <file>', 'Collection variables JSON file or key/value map')
    .option('--csv <file>', 'CSV data file: its rows are shared out between the iterations')
    .option('--data <file>', 'JSON data file (array of objects), same use')
    .option('--folder <folder>', 'Load only this folder (id, name or A/B path)')
    .option('--request <request>', 'Load only this request (id or name)')
    .option('--users <n>', 'Virtual users (peak, with --ramp). Default 10')
    .option('--duration <time>', 'Length of the test: 30s, 2m, 1h. Default 30s')
    .option('--ramp <time>', 'Climb from 1 user to --users over this time, then hold until --duration')
    .option('--steps <list>', 'Steps instead of --users/--duration: <users>:<duration>,... for example 10:20s,50:30s,0:10s')
    .option('--delay <ms>', 'Think time between the requests of an iteration (max 5000)')
    .option('--allow-script-secrets', 'Let scripts read the variables flagged secret (by default they cannot; the request still uses them)')
    .option('--allow-domain <pattern>', 'Only call these domains (repeatable: host, host:port or *.domain); without it any domain may be called', (value, list) => [...(list || []), value])
    .option('--no-scripts', 'Run without scripts, assertions and schema checks: measures the server, not the script sandbox')
    .option('--budget-p95-ms <ms>', 'Threshold: exit code 3 when the p95 latency is above this')
    .option('--budget-max-ms <ms>', 'Threshold: exit code 3 when the slowest response is above this')
    .option('--max-error-rate <pct>', 'Threshold: exit code 3 when more than this percentage of the requests fail (status 400 and above, or no response)')
    .option('--abort-error-rate <pct>', 'Circuit breaker: stop when at least this percentage of the last 50 requests fail (default 50, 0 turns it off)', '50')
    .option('--allow-large', 'Allow more than 50 users or more than 60 s')
    .option('--i-own-this-target', 'Confirm that you own, or may test, a host that is neither local nor on a private network')
    .option('--timeout <ms>', 'Request timeout in milliseconds', String(DEFAULT_REQUEST_TIMEOUT))
    .option('--ssl-verification', 'Check TLS certificates (the default)')
    .option('--no-ssl-verification', 'Do not check TLS certificates')
    .option('--insecure-host <host>', 'Accept the certificate of this server as it is (repeatable: host:port, host or *.domain)', (value, list) => [...(list || []), value])
    .option('--ca-cert <file>', 'PEM CA certificate(s) to add to the trust store')
    .option('--http-proxy <url>', 'HTTP proxy URL')
    .option('--https-proxy <url>', 'HTTPS proxy URL')
    .option('--proxy-bypass <hosts>', 'Comma-separated hosts to bypass proxy')
    .option('--reporter <table|json|html|all>', 'Report: table (text summary, default), json, html, or all (json + html, needs --out-dir)', 'table')
    .option('--out <file>', 'Output file for the json or html report')
    .option('--out-dir <dir>', 'Output directory for --reporter all')
    .option('--report-theme <dark|light|auto>', 'Theme of the html report', 'dark')
    .option('--no-progress', 'Do not print a progress line every 5 seconds')
    .action((collection, opts) => {
      parsed.command = 'load';
      parsed.load = { collectionPath: collection, ...opts };
    });

  const flow = program.command('flow').description('Run the flows of a workspace: requests chained with conditions, loops and variables');
  flow
    .command('list <workspace>')
    .description('List the flows of a workspace file')
    .action((workspacePath) => { parsed.command = 'flow'; parsed.flow = { action: 'list', workspacePath }; });
  flow
    .command('run <workspace>')
    .description('Run one flow of a workspace file (Workspaces > Export), or a flow file (Flows > Export). Exit code 1 when the flow fails')
    .option('--flow <name|id>', 'The flow to run (not needed when the workspace has only one, nor for a flow file)')
    .option('--var <name=value>', 'Set an input of the flow (repeatable)', collectOption)
    .option('--no-ai', 'Do not let the AI blocks call the AI: only their saved answers are used (they call it with the APILIX_AI_* variables, see apilix docs)')
    .option('--ai-shape-only', 'Send the AI only the structure of the responses its blocks attach, not their values')
    .addOption(new Option('--hide-secret-inputs').hideHelp()) // for `apilix monitor`: its alerts quote the report
    .option('--csv <file>', 'Run the flow once per row of this CSV file: a column is the input of the same name, or a variable')
    .option('--data <file>', 'The same with a JSON file: a list of objects')
    .option('--bail', 'With a data file, stop at the first row that fails')
    .option('--env <name|id>', 'Environment of the workspace to use, instead of the one of the Start block')
    .option('-e, --environment <file>', 'Environment JSON file with values[], instead of one of the workspace')
    .option('--globals <file>', 'Globals JSON file or key/value map, on top of those of the workspace')
    .option('--schema-mode <off|warn|strict>', 'Response-schema checks', 'warn')
    .option('--timeout <ms>', 'Request timeout in milliseconds', String(DEFAULT_REQUEST_TIMEOUT))
    .option('--allow-domain <pattern>', 'Only call these domains (repeatable: host, host:port or *.domain)', collectOption)
    .option('--allow-script-secrets', 'Let scripts read the variables flagged secret (by default they cannot)')
    .option('--allow-script-secrets-of <collection-id>', 'The same, for the scripts of one collection (repeatable)', collectOption)
    .option('--no-ssl-verification', 'Do not check TLS certificates')
    .option('--insecure-host <host>', 'Accept the certificate of this server as it is (repeatable: host:port, host or *.domain)', collectOption)
    .option('--ca-cert <file>', 'PEM CA certificate(s) to add to the trust store')
    .option('--http-proxy <url>', 'HTTP proxy URL')
    .option('--https-proxy <url>', 'HTTPS proxy URL')
    .option('--proxy-bypass <hosts>', 'Comma-separated hosts to bypass proxy')
    .option('--reporter <table|json|junit>', 'Report: table (steps in the terminal, default), json or junit', 'table')
    .option('--out <file>', 'Write the json or junit report to a file instead of stdout')
    .option('--no-color', 'No colours in the terminal')
    .action((workspacePath, opts) => { parsed.command = 'flow'; parsed.flow = { action: 'run', workspacePath, ...opts }; });

  program
    .command('report <report>')
    .description('Build the HTML report of a run from its JSON report (apilix run --reporter json). Credentials are masked unless --include-credentials')
    .option('--theme <dark|light|auto>', 'Report theme', 'dark')
    .option('--include-credentials', 'Keep literal credentials in the report')
    .option('--out <file>', 'Write the report to a file instead of stdout')
    .action((report, opts) => {
      parsed.command = 'report';
      parsed.report = {
        reportPath: report,
        theme: opts.theme,
        includeCredentials: opts.includeCredentials === true,
        outPath: opts.out,
      };
    });

  return { program, parsed };
}

function parseArgs(argv, ioOverrides = {}) {
  const io = createIo(ioOverrides);
  const { program, parsed } = createProgram(io);

  if (!Array.isArray(argv) || argv.length === 0) {
    parsed.help = true;
    return parsed;
  }

  try {
    program.parse(argv, { from: 'user' });
  } catch (error) {
    if (error && error.code === 'commander.helpDisplayed') {
      parsed.help = true;
      parsed.helpRendered = true;
      return parsed;
    }
    throw new Error(error && error.message ? error.message.replace(/^error:\s*/i, '') : 'Invalid CLI arguments');
  }

  if (!parsed.command && argv.includes('--help')) {
    parsed.help = true;
  }

  return parsed;
}

function assertionStatus(result) {
  if (result.error) return 'FAIL';
  const tests = result.testResults || [];
  if (tests.some(test => test && test.passed === false)) return 'FAIL';
  if (tests.length === 0) return 'N/A';
  return 'PASS';
}

function pushRows(rows, result, namePrefix) {
  const isMongo = result.protocol === 'mongodb' || String(result.method || '').startsWith('MONGO:');
  rows.push({
    requestName: `${namePrefix}${result.name}`,
    statusCode: isMongo ? (result.mongoStatus || result.statusText || 'MONGO') : result.status,
    responseTime: `${Math.max(0, Number(result.responseTime) || 0)} ms`,
    assertion: assertionStatus(result),
  });

  const children = []
    .concat(result.preChildRequests || [])
    .concat(result.testChildRequests || []);

  for (const child of children) {
    const childResult = {
      name: child.name,
      status: child.result && child.result.status,
      responseTime: child.result && child.result.responseTime,
      testResults: child.result && child.result.testResults,
      error: child.result && child.result.error,
      // what this child launched in turn (a request that calls itself) is listed under it, one step further in
      preChildRequests: (child.result && child.result.preChildRequests) || [],
      testChildRequests: (child.result && child.result.testChildRequests) || [],
    };
    pushRows(rows, childResult, namePrefix ? (namePrefix.length >= 14 ? namePrefix : `  ${namePrefix}`) : '  -> ');
  }
}

function formatTable(rows, chalk) {
  const clippedRows = rows.map(row => {
    const requestName = String(row.requestName || '');
    if (requestName.length <= MAX_REQUEST_NAME_WIDTH) return row;
    return {
      ...row,
      requestName: `${requestName.slice(0, Math.max(0, MAX_REQUEST_NAME_WIDTH - 3))}...`,
    };
  });

  const headers = {
    requestName: 'Request Name',
    statusCode: 'Status Code',
    responseTime: 'Response Time',
    assertion: 'Assertions',
  };

  const widths = {
    requestName: headers.requestName.length,
    statusCode: headers.statusCode.length,
    responseTime: headers.responseTime.length,
    assertion: headers.assertion.length,
  };

  for (const row of clippedRows) {
    widths.requestName = Math.max(widths.requestName, String(row.requestName).length);
    widths.statusCode = Math.max(widths.statusCode, String(row.statusCode).length);
    widths.responseTime = Math.max(widths.responseTime, String(row.responseTime).length);
    widths.assertion = Math.max(widths.assertion, String(row.assertion).length);
  }

  const divider = `+-${'-'.repeat(widths.requestName)}-+-${'-'.repeat(widths.statusCode)}-+-${'-'.repeat(widths.responseTime)}-+-${'-'.repeat(widths.assertion)}-+`;

  const headerLine = `| ${headers.requestName.padEnd(widths.requestName)} | ${headers.statusCode.padEnd(widths.statusCode)} | ${headers.responseTime.padEnd(widths.responseTime)} | ${headers.assertion.padEnd(widths.assertion)} |`;

  const lines = [divider, chalk.bold(headerLine), divider];

  for (const row of clippedRows) {
    const assertionText = row.assertion === 'PASS'
      ? chalk.green(row.assertion)
      : (row.assertion === 'FAIL' ? chalk.red(row.assertion) : chalk.yellow(row.assertion));

    const statusCode = Number.isFinite(Number(row.statusCode))
      ? (Number(row.statusCode) >= 400 ? chalk.red(String(row.statusCode)) : chalk.green(String(row.statusCode)))
      : chalk.cyan(String(row.statusCode));

    lines.push(
      `| ${String(row.requestName).padEnd(widths.requestName)} | ${statusCode.padEnd(widths.statusCode + (statusCode.length - String(row.statusCode).length))} | ${String(row.responseTime).padEnd(widths.responseTime)} | ${assertionText.padEnd(widths.assertion + (assertionText.length - String(row.assertion).length))} |`
    );
  }

  lines.push(divider);
  return lines.join('\n');
}

function buildSummaryTable(iterations, useColor, outputStream) {
  const rows = [];
  const stream = outputStream || process.stderr;
  const level = useColor === false ? 0 : (stream.isTTY ? 1 : 0);
  const chalk = new Chalk.Instance({ level });

  for (const iteration of iterations || []) {
    for (const result of iteration.results || []) {
      pushRows(rows, result, '');
    }
  }

  if (rows.length === 0) {
    return chalk.yellow('No requests were executed.');
  }

  return formatTable(rows, chalk);
}

async function writeOutputFile(targetPath, content) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, content, 'utf8');
}

/**
 * 0 success, 1 assertion failures or request errors, 3 when the only problem is a performance budget
 * (so a pipeline can tell "slower" from "broken").
 */
function buildExitCode(summary, runErrors, p95Breached) {
  const budgetFailed = summary.budgetFailed || 0;
  if (summary.failed - budgetFailed > 0 || summary.errors > 0 || (runErrors || []).length > 0) return 1;
  if (budgetFailed > 0 || p95Breached) return 3;
  return 0;
}

const DOCS_FORMATS = { html: 'html', md: 'markdown', markdown: 'markdown', openapi: 'openapi' };

/** True when two paths refer to the same file (same resolved path, or same inode via symlink/case-folding). */
async function isSameFile(a, b) {
  if (a === b) return true;
  try {
    const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)]);
    return sa.ino === sb.ino && sa.dev === sb.dev && sa.ino !== 0;
  } catch {
    return false;
  }
}

const AI_PROVIDERS = ['anthropic', 'openai-compat'];
// The language is interpolated into the model's system prompt: accept a plain name only.
const AI_LANGUAGE_RE = /^[\p{L}\p{M} ()-]{1,40}$/u;

/** Read the AI configuration from APILIX_AI_* variables. Throws a usage error when it is incomplete, about `who`. */
function readAiEnv(env, who = '--ai-describe') {
  const provider = String(env.APILIX_AI_PROVIDER || 'anthropic').trim();
  if (!AI_PROVIDERS.includes(provider)) throw new Error(`APILIX_AI_PROVIDER must be one of: ${AI_PROVIDERS.join(', ')}`);
  const model = String(env.APILIX_AI_MODEL || '').trim();
  if (!model) throw new Error(`${who} requires APILIX_AI_MODEL (and APILIX_AI_API_KEY for Anthropic)`);
  const apiKey = String(env.APILIX_AI_API_KEY || '').trim();
  if (provider === 'anthropic' && !apiKey) throw new Error(`${who} requires APILIX_AI_API_KEY for the anthropic provider`);
  const baseUrl = String(env.APILIX_AI_BASE_URL || '').trim();
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('APILIX_AI_BASE_URL must be an http(s) URL');
  const warnings = [];
  if (baseUrl && /^http:\/\//i.test(baseUrl) && !isLocalHost(baseUrl)) {
    warnings.push('APILIX_AI_BASE_URL uses plain http:// to a non-local host: the API key and the (redacted) data travel unencrypted. Use https://.');
  }
  const context = String(env.APILIX_AI_MAX_CONTEXT_TOKENS || '').trim();
  const maxContextTokens = context ? Number(context) : undefined;
  if (context && !(Number.isInteger(maxContextTokens) && maxContextTokens >= 500 && maxContextTokens <= 200000)) throw new Error('APILIX_AI_MAX_CONTEXT_TOKENS must be a whole number between 500 and 200000');
  return { provider, model, apiKey, baseUrl, maxContextTokens, warnings };
}

/** True for localhost, 127.0.0.0/8 and ::1 (where plain http does not cross the network). */
function isLocalHost(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  host = host.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Ask the model to describe what the collection leaves undocumented.
 * A failing AI call is only a warning: the documentation is still generated.
 */
async function describeWithAi({ collection, folder, includeExamples, language, secretValues, shapeOnly, io }) {
  const cfg = readAiEnv(io.env);
  for (const w of cfg.warnings) io.stderr.write(`Warning: ${w}\n`);
  let ai;
  try { ai = require('@apilix/ai'); } catch {
    throw new Error('AI support is not available in this build of the CLI');
  }
  const provider = ai.createProvider({ kind: cfg.provider, baseUrl: cfg.baseUrl || undefined, model: cfg.model, apiKey: cfg.apiKey });
  const model = buildDocModel(collection, { folder, includeCredentials: false, includeExamples });
  io.stderr.write(`AI: describing undocumented entries with ${cfg.model} (credentials are redacted before sending)\n`);
  try {
    const r = await ai.describeDocs({ provider, model, language, secretValues, ...(shapeOnly ? { sendResponseBodies: false } : {}) });
    const n = Object.keys(r.descriptions).length;
    io.stderr.write(`AI: ${n} description${n === 1 ? '' : 's'} generated (${r.usage.inputTokens} input / ${r.usage.outputTokens} output tokens)\n`);
    return { descriptions: r.descriptions, warnings: r.warnings, failed: r.failedBatches > 0 || r.skipped > 0 };
  } catch (err) {
    const detail = err && err.code ? `${err.message} (${err.code})` : (err && err.message) || 'unknown error';
    return { descriptions: undefined, warnings: [`AI descriptions skipped: ${detail}`], failed: true };
  }
}

/** What the AI blocks of a flow may do, for `prepareFlowRun`: `{ aiFn }`, or `{ aiUnavailable }` with the reason. */
function flowAi({ ai: allowed, aiShapeOnly }, io) {
  if (allowed === false) return { aiUnavailable: 'It is not allowed to (--no-ai, or a monitor target without "allowAi": true)' };
  let cfg;
  try { cfg = readAiEnv(io.env || {}, 'It'); } catch (e) { return { aiUnavailable: e.message }; }
  let ai;
  try { ai = require('@apilix/ai'); } catch { return { aiUnavailable: 'AI support is not available in this build of the CLI' }; }
  for (const w of cfg.warnings) io.stderr.write(`Warning: ${w}\n`);
  io.stderr.write(`AI: the AI blocks call ${cfg.model} (credentials are redacted before sending)\n`);
  const aiFn = async ({ timeoutMs, ...input }) => {
    try {
      const provider = ai.createProvider({ kind: cfg.provider, baseUrl: cfg.baseUrl || undefined, model: cfg.model, apiKey: cfg.apiKey, ...(timeoutMs ? { timeoutMs } : {}) });
      return await ai.runFlowPrompt({ ...input, provider, settings: { maxContextTokens: cfg.maxContextTokens, ...(aiShapeOnly ? { sendResponseBodies: false } : {}) } });
    } catch (err) {
      if (err instanceof ai.AiError) throw err;
      throw new Error('the AI could not be called');
    }
  };
  return { aiFn };
}

/** `apilix docs <workspace> --flow <name>`. */
async function runFlowDocs(args, io, format) {
  const d = args.docs;
  if (format === 'openapi') throw new Error('A flow is documented as html or md, not openapi');
  for (const [flag, given] of [['--folder', d.folder], ['--environment', d.environmentPath], ['--resolve-variables', d.resolveVariables], ['--snippets', d.snippets], ['--ai-describe', d.aiDescribe]]) if (given) throw new Error(`${flag} cannot be used with --flow`);
  if (!['dark', 'light', 'auto'].includes(d.theme)) throw new Error(`Unsupported --theme "${d.theme}". Use dark, light or auto`);
  const target = d.outPath ? resolvePath(io, d.outPath) : null;
  if (target && await isSameFile(target, resolvePath(io, args.collectionPath))) throw new Error(`--out ${d.outPath} is the workspace file; refusing to overwrite the input. Choose a different output path`);
  const workspace = readWorkspace(await readJsonFile(io, args.collectionPath, 'workspace'));
  const { flow, error } = findFlow(workspace.flows, d.flow);
  if (!flow) throw new Error(error);
  const result = generateFlowDocs(flow, { collections: workspace.collections, environments: workspace.environments, flows: readFlows(workspace.flows) }, {
    format, theme: d.theme, renderImages: d.renderImages !== false, includeCredentials: d.includeCredentials, secretValues: workspaceSecrets(workspace),
  });
  const locked = [...workspaceSecrets(workspace)].filter(looksEncrypted).length;
  if (locked > 0) io.stderr.write(`Warning: ${locked} secret value(s) are encrypted by the desktop app: a copy of one of them in the flow or in a request cannot be recognised, nor masked. Export the documentation from the app instead.\n`);
  for (const warning of result.warnings) io.stderr.write(`Warning: ${warning}\n`);
  if (target) {
    await writeOutputFile(target, result.content);
    io.stderr.write(`Documentation written to ${target}\n`);
  } else io.stdout.write(result.content);
  return 0;
}

async function runDocs(args, io) {
  const d = args.docs;
  if (!args.collectionPath) throw new Error(d.flow === undefined ? 'The collection path is required' : 'The workspace path is required');

  const format = DOCS_FORMATS[String(d.format).toLowerCase()];
  if (!format) throw new Error(`Unsupported --format "${d.format}". Use html, md or openapi`);
  if (d.flow !== undefined) return runFlowDocs(args, io, format);
  const openapiFormat = String(d.openapiFormat).toLowerCase();
  if (!['json', 'yaml'].includes(openapiFormat)) throw new Error(`Unsupported --openapi-format "${d.openapiFormat}". Use json or yaml`);
  if (!['3.0.3', '3.1.0'].includes(d.openapiVersion)) throw new Error(`Unsupported --openapi-version "${d.openapiVersion}". Use 3.0.3 or 3.1.0`);
  if (!['dark', 'light', 'auto'].includes(d.theme)) throw new Error(`Unsupported --theme "${d.theme}". Use dark, light or auto`);

  const snippetLanguages = d.snippets
    ? d.snippets.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const supported = CLI_SNIPPET_LANGUAGES.map(l => l.id);
  for (const id of snippetLanguages) {
    if (!supported.includes(id)) throw new Error(`Unsupported snippet language "${id}". The CLI supports: ${supported.join(', ')}`);
  }
  if (d.aiLanguage !== undefined && !AI_LANGUAGE_RE.test(String(d.aiLanguage))) {
    throw new Error('--ai-language must be a language name such as "French" (letters, spaces, parentheses and hyphens; max 40 characters)');
  }
  if (d.resolveVariables && !d.environmentPath) {
    throw new Error('--resolve-variables requires --environment <file>');
  }

  if (d.outPath) {
    const target = resolvePath(io, d.outPath);
    if (await isSameFile(target, resolvePath(io, args.collectionPath))) {
      throw new Error(`--out ${d.outPath} is the collection file; refusing to overwrite the input. Choose a different output path`);
    }
    if (d.environmentPath && await isSameFile(target, resolvePath(io, d.environmentPath))) {
      throw new Error(`--out ${d.outPath} is the environment file; refusing to overwrite the input. Choose a different output path`);
    }
  }

  const collection = normalizeCollection(await readJsonFile(io, args.collectionPath, 'collection'));

  // The environment file is read once and shared by variable resolution and the AI secret list.
  const envJson = d.environmentPath ? await readJsonFile(io, d.environmentPath, 'environment') : undefined;
  const envRows = envJson === undefined
    ? []
    : (() => {
      const env = envJson && envJson.environment && envJson.environment.values ? envJson.environment : envJson;
      return env && Array.isArray(env.values) ? env.values : [];
    })();

  let variables;
  let secretVariableKeys;
  if (d.environmentPath) {
    const rows = envRows;
    secretVariableKeys = rows.filter(r => r && r.secret === true && typeof r.key === 'string').map(r => r.key);
    const blocked = new Set(secretVariableKeys);
    variables = Object.fromEntries(Object.entries(normalizeEnvironment(envJson).vars).filter(([k]) => !blocked.has(k)));
  }

  let aiDescriptions;
  let aiFailed = false;
  const aiWarnings = [];
  if (!d.aiDescribe) {
    const ignored = [];
    if (d.aiLanguage !== undefined) ignored.push('--ai-language');
    if (d.aiShapeOnly) ignored.push('--ai-shape-only');
    if (d.aiMark === false) ignored.push('--no-ai-mark');
    if (d.aiStrict) ignored.push('--ai-strict');
    for (const flag of ignored) aiWarnings.push(`${flag} has no effect without --ai-describe.`);
  }
  if (d.aiDescribe) {
    const secretValues = [];
    for (const row of envRows) {
      if (row && row.secret === true && typeof row.value === 'string' && row.value) secretValues.push(row.value);
    }
    const ai = await describeWithAi({
      collection, folder: d.folder, includeExamples: d.includeExamples, language: d.aiLanguage, secretValues, shapeOnly: d.aiShapeOnly === true, io,
    });
    aiDescriptions = ai.descriptions;
    aiFailed = ai.failed === true;
    aiWarnings.push(...ai.warnings);
  }

  const result = generateDocs(collection, {
    format,
    openapiFormat,
    openapiVersion: d.openapiVersion,
    folder: d.folder,
    variableMode: d.resolveVariables ? 'resolve' : 'keep',
    variables,
    secretVariableKeys,
    includeCredentials: d.includeCredentials,
    includeExamples: d.includeExamples,
    renderImages: d.renderImages !== false,
    snippetLanguages,
    theme: d.theme,
    descriptions: aiDescriptions,
    markAiContent: d.aiMark !== false,
  }, { snippetLanguages: CLI_SNIPPET_LANGUAGES });

  for (const warning of aiWarnings.concat(result.warnings)) io.stderr.write(`Warning: ${warning}\n`);

  if (d.outPath) {
    const target = resolvePath(io, d.outPath);
    await writeOutputFile(target, result.content);
    io.stderr.write(`Documentation written to ${target}\n`);
  } else {
    io.stdout.write(result.content);
  }
  if (aiFailed && d.aiStrict) {
    io.stderr.write('Error: the AI step failed or was incomplete (--ai-strict). The documentation was written without the missing descriptions.\n');
    return 1;
  }
  return 0;
}

async function runCompare(args, io) {
  const c = args.compare;
  const num = (value, flag) => {
    if (value === undefined) return undefined;
    if (!/^\d+(\.\d+)?$/.test(String(value).trim())) throw new Error(`Invalid ${flag} "${value}": expected a positive number`);
    return Number(value);
  };
  const timeMinMs = num(c.timeMinMs, '--time-min-ms');
  const timeMinPct = num(c.timeMinPct, '--time-min-pct');
  const baseText = await readTextFile(io, c.basePath, 'base report');
  const headText = await readTextFile(io, c.headPath, 'head report');
  const result = compareReports({
    baseText,
    headText,
    baseLabel: c.basePath,
    headLabel: c.headPath,
    format: c.format,
    timeMinMs,
    timeMinPct,
  });
  if (c.outPath) {
    const target = resolvePath(io, c.outPath);
    await writeOutputFile(target, result.output);
    io.stderr.write(`Comparison written to ${target}\n`);
  } else {
    io.stdout.write(result.output);
  }
  const s = result.diff.summary;
  io.stderr.write(`Compared ${s.total} requests: ${s.regressions} regression(s), ${s.fixed} fixed.\n`);
  return result.exitCode;
}

async function runCoverage(args, io) {
  const c = args.coverage;
  const collection = normalizeCollection(await readJsonFile(io, c.collectionPath, 'collection'));
  const specText = await readTextFile(io, c.specPath, 'specification');
  const reportText = c.reportPath ? await readTextFile(io, c.reportPath, 'report') : undefined;
  const out = runCoverageAnalysis({
    collection, specText, specLabel: c.specPath, reportText, format: c.format, minCoverage: c.minCoverage, ignoreDeprecated: c.ignoreDeprecated,
  });
  if (c.outPath) {
    const target = resolvePath(io, c.outPath);
    await writeOutputFile(target, out.output);
    io.stderr.write(`Analysis written to ${target}\n`);
  } else {
    io.stdout.write(out.output);
  }
  const s = out.result.summary;
  io.stderr.write(`Coverage: ${s.covered}/${s.operations} operations (${s.coveragePct}%)${out.min !== undefined ? `, required ${out.min}%` : ''}.\n`);
  return out.exitCode;
}

async function runConformanceCommand(args, io) {
  const k = args.conformance;
  const out = runConformance({
    reportText: await readTextFile(io, k.reportPath, 'report'),
    reportLabel: k.reportPath,
    specText: await readTextFile(io, k.specPath, 'specification'),
    specLabel: k.specPath,
    format: k.format,
    failOnViolation: k.failOnViolation,
  });
  if (k.outPath) {
    const target = resolvePath(io, k.outPath);
    await writeOutputFile(target, out.output);
    io.stderr.write(`Result written to ${target}\n`);
  } else {
    io.stdout.write(out.output);
  }
  const s = out.result.summary;
  io.stderr.write(`Conformance: ${s.conforming}/${s.checked} checked response(s) match their schema (${s.skipped} not checked).\n`);
  return out.exitCode;
}

async function runSpecDiffCommand(args, io) {
  const d = args.specDiff;
  const out = runSpecDiff({
    oldText: await readTextFile(io, d.oldPath, 'old specification'),
    newText: await readTextFile(io, d.newPath, 'new specification'),
    oldLabel: d.oldPath,
    newLabel: d.newPath,
    format: d.format,
    failOn: d.failOn,
  });
  if (d.outPath) {
    const target = resolvePath(io, d.outPath);
    await writeOutputFile(target, out.output);
    io.stderr.write(`Comparison written to ${target}\n`);
  } else {
    io.stdout.write(out.output);
  }
  const s = out.result.summary;
  io.stderr.write(`Compared the specifications: ${s.breaking} breaking, ${s.warning} warning(s), ${s.info} other change(s).\n`);
  return out.exitCode;
}

async function runFlaky(args, io) {
  const f = args.flaky;
  const entries = [];
  for (const p of f.paths) {
    const absolute = resolvePath(io, p);
    let stat;
    try { stat = await fs.stat(absolute); } catch { throw new Error(`Unable to read report file: ${absolute}`); }
    if (stat.isDirectory()) {
      const names = (await fs.readdir(absolute)).filter(n => n.toLowerCase().endsWith('.json')).sort();
      for (const name of names) {
        const file = path.join(absolute, name);
        entries.push({ label: path.relative(io.cwd, file) || name, text: await fs.readFile(file, 'utf8'), explicit: false });
      }
    } else {
      entries.push({ label: p, text: await readTextFile(io, p, 'report'), explicit: true });
    }
  }
  const out = analyzeReports({ entries, format: f.format, minRuns: f.minRuns, failOnFlaky: f.failOnFlaky });
  for (const w of out.warnings) io.stderr.write(`Warning: ${w}\n`);
  if (out.skipped.length) io.stderr.write(`Skipped ${out.skipped.length} file(s) that are not Apilix JSON reports: ${out.skipped.join(', ')}\n`);
  if (f.outPath) {
    const target = resolvePath(io, f.outPath);
    await writeOutputFile(target, out.output);
    io.stderr.write(`Analysis written to ${target}\n`);
  } else {
    io.stdout.write(out.output);
  }
  const s = out.result.summary;
  io.stderr.write(`Analysed ${out.result.runs} run(s): ${s.flaky} flaky, ${s.regressed} regressed, ${s.fixed} fixed.\n`);
  return out.exitCode;
}

async function runMonitorCommand(args, io) {
  const m = args.monitor;
  const configFile = resolvePath(io, m.configPath);
  const text = await readTextFile(io, m.configPath, 'monitor configuration');
  const config = loadMonitorConfig(text, m.configPath, path.dirname(configFile), io.env || {});
  if (m.outDir) config.outDir = resolvePath(io, m.outDir);

  const hooks = io.monitor || {};
  const fetchImpl = io.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('This Node.js has no fetch: alerts cannot be sent');
  let stopped = false;
  const stop = () => { stopped = true; };
  if (!hooks.shouldStop) { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  const log = (line) => io.stderr.write(`[${new Date().toISOString()}] ${line}\n`);
  const deps = {
    now: hooks.now || Date.now,
    sleep: hooks.sleep || ((ms) => new Promise(resolve => {
      const done = () => { clearTimeout(timer); clearInterval(poll); resolve(); };
      const timer = setTimeout(done, ms);
      const poll = setInterval(() => { if (stopped) done(); }, 250);
    })),
    fetch: fetchImpl,
    log,
    runRun: async (argv) => {
      const err = [];
      for (const domain of m.allowDomains || []) argv = [...argv, '--allow-domain', domain];
      const exitCode = await runCli(m.allowScriptSecrets && !argv.includes('--allow-script-secrets') ? [...argv, '--allow-script-secrets'] : argv, { cwd: io.cwd, env: io.env, stdout: { write: () => true }, stderr: { write: c => { err.push(String(c)); return true; } } });
      return { exitCode, stderr: err.join('') };
    },
  };
  log(`Monitoring ${config.targets.length} target(s), reports in ${config.outDir}${m.once ? '' : ' (Ctrl+C to stop)'}`);
  try {
    const { failing } = await runMonitor(config, deps, { once: m.once, shouldStop: hooks.shouldStop || (() => stopped) });
    return m.once && failing.length > 0 ? 1 : 0;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

async function runFlowCommand(args, io) {
  const f = args.flow;
  const workspace = readWorkspace(await readJsonFile(io, f.workspacePath, 'workspace'));
  const flows = readFlows(workspace.flows);
  if (f.action === 'list') {
    if (flows.length === 0) io.stderr.write('This workspace has no flow.\n');
    for (const flow of flows) io.stdout.write(`${flow.name}  (${flow.id}, ${flow.nodes.length} blocks)\n`);
    return 0;
  }
  if (!['table', 'json', 'junit'].includes(f.reporter)) throw new Error('Reporter must be one of: table, json, junit');
  if (f.out && f.reporter === 'table') throw new Error('The table reporter writes to the terminal only; choose json or junit to write a file');
  if (!['off', 'warn', 'strict'].includes(f.schemaMode)) throw new Error(`Invalid --schema-mode "${f.schemaMode}": expected off, warn or strict`);
  // an empty path (a variable of the build that is not set) is a mistake, not a run without data
  const [dataPath, dataFormat] = f.csv !== undefined ? [f.csv, 'csv'] : [f.data, 'json'];
  if (f.csv !== undefined && f.data !== undefined) throw new Error('Use either --csv or --data, not both');
  if (dataPath === '') throw new Error(`--${f.csv === '' ? 'csv' : 'data'} needs the path of a file`);
  if (f.bail && dataPath === undefined) throw new Error('--bail is for a data file: use it with --csv or --data');
  if (f.env !== undefined && f.environment) throw new Error('Use either --env or --environment, not both');
  if (f.flow === undefined && flows.length !== 1 && !workspace.mainFlow) throw new Error(flows.length === 0 ? 'This workspace has no flow' : `Choose a flow with --flow: ${flows.map((x) => `"${x.name}"`).join(', ')}`);
  const { flow, error } = f.flow === undefined ? { flow: flows.find((x) => x.id === workspace.mainFlow) || flows[0] } : findFlow(flows, f.flow);
  if (!flow) throw new Error(error);
  const data = dataPath === undefined ? null : readFlowData(await fs.readFile(resolvePath(io, dataPath)).catch(() => { throw new Error(`Unable to read data file: ${resolvePath(io, dataPath)}`); }), dataFormat);
  const start = checkFlow(flow).flow?.nodes.find((n) => n.type === 'start');
  const inputs = parseInputs(f.var, start ? start.data.inputs.map((i) => i.name) : []);
  const unknown = (f.allowScriptSecretsOf || []).find((id) => !workspace.collections.some((c) => c && c._id === id));
  if (unknown !== undefined) throw new Error(`--allow-script-secrets-of: no collection has the id "${unknown}"`);

  const warn = (text) => io.stderr.write(`Warning: ${text}\n`);
  for (const note of workspace.notes || []) if (!(note.about === 'environment' && f.environment) && !(note.orGlobals && f.globals)) warn(note.text);
  const environmentJson = f.environment ? await readJsonFile(io, f.environment, 'environment') : chooseEnvironment(workspace, flow, f.env);
  const globalsJson = f.globals ? await readJsonFile(io, f.globals, 'globals') : null;
  const environment = normalizeEnvironment(environmentJson);
  const given = normalizeVariableMap(globalsJson, 'globals');
  const globals = withoutEncrypted({ ...normalizeVariableMap(workspace.globalVariables || {}, 'globals'), ...given });
  // only what the user passed takes the place of a value that cannot be read, never another global of the workspace
  const env = withoutEncrypted(environment.vars, withoutEncrypted(given).vars);
  if (env.count + globals.count > 0) warn(`${env.count + globals.count} secret value(s) are encrypted by the desktop app and were left empty: pass them with --environment or --globals.`);

  // a connection that is not complete must not keep a flow that does not use it from running
  const databases = [];
  for (const db of Array.isArray(workspace.databases) ? workspace.databases : []) {
    try { databases.push(...normalizeDatabases([db])); } catch (e) { warn(`the database connection "${(db && db.name) || '?'}" is left out: ${e.message}`); }
  }
  const customCAs = f.caCert ? await readTextFile(io, f.caCert, 'CA certificate') : '';
  const rawTimeout = parseInt(f.timeout, 10);
  setExecutorConfig({
    followRedirects: true,
    requestTimeout: Number.isNaN(rawTimeout) ? DEFAULT_REQUEST_TIMEOUT : Math.max(0, rawTimeout),
    sslVerification: f.sslVerification !== false,
    tlsExceptions: parseHostPatterns(f.insecureHost, '--insecure-host') || [],
    proxyEnabled: !!(f.httpProxy || f.httpsProxy),
    httpProxy: f.httpProxy || '',
    httpsProxy: f.httpsProxy || '',
    noProxy: f.proxyBypass || '',
    customCAs,
    clientCertificates: [],
  });

  const meta = workspace.globalVariableMeta && typeof workspace.globalVariableMeta === 'object' ? workspace.globalVariableMeta : {};
  const secretGlobals = Object.keys(meta).filter((key) => meta[key] && meta[key].secret === true);
  // those of a collection are for its own requests, as with "apilix run"
  const secretKeys = f.allowScriptSecrets ? [] : Object.fromEntries(workspace.collections.filter((c) => c && typeof c._id === 'string').map((c) => [c._id, (f.allowScriptSecretsOf || []).includes(c._id) ? [] : [...new Set([...secretVariableNames(environmentJson, globalsJson, c), ...secretGlobals])]]));
  // a script that goes by no collection: kept from every secret, even those the collections may read (a block can copy them into the flow)
  if (!f.allowScriptSecrets && hasLooseScript(flow, flows)) secretKeys[''] = [...new Set([...[{}, ...workspace.collections].flatMap((c) => secretVariableNames(environmentJson, globalsJson, c || {})), ...secretGlobals])];
  const callsAi = liveAiBlock(flow, flows) !== null;
  // what scripts may read is still kept from the AI
  const hiddenKeys = callsAi ? [...new Set([...[{}, ...workspace.collections].flatMap((c) => secretVariableNames(environmentJson, globalsJson, c || {})), ...secretGlobals])] : [];
  // each query brings the variables of the moment
  const sqlApi = createCliDbQueryFn(databases);
  const mongoApi = createCliMongoQueryFn(databases);
  const chalk = new Chalk.Instance({ level: f.color === false || !io.stderr.isTTY ? 0 : 1 });
  const runState = { paused: false, stopped: false };
  const cleans = [flow, ...subFlows(flow, flows).flows].some((x) => (Array.isArray(x.nodes) ? x.nodes : []).some((n) => n && n.type === 'cleanup'));
  let lastSignal = -Infinity;
  const onSignal = () => {
    // npm hands on the signal the terminal already sent: one Ctrl+C comes twice
    const now = performance.now();
    if (now - lastSignal < 1000) return;
    lastSignal = now;
    if (cleans ? runState.cut : runState.stopped) process.exit(130);
    stopFlow(runState);
    if (cleans) io.stderr.write(!runState.cut ? 'Stopping: the cleanup of the flow still runs. Press Ctrl+C again to stop it too.\n' : 'Stopping the cleanup.\n');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const prepared = prepareFlowRun({
      flow,
      flows,
      collections: workspace.collections,
      ...(f.environment || f.env !== undefined ? {} : { environments: workspace.environments || [] }),
      environment: env.vars,
      globals: globals.vars,
      collectionVariables: workspace.collectionVariables || {},
      inputs,
      schemas: workspace.responseSchemas || [],
      schemaMode: f.schemaMode,
      secretKeys,
      ...(callsAi ? { hiddenKeys, ...flowAi(f, io) } : {}),
      allowedDomains: flowDomains(workspace, parseHostPatterns(f.allowDomain, '--allow-domain')),
      databases,
      dbQueryFn: sqlApi.query,
      dbMongoQueryFn: mongoApi.mongoQuery,
    });
    const start = prepared.flow.nodes.find((n) => n.type === 'start');
    const unknown = Object.keys(inputs).filter((name) => !start.data.inputs.some((i) => i.name === name));
    if (unknown.length > 0) throw new Error(`The flow has no input named ${unknown.map((n) => `"${n}"`).join(', ')}`);

    const startedAt = new Date().toISOString();
    const onEvent = (event, told) => {
      if (event === 'step-end') io.stderr.write(`${formatStep(told, chalk)}\n`);
      if (event === 'row-start') io.stderr.write(`Row ${told.row} of ${data.rows.length}\n`);
      if (event === 'row-end') io.stderr.write(`${formatOutcome(told, `${prepared.flow.name}, row ${told.row}`, chalk)}\n\n`);
    };
    const { ranMs: _ranMs, ...run } = data ? await executeFlowDataRun(prepared, data, { runState, onEvent, bail: f.bail === true, ...(f.reporter === 'json' ? {} : { maxKeptBodies: 0 }) }) : await executePreparedFlowRun(prepared, { runState, onEvent, hideAsked: f.hideSecretInputs === true });
    void _ranMs;
    const steps = data ? run.rows.flatMap((row) => row.steps) : run.steps;
    const notes = [...new Set(steps.flatMap((s) => [...(s.notes || []), ...((s.result && s.result.warnings) || [])].map((n) => `${s.label}: ${n}`)))];
    for (const note of notes) io.stderr.write(`  ! ${note}\n`);
    const untrusted = new Map(steps.flatMap((s) => (s.result && s.result.untrustedHosts) || []).map((h) => [h.host, h.reason]));
    if (untrusted.size > 0) io.stderr.write(certificateHint(untrusted));
    io.stderr.write(`${formatOutcome(run, prepared.flow.name, chalk)}\n`);
    if (run.ai && run.ai.calls > 0) io.stderr.write(`AI: ${run.ai.calls} call${run.ai.calls === 1 ? '' : 's'} (${run.ai.inputTokens} input / ${run.ai.outputTokens} output tokens)\n`);
    if (f.reporter === 'json' && steps.some((s) => s.bodyDropped)) warn('the responses are too large to be all in the report: those of some rows are left out.');
    // the report says which values each row had
    if (data) for (const row of run.rows) row.data = Object.fromEntries(data.columns.map((name, i) => [name, data.rows[row.row - 1][i]]).filter(([, value]) => value !== null));

    if (f.reporter !== 'table') {
      const content = f.reporter === 'junit'
        ? `${buildFlowJUnitReport({ flowName: prepared.flow.name, run })}\n`
        : `${JSON.stringify({ schemaVersion: 1, tool: 'apilix', kind: 'flow', version: pkg.version, flow: { id: flow.id, name: prepared.flow.name }, environmentName: environment.name, startedAt, finishedAt: new Date().toISOString(), ...run }, null, 2)}\n`;
      if (f.out) await writeOutputFile(resolvePath(io, f.out), content);
      else io.stdout.write(content);
    }
    return run.status === 'passed' ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    // a query that a block no longer waits for can hold its connection as long as the server wants
    let stuck;
    const closed = await Promise.race([sqlApi.closeAll().then(() => mongoApi.closeAll()).then(() => true), new Promise((done) => { stuck = setTimeout(done, 3000, false); })]);
    clearTimeout(stuck);
    if (!closed && io.stdout === process.stdout) setTimeout(() => process.stdout.write('', () => process.exit()), 200).unref(); // once the report is written
  }
}

async function runLoadCommand(args, io) {
  const l = args.load;
  const reporter = ['table', 'json', 'html', 'all'].includes(l.reporter) ? l.reporter : null;
  if (!reporter) throw new Error('Reporter must be one of: table, json, html, all');
  if (!['dark', 'light', 'auto'].includes(l.reportTheme)) throw new Error(`Invalid --report-theme "${l.reportTheme}": expected dark, light or auto`);
  if (reporter === 'all' && !l.outDir) throw new Error('The --out-dir option is required when --reporter all is used');
  if (l.out && l.outDir) throw new Error('Use either --out or --out-dir, not both');
  if (l.out && reporter === 'all') throw new Error('The --out option only supports a single reporter; use --out-dir for reporter=all');
  if (reporter === 'table' && (l.out || l.outDir)) throw new Error('The table reporter writes to the terminal only; choose json, html or all to write a file');
  if (l.folder !== undefined && l.request !== undefined) throw new Error('Use either --folder or --request, not both');
  if (l.csv && l.data) throw new Error('Use either --csv or --data, not both');

  let profile;
  if (l.steps !== undefined) {
    if (l.ramp !== undefined || l.users !== undefined || l.duration !== undefined) throw new Error('--steps sets the users and the duration of each step: do not combine it with --users, --duration or --ramp');
    profile = { type: 'steps', steps: parseSteps(l.steps) };
  } else if (l.ramp !== undefined) {
    profile = { type: 'ramp', users: l.users === undefined ? '10' : l.users, ramp: l.ramp, duration: l.duration === undefined ? '30s' : l.duration };
  } else {
    profile = { type: 'constant', users: l.users === undefined ? '10' : l.users, duration: l.duration === undefined ? '30s' : l.duration };
  }

  const collection = normalizeCollection(await readJsonFile(io, l.collectionPath, 'collection'));
  const environmentJson = l.environment ? await readJsonFile(io, l.environment, 'environment') : null;
  const globalsJson = l.globals ? await readJsonFile(io, l.globals, 'globals') : null;
  const environment = normalizeEnvironment(environmentJson);
  const globals = normalizeVariableMap(globalsJson, 'globals');
  const collectionVarsJson = l.collectionVars ? await readJsonFile(io, l.collectionVars, 'collection variables') : null;
  const collectionVariables = normalizeVariableMap(collectionVarsJson, 'collection variables');
  const csvText = l.csv ? await readTextFile(io, l.csv, 'csv') : null;
  let jsonRows = null;
  if (l.data) {
    try {
      jsonRows = JSON.parse(await readTextFile(io, l.data, 'data'));
      if (!Array.isArray(jsonRows)) throw new Error('must be an array of objects');
    } catch (e) { throw new Error(`Invalid JSON data file: ${e.message}`); }
  }
  const selected = selectLoadItems(collection.item, { folder: l.folder, request: l.request });
  if (!selected || selected.length === 0) throw new Error(l.folder !== undefined ? `Folder "${l.folder}" not found or empty` : `Request "${l.request}" not found`);

  const rawTimeout = parseInt(l.timeout, 10);
  if (l.caCert && l.sslVerification === false) io.stderr.write('Warning: --ca-cert has no effect with --no-ssl-verification.\n');
  const customCAs = l.caCert ? await readTextFile(io, l.caCert, 'CA certificate') : '';
  setExecutorConfig({
    followRedirects: true,
    requestTimeout: Number.isNaN(rawTimeout) ? DEFAULT_REQUEST_TIMEOUT : Math.max(0, rawTimeout),
    sslVerification: l.sslVerification !== false,
    tlsExceptions: parseHostPatterns(l.insecureHost, '--insecure-host') || [],
    proxyEnabled: !!(l.httpProxy || l.httpsProxy),
    httpProxy: l.httpProxy || '',
    httpsProxy: l.httpsProxy || '',
    noProxy: l.proxyBypass || '',
    customCAs,
    clientCertificates: [],
  });

  const payload = {
    collection: { ...collection, item: selected },
    allCollectionItems: collection.item,
    environment: environment.vars,
    collectionVariables,
    globals,
    secretKeys: l.allowScriptSecrets ? [] : secretVariableNames(environmentJson, globalsJson, collectionVarsJson, collection),
    allowedDomains: parseHostPatterns(l.allowDomain, '--allow-domain'),
    cookies: {},
    delay: Math.max(0, parseInt(l.delay, 10) || 0),
    conditionalExecution: true,
    schemaMode: 'warn',
    mockBase: null,
    profile,
    noScripts: l.scripts === false,
    abortErrorRatePct: l.abortErrorRate,
    thresholds: { p95Ms: l.budgetP95Ms, maxMs: l.budgetMaxMs, maxErrorRatePct: l.maxErrorRate },
  };

  const hooks = io.load || {};
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  if (!hooks.noSignals) { process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal); }
  let lastPrinted = -1;
  const onProgress = l.progress === false ? undefined : (s) => {
    const slot = Math.floor(s.elapsedMs / 5000);
    if (slot !== lastPrinted && s.elapsedMs >= 1000) { lastPrinted = slot; io.stderr.write(`${formatProgress(s)}\n`); }
  };

  let report;
  try {
    report = await runLoad(payload, { confirmLarge: l.allowLarge === true, confirmHosts: l.iOwnThisTarget === true, signal: controller.signal, onProgress, csvText, jsonRows });
  } catch (e) {
    if (e instanceof LoadGuardError) {
      io.stderr.write(`${e.message}.\n`);
      io.stderr.write(e.code === 'limits' ? 'Add --allow-large to run it anyway.\n' : 'Add --i-own-this-target to confirm.\n');
      return 2;
    }
    if (e instanceof LoadInputError) throw new Error(e.message);
    throw e;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  // the table is the output of the table reporter: stdout, so it can be redirected; with a file reporter it stays on stderr
  (reporter === 'table' ? io.stdout : io.stderr).write(`${formatLoadSummary(report)}\n`);
  if (report.untrustedHosts) io.stderr.write(certificateHint(report.untrustedHosts.map(h => [h.host, h.reason])));
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const html = () => buildLoadReportHtml(report, { theme: l.reportTheme });
  if (reporter === 'json' || reporter === 'html') {
    const content = reporter === 'json' ? json : html();
    if (l.out) {
      const target = resolvePath(io, l.out);
      if (target === resolvePath(io, l.collectionPath)) throw new Error('--out is the collection file; refusing to overwrite it');
      await writeOutputFile(target, content);
      io.stderr.write(`${reporter.toUpperCase()} report written to ${target}\n`);
    } else {
      io.stdout.write(content);
    }
  } else if (reporter === 'all') {
    const dir = resolvePath(io, l.outDir);
    await writeOutputFile(path.join(dir, 'load-report.json'), json);
    await writeOutputFile(path.join(dir, 'load-report.html'), html());
    io.stderr.write(`Reports written to ${dir}\n`);
  }

  if (report.stopReason === 'circuit-breaker' || report.stopReason === 'unconfirmed-host' || report.stopReason === 'error') return 1;
  if (report.thresholds && !report.thresholds.passed) return 3;
  return 0;
}

async function runReport(args, io) {
  const r = args.report;
  if (!['dark', 'light', 'auto'].includes(r.theme)) throw new Error(`Invalid --theme "${r.theme}": expected dark, light or auto`);
  const text = await readTextFile(io, r.reportPath, 'report');
  const report = parseReport(text, 'run');
  const html = buildHtmlReport(report, { theme: r.theme, includeCredentials: r.includeCredentials });
  if (r.outPath) {
    const target = resolvePath(io, r.outPath);
    if (target === resolvePath(io, r.reportPath)) throw new Error('--out is the input report; refusing to overwrite it');
    await writeOutputFile(target, html);
    io.stderr.write(`HTML report written to ${target}\n`);
  } else {
    io.stdout.write(html);
  }
  return 0;
}

/**
 * `apilix mcp [flags]`: Model Context Protocol server over stdio (implemented in @apilix/mcp,
 * loaded lazily so a CLI build without it still works for run/docs).
 */
async function runMcpCommand(argv, io) {
  let mcp;
  try {
    mcp = io.loadMcp ? io.loadMcp() : require('@apilix/mcp');
  } catch (e) {
    // Only "the @apilix/mcp package itself is absent" means "not in this build"; a failure inside it (a missing
    // dependency, a syntax error...) is a real bug and must surface instead of being masked.
    const firstLine = String((e && e.message) || '').split('\n')[0];
    if (!(e && e.code === 'MODULE_NOT_FOUND' && /['"]@apilix\/mcp['"]/.test(firstLine))) throw e;
    io.stderr.write('Error: MCP support is not available in this build of the CLI\n');
    return 2;
  }
  const code = await mcp.runMcp(argv, { cwd: io.cwd, stdin: io.stdin, stdout: io.stdout, stderr: io.stderr });
  if (io.stdout === process.stdout && code !== 0) setTimeout(() => process.exit(code), 50).unref();
  // Keep-alive sockets opened by runs must not delay the exit once the client closed stdin.
  else if (io.stdout === process.stdout) setTimeout(() => process.exit(0), 200).unref();
  return code;
}

async function runCli(argv, ioOverrides = {}) {
  const io = createIo(ioOverrides);
  let closeDbResources = async () => {};

  if (Array.isArray(argv) && argv[0] === 'mcp') {
    return runMcpCommand(argv.slice(1), io);
  }

  try {
    const args = parseArgs(argv, io);
    if (args.help || !args.command) {
      if (!args.helpRendered) io.stdout.write(`${usage()}\n`);
      return 0;
    }

    if (args.command === 'docs') {
      return await runDocs(args, io);
    }

    if (args.command === 'compare') {
      return await runCompare(args, io);
    }

    if (args.command === 'coverage') {
      return await runCoverage(args, io);
    }

    if (args.command === 'conformance') {
      return await runConformanceCommand(args, io);
    }

    if (args.command === 'spec-diff') {
      return await runSpecDiffCommand(args, io);
    }

    if (args.command === 'flaky') {
      return await runFlaky(args, io);
    }

    if (args.command === 'monitor') {
      return await runMonitorCommand(args, io);
    }

    if (args.command === 'load') {
      return await runLoadCommand(args, io);
    }

    if (args.command === 'flow') {
      return await runFlowCommand(args, io);
    }

    if (args.command === 'report') {
      return await runReport(args, io);
    }

    if (args.command !== 'run') {
      throw new Error(`Unknown command: ${args.command}`);
    }

    if (!args.collectionPath) {
      throw new Error('The collection path is required');
    }

    if (!['off', 'warn', 'strict'].includes(args.schemaMode || 'warn')) {
      throw new Error(`Invalid --schema-mode "${args.schemaMode}": expected off, warn or strict`);
    }

    const rawSchemaTimeout = args.schemaTimeout !== undefined ? args.schemaTimeout : (io.env || {}).APILIX_SCHEMA_TIMEOUT_MS;
    if (rawSchemaTimeout !== undefined && rawSchemaTimeout !== '') {
      if (!/^\d+$/.test(String(rawSchemaTimeout).trim())) {
        throw new Error(`Invalid schema timeout "${rawSchemaTimeout}": expected a number of milliseconds`);
      }
      const n = Number(rawSchemaTimeout);
      if (n < 100 || n > 10000) {
        throw new Error(`Invalid schema timeout "${rawSchemaTimeout}": expected between 100 and 10000 ms`);
      }
      setSchemaValidationTimeoutMs(n);
    } else {
      setSchemaValidationTimeoutMs(undefined); // default; also resets a value left by an earlier in-process run
    }

    if ((args.schemaMode || 'warn') !== 'off' && !schemaTimeoutWarningShown) {
      const timeoutWarning = getSchemaTimeoutWarning();
      if (timeoutWarning) {
        schemaTimeoutWarningShown = true;
        io.stderr.write(`Warning: ${timeoutWarning}\n`);
      }
    }

    const reporter = ensureReporter(args.reporter);
    if (reporter === 'all' && !args.outDir) {
      throw new Error('The --out-dir option is required when --reporter all is used');
    }
    if (args.outPath && args.outDir) {
      throw new Error('Use either --out or --out-dir, not both');
    }
    if (args.outPath && reporter === 'all') {
      throw new Error('The --out option only supports a single reporter; use --out-dir for reporter=all');
    }
    if (reporter === 'table' && (args.outPath || args.outDir)) {
      throw new Error('The table reporter writes to terminal only; remove --out/--out-dir or choose json, junit, html or all');
    }

    const collectionJson = await readJsonFile(io, args.collectionPath, 'collection');
    const environmentJson = args.environmentPath
      ? await readJsonFile(io, args.environmentPath, 'environment')
      : null;
    const globalsJson = args.globalsPath
      ? await readJsonFile(io, args.globalsPath, 'globals')
      : null;
    const collectionVarsJson = args.collectionVarsPath
      ? await readJsonFile(io, args.collectionVarsPath, 'collection variables')
      : null;
    const databasesJson = args.databasesPath
      ? await readJsonFile(io, args.databasesPath, 'databases')
      : null;
    if (args.csvPath && args.dataPath) {
      throw new Error('Use either --csv or --data, not both');
    }
    if (args.dataSourcePath && (args.csvPath || args.dataPath || args.rerunFailedPath)) {
      throw new Error('--data-source cannot be combined with --csv, --data or --rerun-failed');
    }
    if (args.rerunFailedPath && (args.csvPath || args.dataPath || args.iterations !== undefined)) {
      throw new Error('--rerun-failed reuses the data of the previous run: do not combine it with --csv, --data or --iterations');
    }
    const csvText = args.csvPath
      ? await readTextFile(io, args.csvPath, 'csv')
      : null;
    let jsonRows = null;
    if (args.dataPath) {
      const dataText = await readTextFile(io, args.dataPath, 'data');
      try {
        const parsed = JSON.parse(dataText);
        if (!Array.isArray(parsed)) throw new Error('must be an array of objects');
        jsonRows = parsed;
      } catch (e) {
        throw new Error(`Invalid JSON data file: ${e.message}`);
      }
    }

    const collection = normalizeCollection(collectionJson);
    const environment = normalizeEnvironment(environmentJson);

    let presetPlan = null;
    if (args.presetRef !== undefined) {
      if (args.rerunFailedPath) throw new Error('--preset and --rerun-failed cannot be combined');
      presetPlan = planPreset(collection, args.presetRef, args.cliSet || new Set());
      Object.assign(args, presetPlan.args);
      for (const warning of presetPlan.warnings) io.stderr.write(`Warning: ${warning}\n`);
    }

    let tagPlan = null;
    if (args.tags !== undefined || args.excludeTags !== undefined) {
      if (args.rerunFailedPath) throw new Error('--tag/--exclude-tag and --rerun-failed cannot be combined');
      tagPlan = planTags(collection, args.tags, args.excludeTags, presetPlan);
    }
    const selection = tagPlan || (presetPlan && presetPlan.items ? presetPlan : null);

    let rerun = null;
    if (args.rerunFailedPath) {
      rerun = planRerun(await readTextFile(io, args.rerunFailedPath, 'rerun-failed report'), collection);
      for (const warning of rerun.warnings) io.stderr.write(`Warning: ${warning}\n`);
      if (rerun.nothingToRerun) {
        io.stderr.write('Nothing to re-run: the report has no failed request.\n');
        return 0;
      }
      jsonRows = rerun.jsonRows;
    }
    const globals = normalizeVariableMap(globalsJson, 'globals');
    const collectionVariables = normalizeVariableMap(collectionVarsJson, 'collection variables');
    const databases = normalizeDatabases(databasesJson);

    const baseRuntimeVars = {
      ...environment.vars,
      ...collectionVariables,
      ...globals,
    };
    const sqlApi = createCliDbQueryFn(databases, baseRuntimeVars);
    const mongoApi = createCliMongoQueryFn(databases, baseRuntimeVars);
    closeDbResources = async () => {
      await sqlApi.closeAll();
      await mongoApi.closeAll();
    };

    const customCAsText = args.caCertPath
      ? await readTextFile(io, args.caCertPath, 'CA certificate')
      : '';

    if (!!args.clientCertPath !== !!args.clientKeyPath) {
      throw new Error('--client-cert and --client-key must be used together');
    }
    const clientCertText = args.clientCertPath
      ? await readTextFile(io, args.clientCertPath, 'client certificate')
      : '';
    const clientKeyText = args.clientKeyPath
      ? await readTextFile(io, args.clientKeyPath, 'client key')
      : '';

    if (customCAsText && args.sslVerification === false) {
      io.stderr.write('Warning: --ca-cert has no effect on HTTP requests with --no-ssl-verification (database connections always trust it).\n');
    }

    const rawTimeout = parseInt(args.timeout, 10);
    const timeout = Number.isNaN(rawTimeout) ? DEFAULT_REQUEST_TIMEOUT : Math.max(0, rawTimeout);
    setExecutorConfig({
      followRedirects: args.followRedirects !== false,
      requestTimeout: timeout,
      sslVerification: args.sslVerification !== false,
      tlsExceptions: parseHostPatterns(args.insecureHosts, '--insecure-host') || [],
      ...(args.maxChildDepth !== undefined ? { maxChildDepth: parseChildDepth(args.maxChildDepth) } : {}),
      proxyEnabled: !!(args.httpProxy || args.httpsProxy),
      httpProxy: args.httpProxy || '',
      httpsProxy: args.httpsProxy || '',
      noProxy: args.proxyBypass || '',
      customCAs: customCAsText,
      clientCertificates: clientCertText ? [{
        host: args.clientCertHost || '*',
        cert: clientCertText,
        key: clientKeyText,
        passphrase: args.clientKeyPassphrase || undefined,
        enabled: true,
      }] : [],
    });

    const budgets = normalizeBudgets({ maxMs: args.budgetMaxMs, p95Ms: args.budgetP95Ms });

    const payload = {
      collection: selection ? { ...collection, item: selection.items } : collection,
      environment: environment.vars,
      collectionVariables,
      globals,
      secretKeys: args.allowScriptSecrets ? [] : secretVariableNames(environmentJson, globalsJson, collectionVarsJson, collection),
      allowedDomains: parseHostPatterns(args.allowDomains, '--allow-domain'),
      cookies: {},
      delay: Math.max(0, parseInt(args.delay, 10) || 0),
      iterations: Math.max(1, parseInt(args.iterations, 10) || 1),
      executeChildRequests: args.executeChildRequests === true,
      conditionalExecution: args.conditionalExecution !== false,
      bail: args.bail === true,
      schemaMode: args.schemaMode || 'warn',
      maxRetries: Math.max(0, Math.min(10, parseInt(args.maxRetries, 10) || 0)),
      retryDelay: (() => { const d = parseInt(args.retryDelay, 10); return Math.max(0, Number.isNaN(d) ? 1000 : d); })(),
      retryBackoff: args.retryBackoff === 'exponential' ? 'exponential' : 'fixed',
      retryOn: ['failures', 'errors', 'both'].includes(args.retryOn) ? args.retryOn : 'both',
      allCollectionItems: selection ? selection.allItems : collection.item,
      ...(rerun ? { only: rerun.only, iterationNumbers: rerun.iterationNumbers } : {}),
      ...(budgets ? { budgets } : {}),
      mockBase: null,
      mongoConnections: {},
      databases,
      dbQueryFn: sqlApi.query,
      dbMongoQueryFn: mongoApi.mongoQuery,
    };

    if (args.mongoUri) {
      payload.mongoConnections.__cli = {
        uri: args.mongoUri,
        database: args.mongoDb || '',
      };
      const applyMongoOverrides = (items) => {
        for (const item of (items || [])) {
          if (item.item) {
            applyMongoOverrides(item.item);
            continue;
          }
          if (item.request?.requestType === 'mongodb' || item.request?.mongodb) {
            item.request = item.request || {};
            item.request.requestType = 'mongodb';
            item.request.mongodb = item.request.mongodb || {};
            item.request.mongodb.connection = { mode: 'named', connectionId: '__cli' };
            if (args.mongoDb) item.request.mongodb.database = args.mongoDb;
          }
        }
      };
      applyMongoOverrides(payload.collection.item);
      applyMongoOverrides(payload.allCollectionItems);
    }

    if (args.dataSourcePath) {
      // read last, once every input is validated: a database that is down is not a usage mistake
      const source = await readJsonFile(io, args.dataSourcePath, 'data source');
      let read;
      try {
        read = await readDataSource(source, databases, baseRuntimeVars, mongoApi, resolveDatabaseConfigTemplates);
      } catch (e) {
        const wrapped = new Error(`Data source: ${e && e.message ? e.message : e}`);
        wrapped.skipUsage = true;
        throw wrapped;
      }
      jsonRows = read.rows;
      if (read.truncated) io.stderr.write(`${read.limitChosen ? 'Note' : 'Warning'}: the data source has more rows than its limit: this run uses the first ${read.rows.length}.\n`);
    }
    const startedAt = new Date().toISOString();
    const prepared = prepareCollectionRun(payload, { csvText, jsonRows });
    const run = await executePreparedCollectionRun(prepared);
    const finishedAt = new Date().toISOString();
    const summary = summarizeRun(run.iterations);
    const budgetResult = budgets ? evaluateBudgets(run.iterations, budgets) : undefined;

    const table = buildSummaryTable(run.iterations, args.color !== false, io.stderr);
    io.stderr.write(`${table}\n`);

    // Surface per-request warnings (unsupported auth, formdata file fields, etc.)
    const runWarnings = [];
    for (const iter of run.iterations || []) {
      for (const result of iter.results || []) {
        for (const w of result.warnings || []) {
          if (!runWarnings.includes(w)) runWarnings.push(w);
        }
      }
    }
    if (runWarnings.length > 0) {
      io.stderr.write(`\nWarnings (${runWarnings.length}):\n`);
      for (const w of runWarnings) io.stderr.write(`  ! ${w}\n`);
      io.stderr.write('\n');
    }

    const untrusted = new Map((run.iterations || []).flatMap(iter => (iter.results || []).flatMap(r => r.untrustedHosts || [])).map(h => [h.host, h.reason]));
    if (untrusted.size > 0) io.stderr.write(certificateHint(untrusted));

    const jsonReport = buildJsonReport({
      version: pkg.version,
      runId: run.runId,
      startedAt,
      finishedAt,
      collectionName: collection.info.name,
      environmentName: environment.name,
      summary,
      iterations: run.iterations,
      errors: run.errors,
      stopped: run.stopped,
      budgets: budgetResult,
      config: {
        collectionPath: path.relative(io.cwd, resolvePath(io, args.collectionPath)),
        environmentPath: args.environmentPath ? path.relative(io.cwd, resolvePath(io, args.environmentPath)) : null,
        globalsPath: args.globalsPath ? path.relative(io.cwd, resolvePath(io, args.globalsPath)) : null,
        collectionVarsPath: args.collectionVarsPath ? path.relative(io.cwd, resolvePath(io, args.collectionVarsPath)) : null,
        databasesPath: args.databasesPath ? path.relative(io.cwd, resolvePath(io, args.databasesPath)) : null,
        csvPath: args.csvPath ? path.relative(io.cwd, resolvePath(io, args.csvPath)) : null,
        dataPath: args.dataPath ? path.relative(io.cwd, resolvePath(io, args.dataPath)) : null,
        ...(presetPlan ? { preset: presetPlan.preset.name } : {}),
        ...(tagPlan ? { tags: tagPlan.filter.include, excludeTags: tagPlan.filter.exclude } : {}),
        ...(rerun ? { rerunOf: rerun.rerunOf || null, rerunFailedPath: path.relative(io.cwd, resolvePath(io, args.rerunFailedPath)) } : {}),
        maxRetries: payload.maxRetries,
        retryDelay: payload.retryDelay,
        retryBackoff: payload.retryBackoff,
        retryOn: payload.retryOn,
        iterations: payload.iterations,
        delay: payload.delay,
        executeChildRequests: payload.executeChildRequests,
        conditionalExecution: payload.conditionalExecution,
        schemaMode: payload.schemaMode,
        timeout,
        followRedirects: args.followRedirects !== false,
        sslVerification: args.sslVerification !== false,
        ...(args.insecureHosts?.length ? { insecureHosts: args.insecureHosts } : {}),
        caCertPath:     args.caCertPath     ? path.relative(io.cwd, resolvePath(io, args.caCertPath))     : null,
        clientCertPath: args.clientCertPath ? path.relative(io.cwd, resolvePath(io, args.clientCertPath)) : null,
        clientKeyPath:  args.clientKeyPath  ? path.relative(io.cwd, resolvePath(io, args.clientKeyPath))  : null,
      },
    });

    const junitReport = buildJUnitReport({
      collectionName: collection.info.name,
      iterations: run.iterations,
      errors: run.errors,
    });

    const htmlOptions = { theme: args.reportTheme, includeCredentials: args.includeCredentials === true };

    if (reporter === 'json') {
      const content = `${JSON.stringify(jsonReport, null, 2)}\n`;
      if (args.outPath) {
        await writeOutputFile(resolvePath(io, args.outPath), content);
      } else if (args.outDir) {
        await writeOutputFile(path.join(resolvePath(io, args.outDir), 'apilix-run.json'), content);
      } else {
        io.stdout.write(content);
      }
    } else if (reporter === 'junit') {
      if (args.outPath) {
        await writeOutputFile(resolvePath(io, args.outPath), `${junitReport}\n`);
      } else if (args.outDir) {
        await writeOutputFile(path.join(resolvePath(io, args.outDir), 'apilix-run.junit.xml'), `${junitReport}\n`);
      } else {
        io.stdout.write(`${junitReport}\n`);
      }
    } else if (reporter === 'html') {
      const html = buildHtmlReport(jsonReport, htmlOptions);
      if (args.outPath) {
        await writeOutputFile(resolvePath(io, args.outPath), html);
      } else if (args.outDir) {
        await writeOutputFile(path.join(resolvePath(io, args.outDir), 'apilix-run.html'), html);
      } else {
        io.stdout.write(html);
      }
    } else if (reporter === 'all') {
      const outDir = resolvePath(io, args.outDir);
      await writeOutputFile(path.join(outDir, 'apilix-run.json'), `${JSON.stringify(jsonReport, null, 2)}\n`);
      await writeOutputFile(path.join(outDir, 'apilix-run.junit.xml'), `${junitReport}\n`);
      await writeOutputFile(path.join(outDir, 'apilix-run.html'), buildHtmlReport(jsonReport, htmlOptions));
    }

    io.stderr.write(
      `Run complete: ${summary.requests} requests, ${summary.passed} passed, ${summary.failed} failed, ${summary.errors} request errors${run.errors.length ? `, ${run.errors.length} run errors` : ''}${summary.schemaWarnings ? `, ${summary.schemaWarnings} schema warning${summary.schemaWarnings === 1 ? '' : 's'}` : ''}.\n`
    );

    if (budgetResult) {
      const parts = [];
      if (budgetResult.maxMs !== undefined) parts.push(`${budgetResult.maxBreaches.length} request(s) above ${budgetResult.maxMs} ms`);
      if (budgetResult.p95Ms !== undefined) parts.push(`p95 ${budgetResult.p95ValueMs === undefined ? 'n/a' : `${Math.round(budgetResult.p95ValueMs)} ms`} (budget ${budgetResult.p95Ms} ms${budgetResult.p95Breached ? ', exceeded' : ''})`);
      io.stderr.write(`Budgets: ${parts.join(', ')}.\n`);
    }

    return buildExitCode(summary, run.errors, budgetResult ? budgetResult.p95Breached : false);
  } catch (error) {
    io.stderr.write(`Error: ${error.message}\n`);
    if (!error.skipUsage) io.stderr.write(`${usage()}\n`);
    return 2;
  } finally {
    await closeDbResources();
  }
}

module.exports = {
  runCli,
  parseArgs,
  usage,
  buildSummaryTable,
};
