'use strict';

const express = require('express');
const cors = require('cors');
const { LOOPBACK, bindAddresses, hostCheck, hostGuard, accessToken, listenAll, privateNetworkAccess } = require('./local-access');
const multer = require('multer');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const {
  executeRequest, setExecutorConfig,
  prepareCollectionRun, executePreparedCollectionRun, executePreparedFlowRun, InputError,
  refreshOAuth2Token, renewOAuth2Token, latestOAuth2Tokens, exchangeAuthorizationCodeForToken,
  executeMongoIntrospect,
  resolveVariables,
  makeHttpsAgent, buildProxyOption, redirectingConnections,
} = require('@apilix/core');
const { stopFlow } = require('@apilix/core/flow-model');
const dbManager = require('./database-manager');
const { createAiRouter, isAiPath } = require('./ai-routes');
const { createSchemaRouter, isSchemaPath } = require('./schema-routes');
const { unreadableDatabase } = require('@apilix/core/stored-secrets');
const { registerLoadRoutes, takeDataFile } = require('./load-routes');
const { registerFlowRoutes } = require('./flow-routes');
const { registerGrpcRoutes } = require('./grpc-routes');
const { createConformanceRouter } = require('./conformance-routes');
const { loadDataSourceRows, isChosenLimit } = require('@apilix/core/dataset-source');
const { createPoolLeases } = require('@apilix/core/pool-leases');
const { setSchemaValidationTimeoutMs } = require('@apilix/core/schema-guard');
const { createSchemaChecker } = require('@apilix/core/schema-link');
const { createSandbox } = require('@apilix/core/sandbox');

const app = express();
const PORT = process.env.PORT || 3001;

// ─── Mutable server config (updated via POST /api/settings) ──────────────────────────────
const serverConfig = {
  maxChildDepth: 10,
  proxyEnabled: false,
  httpProxy: '',
  httpsProxy: '',
  noProxy: '',
  corsAllowedOrigins: '',
  requestTimeout: 30000,
  followRedirects: true,
  sslVerification: true,
  /** Servers whose certificate is accepted as it is (host:port, host or *.domain). */
  tlsExceptions: [],
  /** PEM-encoded CA certificate(s) to add to the trust store. Only used when the certificate is checked. */
  customCAs: '',
  /** Per-host client certificates for mutual TLS (mTLS). */
  clientCertificates: [],
};

// ─── CORS ─────────────────────────────────────────────────────────────────────
// Only allow localhost origins (all ports) by default.
// Set ALLOWED_ORIGINS to a comma-separated list to customise (e.g. for reverse
// proxies or non-standard ports).
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
  : null; // null → localhost-only heuristic

// ─── Runner pause/resume/stop state ──────────────────────────────────────────

/** @type {Map<string, { paused: boolean, stopped: boolean }>} */
const runStates = new Map();

app.use(hostGuard({ host: process.env.APILIX_HOST, allowedHosts: process.env.APILIX_ALLOWED_HOSTS }));
app.use(privateNetworkAccess()); // before cors: the cors middleware ends the preflight itself
app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (Electron renderer via file://, curl, Postman, …)
    if (!origin) return callback(null, true);
    // Allow explicitly configured origins (env var takes priority)
    if (ALLOWED_ORIGINS && ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    // Allow dynamically configured origins from settings
    if (serverConfig.corsAllowedOrigins) {
      const dynamic = serverConfig.corsAllowedOrigins.split(',').map(o => o.trim()).filter(Boolean);
      if (dynamic.includes(origin)) return callback(null, true);
    }
    // Allow any localhost origin (http or https, any port) when no explicit list is set
    if (!ALLOWED_ORIGINS && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return callback(null, true);
    callback(Object.assign(new Error(`CORS: origin '${origin}' not allowed`), { status: 403 }));
  },
  credentials: true,
}));
// Per-launch access token (set by the desktop app); right after CORS so it precedes every route and parser.
app.use(accessToken(process.env.APILIX_ACCESS_TOKEN));
// /api/ai/* has its own 2 MB parser (see ai-routes.js); a parser mounted here would
// have already consumed the body, so the app-wide 50 MB one skips that prefix.
const _bigJsonParser = express.json({ limit: '50mb' });
app.use((req, res, next) => (isAiPath(req.path) || isSchemaPath(req.path) ? next() : _bigJsonParser(req, res, next)));
app.use(express.urlencoded({ extended: true }));

/**
 * Transport for AI provider calls. Honours the configured proxy and custom CAs,
 * but ALWAYS verifies TLS: the request carries an API key, so neither the app-wide
 * "SSL verification" setting nor the trusted servers apply here.
 */
function getAiTransport(targetUrl) {
  const transport = {};
  const isHttps = /^https:/i.test(targetUrl || '');
  if (isHttps) {
    transport.httpsAgent = makeHttpsAgent(true, serverConfig.customCAs ? { ca: serverConfig.customCAs } : {});
  }
  if (serverConfig.proxyEnabled) {
    const proxyUrl = isHttps ? (serverConfig.httpsProxy || serverConfig.httpProxy) : serverConfig.httpProxy;
    let proxy;
    try { proxy = buildProxyOption(proxyUrl, targetUrl, serverConfig); } catch (e) { throw new (require('@apilix/ai').AiError)('NETWORK', e.message); }
    if (proxy) transport.proxy = proxy;
  }
  return transport;
}

app.use('/api/schemas', createSchemaRouter());
app.use('/api/conformance', createConformanceRouter());
const aiRouter = createAiRouter({ getTransport: getAiTransport, dataDir: process.env.APILIX_DATA_DIR });
app.use('/api/ai', aiRouter);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, fieldSize: 50 * 1024 * 1024, fields: 1, files: 1 } }); // `data` holds the whole run: same limit as the JSON routes
registerLoadRoutes(app, { upload });
registerGrpcRoutes(app, () => serverConfig);

const MONGO_CONNECTION_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const MONGO_RESERVED_CONNECTION_IDS = new Set(['__proto__', 'prototype', 'constructor']);
const MONGO_AUTH_MODES = new Set(['scram', 'x509', 'ldap-plain', 'oidc']);

function normalizeMongoAuthSettings(auth) {
  if (!auth || typeof auth !== 'object') return undefined;
  const normalized = {
    mode: typeof auth.mode === 'string' ? auth.mode.trim() : '',
    username: typeof auth.username === 'string' ? auth.username : undefined,
    password: typeof auth.password === 'string' ? auth.password : undefined,
    authSource: typeof auth.authSource === 'string' ? auth.authSource : undefined,
    oidcAccessToken: typeof auth.oidcAccessToken === 'string' ? auth.oidcAccessToken : undefined,
  };
  if (!normalized.mode) return undefined;
  return normalized;
}

function applyMongoConnectionAuth(config) {
  if (!config || config.type !== 'mongodb') return config;
  const normalizedAuth = normalizeMongoAuthSettings(config.auth);
  if (!normalizedAuth) return config;

  return {
    ...config,
    auth: normalizedAuth,
    connectionUri: applyMongoAuthToUri(config.connectionUri, normalizedAuth),
  };
}

/** The connection a script, a data source or a schedule is about to use. */
function resolveForQuery(config, runtimeVars) {
  const unreadable = unreadableDatabase(config);
  if (unreadable) throw new Error(unreadable);
  return resolveDatabaseConfigTemplates(config, runtimeVars);
}

function resolveDatabaseConfigTemplates(config, runtimeVars) {
  if (!config || typeof config !== 'object') return config;
  const vars = runtimeVars || {};
  const resolved = { ...config };
  const STRING_FIELDS = [
    'host', 'username', 'password', 'database', 'sslCert',
    'connectionUri', 'sslCertPath', 'sslKeyPath', 'sslCAPath',
    'filePath', 'endpoint', 'accessKeyId', 'secretAccessKey',
    'sessionToken', 'serviceName', 'sid', 'connectString',
    'instanceName', 'keyspace',
  ];

  STRING_FIELDS.forEach((field) => {
    if (typeof resolved[field] === 'string') {
      resolved[field] = resolveVariables(resolved[field], vars);
    }
  });

  if (Array.isArray(resolved.contactPoints)) {
    resolved.contactPoints = resolved.contactPoints.map((cp) =>
      (typeof cp === 'string' ? resolveVariables(cp, vars) : cp)
    );
  }

  if (resolved.auth && typeof resolved.auth === 'object') {
    const auth = { ...resolved.auth };
    const authFields = ['mode', 'username', 'password', 'authSource', 'oidcAccessToken'];
    authFields.forEach((field) => {
      if (typeof auth[field] === 'string') {
        auth[field] = resolveVariables(auth[field], vars);
      }
    });
    resolved.auth = auth;
  }

  return applyMongoConnectionAuth(resolved);
}

function isReservedMongoConnectionId(id) {
  return MONGO_RESERVED_CONNECTION_IDS.has(String(id || '').toLowerCase());
}

function isValidMongoConnectionId(id) {
  return typeof id === 'string'
    && MONGO_CONNECTION_ID_RE.test(id)
    && !isReservedMongoConnectionId(id);
}

function isIntegerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validateHttpEndpoint(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateSqliteFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return 'filePath is required';
  if (/\0/.test(filePath)) return 'filePath cannot contain null bytes';
  // Avoid parent-directory traversal style inputs for local filesystem access.
  if (/(^|[\\/])\.\.([\\/]|$)/.test(filePath)) return 'filePath cannot contain parent directory traversal (..)';
  return null;
}

function validateDatabaseConfig(config, requireId = false) {
  const unreadable = unreadableDatabase(config);
  if (unreadable) return unreadable;
  if (!config || typeof config !== 'object') return 'Invalid database config';
  if (requireId) {
    if (typeof config._id !== 'string' || !config._id.trim()) return 'Missing required fields: _id, type';
  }
  if (typeof config.type !== 'string') return 'Missing required field: type';

  if (config.connectionTimeout !== undefined && !isIntegerInRange(config.connectionTimeout, 100, 120000)) {
    return 'connectionTimeout must be an integer between 100 and 120000';
  }
  if (config.queryTimeout !== undefined && !isIntegerInRange(config.queryTimeout, 100, 600000)) {
    return 'queryTimeout must be an integer between 100 and 600000';
  }
  if (config.maxConnections !== undefined && !isIntegerInRange(config.maxConnections, 1, 50)) {
    return 'maxConnections must be an integer between 1 and 50';
  }

  if (config.type === 'mysql' || config.type === 'postgres') {
    if (typeof config.host !== 'string' || !config.host.trim()) return 'host is required';
    if (!isIntegerInRange(config.port, 1, 65535)) return 'port must be an integer between 1 and 65535';
    if (typeof config.username !== 'string' || !config.username.trim()) return 'username is required';
    if (typeof config.database !== 'string' || !config.database.trim()) return 'database is required';
  }

  if (config.type === 'mongodb') {
    if (typeof config.connectionUri !== 'string' || !config.connectionUri.trim()) {
      return 'connectionUri is required';
    }
    if (!validateMongoUri(config.connectionUri)) {
      return 'connectionUri must use the mongodb:// or mongodb+srv:// scheme';
    }
    if (config.auth !== undefined) {
      if (!config.auth || typeof config.auth !== 'object') {
        return 'auth must be an object when provided';
      }
      if (config.auth.mode !== undefined) {
        if (typeof config.auth.mode !== 'string' || !MONGO_AUTH_MODES.has(config.auth.mode)) {
          return `auth.mode must be one of: ${Array.from(MONGO_AUTH_MODES).join(', ')}`;
        }
      }
    }
  }

  if (config.type === 'sqlite') {
    return validateSqliteFilePath(config.filePath);
  }

  if (config.type === 'redis') {
    if (config.connectionUri !== undefined) {
      if (typeof config.connectionUri !== 'string' || !config.connectionUri.trim()) {
        return 'connectionUri must be a non-empty string when provided';
      }
    } else {
      if (typeof config.host !== 'string' || !config.host.trim()) return 'host is required';
      if (!isIntegerInRange(config.port ?? 6379, 1, 65535)) return 'port must be an integer between 1 and 65535';
    }
    if (config.db !== undefined && !isIntegerInRange(config.db, 0, 15)) {
      return 'db must be an integer between 0 and 15';
    }
  }

  if (config.type === 'cassandra') {
    if (!Array.isArray(config.contactPoints) || config.contactPoints.length === 0) {
      return 'contactPoints is required and must be a non-empty array';
    }
    if (config.contactPoints.some((cp) => typeof cp !== 'string' || !cp.trim())) {
      return 'contactPoints must contain only non-empty strings';
    }
    if (typeof config.localDataCenter !== 'string' || !config.localDataCenter.trim()) {
      return 'localDataCenter is required';
    }
    if (!isIntegerInRange(config.port ?? 9042, 1, 65535)) {
      return 'port must be an integer between 1 and 65535';
    }
  }

  if (config.type === 'dynamodb') {
    if (typeof config.region !== 'string' || !config.region.trim()) {
      return 'region is required';
    }
    if (config.endpoint !== undefined && !validateHttpEndpoint(config.endpoint)) {
      return 'endpoint must be a valid http:// or https:// URL when provided';
    }
  }

  if (config.type === 'oracle') {
    if (typeof config.username !== 'string' || !config.username.trim()) return 'username is required';
    if (typeof config.password !== 'string') return 'password is required';
    if (config.connectString !== undefined) {
      if (typeof config.connectString !== 'string' || !config.connectString.trim()) {
        return 'connectString must be a non-empty string when provided';
      }
    } else {
      if (typeof config.host !== 'string' || !config.host.trim()) return 'host is required';
      if (!isIntegerInRange(config.port ?? 1521, 1, 65535)) return 'port must be an integer between 1 and 65535';
      if (
        (typeof config.serviceName !== 'string' || !config.serviceName.trim())
        && (typeof config.sid !== 'string' || !config.sid.trim())
        && (typeof config.database !== 'string' || !config.database.trim())
      ) {
        return 'serviceName, sid, or database is required when connectString is not provided';
      }
    }
  }

  if (config.type === 'mssql') {
    if (typeof config.host !== 'string' || !config.host.trim()) return 'host is required';
    if (!isIntegerInRange(config.port ?? 1433, 1, 65535)) return 'port must be an integer between 1 and 65535';
    if (typeof config.username !== 'string' || !config.username.trim()) return 'username is required';
    if (typeof config.password !== 'string') return 'password is required';
    if (typeof config.database !== 'string' || !config.database.trim()) return 'database is required';
  }

  return null;
}

