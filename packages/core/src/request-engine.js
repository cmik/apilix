'use strict';

const axios = require('axios');
const http = require('http');
const https = require('https');
const FormData = require('form-data');
const { omit, secretValues: secretValueForms } = require('./script-secrets');
const { checkDomain } = require('./domain-allowlist');
const { isSameSite, dropCredentials } = require('./redirect-credentials');
// Loaded on first use: the MongoDB driver is a large module that most requests never need.
const mongodb = () => require('mongodb');
const { runScript, without } = require('./script-runtime');
const { refreshOAuth2Token } = require('./oauth');
const { renewOAuth2Token } = require('./oauth-renewal');
const { httpsAgentFor, parseProxy, secureProxyUrl, proxyAgent, tunnelAgent } = require('./connections');
const { isHttps, checksCertificate, withOverride, certificateError, untrustedList } = require('./tls-trust');
const { parseJsonObject, parseJsonArray } = require('./mongo-json');
const { readAssertions, evaluateAssertions } = require('./assertions');
const { schemaStatus, isTruncatedDatabaseResult } = require('./schema-link');

const MAX_RESULT_BYTES = 10 * 1024 * 1024;
const MAX_RUNTIME_MS = 1800 * 1000;
const DEFAULT_MONGO_LIMIT = 50;

function isTextResponse(contentType) {
  const mediaType = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  return mediaType.startsWith('text/') || /^application\/(?:[^/]+\+)?(?:json|xml)$/.test(mediaType) || [
    'application/javascript',
    'application/x-javascript',
    'application/graphql',
    'application/x-www-form-urlencoded',
    'application/yaml',
    'application/x-yaml',
  ].includes(mediaType);
}

function parseMongoOperationInput(mongoCfg, vars, maxTimeMS, preResolvedScript) {
  const operation = mongoCfg.operation || 'find';
  const collectionName = resolveVariables(mongoCfg.collection || '', vars);
  const limit = Math.max(1, Math.min(5000, parseInt(mongoCfg.limit, 10) || DEFAULT_MONGO_LIMIT));

  if (operation === 'script') {
    return {
      operation,
      collectionName,
      limit,
      script: preResolvedScript !== undefined ? preResolvedScript : resolveVariables(mongoCfg.script || '', vars),
    };
  }

  if (!collectionName) {
    throw new Error('MongoDB collection is required for this operation');
  }

  if (operation === 'find') {
    return {
      operation,
      collectionName,
      limit,
      find: {
        filter: parseJsonObject(resolveVariables(mongoCfg.filter || '{}', vars), {}, {
          strict: true,
          label: 'Mongo find filter JSON/JSON5',
          extended: true,
        }),
        projection: parseJsonObject(resolveVariables(mongoCfg.projection || '{}', vars), undefined, {
          strict: true,
          label: 'Mongo find projection JSON/JSON5',
          extended: true,
        }),
        sort: parseJsonObject(resolveVariables(mongoCfg.sort || '{}', vars), undefined, {
          strict: true,
          label: 'Mongo find sort JSON/JSON5',
          extended: true,
        }),
        skip: Math.max(0, parseInt(mongoCfg.skip, 10) || 0),
      },
    };
  }

  if (operation === 'aggregate') {
    return {
      operation,
      collectionName,
      limit,
      aggregate: {
        pipeline: parseJsonArray(resolveVariables(mongoCfg.pipeline || '[]', vars), [], {
          strict: true,
          label: 'Mongo aggregate pipeline JSON/JSON5',
          extended: true,
        }),
      },
    };
  }

  if (operation === 'insert') {
    const docs = parseJsonArray(resolveVariables(mongoCfg.documents || '[]', vars), [], {
      strict: true,
      label: 'Mongo insert documents JSON/JSON5',
      extended: true,
    });
    if (docs.length === 0) throw new Error('Mongo insert requires at least one document');
    return { operation, collectionName, limit, insert: { docs } };
  }

  if (operation === 'update') {
    const filter = parseJsonObject(resolveVariables(mongoCfg.filter || '{}', vars), {}, {
      strict: true,
      label: 'Mongo update filter JSON/JSON5',
      extended: true,
    });
    const update = parseJsonObject(resolveVariables(mongoCfg.update || '{}', vars), {}, {
      strict: true,
      label: 'Mongo update document JSON/JSON5',
      extended: true,
    });
    if (!update || Object.keys(update).length === 0) throw new Error('Mongo update requires an update document');
    return { operation, collectionName, limit, update: { filter, update } };
  }

  if (operation === 'delete') {
    return {
      operation,
      collectionName,
      limit,
      delete: {
        filter: parseJsonObject(resolveVariables(mongoCfg.filter || '{}', vars), {}, {
          strict: true,
          label: 'Mongo delete filter JSON/JSON5',
          extended: true,
        }),
      },
    };
  }

  if (operation === 'count') {
    return {
      operation,
      collectionName,
      limit,
      count: {
        filter: parseJsonObject(resolveVariables(mongoCfg.filter || '{}', vars), {}, {
          strict: true,
          label: 'Mongo count filter JSON/JSON5',
          extended: true,
        }),
      },
    };
  }

  if (operation === 'distinct') {
    const field = resolveVariables(mongoCfg.distinctField || '', vars);
    if (!field) throw new Error('Mongo distinct requires distinctField');
    return {
      operation,
      collectionName,
      limit,
      distinct: {
        field,
        filter: parseJsonObject(resolveVariables(mongoCfg.filter || '{}', vars), {}, {
          strict: true,
          label: 'Mongo distinct filter JSON/JSON5',
          extended: true,
        }),
      },
    };
  }

  throw new Error(`Unsupported MongoDB operation "${operation}"`);
}

