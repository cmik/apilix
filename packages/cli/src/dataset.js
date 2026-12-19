'use strict';

const { dbTlsOptions } = require('@apilix/core/tls-utils');
const { loadDataSourceRows, DataSourceError } = require('@apilix/core/dataset-source');

/**
 * Data set read from a database connection of --databases, for `apilix run --data-source <file>`.
 * Read-only is asked of the database (a READ ONLY transaction), on its own connection. PostgreSQL, MySQL and MongoDB
 * (the engines the CLI has drivers for); the file holds the source (see DataSource in @apilix/core/types), never a credential.
 */

const row = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : Buffer.isBuffer(v) ? `(binary, ${v.length} bytes)` : v]));

async function postgresRows(config, sql, { maxRows, timeoutMs }) {
  const { Client } = require('pg');
  const client = new Client({
    host: config.host, port: config.port ?? 5432, user: config.username, password: config.password, database: config.database,
    ssl: dbTlsOptions(config) || false,
    connectionTimeoutMillis: config.connectionTimeout ?? 10000,
    query_timeout: timeoutMs + 2000,
  });
  client.on('error', () => {});
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
    // a named query goes through the extended protocol: one statement only
    await client.query({ name: 'apilix_ro', text: `DECLARE apilix_ro NO SCROLL CURSOR FOR ${sql}` });
    const result = await client.query(`FETCH FORWARD ${maxRows + 1} FROM apilix_ro`);
    return { rows: result.rows.map(row), truncated: result.rows.length > maxRows };
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* closed next */ }
    await client.end().catch(() => {});
  }
}

async function mysqlRows(config, sql, { maxRows, timeoutMs }) {
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: config.host, port: config.port ?? 3306, user: config.username, password: config.password, database: config.database,
    ssl: dbTlsOptions(config), connectTimeout: config.connectionTimeout ?? 10000, multipleStatements: false,
  });
  try {
    await conn.query('SET SESSION TRANSACTION READ ONLY');
    await conn.query('START TRANSACTION READ ONLY');
    const [rows] = await conn.query({ sql, timeout: timeoutMs });
    const list = Array.isArray(rows) ? rows : [];
    return { rows: list.slice(0, maxRows).map(row), truncated: list.length > maxRows };
  } finally {
    try { await conn.query('ROLLBACK'); } catch { /* destroyed next */ }
    conn.destroy();
  }
}

function datasetDeps(databases, runtimeVars, mongoApi, resolveConfig) {
  return {
    databases,
    runtimeVars,
    resolveConfig,
    sqlEngines: ['postgres', 'mysql'],
    sqlRows: (config, sql, limits) => (config.type === 'mysql' ? mysqlRows : postgresRows)(config, sql, limits),
    mongoRows: async (config, op) => {
      if (op.operation === 'aggregate') {
        return (await mongoApi.mongoQuery(config._id, 'aggregate', { database: op.database, collection: op.collection, pipeline: op.pipeline }, {})).result;
      }
      return (await mongoApi.mongoQuery(config._id, 'find', { database: op.database, collection: op.collection, query: op.filter }, {
        limit: op.limit, ...(op.projection && { projection: op.projection }), ...(op.sort && { sort: op.sort }),
      })).result;
    },
  };
}

/** The rows of a data source file's content; `truncated` tells that the source has more rows than its limit. */
async function readDataSource(source, databases, runtimeVars, mongoApi, resolveConfig) {
  if (!Array.isArray(databases) || databases.length === 0) throw new DataSourceError('A data source reads through a database connection: provide --databases <file>.');
  const { rows, truncated } = await loadDataSourceRows(source, datasetDeps(databases, runtimeVars, mongoApi, resolveConfig));
  if (rows.length === 0) throw new DataSourceError('The data source returned no rows');
  return { rows, truncated };
}

module.exports = { readDataSource };