function buildRuntimeVarsFromScriptContext(scriptContext) {
  if (!scriptContext || typeof scriptContext !== 'object') return {};
  return {
    ...(scriptContext.environment || {}),
    ...(scriptContext.collectionVariables || {}),
    ...(scriptContext.globals || {}),
    ...(scriptContext.dataRow || {}),
  };
}

function buildDatabasePoolKey(connectionId, resolvedConfig) {
  const hash = crypto
    .createHash('sha1')
    .update(JSON.stringify(resolvedConfig || {}))
    .digest('hex')
    .slice(0, 12);
  return `execute_${connectionId}_${hash}`;
}

const databasePools = createPoolLeases({
  open: async (key, config) => { if (!dbManager.hasPool(key)) await dbManager.createPool(key, config); },
  close: (key) => dbManager.closePool(key),
});

/**
 * Create a dbQueryFn for use in script sandbox (apx.db.query).
 * Opens a pool on first use per connectionId; pools are keyed by _id.
 * @param {Array} databases  DatabaseConnection[] from the workspace
 */
function makeDatabaseQueryFn(databases, defaultRuntimeVars = {}) {
  const activePoolKeyByConnection = new Map();
  return async function dbQueryFn(connectionId, sql, params, scriptContext) {
    const config = databases.find(d => d._id === connectionId);
    if (!config) throw new Error(`Database connection "${connectionId}" not found`);

    const runtimeVars = {
      ...defaultRuntimeVars,
      ...buildRuntimeVarsFromScriptContext(scriptContext),
    };
    const resolvedConfig = resolveForQuery(config, runtimeVars);
    const poolKey = buildDatabasePoolKey(connectionId, resolvedConfig);
    return databasePools.use(activePoolKeyByConnection, connectionId, poolKey, resolvedConfig, () => dbManager.executeQuery(poolKey, sql, params));
  };
}

/**
 * Create a dbMongoQueryFn for use in script sandbox (apx.db.mongoQuery).
 */
function makeDatabaseMongoQueryFn(databases, defaultRuntimeVars = {}) {
  const activePoolKeyByConnection = new Map();
  return async function dbMongoQueryFn(connectionId, operation, document, options, scriptContext) {
    const config = databases.find(d => d._id === connectionId);
    if (!config) throw new Error(`Database connection "${connectionId}" not found`);

    const runtimeVars = {
      ...defaultRuntimeVars,
      ...buildRuntimeVarsFromScriptContext(scriptContext),
    };
    const resolvedConfig = resolveForQuery(config, runtimeVars);
    const poolKey = buildDatabasePoolKey(connectionId, resolvedConfig);
    return databasePools.use(activePoolKeyByConnection, connectionId, poolKey, resolvedConfig, () => dbManager.mongoQuery(poolKey, operation, document, options));
  };
}

const datasetPoolByConnection = new Map();

/**
 * What `@apilix/core/dataset-source` needs to read a data set: the connections of the run, read-only SQL, and MongoDB
 * find / aggregate on the shared pools.
 */
function makeDatasetDeps(databases, runtimeVars = {}) {
  return {
    databases,
    runtimeVars,
    resolveConfig: (config, vars) => {
      const resolved = resolveForQuery(config, vars);
      const problem = validateDatabaseConfig(resolved, false);
      if (problem) throw new InputError(problem);
      return resolved;
    },
    sqlRows: (config, sql, limits) => require('./database-readonly').readOnlyQuery(config, sql, limits),
    mongoRows: async (config, op) => {
      const poolKey = buildDatabasePoolKey(config._id, config);
      // one pool per connection: a connection whose fields change between runs (a rotating password) must not pile up pools
      const out = await databasePools.use(datasetPoolByConnection, config._id, poolKey, config, () => (op.operation === 'aggregate'
        ? dbManager.mongoQuery(poolKey, 'aggregate', { database: op.database, collection: op.collection, pipeline: op.pipeline }, {})
        : dbManager.mongoQuery(poolKey, 'find', { database: op.database, collection: op.collection, query: op.filter }, {
          limit: op.limit, ...(op.projection && { projection: op.projection }), ...(op.sort && { sort: op.sort }),
        })));
      return out.result;
    },
  };
}

/** The rows of `payload.dataSource`, read again at every run. `.truncated` tells that the source has more rows than its limit. */
async function loadPayloadDataSource(payload) {
  const databases = Array.isArray(payload.databases) ? payload.databases : [];
  const runtimeVars = { ...(payload.environment || {}), ...(payload.collectionVariables || {}), ...(payload.globals || {}) };
  const { rows, truncated } = await loadDataSourceRows(payload.dataSource, makeDatasetDeps(databases, runtimeVars));
  if (rows.length === 0) throw new InputError('The data source returned no rows');
  Object.defineProperty(rows, 'truncated', { value: truncated, enumerable: false });
  Object.defineProperty(rows, 'limitChosen', { value: isChosenLimit(payload.dataSource), enumerable: false });
  return rows;
}

function makeDatabaseRedisCommandFn(databases, defaultRuntimeVars = {}) {
  const activePoolKeyByConnection = new Map();
  return async function dbRedisCommandFn(connectionId, command, args, scriptContext) {
    const config = databases.find(d => d._id === connectionId);
    if (!config) throw new Error(`Database connection "${connectionId}" not found`);

    const runtimeVars = {
      ...defaultRuntimeVars,
      ...buildRuntimeVarsFromScriptContext(scriptContext),
    };
    const resolvedConfig = resolveForQuery(config, runtimeVars);
    const poolKey = buildDatabasePoolKey(connectionId, resolvedConfig);
    return databasePools.use(activePoolKeyByConnection, connectionId, poolKey, resolvedConfig, () => dbManager.executeRedisCommand(poolKey, command, args));
  };
}

function makeDatabaseDynamoOperationFn(databases, defaultRuntimeVars = {}) {
  const activePoolKeyByConnection = new Map();
  return async function dbDynamoOperationFn(connectionId, operation, input, scriptContext) {
    const config = databases.find(d => d._id === connectionId);
    if (!config) throw new Error(`Database connection "${connectionId}" not found`);

    const runtimeVars = {
      ...defaultRuntimeVars,
      ...buildRuntimeVarsFromScriptContext(scriptContext),
    };
    const resolvedConfig = resolveForQuery(config, runtimeVars);
    const poolKey = buildDatabasePoolKey(connectionId, resolvedConfig);
    return databasePools.use(activePoolKeyByConnection, connectionId, poolKey, resolvedConfig, () => dbManager.executeDynamoOperation(poolKey, operation, input));
  };
}

/**
 * Validate that a URL is a safe http/https URL to use as an OAuth token endpoint.
 * Rejects non-http(s) protocols to prevent SSRF via dangerous schemes.
 */
function validateTokenUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

/**
 * Resolve variables in a token URL and validate the resolved result.
 * Ensures all {{variable}} placeholders are substituted before SSRF guard is applied.
 * @param {string} tokenUrl - Token URL with possible {{variable}} placeholders
 * @param {Object} vars - Variable map for resolution
 * @returns {string} - The resolved and validated token URL
 * @throws {Error} - If resolution fails or resolved URL is invalid/disallowed
 */
function resolveAndValidateTokenUrl(tokenUrl, vars = {}) {
  if (!tokenUrl || typeof tokenUrl !== 'string') {
    throw new Error('tokenUrl must be a non-empty string');
  }
  
  // Resolve any {{variable}} placeholders in the token URL
  const resolvedUrl = resolveVariables(tokenUrl, vars);
  
  // Validate the resolved URL with SSRF guard
  if (!validateTokenUrl(resolvedUrl)) {
    throw new Error('Invalid or disallowed tokenUrl');
  }
  
  return resolvedUrl;
}

function normalizeClientCertificates(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter(entry => entry && typeof entry === 'object')
    .map((entry) => {
      const host = typeof entry.host === 'string' ? entry.host.trim() : '';
      const cert = typeof entry.cert === 'string' ? entry.cert : '';
      const key = typeof entry.key === 'string' ? entry.key : '';
      const passphrase = typeof entry.passphrase === 'string' ? entry.passphrase : undefined;
      const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;

      if (!cert || !key) return null;

      return {
        host: host || '*',
        cert,
        key,
        passphrase,
        enabled,
      };
    })
    .filter(Boolean);
}

// ─── Health check ──────────────────────────────────────────────────────────────

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', version: '1.0.0' });
});

// ─── MongoDB introspect ────────────────────────────────────────────────────────

/**
 * Validate that a URI uses the mongodb:// or mongodb+srv:// scheme.
 * Prevents misuse of the introspect endpoints as an SSRF vector against
 * non-MongoDB services or private infrastructure.
 */
function validateMongoUri(uri) {
  if (!uri || typeof uri !== 'string') return false;
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'mongodb:' || parsed.protocol === 'mongodb+srv:';
  } catch {
    return false;
  }
}

/**
 * Apply auth override options to a MongoDB URI.
 * Mirrors the applyMongoAuthOptions function in @apilix/core/request-engine.
 * The caller is responsible for resolving {{variables}} in auth fields
 * before passing them here.
 */
function applyMongoAuthToUri(uri, auth) {
  if (!auth || !auth.mode) return uri;
  try {
    const parsed = new URL(uri);
    if (auth.username) parsed.username = auth.username;
    if (auth.password) parsed.password = auth.password;
    if (auth.authSource) parsed.searchParams.set('authSource', auth.authSource);
    if (auth.mode === 'x509') parsed.searchParams.set('authMechanism', 'MONGODB-X509');
    if (auth.mode === 'ldap-plain') parsed.searchParams.set('authMechanism', 'PLAIN');
    if (auth.mode === 'oidc') parsed.searchParams.set('authMechanism', 'MONGODB-OIDC');
    return parsed.toString();
  } catch {
    return uri;
  }
}

/**
 * Resolve an introspection URI from either an explicit URI or a saved
 * connection ID, then apply any auth override.
 *
 * Returns an object of shape:
 *   { uri: string } on success
 *   { errorStatus: number, error: string } on failure
 */
function resolveIntrospectUri(input) {
  const uri = typeof input?.uri === 'string' ? input.uri.trim() : '';
  const connectionId = typeof input?.connectionId === 'string' ? input.connectionId.trim() : '';
  const databases = Array.isArray(input?.databases) ? input.databases : [];
  // auth fields must already have {{variables}} resolved by the client
  const auth = input?.auth && typeof input.auth === 'object' ? input.auth : null;

  const unreadable = unreadableDatabase({ type: 'mongodb', connectionUri: uri, auth });
  if (unreadable) return { errorStatus: 400, error: unreadable };

  let resolvedUri;

  if (uri) {
    if (!validateMongoUri(uri)) {
      return { errorStatus: 400, error: 'uri must use the mongodb:// or mongodb+srv:// scheme' };
    }
    resolvedUri = uri;
  } else {
    if (!connectionId) {
      return { errorStatus: 400, error: 'uri or connectionId is required' };
    }
    if (!isValidMongoConnectionId(connectionId)) {
      return { errorStatus: 400, error: 'Invalid connection id' };
    }
    const conn = databases.find(d => d && d.type === 'mongodb' && d._id === connectionId);
    if (!conn || typeof conn.connectionUri !== 'string' || !conn.connectionUri.trim()) {
      return { errorStatus: 404, error: 'Connection not found' };
    }
    const stored = unreadableDatabase(conn);
    if (stored) return { errorStatus: 400, error: stored };
    if (!validateMongoUri(conn.connectionUri)) {
      return { errorStatus: 400, error: 'stored connection URI must use the mongodb:// or mongodb+srv:// scheme' };
    }
    resolvedUri = mongoEngine.applyTlsToUri(conn.connectionUri, conn);
  }

  return { uri: applyMongoAuthToUri(resolvedUri, auth) };
}