function applyMongoAuthOptions(uri, auth) {
  if (!auth || !auth.mode) return uri;
  try {
    const parsed = new URL(uri);
    // The URL setter already percent-encodes userinfo characters — do NOT pre-encode
    // with encodeURIComponent or the result will be double-encoded in the final URI.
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

function resolveMongoAuthTemplates(auth, vars) {
  if (!auth) return auth;
  return {
    ...auth,
    mode: resolveVariables(auth.mode || '', vars) || undefined,
    username: resolveVariables(auth.username || '', vars) || undefined,
    password: resolveVariables(auth.password || '', vars) || undefined,
    authSource: resolveVariables(auth.authSource || '', vars) || undefined,
    oidcAccessToken: resolveVariables(auth.oidcAccessToken || '', vars) || undefined,
  };
}

function resolveMongoTlsTemplates(tls, vars) {
  if (!tls) return tls;
  const out = { ssl: tls.ssl, sslRejectUnauthorized: tls.sslRejectUnauthorized };
  for (const k of ['sslCAPath', 'sslCertPath', 'sslKeyPath']) {
    if (typeof tls[k] === 'string') out[k] = resolveVariables(tls[k], vars);
  }
  return out;
}

function mergeMongoAuth(baseAuth, overrideAuth) {
  if (!baseAuth && !overrideAuth) return undefined;
  const merged = { ...(baseAuth || {}) };
  if (!overrideAuth) return merged;

  // A mode override defines the effective credential shape. For non-password
  // modes, never carry username/password from base auth.
  if (overrideAuth.mode === 'x509' || overrideAuth.mode === 'oidc') {
    merged.username = undefined;
    merged.password = undefined;
  }

  if (overrideAuth.mode !== undefined) merged.mode = overrideAuth.mode;
  if (overrideAuth.username !== undefined) merged.username = overrideAuth.username;
  if (overrideAuth.password !== undefined) merged.password = overrideAuth.password;
  if (overrideAuth.authSource !== undefined) merged.authSource = overrideAuth.authSource;
  if (overrideAuth.oidcAccessToken !== undefined) merged.oidcAccessToken = overrideAuth.oidcAccessToken;

  return merged;
}

function extractMongoConnection(config, vars, context) {
  const resolvedDatabase = resolveVariables(config.database || '', vars);
  // Resolve {{variable}} tokens in request-level auth credentials before URI injection.
  const resolvedRequestAuth = resolveMongoAuthTemplates(config.auth, vars);

  if (!config.connection || !config.connection.mode) {
    throw new Error('MongoDB request is missing a connection reference');
  }
  if (config.connection.mode === 'direct') {
    const uri = resolveVariables(config.connection.uri || '', vars);
    if (!uri) throw new Error('MongoDB direct connection URI is empty');
    return { uri: applyMongoAuthOptions(uri, resolvedRequestAuth), database: resolvedDatabase };
  }

  const registry = (context && context.mongoConnections) || {};
  const connectionId = config.connection.connectionId;
  let found = registry[connectionId];

  // Backward-compatible fallback: resolve named Mongo connections from the
  // unified Settings Databases list when no legacy mongoConnections entry exists.
  if ((!found || !found.uri) && Array.isArray(context && context.databases)) {
    const dbEntry = context.databases.find(d => d && d.type === 'mongodb' && d._id === connectionId);
    if (dbEntry && dbEntry.connectionUri) {
      const unreadable = require('./stored-secrets').unreadableDatabase(dbEntry);
      if (unreadable) throw new Error(unreadable);
      found = {
        uri: dbEntry.connectionUri,
        tls: dbEntry,
        database: dbEntry.database || '',
        auth: dbEntry.auth,
      };
    }
  }

  if (!found || !found.uri) {
    throw new Error(`MongoDB named connection "${config.connection.connectionId}" not found`);
  }
  // TLS settings are added after the {{variables}} (URI and file paths) are resolved.
  const uri = require('./mongo-engine').applyTlsToUri(resolveVariables(found.uri, vars), resolveMongoTlsTemplates(found.tls, vars));
  const resolvedConnectionAuth = resolveMongoAuthTemplates(found.auth, vars);
  // Request-level auth override has higher priority than connection-level auth.
  const effectiveAuth = mergeMongoAuth(resolvedConnectionAuth, resolvedRequestAuth);
  const db = resolvedDatabase || resolveVariables(found.database || '', vars);
  if (!db) throw new Error('MongoDB database is required');
  return { uri: applyMongoAuthOptions(uri, effectiveAuth), database: db };
}

function buildMongoDbApi(db, session, client) {
  return {
    collection(name) {
      const coll = db.collection(name);
      return {
        find: (filter = {}, options = {}) => coll.find(filter, { ...options, session }),
        aggregate: (pipeline = [], options = {}) => coll.aggregate(pipeline, { ...options, session }),
        insertOne: (doc, options = {}) => coll.insertOne(doc, { ...options, session }),
        insertMany: (docs, options = {}) => coll.insertMany(docs, { ...options, session }),
        updateOne: (filter, update, options = {}) => coll.updateOne(filter, update, { ...options, session }),
        updateMany: (filter, update, options = {}) => coll.updateMany(filter, update, { ...options, session }),
        deleteOne: (filter, options = {}) => coll.deleteOne(filter, { ...options, session }),
        deleteMany: (filter, options = {}) => coll.deleteMany(filter, { ...options, session }),
        countDocuments: (filter = {}, options = {}) => coll.countDocuments(filter, { ...options, session }),
        distinct: (field, filter = {}, options = {}) => coll.distinct(field, filter, { ...options, session }),
      };
    },
    getSiblingDB(name) {
      if (typeof name !== 'string' || !name.trim()) {
        throw new Error('getSiblingDB requires a non-empty database name');
      }
      return buildMongoDbApi(client.db(name.trim()), session, client);
    },
    ObjectId: mongodb().ObjectId,
  };
}

async function executeMongoOperation(mongoCfg, vars, context, options = {}) {
  const opStart = Date.now();
  const { uri, database } = extractMongoConnection(mongoCfg, vars, context);
  const maxTimeMS = Math.max(1, Math.min(MAX_RUNTIME_MS, parseInt(mongoCfg.maxTimeMS, 10) || MAX_RUNTIME_MS));
  const mongoInput = parseMongoOperationInput(mongoCfg, vars, maxTimeMS, options.resolvedScript);
  const operation = mongoInput.operation;
  // Declared outside execPromise so the timeout handler can force-close it
  // if the race resolves before the operation completes.
  let client;

  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(`Mongo request timed out after ${maxTimeMS}ms`)), maxTimeMS);
  });

  const execPromise = (async () => {
    client = require('./mongo-engine').createClient(uri, {
      maxPoolSize: 20,
      minPoolSize: 0,
      maxIdleTimeMS: 30000,
      serverSelectionTimeoutMS: Math.min(5000, maxTimeMS),
      connectTimeoutMS: Math.min(10000, maxTimeMS),
      socketTimeoutMS: Math.min(MAX_RUNTIME_MS, maxTimeMS),
    });
    await client.connect();
    const db = client.db(database);
    const collectionName = mongoInput.collectionName;
    const useTransaction = mongoCfg.useTransaction === true;
    const session = useTransaction ? client.startSession() : null;

    const runInSession = async (fn) => {
      if (!session) return fn();
      let output;
      await session.withTransaction(async () => {
        output = await fn();
      });
      return output;
    };

    try {
      const payload = await runInSession(async () => {
        if (operation === 'script') {
          // Synchronous CPU time is limited to 30 s whatever maxTimeMS is, so as not to block the event loop.
          // The overall time limit is timeoutPromise.
          return require('./sandbox/mongo-script').runMongoScript(String(mongoInput.script || ''), {
            api: buildMongoDbApi(db, session, client),
            timeout: Math.min(30000, maxTimeMS),
          });
        }

        const collection = db.collection(collectionName);
        const limit = mongoInput.limit;
        if (operation === 'find') {
          const { filter, projection, sort, skip } = mongoInput.find;
          const cursor = collection.find(filter, { projection, sort, skip, limit, maxTimeMS, session: session || undefined });
          return await cursor.toArray();
        }
        if (operation === 'aggregate') {
          const { pipeline } = mongoInput.aggregate;
          const cursor = collection.aggregate(pipeline, { maxTimeMS, session: session || undefined });
          return await cursor.limit(limit).toArray();
        }
        if (operation === 'insert') {
          const { docs } = mongoInput.insert;
          return docs.length === 1
            ? await collection.insertOne(docs[0], { session: session || undefined })
            : await collection.insertMany(docs, { session: session || undefined });
        }
        if (operation === 'update') {
          const { filter, update } = mongoInput.update;
          return mongoCfg.updateMode === 'many'
            ? await collection.updateMany(filter, update, { session: session || undefined })
            : await collection.updateOne(filter, update, { session: session || undefined });
        }
        if (operation === 'delete') {
          const { filter } = mongoInput.delete;
          return mongoCfg.deleteMode === 'many'
            ? await collection.deleteMany(filter, { session: session || undefined })
            : await collection.deleteOne(filter, { session: session || undefined });
        }
        if (operation === 'count') {
          const { filter } = mongoInput.count;
          return { count: await collection.countDocuments(filter, { maxTimeMS, session: session || undefined }) };
        }
        if (operation === 'distinct') {
          const { filter, field } = mongoInput.distinct;
          return await collection.distinct(field, filter, { maxTimeMS, session: session || undefined });
        }
        throw new Error(`Unsupported MongoDB operation "${operation}"`);
      });

      const prettyBody = JSON.stringify(payload, null, 2);
      const bodyBytes = Buffer.byteLength(prettyBody, 'utf8');
      const truncated = bodyBytes > MAX_RESULT_BYTES;
      const body = truncated
        ? prettyBody.slice(0, MAX_RESULT_BYTES) + '\n/* truncated: exceeded 10MB limit */'
        : prettyBody;

      return {
        protocol: 'mongodb',
        status: truncated ? 2400 : 2200,
        statusText: truncated ? 'MONGO_PARTIAL' : 'MONGO_SUCCESS',
        mongoStatus: truncated ? 'partial' : 'success',
        mongoOperation: operation,
        responseTime: Date.now() - opStart,
        body,
        jsonData: payload,
        size: Buffer.byteLength(body, 'utf8'),
      };
    } finally {
      if (session) await session.endSession().catch(() => {});
      await client.close().catch(() => {});
    }
  })();

  try {
    return await Promise.race([execPromise, timeoutPromise]);
  } catch (err) {
    // If the timeout won the race the execPromise may still be running and
    // holding the client open. Force-close it to release the socket immediately.
    if (client) await client.close().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

const SQL_DATABASE_TYPES = new Set(['mysql', 'postgres', 'sqlite', 'cassandra', 'oracle', 'mssql']);

const DATABASE_METHOD_TO_TYPE = {
  MYSQL: 'mysql',
  POSTGRESQL: 'postgres',
  SQLITE: 'sqlite',
  CASSANDRA: 'cassandra',
  ORACLE: 'oracle',
  MSSQL: 'mssql',
  REDIS: 'redis',
  DYNAMODB: 'dynamodb',
};

function inferSqlDialect(sqlCfg, reqMethod, context) {
  const methodDialect = DATABASE_METHOD_TO_TYPE[reqMethod];
  if (sqlCfg && SQL_DATABASE_TYPES.has(sqlCfg.dialect)) return sqlCfg.dialect;
  if (methodDialect && SQL_DATABASE_TYPES.has(methodDialect)) return methodDialect;
  const databases = (context && context.databases) || [];
  const found = databases.find(d => d && d._id === sqlCfg.connectionId);
  if (found && SQL_DATABASE_TYPES.has(found.type)) return found.type;
  return 'mysql';
}

function inferDatabaseTypeFromConnection(connectionId, context) {
  const databases = (context && context.databases) || [];
  const found = databases.find(d => d && d._id === connectionId);
  return found ? found.type : null;
}

function normalizeDatabaseRequest(req, method, context) {
  if (req && req.requestType === 'database' && req.database && typeof req.database === 'object') {
    return req.database;
  }

  const isLegacySql = req?.requestType === 'sql' || !!req?.sql || method === 'MYSQL' || method === 'POSTGRESQL';
  if (!isLegacySql) return null;

  const sqlCfg = req.sql || {
    connectionId: '',
    dialect: method === 'POSTGRESQL' ? 'postgres' : 'mysql',
    query: '',
    params: '[]',
    resultView: 'table',
  };
  const connectionType = inferDatabaseTypeFromConnection(sqlCfg.connectionId, context);
  const dialect = inferSqlDialect(sqlCfg, method, context);
  return {
    connectionId: sqlCfg.connectionId || '',
    databaseType: SQL_DATABASE_TYPES.has(connectionType) ? connectionType : dialect,
    operation: 'query',
    dialect,
    query: sqlCfg.query || '',
    params: sqlCfg.params || '[]',
    resultView: sqlCfg.resultView === 'json' ? 'json' : 'table',
  };
}

function buildDatabaseRequestUrl(databaseCfg, vars) {
  const connectionId = resolveVariables(databaseCfg.connectionId || '', vars) || 'connection';
  if (SQL_DATABASE_TYPES.has(databaseCfg.databaseType)) {
    const dialect = databaseCfg.dialect || databaseCfg.databaseType;
    return `sql://${connectionId}?dialect=${dialect}`;
  }
  if (databaseCfg.databaseType === 'redis') {
    const command = resolveVariables(databaseCfg.command || '', vars) || 'COMMAND';
    return `redis://${connectionId}?command=${encodeURIComponent(command)}`;
  }
  if (databaseCfg.databaseType === 'dynamodb') {
    const operation = resolveVariables(databaseCfg.operation || '', vars) || 'Operation';
    return `dynamodb://${connectionId}?operation=${encodeURIComponent(operation)}`;
  }
  return `db://${connectionId}?type=${encodeURIComponent(databaseCfg.databaseType || 'database')}`;
}

function resolveDatabaseRequestBodyForLog(databaseCfg, vars) {
  if (!databaseCfg) return '';
  if (SQL_DATABASE_TYPES.has(databaseCfg.databaseType)) {
    return resolveVariables(databaseCfg.query || '', vars);
  }
  if (databaseCfg.databaseType === 'redis') {
    const command = resolveVariables(databaseCfg.command || '', vars);
    const argsText = resolveVariables(databaseCfg.args || '[]', vars);
    return JSON.stringify({ command, args: parseJsonArray(argsText, []) }, null, 2);
  }
  if (databaseCfg.databaseType === 'dynamodb') {
    return resolveVariables(databaseCfg.input || '{}', vars);
  }
  return '';
}

function getDatabaseProtocol(databaseCfg) {
  if (!databaseCfg) return 'sql';
  if (databaseCfg.databaseType === 'redis') return 'redis';
  if (databaseCfg.databaseType === 'dynamodb') return 'dynamodb';
  return 'sql';
}

function getDatabaseErrorStatusText(databaseCfg) {
  if (!databaseCfg) return 'DB_ERROR';
  if (databaseCfg.databaseType === 'redis') return 'REDIS_ERROR';
  if (databaseCfg.databaseType === 'dynamodb') return 'DYNAMODB_ERROR';
  return 'SQL_ERROR';
}

async function executeDatabaseOperation(databaseCfg, vars, context, reqMethod) {
  const opStart = Date.now();
  const connectionId = resolveVariables(databaseCfg.connectionId || '', vars);
  if (!connectionId) {
    throw new Error('Database request is missing connectionId');
  }

  if (SQL_DATABASE_TYPES.has(databaseCfg.databaseType)) {
    const queryFn = context && context.dbQueryFn;
    if (!queryFn) {
      throw new Error('SQL execution is not available in this context (missing dbQueryFn; CLI runs require --databases <file>)');
    }

    const query = resolveVariables(databaseCfg.query || '', vars).trim();
    if (!query) {
      throw new Error('SQL query is empty');
    }

    const paramsText = resolveVariables(databaseCfg.params || '[]', vars);
    const params = parseJsonArray(paramsText, []);
    if (!Array.isArray(params)) {
      throw new Error('SQL params must be a JSON array');
    }

    const result = await queryFn(connectionId, query, params, context);
    const table = {
      columns: Array.isArray(result.columns) ? result.columns : [],
      rows: Array.isArray(result.rows) ? result.rows : [],
      rowCount: typeof result.rowCount === 'number'
        ? result.rowCount
        : (Array.isArray(result.rows) ? result.rows.length : 0),
    };
    const payload = {
      rowCount: table.rowCount,
      columns: table.columns,
      rows: table.rows,
    };
    const body = JSON.stringify(payload, null, 2);

    return {
      protocol: 'sql',
      status: 2200,
      statusText: 'SQL_SUCCESS',
      sqlDialect: inferSqlDialect(databaseCfg, reqMethod, context),
      sqlConnectionId: connectionId,
      resultView: databaseCfg.resultView === 'json' ? 'json' : 'table',
      responseTime: Date.now() - opStart,
      body,
      jsonData: payload,
      size: Buffer.byteLength(body, 'utf8'),
      resultTable: table,
    };
  }

  if (databaseCfg.databaseType === 'redis') {
    const redisCommandFn = context && context.dbRedisCommandFn;
    if (!redisCommandFn) {
      throw new Error('Redis execution is not available in this context');
    }

    const command = resolveVariables(databaseCfg.command || '', vars).trim();
    if (!command) {
      throw new Error('Redis command is empty');
    }

    const argsText = resolveVariables(databaseCfg.args || '[]', vars);
    const args = parseJsonArray(argsText, []);
    if (!Array.isArray(args)) {
      throw new Error('Redis args must be a JSON array');
    }

    const result = await redisCommandFn(connectionId, command, args, context);
    const payload = { result: result.result };
    const body = JSON.stringify(payload, null, 2);
    return {
      protocol: 'redis',
      status: 2200,
      statusText: 'REDIS_SUCCESS',
      responseTime: Date.now() - opStart,
      body,
      jsonData: payload,
      size: Buffer.byteLength(body, 'utf8'),
      resultView: 'json',
    };
  }

  if (databaseCfg.databaseType === 'dynamodb') {
    const dynamoOperationFn = context && context.dbDynamoOperationFn;
    if (!dynamoOperationFn) {
      throw new Error('DynamoDB execution is not available in this context');
    }

    const operation = resolveVariables(databaseCfg.operation || '', vars).trim();
    if (!operation) {
      throw new Error('DynamoDB operation is empty');
    }

    const inputText = resolveVariables(databaseCfg.input || '{}', vars);
    const input = parseJsonObject(inputText, {});
    const result = await dynamoOperationFn(connectionId, operation, input, context);
    const payload = { result: result.result };
    const body = JSON.stringify(payload, null, 2);
    return {
      protocol: 'dynamodb',
      status: 2200,
      statusText: 'DYNAMODB_SUCCESS',
      responseTime: Date.now() - opStart,
      body,
      jsonData: payload,
      size: Buffer.byteLength(body, 'utf8'),
      resultView: 'json',
    };
  }

  throw new Error(`Unsupported database request type "${databaseCfg.databaseType}"`);
}

const httpClient = axios.create({
  maxRedirects: 10,
  timeout: 30000,
  validateStatus: () => true, // never throw based on status code
});

/**
 * Ping a MongoDB server to verify connectivity.
 * Used by server-side database connection testing.
 *
 * @param {string} uri - MongoDB connection URI
 * @param {string} [database='admin'] - Database to ping
 * @returns {Promise<{ ok: boolean, latencyMs?: number, error?: string }>}
 */
async function executeMongoTest(uri, database = 'admin') {
  try {
    const client = require('./mongo-engine').createClient(uri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      socketTimeoutMS: 5000,
    });
    const start = Date.now();
    try {
      await client.connect();
      await client.db(database).command({ ping: 1 });
      return { ok: true, latencyMs: Date.now() - start };
    } finally {
      try { await client.close(); } catch (_) {}
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * List databases or collections via a short-lived MongoClient.
 * @param {string} uri - MongoDB connection URI
 * @param {'databases'|'collections'} operation - What to list
 * @param {string} [database] - Required when operation='collections'
 * @returns {Promise<{ databases?: string[], collections?: string[], error?: string }>}
 */
async function executeMongoIntrospect(uri, operation, database) {
  // Validate early so we never open a network connection unnecessarily
  if (operation === 'collections' && !database) {
    return { error: 'database is required for collections listing' };
  }
  try {
    const client = require('./mongo-engine').createClient(uri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      socketTimeoutMS: 5000,
    });
    try {
      await client.connect();
      if (operation === 'databases') {
        const result = await client.db().admin().listDatabases();
        return { databases: result.databases.map(d => d.name) };
      } else {
        const result = await client.db(database).listCollections().toArray();
        return { collections: result.map(c => c.name).sort() };
      }
    } finally {
      try { await client.close(); } catch (_) {}
    }
  } catch (err) {
    return { error: err.message };
  }
}

// ─── Runtime config (updated by POST /api/settings) ─────────────────────────────────────────────────

const executorConfig = {
  requestTimeout: 30000,
  followRedirects: true,
  sslVerification: true,
  /** Servers whose certificate is accepted as it is (host:port, host or *.domain). */
  tlsExceptions: [],
  proxyEnabled: false,
  httpProxy: '',
  httpsProxy: '',
  noProxy: '',
  /** PEM-encoded CA certificate(s) to add to the trust store. Only used when the certificate is checked. */
  customCAs: '',
  /** Per-host client certificates for mutual TLS (mTLS). */
  clientCertificates: [],
  /** How many levels deep requests launched by requests (apx.executeRequest) may go; 0 = no limit. */
  maxChildDepth: 10,
};

function setExecutorConfig(cfg) {
  Object.assign(executorConfig, cfg);
  if (cfg && cfg.maxChildDepth !== undefined) {
    const n = Math.floor(Number(cfg.maxChildDepth));
    executorConfig.maxChildDepth = Number.isFinite(n) && n >= 0 ? Math.min(n, 1000) : 10;
  }
  if (cfg && typeof cfg.customCAs === 'string') require('./mongo-engine').setCustomCAs(cfg.customCAs);
}

/**
 * Returns true if `pattern` matches `hostname`.
 * Supports exact match and leading wildcard (*.example.com).
 */
function matchesHost(pattern, hostname) {
  if (!pattern || !hostname) return false;
  if (pattern === '*') return true;
  const p = pattern.toLowerCase();
  const h = hostname.toLowerCase();
  if (p.startsWith('*.')) return h.endsWith(p.slice(1));
  return p === h;
}

/**
 * Return a numeric specificity score for a pattern that is already known to
 * match a given hostname.  Higher score = higher precedence.
 *   exact match  → 2
 *   *.wildcard   → 1 + (suffix length / large constant)  so longer suffix wins
 *   bare *       → 0
 */
function matchSpecificity(pattern) {
  if (pattern === '*') return 0;
  if (pattern.startsWith('*.')) return 1 + pattern.length / 1e6;
  return 2;
}

/**
 * Build extra https.Agent options for a given URL.
 * Merges customCAs (CA trust) and any matching client certificate (mTLS).
 *
 * When multiple entries match the hostname, the most-specific pattern wins:
 *   exact host  >  *.wildcard (longer suffix first)  >  bare *
 * This makes selection deterministic regardless of list order.
 */
function buildAgentExtra(url, cfg = executorConfig, vars = undefined) {
  const extra = {};
  if (cfg.customCAs) extra.ca = cfg.customCAs;
  const hostname = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  const match = (cfg.clientCertificates ?? [])
    .filter(c => c.enabled !== false && matchesHost(c.host, hostname))
    .sort((a, b) => matchSpecificity(b.host) - matchSpecificity(a.host))[0];
  if (match) {
    extra.cert = match.cert;
    extra.key  = match.key;
    if (match.passphrase) extra.passphrase = vars ? resolveVariables(match.passphrase, vars) : match.passphrase;
  }
  return extra;
}

function buildProxyOption(proxyUrl, targetUrl, cfg = executorConfig) {
  if (!proxyUrl) return undefined;
  if (cfg.noProxy) {
    try {
      const targetHost = new URL(targetUrl).hostname;
      const noProxyList = cfg.noProxy.split(',').map(h => h.trim().replace(/^\*?\./, '')).filter(Boolean); // .corp and *.corp as well as corp
      if (noProxyList.some(h => targetHost === h || targetHost.endsWith('.' + h))) return undefined;
    } catch { /* ignore */ }
  }
  const proxy = parseProxy(proxyUrl);
  if (!proxy) throw new Error('The proxy address in the settings is not valid: use http://host:port');
  return proxy;
}

// ─── Variable resolution ─────────────────────────────────────────────────────

const { resolveVariables } = require('./variable-resolver');

function buildVariables(environment, collectionVariables, globals, dataRow, collVars) {
  const collVarsObj = {};
  (collVars || []).forEach(v => {
    if (v.key && !v.disabled) collVarsObj[v.key] = v.value;
  });
  return {
    ...collVarsObj,
    ...globals,
    ...collectionVariables,
    ...environment,
    ...dataRow,
  };
}

/**
 * Resolve all header key/value pairs in a single batch pass.
 * Returns a plain object with resolved keys and values; disabled headers are omitted.
 */
function resolveHeaderPairs(headers, vars) {
  const resolved = {};
  (headers || []).forEach(h => {
    if (!h.disabled) {
      resolved[resolveVariables(h.key, vars)] = resolveVariables(h.value, vars);
    }
  });
  return resolved;
}

/**
 * Resolve all key/value param pairs (urlencoded params) in a single batch pass.
 * Disabled entries are filtered out.
 */
function resolveParamPairs(params, vars) {
  return (params || []).filter(p => !p.disabled).map(p => ({
    key: resolveVariables(p.key, vars),
    value: resolveVariables(p.value, vars),
  }));
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyPathVariables(url, variables, vars) {
  let resolved = url;
  (variables || []).forEach(variable => {
    if (!variable || variable.disabled) return;
    const key = resolveVariables(variable.key || '', vars);
    if (!key) return;
    const value = encodeURIComponent(resolveVariables(variable.value || '', vars));
    resolved = resolved.replace(new RegExp(`:${escapeRegExp(key)}(?=/|$|\\?|#)`, 'g'), value);
  });
  return resolved;
}

function resolveUrl(urlObj, vars) {
  if (typeof urlObj === 'string') {
    return resolveVariables(urlObj, vars);
  }
  if (urlObj && urlObj.raw) {
    // Keep ordering consistent with Postman-like semantics:
    // resolve {{vars}} first, then apply :path variables from url.variable.
    const resolvedRaw = resolveVariables(urlObj.raw, vars);
    return applyPathVariables(resolvedRaw, urlObj.variable, vars);
  }
  // Reconstruct from parts if raw is absent
  const protocol = (urlObj.protocol || 'https').replace('://', '');
  const host = (Array.isArray(urlObj.host) ? urlObj.host.join('.') : urlObj.host) || '';
  const path = (Array.isArray(urlObj.path) ? urlObj.path.join('/') : urlObj.path) || '';
  const query = (urlObj.query || [])
    .filter(q => !q.disabled)
    .map(q => `${encodeURIComponent(resolveVariables(q.key, vars))}=${encodeURIComponent(resolveVariables(q.value, vars))}`)
    .join('&');
  let url = `${protocol}://${host}/${path.replace(/^\//, '')}`;
  if (query) url += `?${query}`;
  const resolvedUrl = resolveVariables(url, vars);
  return applyPathVariables(resolvedUrl, urlObj.variable, vars);
}

// ─── Auth handling ───────────────────────────────────────────────────────────

async function applyAuth(auth, headers, vars, currentUrl, authWarnings = [], tokenOptions = {}) {
  if (!auth || auth.type === 'noauth') return currentUrl;

  switch (auth.type) {
    case 'bearer': {
      const token = (auth.bearer || []).find(b => b.key === 'token');
      if (token) headers['Authorization'] = `Bearer ${resolveVariables(token.value, vars)}`;
      break;
    }
    case 'basic': {
      const user = (auth.basic || []).find(b => b.key === 'username')?.value || '';
      const pass = (auth.basic || []).find(b => b.key === 'password')?.value || '';
      const encoded = Buffer.from(`${resolveVariables(user, vars)}:${resolveVariables(pass, vars)}`).toString('base64');
      headers['Authorization'] = `Basic ${encoded}`;
      break;
    }
    case 'apikey': {
      const keyName = (auth.apikey || []).find(b => b.key === 'key')?.value || 'X-API-Key';
      const keyValue = (auth.apikey || []).find(b => b.key === 'value')?.value || '';
      const locationRaw = (auth.apikey || []).find(b => b.key === 'in')?.value || 'header';
      const location = (resolveVariables(locationRaw, vars) || 'header').trim();
      const resolvedKey = resolveVariables(keyName, vars);
      const resolvedValue = resolveVariables(keyValue, vars);

      if (location === 'query') {
        if (!currentUrl) break;
        const parsed = new URL(currentUrl);
        parsed.searchParams.set(resolvedKey, resolvedValue);
        currentUrl = parsed.toString();
      } else {
        headers[resolvedKey] = resolvedValue;
      }
      break;
    }
    case 'oauth2': {
      await handleOAuth2(auth, headers, vars, tokenOptions);
      break;
    }
    case 'digest': {
      authWarnings.push('Unsupported auth type "digest". Request sent without authentication header.');
      break;
    }
    case 'oauth1': {
      authWarnings.push('Unsupported auth type "oauth1". Request sent without authentication header.');
      break;
    }
    default:
      if (auth && auth.type) {
        authWarnings.push(`Unsupported auth type "${auth.type}". Request sent without authentication header.`);
      }
      break;
  }

  return currentUrl;
}

/** A new token for each request, unless the sender gives a Map to keep them in: it sends the same request many times. */
async function clientToken(oauth2, vars, { tokens, ...options }) {
  if (!tokens) return refreshOAuth2Token(oauth2, vars, options);
  const key = resolveVariables(JSON.stringify(oauth2), vars);
  const kept = tokens.get(key);
  if (kept && kept.expiresAt > Date.now() + 5000) return kept;
  const token = await refreshOAuth2Token(oauth2, vars, options);
  tokens.set(key, token);
  return token;
}

/**
 * Handle OAuth 2.0 authentication
 * Check if token is valid; if expired or missing, refresh it
 */
async function handleOAuth2(auth, headers, vars, tokenOptions) {
  if (!auth.oauth2) return;

  const oauth2 = auth.oauth2;
  const now = Date.now();

  let token = oauth2.accessToken;
  const tokenExpiredOrMissing = !token || (oauth2.expiresAt && oauth2.expiresAt <= now + 60000);

  if (tokenExpiredOrMissing) {
    // Determine whether we can auto-refresh:
    //   • client_credentials — always fetch a new token
    //   • any grant type that already has a refresh_token — use refresh_token grant
    //   • authorization_code with no refresh_token — cannot auto-refresh; user must authorize first
    const hasRefreshToken = !!oauth2.refreshToken;
    const isClientCredentials = oauth2.grantType === 'client_credentials';

    if (isClientCredentials || hasRefreshToken) {
      try {
        const options = { tls: executorConfig, ...tokenOptions };
        // When a refresh token is available, always use the refresh_token grant. An application that signed in with
        // PKCE may have no secret: its own grant type renews the token without one.
        const isPublicClient = oauth2.grantType === 'authorization_code' && !resolveVariables(oauth2.clientSecret, vars);
        const refreshResult = hasRefreshToken
          ? await renewOAuth2Token(isPublicClient ? oauth2 : { ...oauth2, grantType: 'refresh_token' }, vars, options)
          : await clientToken(oauth2, vars, options);
        token = refreshResult.accessToken;
      } catch (error) {
        // Surface the real cause (e.g. ECONNREFUSED, token endpoint 4xx) as a
        // visible request error rather than silently dropping the auth header.
        const cause = error.message.replace(/^OAuth 2\.0 token refresh failed:\s*/i, '');
        const failed = new Error(`OAuth token refresh failed: ${cause}`);
        if (error.untrustedHost) failed.untrustedHost = error.untrustedHost;
        throw failed;
      }
    } else {
      // authorization_code flow — user has not authorized yet; skip the auth header
      // so the request proceeds and the target API returns a natural 401
      console.warn('OAuth 2.0: No access token available for authorization_code flow. User needs to authorize first.');
    }
  }

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
}

// ─── Body handling ───────────────────────────────────────────────────────────

function buildBody(body, headers, vars, skipWarnings = []) {
  if (!body || body.mode === 'none') return undefined;

  switch (body.mode) {
    case 'raw': {
      const data = resolveVariables(body.raw || '', vars);
      if (body.soap) {
        // SOAP request — set protocol-correct headers regardless of user-supplied CT
        const { action, version } = body.soap;
        if (version === '1.2') {
          headers['Content-Type'] = `application/soap+xml; charset=utf-8${action ? `; action="${action}"` : ''}`;
        } else {
          // SOAP 1.1
          headers['Content-Type'] = 'text/xml; charset=utf-8';
          if (action) headers['SOAPAction'] = `"${action}"`;
        }
      } else if (!headers['Content-Type'] && !headers['content-type']) {
        const lang = body.options?.raw?.language;
        if (lang === 'json') headers['Content-Type'] = 'application/json';
        else if (lang === 'xml') headers['Content-Type'] = 'application/xml';
        else if (lang === 'html') headers['Content-Type'] = 'text/html';
        else headers['Content-Type'] = 'text/plain';
      }
      return data;
    }
    case 'urlencoded': {
      const params = new URLSearchParams();
      resolveParamPairs(body.urlencoded, vars).forEach(({ key, value }) => {
        params.append(key, value);
      });
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      return params.toString();
    }
    case 'formdata': {
      const form = new FormData();
      (body.formdata || []).forEach(p => {
        if (p.disabled) return;
        const key = resolveVariables(p.key, vars);
        if (p.type === 'file') {
          skipWarnings.push(`Skipped file field "${key}" in formdata — file attachments are not supported in CLI mode`);
        } else {
          form.append(key, resolveVariables(p.value, vars));
        }
      });
      Object.assign(headers, form.getHeaders());
      return form;
    }
    case 'file': {
      if (!body.raw) return undefined;
      const buffer = Buffer.from(body.raw, 'base64');
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/octet-stream';
      }
      return buffer;
    }
    case 'graphql': {
      const payload = { query: body.graphql?.query || '' };
      if (body.graphql?.variables) {
        try { payload.variables = JSON.parse(body.graphql.variables); } catch (_) {}
      }
      headers['Content-Type'] = 'application/json';
      return JSON.stringify(payload);
    }
    default:
      return undefined;
  }
}

// ─── Cookie helpers ──────────────────────────────────────────────────────────

function extractHostname(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// "0" or "-1" is not a date for a browser, but is one for Date.parse
const isExpired = (cookie) => /[a-z]{3}|\d{4}-\d/i.test(cookie.expires || '') && Date.parse(cookie.expires) < Date.now();

/** What a browser would check before sending a cookie of the jar: Secure, expiry, path, and the exact host unless it was set for the whole domain. */
function cookieFits(cookie, domain, url) {
  const { protocol, hostname, pathname } = new URL(url);
  if (cookie.secure && protocol !== 'https:' && !/^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname)) return false; // this computer, as browsers do
  if (isExpired(cookie)) return false;
  // for the whole domain: said by the site, or by a leading dot; unknown (older jars): the exact host
  if (hostname !== domain.replace(/^\./, '') && cookie.hostOnly !== false && !domain.startsWith('.')) return false;
  const path = cookie.path || '/';
  return pathname === path || pathname.startsWith(path.endsWith('/') ? path : `${path}/`);
}

/** `strict`: for an address the user did not write (a redirect). */
function getCookiesForRequest(cookieJar, url, { strict = false } = {}) {
  if (!cookieJar) return '';
  const hostname = extractHostname(url);
  if (!hostname) return '';
  const pairs = [];
  Object.entries(cookieJar).forEach(([domain, cookies]) => {
    const d = domain.replace(/^\./, '');
    if (hostname === d || hostname.endsWith('.' + d)) {
      (cookies || []).forEach(c => {
        if (isExpired(c) || (strict && !cookieFits(c, domain, url))) return; // a deleted cookie is kept expired
        if (c.enabled !== false) pairs.push(`${c.name}=${c.value}`);
      });
    }
  });
  return pairs.join('; ');
}

function parseSetCookieHeaders(setCookieArray, hostname) {
  const parsed = [];
  (setCookieArray || []).forEach(header => {
    const parts = header.split(';').map(p => p.trim());
    const [nameValue, ...attrs] = parts;
    const eqIdx = nameValue.indexOf('=');
    if (eqIdx === -1) return;
    const name = nameValue.slice(0, eqIdx).trim();
    const value = nameValue.slice(eqIdx + 1).trim();
    let domain = hostname;
    let hostOnly = true;
    let path = '/';
    let expires = null;
    let maxAge = null;
    let httpOnly = false;
    let secure = false;
    let sameSite = 'Lax';
    attrs.forEach(attr => {
      const lower = attr.toLowerCase();
      if (lower.startsWith('domain=')) {
        // a site sets cookies for itself and the domains above it, not for others
        const wanted = lower.slice(7).trim().replace(/^\./, '');
        if (wanted && (wanted === hostname || (wanted.includes('.') && String(hostname).endsWith(`.${wanted}`)))) { domain = wanted; hostOnly = false; }
      }
      else if (lower.startsWith('path=')) path = attr.slice(5);
      else if (lower.startsWith('expires=')) expires = attr.slice(8);
      else if (/^max-age=-?\d{1,12}$/.test(lower)) maxAge = Number(lower.slice(8));
      else if (lower === 'httponly') httpOnly = true;
      else if (lower === 'secure') secure = true;
      else if (lower.startsWith('samesite=')) sameSite = attr.slice(9);
    });
    if (maxAge !== null) expires = new Date(maxAge > 0 ? Math.min(Date.now() + maxAge * 1000, 8e15) : 0).toUTCString(); // wins over Expires
    parsed.push({ name, value, domain, hostOnly, path, expires, httpOnly, secure, sameSite, enabled: true });
  });
  return parsed;
}

/**
 * The jar with these cookies added (a new object). It has one cookie per name and domain: when a response sets a
 * name and deletes it for another path, the one it sets wins. A deleted cookie stays, expired, to replace the one the app has.
 */
function mergeCookies(jar, added) {
  const next = { ...jar };
  for (const cookie of added) {
    const list = Array.isArray(next[cookie.domain]) ? [...next[cookie.domain]] : [];
    const at = list.findIndex((c) => c.name === cookie.name);
    if (isExpired(cookie) && (at < 0 || added.some((c) => c.name === cookie.name && c.domain === cookie.domain && c.path !== cookie.path && !isExpired(c)))) continue;
    if (at >= 0) list[at] = cookie; else list.push(cookie);
    next[cookie.domain] = list;
  }
  return next;
}

const cookiePairs = (header) => String(header || '').split(';').map((p) => p.trim()).filter(Boolean);
const pairName = (pair) => pair.split('=', 1)[0].trim();

/** A Cookie header whose cookies just set or deleted by the site are taken again from the jar. */
function updateCookieHeader(header, added, url, jar) {
  const changed = new Set(added.filter((c) => cookieFits({ ...c, expires: null }, c.domain, url)).map((c) => c.name));
  return [
    ...cookiePairs(header).filter((p) => !changed.has(pairName(p))),
    ...cookiePairs(getCookiesForRequest(jar, url)).filter((p) => changed.has(pairName(p))),
  ].join('; ');
}

// ─── TLS cert & network timing ──────────────────────────────────────────────

function serializeCert(cert) {
  function entries(obj) {
    if (!obj || typeof obj !== 'object') return {};
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, typeof v === 'string' ? v : String(v)])
    );
  }
  return {
    subject: cert.subject ? entries(cert.subject) : null,
    issuer: cert.issuer ? entries(cert.issuer) : null,
    validFrom: cert.valid_from || null,
    validTo: cert.valid_to || null,
    fingerprint: cert.fingerprint || null,
    fingerprint256: cert.fingerprint256 || null,
    serialNumber: cert.serialNumber || null,
    subjectAltNames: cert.subjectaltname || null,
    bits: cert.bits || null,
  };
}

