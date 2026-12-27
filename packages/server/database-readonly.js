'use strict';

const { dbTlsOptions, mysqlKeyOptions } = require('@apilix/core/tls-utils');

/**
 * One read-only query on its own connection (never the shared pools), for the agent.
 *
 * Read-only is asked of the database, not guessed from the text of the query:
 * - PostgreSQL: a READ ONLY transaction and a cursor (DECLARE accepts a single SELECT-like statement and refuses data
 *   modifying ones), prepared on the extended protocol, which rejects several statements in one text.
 * - MySQL / MariaDB: a READ ONLY transaction, one statement per call (multipleStatements is off), rows streamed.
 * - SQLite: the file opened read-only, `query_only`, and only statements that return rows.
 * A function with side effects, or an account allowed to write outside the transaction, is not stopped by this: the
 * account of the connection should itself be read-only. Other engines are refused.
 *
 * packages/cli/src/dataset.js has a copy of the PostgreSQL and MySQL readers: keep the guards of both in step.
 */

const ENGINES = ['postgres', 'mysql', 'sqlite'];

/** JSON-safe cell: binary and big numbers do not travel as they are. */
function cell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return `(binary, ${v.length} bytes)`;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'object') { try { return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))); } catch { return String(v); } }
  return v;
}
const row = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)]));

async function postgres(config, sql, { maxRows, timeoutMs }) {
  const { Client } = require('pg');
  const client = new Client({
    host: config.host,
    port: config.port ?? 5432,
    user: config.username,
    password: config.password,
    database: config.database,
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
    const columns = result.fields ? result.fields.map((f) => f.name) : [];
    const rows = result.rows.slice(0, maxRows).map(row);
    return { columns, rows, truncated: result.rows.length > maxRows };
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* the connection is closed next */ }
    await client.end().catch(() => {});
  }
}

async function mysql(config, sql, { maxRows, timeoutMs }) {
  const mysql2 = require('mysql2/promise');
  const conn = await mysql2.createConnection({
    host: config.host,
    port: config.port ?? 3306,
    user: config.username,
    password: config.password,
    database: config.database,
    ssl: dbTlsOptions(config),
    ...mysqlKeyOptions(config),
    connectTimeout: config.connectionTimeout ?? 10000,
    multipleStatements: false,
  });
  try {
    await conn.query('SET SESSION TRANSACTION READ ONLY');
    await conn.query('START TRANSACTION READ ONLY');
    for (const stmt of [`SET SESSION max_execution_time = ${Math.floor(timeoutMs)}`, `SET SESSION max_statement_time = ${Math.ceil(timeoutMs / 1000)}`]) {
      try { await conn.query(stmt); } catch { /* not known by this server: the client-side timeout below still applies */ }
    }
    return await new Promise((resolve, reject) => {
      const rows = [];
      let columns = [];
      let truncated = false;
      let done = false;
      const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
      const query = conn.connection.query({ sql, timeout: timeoutMs });
      const stream = query.stream({ highWaterMark: 16 });
      query.on('fields', (f) => { columns = (f || []).map((c) => c.name); });
      stream.on('data', (r) => {
        if (rows.length >= maxRows) { truncated = true; stream.destroy(); return; }
        rows.push(row(r));
      });
      stream.on('error', (e) => finish(reject, e));
      stream.on('end', () => finish(resolve, { columns, rows, truncated }));
      stream.on('close', () => finish(resolve, { columns, rows, truncated }));
    });
  } finally {
    try { await conn.query('ROLLBACK'); } catch { /* destroyed next */ }
    conn.destroy();
  }
}

async function sqlite(config, sql, { maxRows }) {
  const Database = require('./sqlite-driver').loadSqlite();
  if (!config.filePath) throw new Error('This SQLite connection has no file');
  const db = new Database(config.filePath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    const stmt = db.prepare(sql); // several statements in one text are refused by prepare
    if (!stmt.reader) throw new Error('Only statements that return rows can be run');
    const columns = stmt.columns().map((c) => c.name);
    const rows = [];
    let truncated = false;
    for (const r of stmt.iterate()) {
      if (rows.length >= maxRows) { truncated = true; break; }
      rows.push(row(r));
    }
    return { columns, rows, truncated };
  } finally { db.close(); }
}

/** @returns {{columns: string[], rows: object[], truncated: boolean}} */
async function readOnlyQuery(config, sql, { maxRows = 100, timeoutMs = 15000 } = {}) {
  if (!config || !ENGINES.includes(config.type)) throw new Error(`Read-only queries support ${ENGINES.join(', ')} only`);
  if (typeof sql !== 'string' || !sql.trim() || sql.length > 100000) throw new Error('sql must be a non-empty string of at most 100000 characters');
  const limits = { maxRows: Math.min(Math.max(Math.floor(maxRows) || 100, 1), 1000), timeoutMs: Math.min(Math.max(Math.floor(timeoutMs) || 15000, 1000), 60000) };
  const run = { postgres, mysql, sqlite }[config.type];
  return run(config, sql, limits);
}

module.exports = { readOnlyQuery, ENGINES };