app.post('/api/mongo/introspect/databases', async (req, res) => {
  const resolved = resolveIntrospectUri(req.body || {});
  if (!resolved.uri) return res.status(resolved.errorStatus).json({ error: resolved.error });
  try {
    const result = await executeMongoIntrospect(resolved.uri, 'databases');
    // result.error means the driver could not connect — treat as a gateway error
    // (the request was valid; the upstream server was unavailable or rejected us)
    if (result.error) return res.status(502).json({ error: result.error });
    return res.json({ databases: result.databases });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/mongo/introspect/collections', async (req, res) => {
  const { database } = req.body || {};
  if (!database || typeof database !== 'string') return res.status(400).json({ error: 'database is required' });
  const resolved = resolveIntrospectUri(req.body || {});
  if (!resolved.uri) return res.status(resolved.errorStatus).json({ error: resolved.error });
  try {
    const result = await executeMongoIntrospect(resolved.uri, 'collections', database);
    if (result.error) return res.status(502).json({ error: result.error });
    return res.json({ collections: result.collections });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/** The message of an error, with what to do about a refused certificate. */
const withTrustAdvice = (err) => (err.untrustedHost ? `${err.message}. To use this server anyway, add ${err.untrustedHost} in Settings > Requests.` : err.message);

// ─── WSDL proxy ────────────────────────────────────────────────────────────────

app.get('/api/wsdl', async (req, res) => {
  const rawUrl = req.query.url;
  if (!rawUrl || typeof rawUrl !== 'string') {
    return res.status(400).json({ error: 'Missing url query parameter' });
  }
  let parsed;
  try { parsed = new URL(rawUrl); } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return res.status(400).json({ error: 'URL must use http or https scheme' });
  }
  const connections = redirectingConnections(serverConfig);
  try {
    const response = await axios.get(rawUrl, { responseType: 'text', timeout: 10000, ...connections.first(rawUrl), beforeRedirect: (options) => connections.onRedirect(options) });
    res.set('Content-Type', 'application/xml').send(response.data);
  } catch (e) {
    const err = connections.error(e);
    const status = err.response?.status ?? 502;
    res.status(status).json({ error: withTrustAdvice(err) || 'Failed to fetch WSDL' });
  }
});

const INSTANCE = crypto.randomUUID();

// ─── App settings ──────────────────────────────────────────────────────────────

app.post('/api/settings', (req, res) => {
  const { proxy, cors: corsConfig, requests, schemas: schemaSettings } = req.body ?? {};
  if (proxy && typeof proxy === 'object') {
    serverConfig.proxyEnabled = proxy.enabled === true;
    serverConfig.httpProxy = typeof proxy.httpProxy === 'string' ? proxy.httpProxy : '';
    serverConfig.httpsProxy = typeof proxy.httpsProxy === 'string' ? proxy.httpsProxy : '';
    serverConfig.noProxy = typeof proxy.noProxy === 'string' ? proxy.noProxy : '';
  }
  if (corsConfig && typeof corsConfig === 'object') {
    serverConfig.corsAllowedOrigins = typeof corsConfig.allowedOrigins === 'string' ? corsConfig.allowedOrigins : '';
  }
  if (requests && typeof requests === 'object') {
    if (typeof requests.timeout === 'number' && requests.timeout >= 0) {
      serverConfig.requestTimeout = requests.timeout;
    }
    if (typeof requests.followRedirects === 'boolean') {
      serverConfig.followRedirects = requests.followRedirects;
    }
    if (typeof requests.sslVerification === 'boolean') {
      serverConfig.sslVerification = requests.sslVerification;
    }
    if (Array.isArray(requests.tlsExceptions)) {
      serverConfig.tlsExceptions = requests.tlsExceptions.filter(h => typeof h === 'string').slice(0, 500);
    }
    if (typeof requests.customCAs === 'string') {
      // Open database connections keep the trust they were created with: drop them so the next use sees the new CAs.
      if (requests.customCAs !== serverConfig.customCAs) {
        for (const t of ['mongodb', 'mysql', 'postgres', 'redis']) dbManager.closePoolsOfType(t).catch(() => {});
      }
      serverConfig.customCAs = requests.customCAs;
    }
    if (Number.isInteger(requests.childRequestMaxDepth) && requests.childRequestMaxDepth >= 0) {
      serverConfig.maxChildDepth = Math.min(requests.childRequestMaxDepth, 1000);
    }
    if (Array.isArray(requests.clientCertificates)) {
      serverConfig.clientCertificates = normalizeClientCertificates(requests.clientCertificates);
    }
  }
  if (schemaSettings && typeof schemaSettings === 'object' && schemaSettings.validationTimeoutMs !== undefined) {
    setSchemaValidationTimeoutMs(schemaSettings.validationTimeoutMs);
  }
  setExecutorConfig(serverConfig);
  res.json({ ok: true, instance: INSTANCE });
});

// The settings are kept in memory: the app asks which server it talks to, and sends them again to a new one.
app.get('/api/settings/instance', (_req, res) => res.json({ instance: INSTANCE }));

// ─── Execute a single request ──────────────────────────────────────────────────

app.post('/api/execute', async (req, res) => {
  try {
    const { item, environment, collectionVariables, globals, dataRow, collVars, cookies, collectionItems, mockBase, requestSettings, mongoConnections, databases, schemas, schemaMode, secretKeys, allowedDomains } = req.body;
    if (schemaMode !== undefined && !['off', 'warn', 'strict'].includes(schemaMode)) {
      return res.status(400).json({ error: "schemaMode must be 'off', 'warn' or 'strict'" });
    }
    if (!item || !item.request) {
      return res.status(400).json({ error: 'Missing item.request in body' });
    }
    const dbList = Array.isArray(databases) ? databases : [];
    const runtimeVars = {
      ...(environment || {}),
      ...(collectionVariables || {}),
      ...(globals || {}),
      ...(dataRow || {}),
    };
    const result = await executeRequest(item, {
      environment: environment || {},
      collectionVariables: collectionVariables || {},
      globals: globals || {},
      dataRow: dataRow || {},
      secretKeys: Array.isArray(secretKeys) ? secretKeys : [],
      allowedDomains: Array.isArray(allowedDomains) ? allowedDomains.filter(d => typeof d === 'string') : null,
      collVars: collVars || [],
      cookies: cookies || {},
      collectionItems: collectionItems || [],
      mockBase: mockBase || null,
      requestSettings: (requestSettings && typeof requestSettings === 'object') ? requestSettings : null,
      mongoConnections: mongoConnections || {},
      databases: dbList,
      schemaRegistry: Array.isArray(schemas)
        ? schemas.filter(s => s && typeof s.name === 'string' && s.schema && typeof s.schema === 'object').map(s => ({ name: s.name, schema: s.schema }))
        : [],
      // Child requests (apx.executeRequest) are checked against their linked schema; the request itself is
      // checked by the app. Off unless the app sends a mode.
      schemaCheck: schemaMode ? createSchemaChecker({
        schemas: Array.isArray(schemas) ? schemas.filter(s => s && typeof s.name === 'string' && s.schema && typeof s.schema === 'object') : [],
        mode: schemaMode,
      }) : null,
      dbQueryFn: makeDatabaseQueryFn(dbList, runtimeVars),
      dbMongoQueryFn: makeDatabaseMongoQueryFn(dbList, runtimeVars),
      dbRedisCommandFn: makeDatabaseRedisCommandFn(dbList, runtimeVars),
      dbDynamoOperationFn: makeDatabaseDynamoOperationFn(dbList, runtimeVars),
    });
    return res.json(result);
  } catch (err) {
    console.error('Execute error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ─── OAuth 2.0 Authorization Code callback (external browser redirect) ─────────

// In-memory store: state → SSE response held open waiting for the callback.
// Keyed by the `state` CSRF token so each authorization attempt has its own slot.
const _oauthSseClients = new Map();

function _escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// The URL users register with their OAuth provider as the redirect URI.
// The system browser hits this after the user authorizes; we immediately push
// the code to the waiting SSE client in the renderer.
app.get('/oauth/callback', (req, res) => {
  const { code, state, error } = req.query;
  if (!state || typeof state !== 'string' || state.length > 512) {
    return res.status(400).send('<h2>Invalid OAuth callback (missing or invalid state)</h2>');
  }

  const sseClient = _oauthSseClients.get(state);
  if (sseClient) {
    sseClient.write(`event: code\ndata: ${JSON.stringify({ code: code || null, error: error || null })}\n\n`);
    sseClient.end();
    _oauthSseClients.delete(state);
  }

  const html = error
    ? `<html><body style="font-family:sans-serif;padding:2em"><h2>Authorization failed</h2><p>${_escapeHtml(String(error))}</p><p>You can close this tab and return to Apilix.</p></body></html>`
    : `<html><body style="font-family:sans-serif;padding:2em"><h2>Authorization successful</h2><p>You can close this tab and return to Apilix.</p></body></html>`;
  res.set('Content-Type', 'text/html').send(html);
});

// ─── OAuth 2.0 endpoints ───────────────────────────────────────────────────────

app.post('/api/oauth/refresh', async (req, res) => {
  try {
    const { oauth2Config, environment } = req.body;
    if (!oauth2Config) {
      return res.status(400).json({ error: 'Missing oauth2Config in body' });
    }

    const vars = environment || {};
    
    // Resolve and validate token URL with variable substitution
    let resolvedTokenUrl;
    try {
      resolvedTokenUrl = resolveAndValidateTokenUrl(oauth2Config.tokenUrl, vars);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    
    // Use a clone of oauth2Config with the resolved tokenUrl
    const resolvedConfig = {
      ...oauth2Config,
      tokenUrl: resolvedTokenUrl,
    };
    
    // The last token that came out of these settings is the one to renew: a request may have used the written one.
    const refreshResult = oauth2Config.refreshToken && oauth2Config.grantType !== 'client_credentials'
      ? await renewOAuth2Token(oauth2Config, vars, {
        tls: serverConfig,
        force: true,
        // the address that is called, with its variables resolved then
        checkUrl: (url) => { if (!validateTokenUrl(url)) throw new Error('Invalid or disallowed tokenUrl'); },
      })
      : await refreshOAuth2Token(resolvedConfig, vars, { tls: serverConfig });

    return res.json({
      success: true,
      accessToken: refreshResult.accessToken,
      refreshToken: refreshResult.refreshToken,
      expiresAt: refreshResult.expiresAt,
    });
  } catch (err) {
    console.error('OAuth refresh error:', err);
    return res.status(400).json({ error: withTrustAdvice(err) });
  }
});

// The tokens renewed while requests were sent (Send, Runner, flows, schedules), for the app to save them. It answers
// only for settings the app already holds, refresh token included: nothing is listed.
app.post('/api/oauth/renewed', (req, res) => {
  const { configs } = req.body ?? {};
  if (!Array.isArray(configs) || configs.length > 500) return res.status(400).json({ error: 'configs must be a list of at most 500 OAuth settings' });
  return res.json({ tokens: configs.map(latestOAuth2Tokens) });
});

// SSE stream the renderer opens before launching the system browser.
// Stays open until /oauth/callback pushes a 'code' event or the 5-min timeout.
app.get('/api/oauth/auth-callback-stream', (req, res) => {
  const { state } = req.query;
  if (!state || typeof state !== 'string' || state.length > 512) {
    return res.status(400).json({ error: 'Missing or invalid state parameter' });
  }

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  _oauthSseClients.set(state, res);

  const timeout = setTimeout(() => {
    _oauthSseClients.delete(state);
    res.write('event: timeout\ndata: {}\n\n');
    res.end();
  }, 5 * 60 * 1000);

  req.on('close', () => {
    _oauthSseClients.delete(state);
    clearTimeout(timeout);
  });
});

app.post('/api/oauth/exchange-code', async (req, res) => {
  try {
    const { oauth2Config, authorizationCode, codeVerifier, environment } = req.body;
    if (!oauth2Config || !authorizationCode) {
      return res.status(400).json({ error: 'Missing oauth2Config or authorizationCode in body' });
    }

    const vars = environment || {};
    
    // Resolve and validate token URL with variable substitution
    let resolvedTokenUrl;
    try {
      resolvedTokenUrl = resolveAndValidateTokenUrl(oauth2Config.tokenUrl, vars);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    
    // Use a clone of oauth2Config with the resolved tokenUrl
    const resolvedConfig = {
      ...oauth2Config,
      tokenUrl: resolvedTokenUrl,
    };

    const resolvedCodeVerifier = codeVerifier || oauth2Config.codeVerifier;
    const tokenResult = await exchangeAuthorizationCodeForToken(resolvedConfig, authorizationCode, resolvedCodeVerifier, vars, { tls: serverConfig });

    return res.json({
      success: true,
      accessToken: tokenResult.accessToken,
      refreshToken: tokenResult.refreshToken,
      expiresAt: tokenResult.expiresAt,
    });
  } catch (err) {
    console.error('Authorization code exchange error:', err);
    return res.status(400).json({ error: withTrustAdvice(err) });
  }
});

// ─── Run control endpoints ─────────────────────────────────────────────────────

app.post('/api/run/:runId/pause', (req, res) => {
  const state = runStates.get(req.params.runId);
  if (state) state.paused = true;
  res.json({ ok: true });
});

app.post('/api/run/:runId/resume', (req, res) => {
  const state = runStates.get(req.params.runId);
  if (state) { state.paused = false; if (state.step) state.step = null; }
  res.json({ ok: true });
});

app.post('/api/run/:runId/stop', (req, res) => {
  const state = runStates.get(req.params.runId);
  if (state && 'step' in state) stopFlow(state); // a flow: its cleanup still runs
  else if (state) state.stopped = true;
  res.json({ ok: true });
});

// ─── Run an entire collection (optionally with CSV) — SSE streaming ───────────

app.post('/api/run', takeDataFile(upload), async (req, res) => {
  let runId = null;
  try {
    const payload = JSON.parse(req.body.data || '{}');
    if (payload.allCollectionItems !== undefined && !Array.isArray(payload.allCollectionItems)) {
      return res.status(400).json({ error: 'allCollectionItems must be an array' });
    }
    if (payload.schemaMode !== undefined && !['off', 'warn', 'strict'].includes(payload.schemaMode)) {
      return res.status(400).json({ error: "schemaMode must be 'off', 'warn' or 'strict'" });
    }
    if (payload.schemas !== undefined && !Array.isArray(payload.schemas)) {
      return res.status(400).json({ error: 'schemas must be an array' });
    }
    if (payload.links !== undefined && (typeof payload.links !== 'object' || payload.links === null || Array.isArray(payload.links))) {
      return res.status(400).json({ error: 'links must be an object keyed by request id' });
    }
    let csvText = null;
    let jsonRows = null;
    if (req.file) {
      const content = req.file.buffer.toString('utf-8').trim();
      if (content.startsWith('[')) {
        const parsed = JSON.parse(content);
        if (!Array.isArray(parsed))
          return res.status(400).json({ error: 'JSON data file must be an array' });
        jsonRows = parsed;
      } else {
        csvText = content;
      }
    }
    payload.mongoConnections = payload.mongoConnections || {};
    const dbList = Array.isArray(payload.databases) ? payload.databases : [];
    const runtimeVars = {
      ...(payload.environment || {}),
      ...(payload.collectionVariables || {}),
      ...(payload.globals || {}),
    };
    payload.databases = dbList;
    payload.dbQueryFn = makeDatabaseQueryFn(dbList, runtimeVars);
    payload.dbMongoQueryFn = makeDatabaseMongoQueryFn(dbList, runtimeVars);
    payload.dbRedisCommandFn = makeDatabaseRedisCommandFn(dbList, runtimeVars);
    payload.dbDynamoOperationFn = makeDatabaseDynamoOperationFn(dbList, runtimeVars);
    if (payload.dataSource) {
      if (req.file) return res.status(400).json({ error: 'Choose a data file or a data source, not both' });
      // a re-run of chosen iterations must see the same rows as the run it repeats: that run's rows come as a file
      if (payload.only !== undefined || payload.iterationNumbers !== undefined) return res.status(400).json({ error: 'A re-run of selected iterations needs the rows of the original run as a data file, not a live data source' });
      jsonRows = await loadPayloadDataSource(payload);
    }
    const prepared = prepareCollectionRun(payload, { csvText, jsonRows });

    if (prepared.requests.length === 0) {
      return res.json({ results: [] });
    }

    runId = prepared.runId;
    const runState = { paused: false, stopped: false };
    runStates.set(runId, runState);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    // Stop the run if client disconnects from the response stream
    res.on('close', () => {
      const state = runStates.get(runId);
      if (state) state.stopped = true;
    });

    const sendEvent = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    if (payload.dataSource) sendEvent('dataset', { rows: jsonRows.length, truncated: jsonRows.truncated === true, limitChosen: jsonRows.limitChosen === true });

    await executePreparedCollectionRun(prepared, {
      runState,
      onEvent: sendEvent,
      collectIterations: false,
      collectResults: false,
    });

    res.end();
  } catch (err) {
    console.error('Run error:', err);
    // If headers already sent, send error as SSE event
    if (res.headersSent) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
      res.end();
    } else if (err instanceof InputError) {
      return res.status(400).json({ error: err.message });
    } else {
      return res.status(500).json({ error: err.message });
    }
  } finally {
    if (runId !== null) runStates.delete(runId);
  }
});

const databaseFns = (databases, vars) => ({
  dbQueryFn: makeDatabaseQueryFn(databases, vars),
  dbMongoQueryFn: makeDatabaseMongoQueryFn(databases, vars),
  dbRedisCommandFn: makeDatabaseRedisCommandFn(databases, vars),
  dbDynamoOperationFn: makeDatabaseDynamoOperationFn(databases, vars),
});
registerFlowRoutes(app, { runStates, databaseFns, flowAi: aiRouter.flowAi, previewAi: aiRouter.previewFlow });

// ─── Mock Server ───────────────────────────────────────────────────────────────

const http = require('http');
const { WebSocketServer } = require('ws');

/** In-memory mock routes: array of { id, enabled, type, method, path, statusCode, responseHeaders, responseBody, delay } */
let mockRoutes = [];

// Two-tier route index rebuilt on every mockRoutes update.
// Static routes (no :param segments) are stored in a Map for O(1) lookup.
// Parametric routes remain in an ordered array for sequential scan.
// Disabled routes are excluded at build time.
let _staticHttp = new Map(); // key: "METHOD:/path" or "*:/path"
let _paramHttp  = [];         // [{ route, originalIndex }]
let _staticWs   = new Map(); // key: "/path"
let _paramWs    = [];         // [{ route, originalIndex }]

/** The running mock HTTP server, or null. */
let mockServerInstance = null; // the http servers of the running mock server (one per address), or null
let mockServerPort = 3002;

/** Active WebSocketServer (noServer mode), or null. */
let mockWss = null;

/** Tracks all live WS client entries { ws, clientId } for clean teardown. */
const mockWsClients = new Set();
let wsClientCounter = 0;

/** Traffic log — up to MAX_LOG_ENTRIES most recent requests (newest first). */
const MAX_LOG_ENTRIES = 200;
let mockRequestLog = [];

const _mockLogFile = () => process.env.APILIX_DATA_DIR
  ? path.join(process.env.APILIX_DATA_DIR, 'mock-traffic-log.json')
  : null;

function _loadMockLog() {
  const file = _mockLogFile();
  if (!file) return;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(data)) mockRequestLog = data.slice(0, MAX_LOG_ENTRIES);
  } catch {}
}

let _saveMockLogTimer = null;
function _saveMockLogDebounced() {
  const file = _mockLogFile();
  if (!file) return;
  if (_saveMockLogTimer) clearTimeout(_saveMockLogTimer);
  _saveMockLogTimer = setTimeout(() => {
    try { fs.writeFileSync(file, JSON.stringify(mockRequestLog), 'utf8'); } catch {}
    _saveMockLogTimer = null;
  }, 2000);
}

function _clearMockLogFile() {
  const file = _mockLogFile();
  if (!file) return;
  try { fs.unlinkSync(file); } catch {}
}

_loadMockLog();

function generateMockId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function addLogEntry(entry) {
  mockRequestLog.push(entry);
  if (mockRequestLog.length > MAX_LOG_ENTRIES) mockRequestLog.shift();
  _saveMockLogDebounced();
}

function safeDecode(str) {
  try { return decodeURIComponent(str); } catch { return str; }
}

/**
 * Attempt to match a path against a route pattern that may contain :params or :params(regex).
 * Returns param map if matched, null otherwise.
 * Supports syntax like /api/users/:id([0-9]+)/orders
 */
/** Without a regular expression: /\/+$/ backtracks quadratically on long runs of slashes, and paths come from callers. */
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function matchPath(pattern, incoming) {
  const patParts = stripTrailingSlashes(pattern).split('/');
  const incParts = stripTrailingSlashes(incoming.replace(/\?.*$/, '')).split('/');
  if (patParts.length !== incParts.length) return null;
  const params = {};
  for (let i = 0; i < patParts.length; i++) {
    const segment = patParts[i];
    if (segment.startsWith(':')) {
      // Parse :name or :name(pattern)
      const parenIdx = segment.indexOf('(');
      let paramName, regexPattern = null;
      
      if (parenIdx > 0) {
        paramName = segment.slice(1, parenIdx);
        const closeIdx = segment.lastIndexOf(')');
        // Constraint: closing paren must exist and be at segment end
        if (closeIdx !== segment.length - 1 || closeIdx <= parenIdx) {
          return null; // malformed constraint syntax
        }
        regexPattern = segment.slice(parenIdx + 1, closeIdx);
        // Constraint: pattern must not be empty and not exceed 200 chars
        if (!regexPattern || regexPattern.length > 200) {
          return null;
        }
      } else {
        paramName = segment.slice(1);
      }
      
      const incomingSegment = safeDecode(incParts[i]);
      
      // If regex constraint exists, validate it
      if (regexPattern) {
        try {
          // Group user pattern before anchoring so top-level alternation
          // cannot bypass full-segment matching.
          const regex = new RegExp('^(?:' + regexPattern + ')$');
          if (!regex.test(incomingSegment)) {
            return null; // regex mismatch
          }
        } catch (e) {
          // Bad regex pattern — fail the match silently
          return null;
        }
      }
      
      params[paramName] = incomingSegment;
    } else if (segment !== incParts[i]) {
      return null;
    }
  }
  return params;
}

/** Per-route hit counters: routeId → number of requests handled. */
const routeHitCounts = new Map();

/** Shared in-memory state for persistent mock data across routes. */
let mockDb = Object.create(null);

function cloneJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function ensureDbArray(key) {
  if (!Array.isArray(mockDb[key])) mockDb[key] = [];
  return mockDb[key];
}

function createMockDbApi() {
  return {
    get(key, fallback = null) {
      return hasOwn(mockDb, key) ? cloneJson(mockDb[key]) : fallback;
    },
    set(key, value) {
      mockDb[key] = cloneJson(value);
      return cloneJson(mockDb[key]);
    },
    has(key) {
      return hasOwn(mockDb, key);
    },
    delete(key) {
      if (!hasOwn(mockDb, key)) return false;
      delete mockDb[key];
      return true;
    },
    clear() {
      mockDb = Object.create(null);
    },
    keys() {
      return Object.keys(mockDb);
    },
    list(key) {
      return Array.isArray(mockDb[key]) ? cloneJson(mockDb[key]) : [];
    },
    push(key, value) {
      const arr = ensureDbArray(key);
      const next = cloneJson(value);
      arr.push(next);
      return cloneJson(next);
    },
    findById(key, id, idField = 'id') {
      const arr = Array.isArray(mockDb[key]) ? mockDb[key] : [];
      const found = arr.find(item => item && String(item[idField]) === String(id));
      return found ? cloneJson(found) : null;
    },
    upsertById(key, id, patch = {}, idField = 'id') {
      const arr = ensureDbArray(key);
      const idx = arr.findIndex(item => item && String(item[idField]) === String(id));
      const safePatch = (patch && typeof patch === 'object') ? cloneJson(patch) : {};
      if (idx >= 0) {
        arr[idx] = { ...arr[idx], ...safePatch, [idField]: id };
        return cloneJson(arr[idx]);
      }
      const created = { [idField]: id, ...safePatch };
      arr.push(created);
      return cloneJson(created);
    },
    removeById(key, id, idField = 'id') {
      const arr = Array.isArray(mockDb[key]) ? mockDb[key] : [];
      const idx = arr.findIndex(item => item && String(item[idField]) === String(id));
      if (idx < 0) return false;
      arr.splice(idx, 1);
      return true;
    },
  };
}

/**
 * Resolve a dot-notation path (e.g. "user.address.city") against an object.
 * Supports numeric array indices ("items.0.id").
 */
function resolveDotPath(obj, path) {
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

/**
 * Template substitution supporting:
 *   {{param.x}}               — URL path param
 *   {{query.x}}               — query string param
 *   {{body.x}} / {{body.x.y}} — request body field (dot-notation, array indices)
 *   {{header.x}}              — request header (lowercase key)
 *   {{method}}                — HTTP method
 *   {{url}}                   — path + query string
 *   {{$uuid}}                 — random UUID v4
 *   {{$timestamp}}            — current Unix timestamp (ms)
 *   {{$isoDate}}              — current ISO 8601 date-time
 *   {{$randomInt}}            — random integer 0–9999
 *   {{$randomInt(min,max)}}   — random integer in [min, max]
 *   {{$randomFloat(min,max)}} — random float in [min, max], 2 dp
 *   {{$randomItem(a,b,c)}}    — random pick from comma-separated list
 *   {{$requestCount}}         — total hits for this route (since server start)
 */
function interpolate(template, ctx) {
  // Built-ins with arguments: {{$randomInt(min,max)}}, {{$randomFloat(min,max)}}, {{$randomItem(a,b,c)}}
  let result = template.replace(/\{\{\$(\w+)\(([^)]*)\)\}\}/g, (match, fn, args) => {
    const parts = args.split(',').map(s => s.trim());
    if (fn === 'randomInt') {
      const min = parseInt(parts[0], 10) || 0;
      const max = parseInt(parts[1], 10) || 9999;
      return String(Math.floor(Math.random() * (max - min + 1)) + min);
    }
    if (fn === 'randomFloat') {
      const min = parseFloat(parts[0]) || 0;
      const max = parseFloat(parts[1]) || 1;
      return (Math.random() * (max - min) + min).toFixed(2);
    }
    if (fn === 'randomItem') {
      return parts[Math.floor(Math.random() * parts.length)] ?? '';
    }
    return match;
  });

  // No-argument built-ins: {{$uuid}}, {{$timestamp}}, {{$isoDate}}, {{$randomInt}}, {{$requestCount}}
  result = result.replace(/\{\{\$(\w+)\}\}/g, (match, fn) => {
    const now = new Date();
    if (fn === 'uuid') {
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
    }
    if (fn === 'timestamp') return String(now.getTime());
    if (fn === 'isoDate') return now.toISOString();
    if (fn === 'randomInt') return String(Math.floor(Math.random() * 10000));
    if (fn === 'requestCount') return String(ctx._requestCount ?? 0);
    return match;
  });

  // Bare scalars: {{method}}, {{url}}
  result = result.replace(/\{\{(method|url)\}\}/g, (match, key) => {
    return ctx[key] != null ? String(ctx[key]) : match;
  });

  // Namespace variables: {{ns.path.to.value}} — supports dot-notation for body and db
  result = result.replace(/\{\{(\w+)\.([\w.]+)\}\}/g, (match, ns, path) => {
    const src = ctx[ns];
    if (src == null) return match;
    // For body/db allow deep dot-notation; for others only top-level key
    if (ns === 'body' || ns === 'db') {
      const val = resolveDotPath(src, path);
      return val != null ? String(val) : match;
    }
    // header, param, query — top-level only (first segment)
    const key = path.split('.')[0];
    const val = Object.prototype.hasOwnProperty.call(src, key) ? src[key] : undefined;
    return val != null ? String(val) : match;
  });

  return result;
}

// ─── Rules Engine (Feature 2) ──────────────────────────────────────────────────

function getRuleValue(source, field, ctx) {
  switch (source) {
    case 'header': return ctx.header[field.toLowerCase()];
    case 'query':  return ctx.query[field];
    case 'body':   return String(resolveDotPath(ctx.body, field) ?? '');
    case 'param':  return ctx.param[field];
    default:       return undefined;
  }
}

function evaluateRule(rule, ctx) {
  const actual = getRuleValue(rule.source, rule.field, ctx);
  const expected = rule.value ?? '';
  switch (rule.operator) {
    case 'exists':      return actual !== undefined && actual !== null && actual !== '';
    case 'not-exists':  return actual === undefined || actual === null || actual === '';
    case 'equals':      return String(actual ?? '') === expected;
    case 'not-equals':  return String(actual ?? '') !== expected;
    case 'contains':    return String(actual ?? '').includes(expected);
    case 'starts-with': return String(actual ?? '').startsWith(expected);
    default:            return false;
  }
}

function findMatchingRule(rules, ctx) {
  for (const rule of (rules || [])) {
    if (evaluateRule(rule, ctx)) return rule;
  }
  return null;
}

// ─── Response Scripting (Feature 3) ───────────────────────────────────────────

/**
 * Run a user-supplied JS snippet in a sandboxed vm context.
 * Returns { status, body, headers } if respond() was called, otherwise null.
 */
function runMockScript(script, ctx) {
  if (!script || !script.trim()) return null;
  const db = createMockDbApi();
  let sandbox = null;
  try {
    sandbox = createSandbox({
      kind: 'mock',
      input: {
        req: {
          method: ctx.method,
          path: ctx._pathname,
          url: ctx.url,
          headers: ctx.header,
          query: ctx.query,
          params: ctx.param,
          body: ctx.body,
          requestCount: ctx._requestCount,
        },
      },
      now: {
        mockDb: (name, args) => {
          if (!hasOwn(db, name)) throw new Error('Unknown operation');
          return db[name](...args);
        },
      },
    });
    try { sandbox.runNow(script, 2000); } catch (_) { /* what it answered before the error still counts */ }
    const { answer, request } = sandbox.finish();
    for (const [part, key] of [['headers', 'header'], ['query', 'query'], ['params', 'param'], ['body', 'body']]) {
      if (Object.hasOwn(request, part)) ctx[key] = request[part];
    }
    return answer;
  } catch (_) {
    return null; // script errors are silenced — fall through to rules/default
  } finally {
    if (sandbox) sandbox.end();
  }
}

// ─── Chaos Mode (Feature 9) ───────────────────────────────────────────────────

/**
 * Apply per-route chaos settings to an outgoing HTTP response.
 *
 * @param {object|undefined} chaos  - route.chaos config
 * @param {object} req              - Node.js IncomingMessage
 * @param {object} res              - Node.js ServerResponse
 * @param {number} status           - resolved HTTP status code
 * @param {string} body             - resolved response body string
 * @param {object} headers          - resolved response headers object
 * @param {number} delay            - base route delay in ms (applied before send); chaos.jitterMs adds 0..jitterMs to it
 * @returns {null|{responseDropped:boolean,responseStatus:number,responseBody:string}}
 *   - null → chaos not active; caller should send normally
 *   - object → chaos handled response/send path and includes final logged outcome
 */
function applyChaos(chaos, req, res, status, body, headers, delay) {
  if (!chaos || !chaos.enabled) return null;

  // Routes come from files and imports: the numbers are checked here, not trusted.
  const jitterMs = Math.min(Math.max(parseInt(chaos.jitterMs, 10) || 0, 0), 10000);
  const safeDelay = Math.min((parseInt(delay, 10) || 0) + (jitterMs > 0 ? Math.floor(Math.random() * (jitterMs + 1)) : 0), 30000);
  const errorStatus = Number.isInteger(chaos.errorStatus) && chaos.errorStatus >= 400 && chaos.errorStatus <= 599 ? chaos.errorStatus : 500;

  // 1. Connection drop — checked first; if it fires we never send a response
  if (chaos.dropRate > 0 && Math.random() * 100 < chaos.dropRate) {
    const doDestroy = () => {
      try { req.socket && req.socket.destroy(); } catch (_) { /* ignore */ }
    };
    if (safeDelay > 0) setTimeout(doDestroy, safeDelay);
    else doDestroy();
    return {
      responseDropped: true,
      responseStatus: 0,
      responseBody: '[chaos] connection dropped',
    };
  }

  // 2. Error injection — override status + body but still send a response
  let finalStatus = status;
  let finalBody = typeof body === 'string' ? body : String(body ?? '');
  let finalHeaders = { ...headers };
  if (chaos.errorRate > 0 && Math.random() * 100 < chaos.errorRate) {
    finalStatus = errorStatus;
    finalBody = JSON.stringify({ error: 'Chaos: injected error' });
    finalHeaders = { ...finalHeaders, 'Content-Type': 'application/json' };
  }

  // 3. Send — with optional bandwidth throttling applied after delay
  const doSend = () => {
    const kbps = parseFloat(chaos.throttleKbps) || 0;
    const isResponseClosed = () => res.writableEnded || res.destroyed || !res.writable;
    if (kbps > 0 && finalBody.length > 0) {
      // Chunk the body and drip it at ~kbps KB/s (one chunk every 50 ms)
      const bodyBuf = Buffer.from(finalBody, 'utf-8');
      const chunkSize = Math.max(1, Math.floor((kbps * 1024) / 1000 * 50));
      if (isResponseClosed()) return;
      try {
        res.writeHead(finalStatus, finalHeaders);
      } catch (_) {
        return;
      }
      let offset = 0;
      const scheduleNextChunk = () => {
        if (isResponseClosed()) return;
        setTimeout(sendChunk, 50);
      };
      const sendChunk = () => {
        if (isResponseClosed()) return;
        if (offset >= bodyBuf.length) {
          try {
            res.end();
          } catch (_) { /* ignore */ }
          return;
        }
        const slice = bodyBuf.slice(offset, offset + chunkSize);
        offset += chunkSize;
        let canContinue = false;
        try {
          canContinue = res.write(slice);
        } catch (_) {
          return;
        }
        if (canContinue) {
          scheduleNextChunk();
        } else {
          res.once('drain', scheduleNextChunk);
        }
      };
      sendChunk();
    } else {
      if (isResponseClosed()) return;
      try {
        res.writeHead(finalStatus, finalHeaders);
        res.end(finalBody);
      } catch (_) { /* ignore */ }
    }
  };

  if (safeDelay > 0) setTimeout(doSend, safeDelay);
  else doSend();
  return {
    responseDropped: false,
    responseStatus: finalStatus,
    responseBody: finalBody,
  };
}

/**
 * Rebuilds the static + parametric route indexes from the given routes array.
 * Must be called whenever mockRoutes is reassigned.
 */
function buildRouteIndex(routes) {
  const staticHttp = new Map();
  const paramHttp  = new Map(); // Map<segmentCount, Array<{route, originalIndex}>>
  const staticWs   = new Map();
  const paramWs    = new Map(); // Map<segmentCount, Array<{route, originalIndex}>>

  routes.forEach((route, originalIndex) => {
    if (!route.enabled) return;

    const isWs     = route.type === 'websocket';
    const hasParam = route.path.includes(':');
    const normPath = stripTrailingSlashes(route.path) || '/';

    if (hasParam) {
      const segCount = normPath.split('/').length;
      if (isWs) {
        if (!paramWs.has(segCount)) paramWs.set(segCount, []);
        paramWs.get(segCount).push({ route, originalIndex });
      } else {
        if (!paramHttp.has(segCount)) paramHttp.set(segCount, []);
        paramHttp.get(segCount).push({ route, originalIndex });
      }
    } else {
      if (isWs) {
        // WS routes are not method-specific — key by path only
        if (!staticWs.has(normPath)) staticWs.set(normPath, { route, originalIndex });
      } else {
        const key = `${route.method.toUpperCase()}:${normPath}`;
        if (!staticHttp.has(key)) staticHttp.set(key, { route, originalIndex });
      }
    }
  });

  _staticHttp = staticHttp;
  _paramHttp  = paramHttp;
  _staticWs   = staticWs;
  _paramWs    = paramWs;
}

function buildMockHandler() {
  return function (req, res) {
    const method = req.method.toUpperCase();
    const url = req.url || '/';

    // Handle CORS preflight — respond with permissive headers so browser-based
    // frontends can call the mock server from any origin.
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }

    // Parse query string into object
    const qIdx = url.indexOf('?');
    const pathname = qIdx >= 0 ? url.slice(0, qIdx) : url;
    const query = {};
    if (qIdx >= 0) {
      const qs = url.slice(qIdx + 1);
      qs.split('&').forEach(pair => {
        const [k, v] = pair.split('=');
        if (k) query[safeDecode(k)] = safeDecode(v ?? '');
      });
    }

    // Find matching route — two-tier indexed lookup (O(1) for static, O(p) for parametric)
    let matched = null;
    let pathParams = {};
    {
      const normPath    = stripTrailingSlashes(pathname) || '/';
      const specificKey = `${method}:${normPath}`;
      const wildcardKey = `*:${normPath}`;

      const staticSpecific = _staticHttp.get(specificKey) ?? null;
      const staticWildcard = _staticHttp.get(wildcardKey) ?? null;

      // Pick the static candidate with the lower original index (preserves list order)
      let staticCandidate = null;
      if (staticSpecific && staticWildcard) {
        staticCandidate = staticSpecific.originalIndex < staticWildcard.originalIndex
          ? staticSpecific : staticWildcard;
      } else {
        staticCandidate = staticSpecific ?? staticWildcard ?? null;
      }

      // Scan only the parametric subset — indexed by segment count for O(1) bucket lookup
      const incomingSegCount = stripTrailingSlashes(pathname).split('/').length;
      let paramCandidate = null;
      for (const entry of (_paramHttp.get(incomingSegCount) ?? [])) {
        const { route } = entry;
        if (route.method !== '*' && route.method.toUpperCase() !== method) continue;
        const params = matchPath(route.path, pathname);
        if (params !== null) { paramCandidate = { ...entry, params }; break; }
      }

      // Use whichever candidate appeared first in the original list
      if (staticCandidate && (!paramCandidate || staticCandidate.originalIndex < paramCandidate.originalIndex)) {
        matched    = staticCandidate.route;
        pathParams = {};
      } else if (paramCandidate) {
        matched    = paramCandidate.route;
        pathParams = paramCandidate.params;
      }
    }

    if (!matched) {
      const notFoundBody = JSON.stringify({ error: 'No matching mock route', method, path: pathname });
      addLogEntry({
        id: generateMockId(),
        timestamp: new Date().toISOString(),
        method,
        path: pathname,
        query,
        headers: req.headers,
        body: '',
        matchedRouteId: null,
        matchedRouteName: null,
        matchedRoutePath: null,
        responseStatus: 404,
        responseBody: notFoundBody,
      });
      res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(notFoundBody);
      return;
    }

    // Collect body for POST/PUT/PATCH
    let bodyChunks = [];
    req.on('data', chunk => bodyChunks.push(chunk));
    req.on('end', () => {
      let bodyObj = {};
      const rawBody = Buffer.concat(bodyChunks).toString('utf-8');
      try {
        if (rawBody) bodyObj = JSON.parse(rawBody);
      } catch { /* non-JSON body */ }

      // Increment per-route hit counter
      const hitCount = (routeHitCounts.get(matched.id) ?? 0) + 1;
      routeHitCounts.set(matched.id, hitCount);

      const ctx = {
        param: pathParams,
        query,
        body: bodyObj,
        db: cloneJson(mockDb),
        header: req.headers,
        method,
        url,
        _pathname: pathname,
        _requestCount: hitCount,
      };

      // Priority: Script → Rules → Default response
      const scriptResult = runMockScript(matched.script, ctx);
      const matchedRule = !scriptResult ? findMatchingRule(matched.rules, ctx) : null;

      const finalStatus = scriptResult
        ? scriptResult.status
        : matchedRule
          ? matchedRule.statusCode
          : (matched.statusCode || 200);

      const rawResponseBody = scriptResult
        ? scriptResult.body
        : matchedRule
          ? matchedRule.responseBody
          : matched.responseBody;

      const responseBody = interpolate(rawResponseBody, ctx);

      // Merge headers: base route headers, then rule/script overrides
      const headers = { 'Access-Control-Allow-Origin': '*' };
      (matched.responseHeaders || []).forEach(h => {
        if (h.key) headers[h.key] = interpolate(h.value, ctx);
      });
      if (scriptResult) {
        (scriptResult.headers || []).forEach(h => {
          if (h.key) headers[h.key] = h.value;
        });
      }
      if (!headers['Content-Type']) {
        try { JSON.parse(responseBody); headers['Content-Type'] = 'application/json'; }
        catch { headers['Content-Type'] = 'text/plain'; }
      }

      const send = () => {
        res.writeHead(finalStatus, headers);
        res.end(responseBody);
      };

      const delay = Math.min(parseInt(matched.delay, 10) || 0, 30000);
      const chaosResult = applyChaos(matched.chaos, req, res, finalStatus, responseBody, headers, delay);
      const responseDropped = chaosResult ? chaosResult.responseDropped : false;
      const loggedStatus = chaosResult ? chaosResult.responseStatus : finalStatus;
      const loggedBody = chaosResult ? chaosResult.responseBody : responseBody;
      addLogEntry({
        id: generateMockId(),
        timestamp: new Date().toISOString(),
        method,
        path: pathname,
        query,
        headers: req.headers,
        body: rawBody,
        matchedRouteId: matched.id,
        matchedRouteName: matched.description || matched.path,
        matchedRoutePath: matched.path,
        responseStatus: loggedStatus,
        responseBody: loggedBody,
        responseDropped,
      });
      if (chaosResult === null) {
        if (delay > 0) setTimeout(send, delay);
        else send();
      }
    });
  };
}

// ─── WebSocket Upgrade Handler (Feature 7) ────────────────────────────────────

/**
 * Detect whether a WS message is JSON, XML, or plain string.
 * @returns {'json'|'xml'|'string'}
 */
function detectWsMsgType(text) {
  const t = text.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try { JSON.parse(t); return 'json'; } catch (_) {}
  }
  if (t.startsWith('<')) return 'xml';
  return 'string';
}

/**
 * Normalise a message for comparison purposes.
 * JSON → canonical re-serialisation (key order preserved, whitespace stripped).
 * XML  → whitespace between tags collapsed, leading/trailing stripped.
 * string → unchanged.
 */
function normaliseWsMsg(text, type) {
  if (type === 'json') {
    try { return JSON.stringify(JSON.parse(text)); } catch (_) { return text; }
  }
  if (type === 'xml') {
    return text.trim().replace(/>\s+</g, '><').replace(/\s+/g, ' ');
  }
  return text;
}

/**
 * True when the incoming WS message matches a handler's pattern,
 * ignoring insignificant whitespace for JSON and XML messages.
 */
function wsMessagesMatch(incoming, pattern) {
  const inType  = detectWsMsgType(incoming);
  const patType = detectWsMsgType(pattern);
  if (inType === 'json' && patType === 'json') {
    return normaliseWsMsg(incoming, 'json') === normaliseWsMsg(pattern, 'json');
  }
  if (inType === 'xml' && patType === 'xml') {
    return normaliseWsMsg(incoming, 'xml') === normaliseWsMsg(pattern, 'xml');
  }
  return incoming === pattern;
}

function handleWsUpgrade(req, socket, head) {
  const url = req.url || '/';
  let parsedUrl;

  try {
    parsedUrl = new URL(url, 'http://localhost');
  } catch (err) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  const pathname = parsedUrl.pathname;

  // Parse upgrade-request query string
  const wsQuery = {};
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    wsQuery[k] = v;
  }

  // Find first enabled WebSocket route — two-tier indexed lookup
  let matched = null;
  let pathParams = {};
  {
    const normWsPath = stripTrailingSlashes(pathname) || '/';
    const staticWsEntry = _staticWs.get(normWsPath) ?? null;

    const wsSegCount = stripTrailingSlashes(pathname).split('/').length;
    let paramWsCandidate = null;
    for (const entry of (_paramWs.get(wsSegCount) ?? [])) {
      const params = matchPath(entry.route.path, pathname);
      if (params !== null) { paramWsCandidate = { ...entry, params }; break; }
    }

    if (staticWsEntry && (!paramWsCandidate || staticWsEntry.originalIndex < paramWsCandidate.originalIndex)) {
      matched    = staticWsEntry.route;
      pathParams = {};
    } else if (paramWsCandidate) {
      matched    = paramWsCandidate.route;
      pathParams = paramWsCandidate.params;
    }
  }

  if (!matched || !mockWss) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  mockWss.handleUpgrade(req, socket, head, ws => {
    const clientId = String(++wsClientCounter);
    const clientEntry = { ws, clientId };
    mockWsClients.add(clientEntry);

    // Log connect event
    addLogEntry({
      id: generateMockId(),
      timestamp: new Date().toISOString(),
      method: 'WS',
      path: pathname,
      query: {},
      headers: req.headers,
      body: '',
      matchedRouteId: matched.id,
      matchedRouteName: matched.description || matched.path,
      matchedRoutePath: matched.path,
      responseStatus: 101,
      responseBody: '',
      wsEventType: 'ws_connect',
      wsClientId: clientId,
    });

    // Base interpolation context (no incoming message body yet)
    const baseCtx = {
      param: pathParams,
      query: wsQuery,
      header: req.headers,
      method: 'WS',
      url: req.url || pathname,
      _pathname: pathname,
      _requestCount: 0,
      body: {},
    };

    // Send on-connect events
    for (const event of (matched.wsOnConnect || [])) {
      const delay = Math.min(parseInt(event.delay, 10) || 0, 30000);
      setTimeout(() => {
        if (ws.readyState === ws.OPEN) {
          const outPayload = interpolate(event.payload, baseCtx);
          const outType = detectWsMsgType(outPayload);
          ws.send(outPayload);
          addLogEntry({
            id: generateMockId(),
            timestamp: new Date().toISOString(),
            method: 'WS',
            path: pathname,
            query: {},
            headers: {},
            body: '',
            matchedRouteId: matched.id,
            matchedRouteName: matched.description || matched.path,
            matchedRoutePath: matched.path,
            responseStatus: 101,
            responseBody: outPayload,
            wsEventType: 'ws_message_out',
            wsClientId: clientId,
            wsMessageType: outType,
          });
        }
      }, delay);
    }

    ws.on('message', data => {
      const text = data.toString();
      const msgType = detectWsMsgType(text);

      // Log incoming message
      addLogEntry({
        id: generateMockId(),
        timestamp: new Date().toISOString(),
        method: 'WS',
        path: pathname,
        query: {},
        headers: {},
        body: text,
        matchedRouteId: matched.id,
        matchedRouteName: matched.description || matched.path,
        matchedRoutePath: matched.path,
        responseStatus: 101,
        responseBody: '',
        wsEventType: 'ws_message_in',
        wsClientId: clientId,
        wsMessageType: msgType,
      });

      // Build per-message interpolation context (parse JSON body for {{body.x}} access)
      const hitCount = (routeHitCounts.get(matched.id) ?? 0) + 1;
      routeHitCounts.set(matched.id, hitCount);
      let msgBodyObj = {};
      if (msgType === 'json') {
        try { msgBodyObj = JSON.parse(text); } catch (_) {}
      }
      const msgCtx = {
        param: pathParams,
        query: wsQuery,
        header: req.headers,
        method: 'WS',
        url: req.url || pathname,
        _pathname: pathname,
        _requestCount: hitCount,
        body: msgBodyObj,
      };

      // Find and send matching handler response (JSON/XML matched ignoring whitespace)
      const handler = (matched.wsMessageHandlers || []).find(h => wsMessagesMatch(text, h.matchPattern));
      if (handler && ws.readyState === ws.OPEN) {
        const outResponse = interpolate(handler.response, msgCtx);
        const outType = detectWsMsgType(outResponse);
        ws.send(outResponse);
        addLogEntry({
          id: generateMockId(),
          timestamp: new Date().toISOString(),
          method: 'WS',
          path: pathname,
          query: {},
          headers: {},
          body: '',
          matchedRouteId: matched.id,
          matchedRouteName: matched.description || matched.path,
          matchedRoutePath: matched.path,
          responseStatus: 101,
          responseBody: outResponse,
          wsEventType: 'ws_message_out',
          wsClientId: clientId,
          wsMessageType: outType,
        });
      }
    });

    ws.on('close', () => {
      mockWsClients.delete(clientEntry);
      addLogEntry({
        id: generateMockId(),
        timestamp: new Date().toISOString(),
        method: 'WS',
        path: pathname,
        query: {},
        headers: {},
        body: '',
        matchedRouteId: matched.id,
        matchedRouteName: matched.description || matched.path,
        matchedRoutePath: matched.path,
        responseStatus: 101,
        responseBody: '',
        wsEventType: 'ws_disconnect',
        wsClientId: clientId,
      });
    });

    ws.on('error', () => {
      mockWsClients.delete(clientEntry);
    });
  });
}

async function startMockServer(port, routes, { network = false } = {}) {
  await stopMockServer();
  mockRoutes = routes || [];
  buildRouteIndex(mockRoutes);
  mockServerPort = port;
  mockRequestLog = [];
  _clearMockLogFile();
  mockDb = Object.create(null);
  routeHitCounts.clear();
  wsClientCounter = 0;

  // WebSocket support — noServer mode shares the same port
  mockWss = new WebSocketServer({ noServer: true });
  const handler = buildMockHandler();
  // local only also means by a local name: a web page can point its own domain at 127.0.0.1 (DNS rebinding)
  const known = network ? () => true : hostCheck(process.env.APILIX_ALLOWED_HOSTS);
  const makeServer = () => http.createServer((req, res) => {
    if (known(req.headers.host)) return handler(req, res);
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Forbidden: unknown Host header' }));
  }).on('upgrade', (req, socket, head) => (known(req.headers.host) ? handleWsUpgrade(req, socket, head) : socket.destroy()));
  // this machine only, unless the user asked to reach the mocks from other devices
  mockServerInstance = await listenAll(makeServer, port, network ? [undefined] : LOOPBACK);
}

function stopMockServer() {
  return new Promise(resolve => {
    if (!mockServerInstance) { resolve(); return; }

    // Terminate all active WS connections
    for (const { ws } of mockWsClients) {
      try { ws.terminate(); } catch (_) {}
    }
    mockWsClients.clear();

    if (mockWss) {
      mockWss.close();
      mockWss = null;
    }

    Promise.all(mockServerInstance.map(server => new Promise(done => server.close(done)))).then(() => {
      mockServerInstance = null;
      resolve();
    });
  });
}

// GET /api/mock/status
app.get('/api/mock/status', (_req, res) => {
  res.json({ running: mockServerInstance !== null, port: mockServerPort });
});

// POST /api/mock/start  { port, routes }
app.post('/api/mock/start', async (req, res) => {
  const { port, routes, network } = req.body;
  const p = parseInt(port, 10) || 3002;
  if (p < 1024 || p > 65535) {
    return res.status(400).json({ error: 'Port must be between 1024 and 65535' });
  }
  try {
    await startMockServer(p, routes || [], { network: network === true });
    res.json({ ok: true, port: p });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mock/stop
app.post('/api/mock/stop', async (_req, res) => {
  await stopMockServer();
  res.json({ ok: true });
});

// PUT /api/mock/routes — sync all routes while server is running
app.put('/api/mock/routes', (req, res) => {
  mockRoutes = req.body.routes || [];
  buildRouteIndex(mockRoutes);
  res.json({ ok: true, count: mockRoutes.length });
});

// GET /api/mock-log — return traffic log (newest first)
app.get('/api/mock-log', (_req, res) => {
  res.json({ entries: [...mockRequestLog].reverse() });
});

// DELETE /api/mock-log — clear traffic log
app.delete('/api/mock-log', (_req, res) => {
  mockRequestLog = [];
  _clearMockLogFile();
  res.json({ ok: true });
});

// GET /api/mock-db — inspect persistent mock state
app.get('/api/mock-db', (_req, res) => {
  res.json({ data: cloneJson(mockDb), keys: Object.keys(mockDb) });
});

// DELETE /api/mock-db — clear persistent mock state
app.delete('/api/mock-db', (_req, res) => {
  mockDb = Object.create(null);
  res.json({ ok: true });
});

// ─── Git Sync Routes ───────────────────────────────────────────────────────────
//
// These routes use `simple-git` to maintain a local git repository per
// workspace inside {userData}/git-sync/workspaces/{workspaceId}/.
// The userData path is supplied by the renderer via the request body
// because the server process may not have direct access to Electron's
// app.getPath('userData') — it receives it once per call.
//
// All three routes share the same validation and git-repo bootstrap logic.

const { loadSimpleGit } = require('./simple-git-loader');
const { resolveRepoDir, writeWorkspaceFile, readWorkspaceFile } = require('./sync-git-file');

function assertGitAvailable(res) {
  if (!loadSimpleGit()) {
    res.status(501).json({ error: 'simple-git package not installed. Run: npm install simple-git in the server directory.' });
    return false;
  }
  return true;
}

/**
 * Bootstrap a local git repo for the given workspace.
 * Returns a simple-git instance pointing at `repoDir`.
 */
async function ensureRepo(repoDir, config) {
  if (!fs.existsSync(repoDir)) {
    fs.mkdirSync(repoDir, { recursive: true });
  }
  const git = loadSimpleGit()(repoDir);
  // its own repository, not one that happens to contain the data folder
  const isRepo = await git.raw(['rev-parse', '--git-dir']).then((dir) => dir.trim() === '.git', () => false);
  if (!isRepo) {
    await git.init();
    // a copy left by a sync that had no repository of its own would block the checkout
    fs.rmSync(path.join(repoDir, 'workspace.json'), { force: true });
  }

  // Self-heal interrupted git operations from previous failed sync attempts.
  // This prevents errors like:
  // "needs merge" / "resolve your current index first".
  await git.raw(['merge', '--abort']).catch(() => {});
  await git.raw(['rebase', '--abort']).catch(() => {});
  await git.raw(['cherry-pick', '--abort']).catch(() => {});
  const repoStatus = await git.status().catch(() => null);
  if (repoStatus?.conflicted?.length) {
    await git.reset(['--hard']).catch(() => {});
  }

  // Set remote
  const remotes = await git.getRemotes();
  if (!remotes.find(r => r.name === 'origin')) {
    await git.addRemote('origin', config.remote);
  } else {
    await git.remote(['set-url', 'origin', config.remote]);
  }
  // Configure author
  if (config.authorName) await git.addConfig('user.name', config.authorName);
  if (config.authorEmail) await git.addConfig('user.email', config.authorEmail);
  // Always use merge strategy on pull (avoids "divergent branches" error)
  await git.addConfig('pull.rebase', 'false');
  // Ensure the target branch exists locally and is checked out before commit/push.
  const branch = config.branch || 'main';
  const localBranches = await git.branchLocal();
  if (localBranches.all.includes(branch)) {
    await git.checkout(branch);
  } else {
    await git.checkoutLocalBranch(branch);
  }
  return git;
}

// POST /api/sync/git/push
app.post('/api/sync/git/push', async (req, res) => {
  if (!assertGitAvailable(res)) return;
  const { workspaceId, data, config, expectedVersion } = req.body;
  const dataDir = process.env.APILIX_DATA_DIR || req.body.dataDir; // in the desktop app, the page does not choose it
  if (!workspaceId || !data || !config?.remote || !dataDir) {
    return res.status(400).json({ error: 'workspaceId, data, config.remote, and dataDir are required' });
  }
  // Guard path traversal
  const repoBase = path.join(dataDir, 'git-sync', 'workspaces');
  const repoDir = resolveRepoDir(repoBase, workspaceId);
  if (!repoDir) {
    return res.status(400).json({ error: 'Invalid workspaceId' });
  }
  try {
    const branch = config.branch || 'main';
    const git = await ensureRepo(repoDir, config);
    // Build authenticated remote URL once — reused for fetch and push.
    let remote = config.remote;
    if (config.token && config.username) {
      const remoteUrl = new URL(remote);
      remoteUrl.username = encodeURIComponent(config.username);
      remoteUrl.password = encodeURIComponent(config.token);
      remote = remoteUrl.toString();
    }
    if (expectedVersion) {
      await git.fetch(remote, branch);
      const fetchedVersion = await git.revparse(['FETCH_HEAD']).catch(() => null);
      if (!fetchedVersion || fetchedVersion !== expectedVersion) {
        return res.status(409).json({
          error: 'Remote changed since merge started',
          code: 'STALE_VERSION',
          expectedVersion,
          currentVersion: fetchedVersion,
        });
      }
    }
    // Sync local history with remote before committing so the push is always a
    // fast-forward. This fixes non-fast-forward rejections on a fresh local repo
    // whose history doesn't include the remote's existing commits, and drops the
    // commit of an earlier push that failed (it is made again below).
    const matchRemote = async () => {
      try {
        await git.checkout(branch);
      } catch {
        await git.checkoutBranch(branch, 'FETCH_HEAD');
      }
      await git.reset(['--hard', 'FETCH_HEAD']);
    };
    let remoteHasBranch = true;
    if (expectedVersion) {
      await matchRemote(); // fetched and verified above
    } else {
      try {
        await git.fetch(remote, branch);
        await matchRemote();
      } catch (fetchErr) {
        const msg = String(fetchErr?.message || fetchErr);
        const branchMissing =
          msg.includes("couldn't find remote ref") ||
          msg.includes('not found in upstream') ||
          msg.includes('Remote branch');
        if (!branchMissing) throw fetchErr;
        remoteHasBranch = false;
        // Remote branch doesn't exist yet — first push will create it, which is fine.
      }
    }
    writeWorkspaceFile(repoDir, data);
    await git.add('workspace.json');
    const status = await git.status();
    const staged = status.files.some((f) => f.index !== ' ' && f.index !== '?');
    if (!staged && remoteHasBranch) {
      return res.json({ ok: true, message: 'Nothing to commit' });
    }
    if (staged) await git.commit(`chore: sync workspace ${workspaceId} at ${new Date().toISOString()}`);
    await git.push(remote, branch, ['--set-upstream']);
    res.json({ ok: true });
  } catch (err) {
    const stderr = err?.git?.all ?? '';
    res.status(500).json({ error: err.message, ...(stderr && { stderr }) });
  }
});

// POST /api/sync/git/pull
app.post('/api/sync/git/pull', async (req, res) => {
  if (!assertGitAvailable(res)) return;
  const { workspaceId, config } = req.body;
  const dataDir = process.env.APILIX_DATA_DIR || req.body.dataDir; // in the desktop app, the page does not choose it
  if (!workspaceId || !config?.remote || !dataDir) {
    return res.status(400).json({ error: 'workspaceId, config.remote, and dataDir are required' });
  }
  const repoBase = path.join(dataDir, 'git-sync', 'workspaces');
  const repoDir = resolveRepoDir(repoBase, workspaceId);
  if (!repoDir) {
    return res.status(400).json({ error: 'Invalid workspaceId' });
  }
  try {
    const git = await ensureRepo(repoDir, config);
    const branch = config.branch || 'main';
    let remote = config.remote;
    if (config.token && config.username) {
      const url = new URL(remote);
      url.username = encodeURIComponent(config.username);
      url.password = encodeURIComponent(config.token);
      remote = url.toString();
    }
    // Deterministic pull behavior:
    // fetch remote branch and hard-reset local branch to fetched HEAD.
    // This avoids merge conflicts in the local mirror repo used for sync.
    try {
      await git.fetch(remote, branch);
    } catch (fetchErr) {
      const message = String(fetchErr?.message || fetchErr);
      if (
        message.includes('couldn\'t find remote ref') ||
        message.includes('Remote branch') ||
        message.includes('not found in upstream origin')
      ) {
        return res.status(404).json({ error: `No remote branch ${branch}` });
      }
      throw fetchErr;
    }
    // Checkout the branch — on a fresh repo the local branch is unborn so a plain
    // `git checkout main` fails with "pathspec 'main' did not match any file(s)".
    // In that case, create the branch pointing directly at FETCH_HEAD instead.
    try {
      await git.checkout(branch);
    } catch {
      await git.checkoutBranch(branch, 'FETCH_HEAD');
    }
    await git.reset(['--hard', 'FETCH_HEAD']);
    const data = readWorkspaceFile(repoDir);
    if (data === undefined) {
      return res.status(404).json({ error: 'No workspace.json in remote' });
    }
    const log = await git.log(['HEAD', '-1']).catch(() => null);
    const version = await git.revparse(['HEAD']).catch(() => null);
    res.json({
      data,
      timestamp: log?.latest?.date ?? null,
      version,
    });
  } catch (err) {
    const stderr = err?.git?.all ?? '';
    res.status(500).json({ error: err.message, ...(stderr && { stderr }) });
  }
});

// POST /api/sync/git/timestamp
app.post('/api/sync/git/timestamp', async (req, res) => {
  if (!assertGitAvailable(res)) return;
  const { workspaceId, config } = req.body;
  const dataDir = process.env.APILIX_DATA_DIR || req.body.dataDir; // in the desktop app, the page does not choose it
  if (!workspaceId || !config?.remote || !dataDir) {
    return res.status(400).json({ error: 'workspaceId, config.remote, and dataDir are required' });
  }
  const repoBase = path.join(dataDir, 'git-sync', 'workspaces');
  const repoDir = resolveRepoDir(repoBase, workspaceId);
  if (!repoDir) {
    return res.status(400).json({ error: 'Invalid workspaceId' });
  }
  try {
    const git = await ensureRepo(repoDir, config);
    let remote = config.remote;
    if (config.token && config.username) {
      const url = new URL(remote);
      url.username = encodeURIComponent(config.username);
      url.password = encodeURIComponent(config.token);
      remote = url.toString();
    }
    // Shallow fetch (depth=1) — only the tip commit, no full history download.
    // Read from FETCH_HEAD to avoid mutating any persistent local ref.
    const branch = config.branch || 'main';
    await git.fetch([remote, branch, '--depth=1']);
    const version = await git.revparse(['FETCH_HEAD']).catch(() => null);
    const log = await git.log(['FETCH_HEAD', '-1']).catch(() => null);
    if (!log || !log.latest) {
      return res.json({ timestamp: null, version });
    }
    res.json({ timestamp: log.latest.date, version });
  } catch (err) {
    res.json({ timestamp: null, version: null });
  }
});

// POST /api/sync/git/test-connection
app.post('/api/sync/git/test-connection', async (req, res) => {
  if (!assertGitAvailable(res)) return;
  const { config } = req.body;
  if (!config?.remote || typeof config.remote !== 'string') {
    return res.status(400).json({ error: 'config.remote is required' });
  }

  // Reject non-network schemes (file://, local paths) to prevent SSRF against the
  // server's own filesystem or private network resources.
  if (!/^(https?:\/\/|ssh:\/\/|git@)/i.test(config.remote)) {
    return res.json({ ok: false, message: 'Remote URL must use https, http, ssh, or git@' });
  }

  // Keep the original (credential-free) URL for safe error messages.
  const safeRemote = config.remote;
  let remote = config.remote;

  if (config.token && config.username) {
    try {
      const remoteUrl = new URL(remote);
      remoteUrl.username = encodeURIComponent(config.username);
      remoteUrl.password = encodeURIComponent(config.token);
      remote = remoteUrl.toString();
    } catch {
      return res.json({ ok: false, message: 'Remote URL is not a valid URL' });
    }
  }
  try {
    // git ls-remote authenticates and lists refs without cloning or writing anything.
    const git = loadSimpleGit()();
    await git.listRemote(['--heads', remote]);
    return res.json({ ok: true, message: 'Connected — remote is reachable and credentials are valid' });
  } catch (err) {
    // Scrub any credential-embedded URL that simple-git may include in its error
    // message before returning it to the client.
    const raw = String(err?.message || err);
    const msg = remote !== safeRemote ? raw.replaceAll(remote, safeRemote) : raw;
    if (/authentication failed|could not read username|invalid credentials|bad credentials/i.test(msg)) {
      return res.json({ ok: false, message: 'Authentication failed — check Username and Token' });
    }
    if (/repository.*not found|does not exist|not found/i.test(msg)) {
      return res.json({ ok: false, message: 'Repository not found — check Remote URL' });
    }
    if (/could not resolve host|unable to connect|network|connection refused/i.test(msg)) {
      return res.json({ ok: false, message: 'Network error — could not reach remote host' });
    }
    return res.json({ ok: false, message: msg });
  }
});

// ─── Error handler ─────────────────────────────────────────────────────────────
// Catches errors forwarded by next(err), including CORS rejections.
// Returns a plain JSON error without leaking internal stack traces.
// eslint-disable-next-line no-unused-vars
// Register this at the very end of the file, just before app.listen(...).
// eslint-disable-next-line no-unused-vars
function errorHandler(err, _req, res, _next) {
  const status = err.status || 500;
  if (status >= 500) console.error('Server error:', err);
  res.status(status).json({ error: err.message || 'Internal server error' });
}
// ─── CDP Browser Capture ──────────────────────────────────────────────────────

/**
 * Middleware that restricts access to loopback clients only (127.0.0.1 / ::1).
 * CDP endpoints expose sensitive network data so they must not be reachable from
 * external interfaces.
 */
function _cdpLoopbackOnly(req, res, next) {
  const addr = req.socket.remoteAddress;
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') {
    return next();
  }
  return res.status(403).json({ ok: false, error: 'Forbidden: loopback only' });
}

const WebSocket = require('ws');

let _cdpWs = null;
/** @type {Set<import('express').Response>} */
const _cdpSseClients = new Set();
/** @type {Map<string, object>} */
const _cdpRequestMap = new Map();
let _cdpMsgId = 1;
let _cdpEntryId = 1;
/** @type {Map<number, { resolve: Function, reject: Function }>} */
const _cdpPending = new Map();

function _cdpBroadcast(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of _cdpSseClients) {
    if (res.writableEnded || res.destroyed) {
      _cdpSseClients.delete(res);
      continue;
    }
    try {
      res.write(line);
    } catch (_) {
      _cdpSseClients.delete(res);
    }
  }
}

function _cdpGetHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      return Array.isArray(value) ? value.join('\n') : String(value ?? '');
    }
  }
  return '';
}

function _cdpParseCookieHeader(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/;\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const idx = part.indexOf('=');
      return {
        name: idx === -1 ? part : part.slice(0, idx),
        value: idx === -1 ? '' : part.slice(idx + 1),
        raw: part,
      };
    });
}