function serializeCertChain(cert) {
  const chain = [];
  const seen = new Set();
  let cur = cert;
  while (cur && cur.subject) {
    const fp = cur.fingerprint;
    if (fp && seen.has(fp)) break;
    if (fp) seen.add(fp);
    chain.push(serializeCert(cur));
    cur = cur.issuerCertificate;
  }
  return chain;
}

function makeTimingAndCertContext(url, cfg, vars) {
  const timings = { dns: 0, tcp: 0, tls: 0 };
  const certHolder = { chain: null };
  let captured = false;

  function instrument(socket, isSecure) {
    if (captured) return;
    captured = true;
    const t0 = Date.now();
    let dnsEnd = t0;
    let connectEnd = null;
    socket.once('lookup', () => { dnsEnd = Date.now(); timings.dns = dnsEnd - t0; });
    socket.once('connect', () => { connectEnd = Date.now(); timings.tcp = connectEnd - dnsEnd; });
    if (isSecure) {
      socket.once('secureConnect', () => {
        const secureEnd = Date.now();
        timings.tls = secureEnd - (connectEnd ?? dnsEnd);
        try {
          const raw = socket.getPeerCertificate(true);
          if (raw && raw.subject) certHolder.chain = serializeCertChain(raw);
        } catch (_) {}
      });
    }
  }

  // an http URL has no use for it
  const httpsTimingAgent = isHttps(url) ? httpsAgentFor(url, cfg, buildAgentExtra(url, cfg, vars)) : new https.Agent();
  const _origHttps = httpsTimingAgent.createConnection.bind(httpsTimingAgent);
  httpsTimingAgent.createConnection = function (opts, cb) {
    const sock = _origHttps(opts, cb);
    instrument(sock, true);
    return sock;
  };

  const httpTimingAgent = new http.Agent({});
  const _origHttp = httpTimingAgent.createConnection.bind(httpTimingAgent);
  httpTimingAgent.createConnection = function (opts, cb) {
    const sock = _origHttp(opts, cb);
    instrument(sock, false);
    return sock;
  };

  return { timings, certHolder, httpsTimingAgent, httpTimingAgent };
}