function _cdpParseSetCookieHeader(raw) {
  if (!raw) return [];
  const lines = Array.isArray(raw)
    ? raw.flatMap((value) => String(value).split(/\r?\n/))
    : String(raw).split(/\r?\n/);

  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(';').map((part) => part.trim()).filter(Boolean);
      const firstPart = parts[0] || '';
      const idx = firstPart.indexOf('=');
      const attributes = parts.slice(1).map((part) => {
        const attrIdx = part.indexOf('=');
        return {
          key: attrIdx === -1 ? part : part.slice(0, attrIdx),
          value: attrIdx === -1 ? null : part.slice(attrIdx + 1),
        };
      });
      const getAttr = (name) => {
        const found = attributes.find((attr) => attr.key.toLowerCase() === name);
        return found ? found.value : undefined;
      };
      const hasFlag = (name) => attributes.some((attr) => attr.key.toLowerCase() === name);
      return {
        name: idx === -1 ? firstPart : firstPart.slice(0, idx),
        value: idx === -1 ? '' : firstPart.slice(idx + 1),
        raw: line,
        attributes,
        domain: getAttr('domain'),
        path: getAttr('path'),
        expires: getAttr('expires'),
        maxAge: getAttr('max-age'),
        sameSite: getAttr('samesite'),
        secure: hasFlag('secure'),
        httpOnly: hasFlag('httponly'),
        partitioned: hasFlag('partitioned'),
      };
    });
}

function _cdpNormalizeMethod(method) {
  return String(method || 'GET').trim().toUpperCase();
}

function _cdpSendCommand(method, params) {
  return new Promise((resolve, reject) => {
    if (!_cdpWs || _cdpWs.readyState !== WebSocket.OPEN) {
      return reject(new Error('CDP WebSocket not connected'));
    }
    const id = _cdpMsgId++;
    _cdpPending.set(id, { resolve, reject });
    _cdpWs.send(JSON.stringify({ id, method, params }));
    // Timeout individual commands after 5s
    setTimeout(() => {
      if (_cdpPending.has(id)) {
        _cdpPending.delete(id);
        reject(new Error(`CDP command ${method} timed out`));
      }
    }, 5000);
  });
}

function _cdpDisconnect() {
  if (_cdpWs) {
    try { _cdpWs.close(); } catch (_) {}
    _cdpWs = null;
  }
  _cdpRequestMap.clear();
  _cdpPending.clear();
  _cdpBroadcast('stopped', {});
}

async function _cdpConnect(port) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => {
        try {
          const targets = JSON.parse(body);
          const target = targets.find(t => t.type === 'page');
          if (!target || !target.webSocketDebuggerUrl) {
            return reject(new Error('No debuggable page target found. Make sure a tab is open in Chrome.'));
          }
          resolve(target.webSocketDebuggerUrl);
        } catch (e) {
          reject(new Error('Failed to parse Chrome target list: ' + e.message));
        }
      });
    });
    req.on('error', (e) => reject(new Error(`Chrome not reachable on port ${port}: ${e.message}`)));
    req.setTimeout(3000, () => { req.destroy(); reject(new Error(`Connection to Chrome on port ${port} timed out`)); });
  });
}