// ─── Main executor ───────────────────────────────────────────────────────────

const originOf = (url) => { try { return new URL(url).origin; } catch (_) { return ''; } };

async function executeRequestCore(item, context) {
  let environment = context.environment ?? {};
  let collectionVariables = context.collectionVariables ?? {};
  let globals = context.globals ?? {};
  const {
    dataRow = {},
    collVars = [],
    cookies = {},
    collectionItems = [],
    conditionalExecution = true,
    mockBase = null,
    iteration = 1,
    requestId = item.id || '',
    secretKeys: rawSecretKeys,
    allowedDomains = null,
    blockedSink = null,
    untrustedSink = null,
  } = context;
  // how certificates are checked for this request, its token call and its scripts
  const tlsConfig = withOverride(executorConfig, context.requestSettings?.sslVerification ?? item.request?.requestSettings?.sslVerification);
  const secretKeys = Array.isArray(rawSecretKeys) ? rawSecretKeys : [];
  let vars = buildVariables(environment, collectionVariables, globals, dataRow, collVars);
  // Keep original key sets for scope routing — used when splitting script mutations
  // back into their respective scopes. Must be captured before any script runs.
  const originalEnvKeys = new Set(Object.keys(environment));
  /** Runs a script and notes the names it writes, by scope, in `context.writtenSink`: a value set again is a write too. */
  const runNoted = async (code, response, variables, deps) => {
    const sink = context.writtenSink;
    const result = await runScript(code, response, variables, sink ? { ...deps, writtenSink: sink } : deps);
    if (sink) {
      const scopes = { environment: result.updatedEnvMutations || {}, collectionVariables: result.updatedCollVarMutations || {}, globals: result.updatedGlobalMutations || {} };
      for (const [scope, set] of Object.entries(scopes)) for (const name of [...Object.keys(set), ...result.removed[scope]]) sink[scope].add(name);
      if (sink.onValue) for (const set of [...Object.values(scopes), result.updatedVariables || {}]) for (const [name, value] of Object.entries(set)) sink.onValue(name, value);
      // written without a scope: routed as in applyScopedMutations
      for (const name of Object.keys(result.updatedVariables || {})) if (!Object.values(scopes).some((set) => Object.hasOwn(set, name))) sink[originalEnvKeys.has(name) ? 'environment' : 'collectionVariables'].add(name);
    }
    return result;
  };

  function applyScopedMutations(updatedVariables = {}, updatedEnvMutations = {}, updatedCollVarMutations = {}, updatedGlobalMutations = {}, removed) {
    const nextEnvironment = { ...without(environment, removed.environment), ...updatedEnvMutations };
    const nextCollectionVariables = { ...without(collectionVariables, removed.collectionVariables), ...updatedCollVarMutations };
    const trackedKeys = new Set([
      ...Object.keys(updatedEnvMutations),
      ...Object.keys(updatedCollVarMutations),
      ...Object.keys(updatedGlobalMutations),
    ]);

    Object.entries(updatedVariables).forEach(([key, value]) => {
      if (trackedKeys.has(key)) return;
      if (originalEnvKeys.has(key)) nextEnvironment[key] = value;
      else nextCollectionVariables[key] = value;
    });

    environment = nextEnvironment;
    collectionVariables = nextCollectionVariables;
  }

  // Run pre-request script
  let scriptLogs = [];
  let preChildRequests = [];
  // Schema checks of child requests launched by the pre-request script, and the depth limit being hit: its other tests are not kept, these count.
  let preSchemaTests = [];
  const preScript = (item.event || []).find(e => e.listen === 'prerequest');
  let preSkipRequest = false;
  // Headers added by the pre-request script through apx.request.headers.upsert().
  let scriptHeaders = null;
  if (preScript) {
    const code = Array.isArray(preScript.script.exec)
      ? preScript.script.exec.join('\n')
      : (preScript.script.exec || '');
    if (code.trim()) {
      const scriptDeps = {
        collectionItems,
        schemaRegistry: context.schemaRegistry || [],
        schemaCheck: context.schemaCheck || null,
        executeRequestFn: executeRequest,
        allowedDomains,
        blockedSink,
        untrustedSink,
        tlsConfig,
        secretKeys,
        childDepth: context.childDepth || 0,
        maxChildDepth: executorConfig.maxChildDepth,
        context: {
          environment,
          collectionVariables,
          globals,
          dataRow,
          collVars,
          cookies,
          mockBase,
          mongoConnections: context.mongoConnections || {},
          databases: context.databases || [],
        },
        requestId,
        iteration,
        dbQueryFn: context.dbQueryFn || null,
        dbMongoQueryFn: context.dbMongoQueryFn || null,
        dbRedisCommandFn: context.dbRedisCommandFn || null,
        dbDynamoOperationFn: context.dbDynamoOperationFn || null,
      };
      const result = await runNoted(code, null, vars, scriptDeps);
      scriptHeaders = scriptDeps.context.headers || null;
      const preUpdatedVars = result.updatedVariables;
      const preEnvMutations = result.updatedEnvMutations || {};
      const preCollVarMutations = result.updatedCollVarMutations || {};
      const preUpdatedGlobals = result.updatedGlobalMutations || {};
      // Propagate pre-request mutations back into their respective scopes so the
      // test script context (and any child requests it fires) sees the updated values.
      applyScopedMutations(preUpdatedVars, preEnvMutations, preCollVarMutations, preUpdatedGlobals, result.removed);
      globals = { ...without(globals, result.removed.globals), ...preUpdatedGlobals };
      // a removed variable falls back to the next scope that has it, or to nothing
      const goneNames = Object.values(result.removed).flat();
      const settled = goneNames.length ? buildVariables(environment, collectionVariables, globals, dataRow, collVars) : {};
      vars = { ...without(vars, goneNames), ...Object.fromEntries(goneNames.filter(k => Object.hasOwn(settled, k)).map(k => [k, settled[k]])), ...preUpdatedVars, ...preUpdatedGlobals };
      scriptLogs = [...scriptLogs, ...result.consoleLogs];
      preChildRequests = result.childRequests || [];
      preSchemaTests = (result.tests || []).filter(t => t && (t.synthetic === true || t.depthLimit === true));
      preSkipRequest = conditionalExecution && result.skipRequest === true;

      if (preSkipRequest) {
        return {
          status: 0,
          statusText: 'Skipped',
          responseTime: 0,
          resolvedUrl: '',
          requestHeaders: {},
          requestBody: undefined,
          headers: {},
          body: '',
          size: 0,
          testResults: preSchemaTests,
          scriptLogs,
          preChildRequests,
          testChildRequests: [],
          updatedEnvironment: environment,
          updatedCollectionVariables: collectionVariables,
          updatedGlobals: globals,
          updatedCookies: cookies,
          skipped: true,
          nextRequest: undefined,
          nextRequestById: undefined,
          error: null,
        };
      }
    }
  }

  const req = item.request;
  const requestSettings = req?.requestSettings || {};
  const contextSettings = (context.requestSettings && typeof context.requestSettings === 'object') ? context.requestSettings : {};
  const rawRequestSettings = { ...requestSettings, ...contextSettings };
  const effectiveConfig = {
    ...executorConfig,
    ...(typeof rawRequestSettings.timeout === 'number' && rawRequestSettings.timeout >= 0 ? { requestTimeout: rawRequestSettings.timeout } : {}),
    ...(typeof rawRequestSettings.followRedirects === 'boolean' ? { followRedirects: rawRequestSettings.followRedirects } : {}),
    ...(typeof rawRequestSettings.sslVerification === 'boolean' ? { sslVerification: rawRequestSettings.sslVerification } : {}),
    ...(typeof rawRequestSettings.proxyEnabled === 'boolean' ? { proxyEnabled: rawRequestSettings.proxyEnabled } : {}),
    ...(typeof rawRequestSettings.httpProxy === 'string' ? { httpProxy: rawRequestSettings.httpProxy } : {}),
    ...(typeof rawRequestSettings.httpsProxy === 'string' ? { httpsProxy: rawRequestSettings.httpsProxy } : {}),
    ...(typeof rawRequestSettings.noProxy === 'string' ? { noProxy: rawRequestSettings.noProxy } : {}),
  };
  // the time left to the one who sends it (the Wait until block of a flow); 0 is "no limit"
  if (context.maxTimeout > 0 && !(effectiveConfig.requestTimeout > 0 && effectiveConfig.requestTimeout < context.maxTimeout)) effectiveConfig.requestTimeout = context.maxTimeout;
  if (context.maxTimeout > 0) effectiveConfig.until = context.until;
  const isGrpc = req?.requestType === 'grpc' && !!req.grpc && typeof req.grpc === 'object';
  const method = isGrpc ? 'GRPC' : (req.method || 'GET').toUpperCase();
  const isMongo = !isGrpc && (req?.requestType === 'mongodb' || !!req?.mongodb || method === 'MONGO');
  const databaseCfg = isMongo || isGrpc ? null : normalizeDatabaseRequest(req, method, context);
  const isDatabase = !!databaseCfg;
  const isSql = !!databaseCfg && SQL_DATABASE_TYPES.has(databaseCfg.databaseType);
  const sqlDialect = isSql ? inferSqlDialect(databaseCfg || {}, method, context) : undefined;
  let url = isGrpc
    ? buildGrpcUrl(req.grpc, vars)
    : isMongo
    ? `mongodb://${resolveVariables(req.mongodb?.database || '', vars)}/${resolveVariables(req.mongodb?.collection || '', vars)}`
    : isDatabase
      ? buildDatabaseRequestUrl(databaseCfg, vars)
      : resolveUrl(req.url, vars);

  // Rewrite to mock server base AFTER variable resolution so that URLs like
  // {{baseUrl}}/path resolve to https://real.host/path first, then become
  // http://localhost:PORT/path — not http://localhost:PORT/https://real.host/path.
  if (mockBase && !isMongo && !isDatabase && !isGrpc) {
    try {
      const parsed = new URL(url);
      url = mockBase.replace(/\/$/, '') + parsed.pathname + parsed.search + parsed.hash;
    } catch {
      // URL couldn't be parsed even after resolution (edge case) — strip origin best-effort
      const stripped = url.replace(/^(?:https?:)?\/\/[^/?#]*/i, '');
      const pathPart = stripped !== url ? (stripped || '/') : (url.startsWith('/') ? url : '/' + url);
      url = mockBase.replace(/\/$/, '') + pathPart;
    }
  }

  const headers = {};

  if (!isMongo && !isDatabase) {
    Object.assign(headers, resolveHeaderPairs(req.header, vars));
  }

  const authWarnings = [];
  let authError = null;
  const authHeaders = {}; // kept apart: a redirect to another site must not carry them
  if (!isMongo && !isDatabase) {
    let tokenBlocked = false;
    try {
      url = await applyAuth(req.auth, authHeaders, vars, url, authWarnings, {
        checkUrl: (target) => { try { checkDomain(target, allowedDomains, blockedSink); } catch (err) { tokenBlocked = true; throw err; } },
        tls: tlsConfig,
        untrustedSink,
        ...(context.tokens ? { tokens: context.tokens } : {}),
      });
    } catch (err) {
      if (!tokenBlocked && !err.untrustedHost) throw err;
      if (tokenBlocked) err.domainBlocked = true;
      authError = err; // reported below like a request that failed, with what the pre-request script did
    }
    Object.assign(headers, authHeaders);
  }

  // Inject cookies from cookie jar
  if (!isMongo && !isDatabase && !isGrpc) {
    const cookieHeader = getCookiesForRequest(cookies, url);
    if (cookieHeader) headers['Cookie'] = cookieHeader;
  }

  // Headers set by the pre-request script win over the request's own headers
  // (name matched case-insensitively), as with Postman's pm.request.headers.upsert().
  if (!isMongo && !isDatabase && scriptHeaders) {
    for (const [name, value] of Object.entries(scriptHeaders)) {
      if (!name || value === undefined || value === null) continue;
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
      }
      headers[name] = String(value);
    }
  }

  const buildWarnings = [];
  const data = (isMongo || isDatabase || isGrpc) ? undefined : buildBody(req.body, headers, vars, buildWarnings);
  const allWarnings = [...authWarnings, ...buildWarnings];

  // Capture request body as a loggable string
  let requestBodyStr = undefined;
  if (typeof data === 'string') {
    requestBodyStr = data;
  } else if (data && typeof data.toString === 'function' && !(data instanceof FormData)) {
    try { requestBodyStr = data.toString(); } catch (_) {}
  }

  if (isGrpc) requestBodyStr = resolveVariables(typeof req.grpc.message === 'string' ? req.grpc.message : JSON.stringify(req.grpc.message ?? {}), vars);

  // Per-request agent with timing and TLS capture
  const _tc = makeTimingAndCertContext(url, effectiveConfig, vars);
  const startTime = Date.now();
  let testChildRequests = [];
  let nextRequestSignal = undefined; // set by pm.execution.setNextRequest()
  let nextRequestByIdSignal = undefined; // set by pm.execution.setNextRequestById()
  const redirectChain = [];
  let curUrl = url;
  let certUrl = ''; // the server whose certificate is checked: the one of the call, or its https proxy for an http URL
  let jar = cookies || {}; // with what each response sets, under the host that answered

  const deadline = context.deadline;
  // whoever sent it no longer waits: nothing more is sent, no script is run
  const stillWanted = () => { if (deadline?.aborted) throw new Error('late'); };
  try {
    if (authError) throw authError;
    stillWanted();
    if (isDatabase) {
      const databaseResponse = await executeDatabaseOperation(databaseCfg || {}, vars, context, method);
      stillWanted();

      const testScript = (item.event || []).find(e => e.listen === 'test');
      let testResults = [];
      let updatedVars = {};
      let testEnvMutations = {};
      let removed = { environment: [], collectionVariables: [], globals: [] };
      let testCollVarMutations = {};
      let testUpdatedGlobals = {};

      if (testScript) {
        const code = Array.isArray(testScript.script.exec)
          ? testScript.script.exec.join('\n')
          : (testScript.script.exec || '');
        if (code.trim()) {
          const scriptDeps = {
            collectionItems,
            schemaRegistry: context.schemaRegistry || [],
            schemaCheck: context.schemaCheck || null,
            executeRequestFn: executeRequest,
        allowedDomains,
        blockedSink,
        untrustedSink,
        tlsConfig,
        secretKeys,
            childDepth: context.childDepth || 0,
            maxChildDepth: executorConfig.maxChildDepth,
            context: {
              environment,
              collectionVariables,
              globals,
              dataRow,
              collVars,
              cookies,
              mockBase,
              mongoConnections: context.mongoConnections || {},
              databases: context.databases || [],
            },
            requestId,
            iteration,
            dbQueryFn: context.dbQueryFn || null,
            dbMongoQueryFn: context.dbMongoQueryFn || null,
            dbRedisCommandFn: context.dbRedisCommandFn || null,
            dbDynamoOperationFn: context.dbDynamoOperationFn || null,
          };
          const result = await runNoted(code, {
            code: databaseResponse.status,
            status: databaseResponse.statusText,
            responseTime: databaseResponse.responseTime,
            headers: {},
            body: databaseResponse.body,
            jsonData: databaseResponse.jsonData,
          }, vars, scriptDeps);
          testResults = result.tests;
          updatedVars = result.updatedVariables;
          testEnvMutations = result.updatedEnvMutations || {};
          testCollVarMutations = result.updatedCollVarMutations || {};
          testUpdatedGlobals = result.updatedGlobalMutations || {};
          removed = result.removed;
          globals = { ...without(globals, removed.globals), ...testUpdatedGlobals };
          scriptLogs = [...scriptLogs, ...result.consoleLogs];
          testChildRequests = result.childRequests || [];
          if (result.nextRequest !== undefined) nextRequestSignal = result.nextRequest;
          if (result.nextRequestById !== undefined) nextRequestByIdSignal = result.nextRequestById;
          vars = { ...vars, ...updatedVars, ...testUpdatedGlobals };
        }
      }

      const updatedEnv = { ...without(environment, removed.environment), ...testEnvMutations };
      const updatedCollVars = { ...without(collectionVariables, removed.collectionVariables), ...testCollVarMutations };
      const trackedKeys = new Set([
        ...Object.keys(testEnvMutations),
        ...Object.keys(testCollVarMutations),
        ...Object.keys(testUpdatedGlobals),
      ]);
      Object.entries(updatedVars).forEach(([k, v]) => {
        if (trackedKeys.has(k)) return;
        if (originalEnvKeys.has(k)) updatedEnv[k] = v;
        else updatedCollVars[k] = v;
      });

      return {
        protocol: databaseResponse.protocol,
        sqlDialect: databaseResponse.sqlDialect,
        sqlConnectionId: databaseResponse.sqlConnectionId,
        resultView: databaseResponse.resultView,
        resultTable: databaseResponse.resultTable,
        status: databaseResponse.status,
        statusText: databaseResponse.statusText,
        responseTime: databaseResponse.responseTime,
        resolvedUrl: url,
        requestHeaders: {},
        requestBody: resolveDatabaseRequestBodyForLog(databaseCfg, vars),
        headers: {},
        body: databaseResponse.body,
        size: databaseResponse.size,
        testResults: preSchemaTests.length ? [...preSchemaTests, ...testResults] : testResults,
        scriptLogs,
        preChildRequests,
        testChildRequests,
        updatedEnvironment: updatedEnv,
        updatedCollectionVariables: updatedCollVars,
        updatedGlobals: globals,
        updatedCookies: cookies,
        networkTimings: null,
        tlsCertChain: null,
        redirectChain: [],
        nextRequest: nextRequestSignal,
        nextRequestById: nextRequestByIdSignal,
        warnings: allWarnings,
        error: null,
      };
    }

    if (isMongo) {
      // a column of the data row is not the secret that shares its name
      const isSecretName = (k) => secretKeys.includes(k.trim()) && !Object.prototype.hasOwnProperty.call(dataRow || {}, k.trim());
      const resolvedMongoScript = req.mongodb?.operation === 'script'
        ? resolveVariables(req.mongodb?.script || '', omit(vars, isSecretName))
        : undefined;
      // sending the {{name}} as it is would write it into the database: refuse and say why
      const refusedSecret = [...String(resolvedMongoScript ?? '').matchAll(/\{\{([^{}]{1,200})\}\}/g)].map((m) => m[1].trim()).find(isSecretName);
      if (refusedSecret) throw new Error(`This MongoDB script uses the secret variable "${refusedSecret}", which scripts cannot read. Allow it in the collection settings, or turn the protection off (CLI: --allow-script-secrets).`);
      const mongoResponse = await executeMongoOperation(req.mongodb || {}, vars, context, {
        resolvedScript: resolvedMongoScript,
      });
      stillWanted();

      const testScript = (item.event || []).find(e => e.listen === 'test');
      let testResults = [];
      let updatedVars = {};
      let testEnvMutations = {};
      let removed = { environment: [], collectionVariables: [], globals: [] };
      let testCollVarMutations = {};
      let testUpdatedGlobals = {};

      if (testScript) {
        const code = Array.isArray(testScript.script.exec)
          ? testScript.script.exec.join('\n')
          : (testScript.script.exec || '');
        if (code.trim()) {
          const scriptDeps = {
            collectionItems,
            schemaRegistry: context.schemaRegistry || [],
            schemaCheck: context.schemaCheck || null,
            executeRequestFn: executeRequest,
        allowedDomains,
        blockedSink,
        untrustedSink,
        tlsConfig,
        secretKeys,
            childDepth: context.childDepth || 0,
            maxChildDepth: executorConfig.maxChildDepth,
            context: {
              environment,
              collectionVariables,
              globals,
              dataRow,
              collVars,
              cookies,
              mockBase,
              mongoConnections: context.mongoConnections || {},
              databases: context.databases || [],
            },
            requestId,
            iteration,
            dbQueryFn: context.dbQueryFn || null,
            dbMongoQueryFn: context.dbMongoQueryFn || null,
            dbRedisCommandFn: context.dbRedisCommandFn || null,
            dbDynamoOperationFn: context.dbDynamoOperationFn || null,
          };
          const result = await runNoted(code, {
            code: mongoResponse.status,
            status: mongoResponse.statusText,
            responseTime: mongoResponse.responseTime,
            headers: {},
            body: mongoResponse.body,
            jsonData: mongoResponse.jsonData,
          }, vars, scriptDeps);
          testResults = result.tests;
          updatedVars = result.updatedVariables;
          testEnvMutations = result.updatedEnvMutations || {};
          testCollVarMutations = result.updatedCollVarMutations || {};
          testUpdatedGlobals = result.updatedGlobalMutations || {};
          removed = result.removed;
          globals = { ...without(globals, removed.globals), ...testUpdatedGlobals };
          scriptLogs = [...scriptLogs, ...result.consoleLogs];
          testChildRequests = result.childRequests || [];
          if (result.nextRequest !== undefined) nextRequestSignal = result.nextRequest;
          if (result.nextRequestById !== undefined) nextRequestByIdSignal = result.nextRequestById;
          vars = { ...vars, ...updatedVars, ...testUpdatedGlobals };
        }
      }

      const updatedEnv = { ...without(environment, removed.environment), ...testEnvMutations };
      const updatedCollVars = { ...without(collectionVariables, removed.collectionVariables), ...testCollVarMutations };
      const trackedKeys = new Set([
        ...Object.keys(testEnvMutations),
        ...Object.keys(testCollVarMutations),
        ...Object.keys(testUpdatedGlobals),
      ]);
      Object.entries(updatedVars).forEach(([k, v]) => {
        if (trackedKeys.has(k)) return;
        if (originalEnvKeys.has(k)) updatedEnv[k] = v;
        else updatedCollVars[k] = v;
      });

      return {
        protocol: 'mongodb',
        mongoStatus: mongoResponse.mongoStatus,
        mongoOperation: mongoResponse.mongoOperation,
        status: mongoResponse.status,
        statusText: mongoResponse.statusText,
        responseTime: mongoResponse.responseTime,
        resolvedUrl: url,
        requestHeaders: {},
        requestBody: req.mongodb?.operation === 'script' ? resolvedMongoScript : JSON.stringify(req.mongodb || {}),
        headers: {},
        body: mongoResponse.body,
        size: mongoResponse.size,
        testResults: preSchemaTests.length ? [...preSchemaTests, ...testResults] : testResults,
        scriptLogs,
        preChildRequests,
        testChildRequests,
        updatedEnvironment: updatedEnv,
        updatedCollectionVariables: updatedCollVars,
        updatedGlobals: globals,
        updatedCookies: cookies,
        networkTimings: null,
        tlsCertChain: null,
        redirectChain: [],
        nextRequest: nextRequestSignal,
        nextRequestById: nextRequestByIdSignal,
        warnings: allWarnings,
        error: null,
      };
    }

    // ─── Redirect chain handling ───────────────────────────────────────────
    const MAX_REDIRECTS = effectiveConfig.followRedirects ? 10 : 0;
    let curMethod = method;
    let curData = data;
    let curHeaders = { ...headers };
    let axiosResponse;
    const extraFor = (target) => buildAgentExtra(target, effectiveConfig, vars);
    let leftSite = false; // from then on the cookies are those of the jar for each address

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const _isHopHttps = isHttps(curUrl);
      const proxy = effectiveConfig.proxyEnabled && !isGrpc
        ? buildProxyOption(_isHopHttps ? (effectiveConfig.httpsProxy || effectiveConfig.httpProxy) : effectiveConfig.httpProxy, curUrl, effectiveConfig)
        : undefined;
      certUrl = _isHopHttps ? curUrl : secureProxyUrl(proxy);
      // `proxy` is always set, so that axios never falls back to the environment (HTTP_PROXY etc.)
      const connection = { proxy: false };
      if (proxy && _isHopHttps) connection.httpsAgent = tunnelAgent(proxy, curUrl, effectiveConfig, extraFor);
      else if (proxy) {
        connection.proxy = proxy;
        if (certUrl) connection.httpsAgent = proxyAgent(proxy, effectiveConfig, extraFor);
        else if (hop === 0) connection.httpAgent = _tc.httpTimingAgent;
      } else if (hop === 0) Object.assign(connection, _isHopHttps ? { httpsAgent: _tc.httpsTimingAgent } : { httpAgent: _tc.httpTimingAgent }); // only the first hop is timed
      else if (_isHopHttps) connection.httpsAgent = httpsAgentFor(curUrl, effectiveConfig, extraFor(curUrl));
      // every hop: a redirect must not lead where the collection may not go
      const toMock = mockBase && originOf(curUrl) === originOf(mockBase);
      if (!isGrpc && !toMock) checkDomain(curUrl, allowedDomains, blockedSink);
      const hopStart = Date.now();
      axiosResponse = isGrpc ? await runGrpcAsResponse({ ...req.grpc, onServer: (u) => { certUrl = u; } }, vars, headers, effectiveConfig, requestBodyStr, allWarnings) : await httpClient.request({
        method: curMethod, url: curUrl, headers: curHeaders, data: curData,
        responseType: 'arraybuffer',
        maxRedirects: 0,
        timeout: effectiveConfig.requestTimeout ?? 30000,
        ...(deadline ? { signal: deadline } : {}),
        ...connection,
      });
      const hopTime = Date.now() - hopStart;

      const setCookie = axiosResponse.headers['set-cookie'];
      const hopCookies = setCookie ? parseSetCookieHeaders([].concat(setCookie), extractHostname(curUrl)) : [];
      if (hopCookies.length) jar = mergeCookies(jar, hopCookies);

      const status = axiosResponse.status;
      if (status >= 300 && status < 400 && axiosResponse.headers.location) {
        const hopHeaders = {};
        Object.entries(axiosResponse.headers || {}).forEach(([k, v]) => { hopHeaders[k] = String(v); });
        redirectChain.push({
          url: curUrl,
          status,
          statusText: axiosResponse.statusText || '',
          headers: hopHeaders,
          responseTime: hopTime,
        });
        // Resolve possibly-relative Location
        let nextUrl = axiosResponse.headers.location;
        try { nextUrl = new URL(nextUrl, curUrl).href; } catch (_) {}
        if (hop === MAX_REDIRECTS) { curUrl = nextUrl; break; } // not followed
        // 303 always switches to GET; 301/302 switch to GET for non-HEAD/GET
        if ([301, 302, 303].includes(status) && curMethod !== 'GET' && curMethod !== 'HEAD') {
          curMethod = 'GET';
          curData = undefined;
          delete curHeaders['Content-Type'];
          delete curHeaders['content-type'];
        }
        const cookieNames = Object.keys(curHeaders).filter((name) => name.toLowerCase() === 'cookie');
        const sentCookies = curHeaders[cookieNames[cookieNames.length - 1]]; // of several spellings, the last one is sent
        let dropped = [];
        if (!isSameSite(curUrl, nextUrl)) {
          leftSite = true;
          const secrets = Object.fromEntries(secretKeys.map((k) => [k, resolveVariables(String(vars[k] ?? ''), vars)]));
          dropped = dropCredentials(curHeaders, { names: Object.keys(authHeaders), secretValues: secretValueForms(secretKeys, [secrets]) });
        }
        for (const name of cookieNames) delete curHeaders[name];
        let cookieHeader;
        if (!leftSite) cookieHeader = updateCookieHeader(sentCookies, hopCookies, nextUrl, jar);
        else cookieHeader = getCookiesForRequest(jar, nextUrl, { strict: !isSameSite(url, nextUrl) }); // back on the first site: as in the first request
        if (cookieHeader) curHeaders['Cookie'] = cookieHeader;
        if (dropped.length) {
          const at = dropped.findIndex((name) => name.toLowerCase() === 'cookie');
          if (at >= 0 && cookieHeader === sentCookies) dropped.splice(at, 1); // the jar gives that site the same ones
          else if (at >= 0 && cookieHeader) dropped[at] = `${dropped[at]} (replaced by the cookies of that site)`;
        }
        if (dropped.length) {
          redirectChain[redirectChain.length - 1].droppedHeaders = dropped;
          allWarnings.push(`Redirected to another site (${originOf(nextUrl) || 'unknown'}): ${dropped.join(', ')} not sent to it.`);
        }
        curUrl = nextUrl;
      } else {
        break;
      }
    }
    // ──────────────────────────────────────────────────────────────────────

    const responseTime = Date.now() - startTime;
    const _isHttps = curUrl.toLowerCase().startsWith('https://');
    const networkTimings = {
      dns: _tc.timings.dns,
      tcp: _tc.timings.tcp,
      tls: _isHttps ? _tc.timings.tls : 0,
      server: Math.max(0, responseTime - _tc.timings.dns - _tc.timings.tcp - (_isHttps ? _tc.timings.tls : 0)),
      total: responseTime,
    };

    const responseBytes = Buffer.isBuffer(axiosResponse.data)
      ? axiosResponse.data
      : Buffer.from(axiosResponse.data ?? '');
    let bodyString = responseBytes.toString('utf8');
    const wireText = bodyString; // before JSON is re-indented (assertions read the response as it was sent)
    const responseContentType = axiosResponse.headers?.['content-type'];
    const isText = isTextResponse(responseContentType);
    const contentDisposition = axiosResponse.headers?.['content-disposition'] || '';
    const isDownload = /attachment|filename\*?\s*=/i.test(contentDisposition);
    const bodyBase64 = isText && !isDownload
      ? undefined
      : responseBytes.toString('base64');
    let jsonData = bodyString;
    if (isText) {
      try {
        jsonData = JSON.parse(bodyString);
        bodyString = typeof jsonData === 'string' ? jsonData : JSON.stringify(jsonData, null, 2);
      } catch (_) {}
    }

    // Run test script
    const testScript = (item.event || []).find(e => e.listen === 'test');
    let testResults = [];
    let updatedVars = {};
    let testEnvMutations = {};
    let removed = { environment: [], collectionVariables: [], globals: [] };
    let testCollVarMutations = {};
    let testUpdatedGlobals = {};

    if (testScript) {
      const code = Array.isArray(testScript.script.exec)
        ? testScript.script.exec.join('\n')
        : (testScript.script.exec || '');
      if (code.trim()) {
        const responseData = {
          code: axiosResponse.status,
          status: axiosResponse.statusText,
          responseTime,
          headers: axiosResponse.headers,
          body: bodyString,
          jsonData,
        };
        const scriptDeps = {
          collectionItems,
          schemaRegistry: context.schemaRegistry || [],
          schemaCheck: context.schemaCheck || null,
          executeRequestFn: executeRequest,
        allowedDomains,
        blockedSink,
        untrustedSink,
        tlsConfig,
        secretKeys,
          childDepth: context.childDepth || 0,
          maxChildDepth: executorConfig.maxChildDepth,
          context: {
            environment,
            collectionVariables,
            globals,
            dataRow,
            collVars,
            cookies,
            mockBase,
            mongoConnections: context.mongoConnections || {},
            databases: context.databases || [],
            // Request as it was sent (variables resolved, before any redirect), exposed
            // read-only as apx.request in test scripts.
            url,
            method,
            requestHeaders: { ...headers },
            requestBody: requestBodyStr,
          },
          requestId,
          iteration,
          dbQueryFn: context.dbQueryFn || null,
          dbMongoQueryFn: context.dbMongoQueryFn || null,
          dbRedisCommandFn: context.dbRedisCommandFn || null,
          dbDynamoOperationFn: context.dbDynamoOperationFn || null,
        };
        const result = await runNoted(code, responseData, vars, scriptDeps);
        testResults = result.tests;
        updatedVars = result.updatedVariables;
        testEnvMutations = result.updatedEnvMutations || {};
        testCollVarMutations = result.updatedCollVarMutations || {};
        testUpdatedGlobals = result.updatedGlobalMutations || {};
        removed = result.removed;
        globals = { ...without(globals, removed.globals), ...testUpdatedGlobals };
        scriptLogs = [...scriptLogs, ...result.consoleLogs];
        testChildRequests = result.childRequests || [];
        if (result.nextRequest !== undefined) nextRequestSignal = result.nextRequest;
        if (result.nextRequestById !== undefined) nextRequestByIdSignal = result.nextRequestById;
        vars = { ...vars, ...updatedVars, ...testUpdatedGlobals };
      }
    }

    // Split updated vars back into environment and collection variables.
    // Keys already tracked in updatedGlobalMutations are excluded — globals are
    // returned separately via the `globals` variable, not via env/collVars.
    // Explicit env/collection writes are replayed from their dedicated buckets,
    // while generic apx.variables writes still fall back to original scope.
    const updatedEnv = { ...without(environment, removed.environment), ...testEnvMutations };
    const updatedCollVars = { ...without(collectionVariables, removed.collectionVariables), ...testCollVarMutations };
    const trackedKeys = new Set([
      ...Object.keys(testEnvMutations),
      ...Object.keys(testCollVarMutations),
      ...Object.keys(testUpdatedGlobals),
    ]);
    Object.entries(updatedVars).forEach(([k, v]) => {
      if (trackedKeys.has(k)) return;
      if (originalEnvKeys.has(k)) updatedEnv[k] = v;
      else updatedCollVars[k] = v;
    });

    const responseHeaders = {};
    Object.entries(axiosResponse.headers || {}).forEach(([k, v]) => {
      responseHeaders[k] = String(v);
    });

    return withWireText({
      ...(isGrpc ? { protocol: 'grpc', grpcCode: axiosResponse.grpc.code, grpcStatus: axiosResponse.grpc.status, grpcMessage: axiosResponse.grpc.message, grpcStream: axiosResponse.grpc.stream, grpcMessageCount: axiosResponse.grpc.count } : {}),
      status: axiosResponse.status,
      statusText: axiosResponse.statusText,
      responseTime,
      resolvedUrl: curUrl,
      requestHeaders: headers,
      requestBody: requestBodyStr,
      headers: responseHeaders,
      body: bodyString,
      bodyBase64,
      size: responseBytes.length,
      testResults: preSchemaTests.length ? [...preSchemaTests, ...testResults] : testResults,
      scriptLogs,
      preChildRequests,
      testChildRequests,
      updatedEnvironment: updatedEnv,
      updatedCollectionVariables: updatedCollVars,
      updatedGlobals: globals,
      updatedCookies: jar,
      networkTimings,
      tlsCertChain: _tc.certHolder.chain,
      redirectChain,
      nextRequest: nextRequestSignal,
      nextRequestById: nextRequestByIdSignal,
      warnings: allWarnings,
      error: null,
    }, wireText);
  } catch (error) {
    const cause = isMongo || isDatabase ? error : certificateError(error, certUrl, untrustedSink);
    const err = deadline?.aborted && !cause.domainBlocked && !cause.untrustedHost ? new Error(`No answer within ${context.maxTimeout} ms`) : cause;
    const errorResponseTime = Date.now() - startTime;
    return {
      ...(err.domainBlocked ? { domainBlocked: true } : {}),
      ...(err.untrustedHost ? { certificateRefused: true } : {}),
      protocol: isGrpc ? 'grpc' : isMongo ? 'mongodb' : isDatabase ? getDatabaseProtocol(databaseCfg) : 'http',
      mongoStatus: isMongo ? 'error' : undefined,
      mongoOperation: isMongo ? (req.mongodb?.operation || 'find') : undefined,
      sqlDialect: isSql ? sqlDialect : undefined,
      sqlConnectionId: isSql ? resolveVariables(databaseCfg?.connectionId || '', vars) : undefined,
      status: 0,
      statusText: isMongo ? 'MONGO_ERROR' : isDatabase ? getDatabaseErrorStatusText(databaseCfg) : 'Request Failed',
      responseTime: errorResponseTime,
      resolvedUrl: curUrl,
      requestHeaders: headers,
      requestBody: isDatabase ? resolveDatabaseRequestBodyForLog(databaseCfg, vars) : requestBodyStr,
      headers: {},
      body: err.message,
      size: 0,
      testResults: preSchemaTests,
      scriptLogs,
      preChildRequests,
      testChildRequests,
      updatedEnvironment: environment,
      updatedCollectionVariables: collectionVariables,
      updatedGlobals: globals,
      updatedCookies: jar,
      networkTimings: { dns: 0, tcp: 0, tls: 0, server: 0, total: errorResponseTime },
      tlsCertChain: null,
      redirectChain,
      warnings: allWarnings,
      error: err.message,
    };
  }
}

// ─── gRPC ────────────────────────────────────────────────────────────────────

function buildGrpcUrl(grpcCfg, vars) {
  let target = resolveVariables(String(grpcCfg.target || ''), vars).trim();
  const schemeEnd = target.indexOf('://');
  if (schemeEnd > 0 && schemeEnd <= 12) target = target.slice(schemeEnd + 3);
  let end = target.length;
  while (end > 0 && target[end - 1] === '/') end--;
  target = target.slice(0, end);
  const service = resolveVariables(String(grpcCfg.service || ''), vars).trim();
  const method = resolveVariables(String(grpcCfg.method || ''), vars).trim();
  return `grpc://${target}/${service}/${method}`;
}

/**
 * Run a gRPC call and give it the shape of an HTTP response, so that tests, assertions, schema checks and the Runner
 * need nothing new: status = the HTTP status that matches the gRPC code, the JSON of the message (a server stream: the
 * array of messages) as body, the metadata as headers. A call that never reached the server is thrown, like a refused
 * connection of an HTTP request.
 */
async function runGrpcAsResponse(grpcCfg, vars, metadataHeaders, cfg, messageText, warnings) {
  const { callGrpc, targetUrl, GrpcError, httpStatusFor, statusName } = require('./grpc-engine');
  const resolve = (v) => resolveVariables(String(v ?? ''), vars);
  let message = {};
  if (messageText.trim() !== '') {
    try { message = JSON.parse(messageText); } catch (e) { throw new Error(`The gRPC message is not valid JSON: ${e.message}`); }
  }
  const target = resolve(grpcCfg.target);
  const tlsCfg = grpcCfg.tls && typeof grpcCfg.tls === 'object' ? grpcCfg.tls : {};
  const mode = ['none', 'tls', 'mtls'].includes(tlsCfg.mode) ? tlsCfg.mode : undefined;
  const tlsUrl = targetUrl(target);
  grpcCfg.onServer(tlsUrl);
  const extra = tlsUrl ? buildAgentExtra(tlsUrl, cfg, vars) : {};
  const tls = {
    mode,
    rejectUnauthorized: checksCertificate(tlsUrl, cfg),
    ca: [tlsCfg.caCert && resolve(tlsCfg.caCert), extra.ca].filter(Boolean),
    servername: tlsCfg.servername ? resolve(tlsCfg.servername) : undefined,
    ...(mode === 'mtls' ? { cert: tlsCfg.clientCert ? resolve(tlsCfg.clientCert) : extra.cert, key: tlsCfg.clientKey ? resolve(tlsCfg.clientKey) : extra.key, passphrase: tlsCfg.clientKey ? (tlsCfg.passphrase ? resolve(tlsCfg.passphrase) : undefined) : extra.passphrase } : {}),
  };
  if (mode === 'mtls' && (!tls.cert || !tls.key)) throw new GrpcError('mTLS needs a client certificate and its key');
  // HTTP-style headers (the Headers tab, authentication, headers set by a script) travel as metadata; the metadata of the request win
  const metadata = new Map();
  for (const [k, v] of Object.entries(metadataHeaders || {})) metadata.set(String(k).toLowerCase(), { key: k, value: String(v) });
  for (const m of Array.isArray(grpcCfg.metadata) ? grpcCfg.metadata : []) {
    if (!m || m.disabled === true || !m.key) continue;
    metadata.set(String(resolve(m.key)).toLowerCase(), { key: resolve(m.key), value: resolve(m.value) });
  }
  const timeoutMs = Number(resolve(grpcCfg.timeoutMs)) > 0 ? Number(resolve(grpcCfg.timeoutMs)) : (cfg.requestTimeout > 0 ? cfg.requestTimeout : undefined);
  const limit = cfg.until ? Math.min(timeoutMs || Infinity, Math.max(1, cfg.until - Date.now())) : timeoutMs;
  const result = await callGrpc({
    target,
    tls,
    proto: { source: grpcCfg.proto && grpcCfg.proto.source, imports: grpcCfg.proto && grpcCfg.proto.imports, descriptor: grpcCfg.proto && grpcCfg.proto.descriptor },
    service: resolve(grpcCfg.service).trim(),
    method: resolve(grpcCfg.method).trim(),
    message,
    metadata: [...metadata.values()],
    timeoutMs: limit,
  });
  if (!result.connected) throw new Error(`gRPC ${result.grpcStatus}: ${result.grpcMessage || 'the server could not be reached'}`);
  for (const w of result.warnings) warnings.push(w);
  const code = result.grpcCode;
  const payload = code === 0
    ? (result.stream ? result.messages : (result.messages[0] !== undefined ? result.messages[0] : {}))
    : { code, status: result.grpcStatus, message: result.grpcMessage, ...(result.messages.length ? { messages: result.messages } : {}) };
  const headers = {
    'grpc-status': String(code),
    'grpc-status-name': result.grpcStatus,
    ...(result.grpcMessage ? { 'grpc-message': result.grpcMessage } : {}),
    ...result.headers,
    ...result.trailers,
    'content-type': 'application/json', // the body is the message as JSON
  };
  return {
    status: httpStatusFor(code),
    statusText: statusName(code),
    headers,
    data: Buffer.from(JSON.stringify(payload)),
    grpc: { code, status: result.grpcStatus, message: result.grpcMessage, stream: result.stream, count: result.messages.length },
  };
}