// POST /api/cdp/connect — attach CDP to a running Chrome instance
app.post('/api/cdp/connect', _cdpLoopbackOnly, async (req, res) => {
  const port = Number(req.body?.port) || 9222;

  if (_cdpWs && _cdpWs.readyState === WebSocket.OPEN) {
    return res.json({ ok: true, alreadyConnected: true });
  }

  try {
    const wsUrl = await _cdpConnect(port);
    _cdpWs = new WebSocket(wsUrl);

    _cdpWs.on('open', async () => {
      try {
        await _cdpSendCommand('Network.enable', {});
        res.json({ ok: true });
      } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
      }
    });

    _cdpWs.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      // Handle command responses
      if (msg.id !== undefined && _cdpPending.has(msg.id)) {
        const p = _cdpPending.get(msg.id);
        _cdpPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
        return;
      }

      if (!msg.method) return;

      if (msg.method === 'Network.requestWillBeSent') {
        const { requestId, request, timestamp } = msg.params;
        let domain = '';
        try {
          domain = new URL(request.url).hostname;
        } catch (_) {}
        const entry = {
          id: `cap_${_cdpEntryId++}`,
          timestamp: Math.round(timestamp * 1000),
          method: _cdpNormalizeMethod(request.method),
          url: request.url,
          domain,
          requestHeaders: request.headers || {},
          requestCookies: _cdpParseCookieHeader(_cdpGetHeaderValue(request.headers, 'cookie')),
          requestBody: request.postData || null,
          state: 'pending',
        };
        _cdpRequestMap.set(requestId, entry);
        _cdpBroadcast('request', entry);
      }

      if (msg.method === 'Network.responseReceived') {
        const { requestId, response, type } = msg.params;
        const entry = _cdpRequestMap.get(requestId);
        if (entry) {
          entry.status = response.status;
          entry.statusText = response.statusText;
          entry.mimeType = response.mimeType;
          entry.resourceType = type || 'Other';
          entry.responseHeaders = response.headers || {};
          entry.responseCookies = _cdpParseSetCookieHeader(_cdpGetHeaderValue(response.headers, 'set-cookie'));
        }
      }

      if (msg.method === 'Network.loadingFinished') {
        const { requestId, encodedDataLength, timestamp } = msg.params;
        const entry = _cdpRequestMap.get(requestId);
        if (!entry) return;
        entry.size = encodedDataLength;
        if (entry.timestamp) {
          entry.duration = Math.round(timestamp * 1000) - entry.timestamp;
        }
        entry.state = 'complete';
        try {
          const bodyResult = await _cdpSendCommand('Network.getResponseBody', { requestId });
          let body = bodyResult.body || '';
          if (bodyResult.base64Encoded) {
            // Keep as truncated base64 marker — don't bloat SSE with binary
            body = body.length > 512 ? '[binary data]' : body;
          } else if (body.length > 1_000_000) {
            body = body.slice(0, 1_000_000) + '\n[truncated]';
          }
          entry.responseBody = body;
        } catch (_) {
          entry.responseBody = null;
        }
        _cdpBroadcast('response', entry);
        _cdpRequestMap.delete(requestId);
      }

      if (msg.method === 'Network.loadingFailed') {
        const { requestId, errorText } = msg.params;
        const entry = _cdpRequestMap.get(requestId);
        if (entry) {
          entry.state = 'failed';
          entry.errorText = errorText;
          _cdpBroadcast('failed', { id: requestId, errorText });
          _cdpRequestMap.delete(requestId);
        }
      }
    });

    _cdpWs.on('close', () => {
      _cdpWs = null;
      _cdpBroadcast('stopped', {});
    });

    _cdpWs.on('error', (e) => {
      console.error('[CDP] WebSocket error:', e.message);
      if (res.headersSent) {
        _cdpDisconnect();
      } else {
        _cdpWs = null;
        res.status(500).json({ ok: false, error: 'CDP WebSocket error: ' + e.message });
      }
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// GET /api/cdp/stream — SSE stream of CDP events
app.get('/api/cdp/stream', _cdpLoopbackOnly, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  // Send a heartbeat comment every 15s to keep the connection alive through proxies
  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch (_) { clearInterval(heartbeat); }
  }, 15000);
  _cdpSseClients.add(res);
  req.on('close', () => {
    clearInterval(heartbeat);
    _cdpSseClients.delete(res);
  });
});