// ─── Flatten collection items ────────────────────────────────────────────────

const { flattenItems, flattenItemsWithScripts } = require('./flatten-items');

const WIRE_TEXT = Symbol('wireText');

/** Keeps the response text as received on the result, invisible to JSON and spreading (it would double every payload). */
function withWireText(result, text) {
  Object.defineProperty(result, WIRE_TEXT, { value: text, enumerable: false });
  return result;
}

/**
 * Runs the request, then its declarative assertions (`item.apilix.assertions`): their results are appended to
 * `testResults` like those of a script, so every caller (Runner, CLI, single send, MCP) gets them.
 */
async function executeRequest(item, context) {
  const blocked = new Set();
  const untrusted = new Map();
  // for the whole of it, its pre-request script, all the hops and the body: `timeout` starts again at each hop and each byte
  const limit = context.maxTimeout > 0 ? { deadline: AbortSignal.timeout(context.maxTimeout), until: Date.now() + context.maxTimeout } : {};
  const result = await executeRequestCore(item, { ...context, ...limit, blockedSink: blocked, untrustedSink: untrusted });
  if (result && blocked.size) result.blockedHosts = [...blocked];
  if (result && untrusted.size) result.untrustedHosts = untrustedList(untrusted);
  const assertions = readAssertions(item);
  if (assertions.length === 0 || !result || result.error || result.skipped) return result;
  // HTTP and gRPC carry a real status; a database result counts as 200 when it succeeded (its own is 2200).
  // A result cut at the size limit is not a document to check.
  const status = schemaStatus(result);
  if (isTruncatedDatabaseResult(result)) {
    // say so, as the schema check does: a green run must not hide checks that did not run
    return { ...result, testResults: [...(result.testResults || []), { name: 'Assertions', passed: null, error: 'result cut at the size limit, not checked', synthetic: true, skipped: true }] };
  }
  if (status === null) return result;
  const c = context || {};
  const vars = buildVariables(
    result.updatedEnvironment ?? c.environment ?? {},
    result.updatedCollectionVariables ?? c.collectionVariables ?? {},
    result.updatedGlobals ?? c.globals ?? {},
    c.dataRow || {},
    c.collVars || [],
  );
  const wire = result[WIRE_TEXT];
  const response = { status, headers: result.headers || {}, responseTime: result.responseTime, body: typeof wire === 'string' ? wire : result.body };
  const tests = evaluateAssertions(assertions, response, { resolve: (t) => resolveVariables(t, vars) });
  if (tests.length === 0) return result;
  const checked = { ...result, testResults: [...(result.testResults || []), ...tests] };
  return typeof wire === 'string' ? withWireText(checked, wire) : checked; // spreading left it behind
}

/** The settings of the app that also hold for a script run on its own. */
const scriptLimits = () => ({ tlsConfig: executorConfig, maxChildDepth: executorConfig.maxChildDepth });

module.exports = { executeRequest, scriptLimits, WIRE_TEXT, buildVariables, mergeCookies, flattenItems, flattenItemsWithScripts, setExecutorConfig, resolveVariables, buildBody, buildProxyOption, buildAgentExtra, applyAuth, resolveHeaderPairs, resolveParamPairs, executeMongoTest, executeMongoIntrospect, buildMongoDbApi, extractMongoConnection };