// POST /api/cdp/disconnect — close CDP connection
app.post('/api/cdp/disconnect', _cdpLoopbackOnly, (_req, res) => {
  _cdpDisconnect();
  res.json({ ok: true });
});

// ─── Database connection routes ────────────────────────────────────────────────

async function handleDatabaseTestConnection(req, res) {
  const payload = req.body || {};
  const { variables, ...rawConfig } = payload;
  const config = resolveDatabaseConfigTemplates(rawConfig, variables || {});
  if (!config || !config.type) {
    return res.status(400).json({ error: 'Missing required field: type' });
  }
  const VALID_TYPES = ['mysql', 'postgres', 'mongodb', 'sqlite', 'redis', 'cassandra', 'dynamodb', 'oracle', 'mssql'];
  if (!VALID_TYPES.includes(config.type)) {
    return res.status(400).json({ error: `Invalid database type: "${config.type}". Must be one of: ${VALID_TYPES.join(', ')}` });
  }
  const validationError = validateDatabaseConfig(config, false);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }
  try {
    const result = await dbManager.testConnection(config);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

/**
 * POST /api/databases/test
 * Body: DatabaseConnection config (no _id required)
 * Response: { ok: boolean, error?: string, latencyMs?: number }
 */
app.post('/api/databases/test', handleDatabaseTestConnection);

// Backward-compatible alias
app.post('/api/databases/test-connection', handleDatabaseTestConnection);

/**
 * POST /api/databases/query
 * Execute a SQL, MongoDB, Redis, or DynamoDB operation against an established pool.
 * Body (SQL):     { connectionId, sql, params? }
 * Body (Redis):   { connectionId, command, args? }
 * Body (MongoDB): { connectionId, operation, document, collection?, options? }
 * Body (Dynamo):  { connectionId, operation, input }
 * Internal scripting uses injected db function hooks; this endpoint is for
 * explicit external callers that need direct query execution.
 */
app.post('/api/databases/query', async (req, res) => {
  const {
    connectionId,
    sql,
    params,
    operation,
    document: doc,
    collection,
    options,
    command,
    args,
    input,
  } = req.body;
  if (typeof connectionId !== 'string' || !connectionId.trim()) {
    return res.status(400).json({ error: 'connectionId is required' });
  }

  try {
    if (sql !== undefined) {
      if (typeof sql !== 'string') {
        return res.status(400).json({ error: 'sql must be a string' });
      }
      if (params !== undefined && !Array.isArray(params)) {
        return res.status(400).json({ error: 'params must be an array when provided' });
      }
      const poolType = dbManager.getPoolType(connectionId);
      if (!poolType) {
        return res.status(400).json({ error: 'No open pool for this connectionId. Call /api/databases/pool/open first.' });
      }
      if (!['mysql', 'postgres', 'sqlite', 'cassandra', 'oracle', 'mssql'].includes(poolType)) {
        return res.status(400).json({ error: 'sql is only supported for SQL-like pools' });
      }
      const result = await dbManager.executeQuery(connectionId, sql, params || []);
      res.json({ success: true, ...result });
    } else if (command !== undefined) {
      if (typeof command !== 'string') {
        return res.status(400).json({ error: 'command must be a string' });
      }
      if (args !== undefined && !Array.isArray(args)) {
        return res.status(400).json({ error: 'args must be an array when provided' });
      }
      const poolType = dbManager.getPoolType(connectionId);
      if (!poolType) {
        return res.status(400).json({ error: 'No open pool for this connectionId. Call /api/databases/pool/open first.' });
      }
      if (poolType !== 'redis') {
        return res.status(400).json({ error: 'command is only supported for redis pools' });
      }
      const result = await dbManager.executeRedisCommand(connectionId, command, args || []);
      res.json({ success: true, ...result });
    } else if (operation !== undefined) {
      if (typeof operation !== 'string') {
        return res.status(400).json({ error: 'operation must be a string' });
      }
      const poolType = dbManager.getPoolType(connectionId);
      if (!poolType) {
        return res.status(400).json({ error: 'No open pool for this connectionId. Call /api/databases/pool/open first.' });
      }
      if (poolType === 'dynamodb') {
        const dynInput = input ?? doc;
        if (dynInput !== undefined && (dynInput === null || typeof dynInput !== 'object' || Array.isArray(dynInput))) {
          return res.status(400).json({ error: 'input must be an object when provided' });
        }
        const result = await dbManager.executeDynamoOperation(connectionId, operation, dynInput || {});
        return res.json({ success: true, ...result });
      }
      if (poolType !== 'mongodb') {
        return res.status(400).json({ error: 'operation is only supported for mongodb or dynamodb pools' });
      }

      if (doc !== undefined && (doc === null || typeof doc !== 'object' || Array.isArray(doc))) {
        return res.status(400).json({ error: 'document must be an object when provided' });
      }
      if (collection !== undefined && (typeof collection !== 'string' || !collection.trim())) {
        return res.status(400).json({ error: 'collection must be a non-empty string when provided' });
      }
      if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
        return res.status(400).json({ error: 'options must be an object when provided' });
      }
      const mongoDocument = {
        ...(doc || {}),
        ...(collection ? { collection: String(collection).trim() } : {}),
      };
      if (!mongoDocument.collection && operation !== 'aggregate') {
        return res.status(400).json({ error: 'collection is required for mongodb operations' });
      }
      const result = await dbManager.mongoQuery(connectionId, operation, mongoDocument, options || {});
      res.json({ success: true, ...result });
    } else {
      res.status(400).json({ error: 'One of "sql", "command", or "operation" must be provided' });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/databases/pool/open
 * Open a persistent pool for a connection.
 * Body: DatabaseConnection config with _id + optional variables for template resolution
 */
app.post('/api/databases/pool/open', async (req, res) => {
  const payload = req.body || {};
  const { variables, ...rawConfig } = payload;
  const config = resolveDatabaseConfigTemplates(rawConfig, variables || {});
  if (!config || !config._id || !config.type) {
    return res.status(400).json({ error: 'Missing required fields: _id, type' });
  }
  const VALID_TYPES = ['mysql', 'postgres', 'mongodb', 'sqlite', 'redis', 'cassandra', 'dynamodb', 'oracle', 'mssql'];
  if (!VALID_TYPES.includes(config.type)) {
    return res.status(400).json({ error: `Invalid database type: "${config.type}". Must be one of: ${VALID_TYPES.join(', ')}` });
  }
  const validationError = validateDatabaseConfig(config, true);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }
  try {
    await dbManager.createPool(config._id, config);
    res.json({ ok: true, poolId: config._id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/databases/query-readonly
 * One read-only query on its own connection (for the agent): see database-readonly.js.
 * Body: DatabaseConnection config + { variables, sql, maxRows, timeoutMs }
 */
app.post('/api/databases/query-readonly', async (req, res) => {
  const { variables, sql, maxRows, timeoutMs, ...rawConfig } = req.body || {};
  const config = resolveDatabaseConfigTemplates(rawConfig, variables || {});
  if (!config || !config.type) return res.status(400).json({ error: 'Missing required field: type' });
  if (!require('./database-readonly').ENGINES.includes(config.type)) {
    return res.status(400).json({ error: 'Read-only queries support postgres, mysql and sqlite only' });
  }
  const validationError = validateDatabaseConfig(config, false);
  if (validationError) return res.status(400).json({ error: validationError });
  try {
    const result = await require('./database-readonly').readOnlyQuery(config, sql, { maxRows, timeoutMs });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/dataset/preview
 * The first rows a data source would give, to check it before a run. Same read-only rules as a run.
 * Body: { source, databases: [the connection], variables, full? } (`full`: every row, up to the limit, not only the first 50)
 */
app.post('/api/dataset/preview', async (req, res) => {
  const { source, databases, variables, full } = req.body || {};
  try {
    const list = Array.isArray(databases) ? databases : [];
    const { columns, rows, truncated } = await loadDataSourceRows(source, makeDatasetDeps(list, variables && typeof variables === 'object' ? variables : {}));
    res.json({ ok: true, columns, rows: full === true ? rows : rows.slice(0, 50), total: rows.length, truncated });
  } catch (err) {
    res.status(err instanceof InputError ? 400 : 500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/dataset/sql-objects
 * Tables (and the columns of one) of a SQL connection, for the data source picker. Read-only, fixed queries.
 * Body: { connection, variables, table?, schema? }
 */
app.post('/api/dataset/sql-objects', async (req, res) => {
  const { connection, variables, table, schema } = req.body || {};
  try {
    const config = resolveDatabaseConfigTemplates(connection || {}, variables || {});
    const { readOnlyQuery, ENGINES } = require('./database-readonly');
    if (!config || !ENGINES.includes(config.type)) return res.status(400).json({ ok: false, error: 'Tables can be listed for postgres, mysql and sqlite connections' });
    const invalid = validateDatabaseConfig(config, false);
    if (invalid) return res.status(400).json({ ok: false, error: invalid });
    const lit = (v) => { if (!/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(v)) throw new InputError('Not a plain table name'); return `'${v}'`; };
    if (table) {
      const t = lit(String(table));
      const sch = schema ? lit(String(schema)) : null;
      const sql = config.type === 'sqlite'
        ? `SELECT name FROM pragma_table_info(${t}) ORDER BY cid`
        : `SELECT column_name AS name FROM information_schema.columns WHERE table_name = ${t}${sch ? ` AND table_schema = ${sch}` : (config.type === 'mysql' ? ' AND table_schema = DATABASE()' : " AND table_schema NOT IN ('pg_catalog','information_schema')")} ORDER BY ordinal_position`;
      const out = await readOnlyQuery(config, sql, { maxRows: 500 });
      return res.json({ ok: true, columns: out.rows.map(r => String(r.name ?? r.NAME ?? r.column_name ?? Object.values(r)[0])) });
    }
    const sql = {
      postgres: "SELECT table_schema AS schema, table_name AS name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1, 2",
      mysql: 'SELECT table_schema AS `schema`, table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY 2',
      sqlite: "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY 1",
    }[config.type];
    const out = await readOnlyQuery(config, sql, { maxRows: 1000 });
    res.json({
      ok: true,
      tables: out.rows.map(r => ({ schema: r.schema ?? r.SCHEMA ?? r.table_schema ?? undefined, name: String(r.name ?? r.NAME ?? r.table_name ?? Object.values(r)[0]) })),
      truncated: out.truncated,
    });
  } catch (err) {
    res.status(err instanceof InputError ? 400 : 500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/databases/pool/close
 * Close a persistent pool.
 * Body: { poolId: string }
 */
app.post('/api/databases/pool/close', async (req, res) => {
  const { poolId } = req.body;
  if (!poolId) return res.status(400).json({ error: 'poolId is required' });
  await dbManager.closePool(poolId);
  res.json({ ok: true });
});

// ─── Error handler ─────────────────────────────────────────────────────────────
// Catches errors forwarded by next(err), including CORS rejections.
// Returns a plain JSON error without leaking internal stack traces.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('Server error:', err);
  res.status(status).json({ error: err.message || 'Internal server error' });
});

// ─── Database Operations (MongoDB) ─────────────────────────────────────────────

// Loaded on first use: the MongoDB driver is a large module.
const mongoEngine = new Proxy({}, {
  get: (_, key) => {
    const real = require('@apilix/core/mongo-engine');
    const value = real[key];
    return typeof value === 'function' ? value.bind(real) : value;
  },
});

app.post('/api/database/test-connection', async (req, res) => {
  try {
    const { uri } = req.body || {};
    if (!uri || typeof uri !== 'string') {
      return res.status(400).json({ error: 'Connection URI is required' });
    }
    const success = await mongoEngine.testConnection(uri);
    res.json({ success });
  } catch (err) {
    console.error('Database test error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/database/collections', async (req, res) => {
  try {
    const { uri, database } = req.body || {};
    if (!uri || typeof uri !== 'string') {
      return res.status(400).json({ error: 'Connection URI is required' });
    }
    if (!database || typeof database !== 'string') {
      return res.status(400).json({ error: 'Database name is required' });
    }
    const collections = await mongoEngine.listCollections(uri, database);
    res.json({ collections });
  } catch (err) {
    console.error('List collections error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/database/query', async (req, res) => {
  try {
    const { uri, database, collection, query, limit } = req.body || {};
    if (!uri || typeof uri !== 'string') {
      return res.status(400).json({ error: 'Connection URI is required' });
    }
    if (!database || typeof database !== 'string') {
      return res.status(400).json({ error: 'Database name is required' });
    }
    if (!collection || typeof collection !== 'string') {
      return res.status(400).json({ error: 'Collection name is required' });
    }
    const result = await mongoEngine.executeQuery(uri, database, collection, query, limit);
    res.json(result);
  } catch (err) {
    console.error('Database query error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Schedules ─────────────────────────────────────────────────────────────────
// Runs the schedules the client sends (see schedules.js), with the same engine as /api/run.
const { createScheduler, createCoreExecutor, createScheduleRouter } = require('./schedules');
const scheduler = createScheduler({
  fetch: (url, init) => fetch(url, init),
  log: (line) => console.warn(line),
  execute: createCoreExecutor({
    prepareCollectionRun,
    executePreparedCollectionRun,
    executePreparedFlowRun,
    databaseFns,
    loadDataSource: loadPayloadDataSource,
    flowAi: aiRouter.scheduledFlowAi,
    prepareDatabases: (payload) => {
      payload.mongoConnections = payload.mongoConnections || {};
      const dbList = Array.isArray(payload.databases) ? payload.databases : [];
      const runtimeVars = { ...(payload.environment || {}), ...(payload.collectionVariables || {}), ...(payload.globals || {}) };
      payload.databases = dbList;
      payload.dbQueryFn = makeDatabaseQueryFn(dbList, runtimeVars);
      payload.dbMongoQueryFn = makeDatabaseMongoQueryFn(dbList, runtimeVars);
      payload.dbRedisCommandFn = makeDatabaseRedisCommandFn(dbList, runtimeVars);
      payload.dbDynamoOperationFn = makeDatabaseDynamoOperationFn(dbList, runtimeVars);
    },
  }),
});
app.use('/api/schedules', createScheduleRouter(scheduler));

// ─── Start ─────────────────────────────────────────────────────────────────────

listenAll(() => http.createServer(app), PORT, bindAddresses(process.env.APILIX_HOST))
  .then(() => {
    console.log(`\n  APILIX server running on http://localhost:${PORT}\n`);
    if (!process.env.APILIX_ACCESS_TOKEN) console.log('  No access token: any program of this computer can use it. `npm start` makes one, or set APILIX_ACCESS_TOKEN.\n');
  })
  // same as app.listen: a port that cannot be opened is an uncaught error (Electron loads this file in its process)
  .catch(err => setImmediate(() => { throw err; }));
