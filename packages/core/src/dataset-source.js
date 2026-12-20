'use strict';

// A data set for the Runner read from a database connection the user already has (table, collection or query),
// instead of a CSV / JSON file. The connection holds the credentials: a source only names it. Rows are read-only
// (see database-readonly.js for SQL; MongoDB is limited to find / aggregate without write or script stages) and
// capped. Each row becomes one iteration, each column a `{{variable}}` of the requests.
//
// Pure of drivers: the caller passes the functions that talk to the databases (the server and the CLI each have their
// own pools), so this module can be shared with the client for validation.

const { InputError } = require('./collection-runner');
const { resolveVariables } = require('./variable-resolver');
const { parseJsonObject, parseJsonArray } = require('./mongo-json');

const MODES = ['table', 'collection', 'query'];
const SQL_ENGINES = ['postgres', 'mysql', 'sqlite'];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const MAX_TEXT = 100000;
const MAX_COLUMNS = 200;
const IDENT = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const PATH = /^[\p{L}_][\p{L}\p{N}_$]*(\.[\p{L}\p{N}_$]+)*$/u;

class DataSourceError extends InputError {
  constructor(message) {
    super(message);
    this.name = 'DataSourceError';
  }
}

const str = (v, max = MAX_TEXT) => (typeof v === 'string' ? v.slice(0, max) : undefined);

/** A source from unknown input: only known fields, bounded sizes. Throws DataSourceError when it cannot be used. */
/** The limit a source really uses. An empty or cleared limit is "not set", not 0 rows. */
function normalizeLimit(value) {
  const limit = value === null || value === undefined || value === '' ? NaN : Number(value);
  return limit >= 1 ? Math.min(Math.floor(limit), MAX_LIMIT) : DEFAULT_LIMIT;
}

function sanitizeDataSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DataSourceError('The data source must be an object');
  const connectionId = str(raw.connectionId, 200);
  if (!connectionId) throw new DataSourceError('The data source needs a database connection');
  if (!MODES.includes(raw.mode)) throw new DataSourceError(`The data source mode must be one of ${MODES.join(', ')}`);
  const out = { type: 'database', connectionId, mode: raw.mode };
  out.limit = normalizeLimit(raw.limit);
  for (const k of ['schema', 'table', 'database', 'collection']) { const v = str(raw[k], 300); if (v !== undefined && v.trim()) out[k] = v.trim(); }
  for (const k of ['where', 'orderBy', 'sql', 'filter', 'pipeline', 'sort']) { const v = str(raw[k]); if (v !== undefined && v.trim()) out[k] = v; }
  if (Array.isArray(raw.columns)) out.columns = raw.columns.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim().slice(0, 300)).slice(0, MAX_COLUMNS);
  return out;
}

/** "orders" / "app.orders" / "SELECT …" for a label. */
function describeDataSource(src) {
  if (src.mode === 'table') return [src.schema, src.table].filter(Boolean).join('.') || '(table)';
  if (src.mode === 'collection') return [src.database, src.collection].filter(Boolean).join('.') || '(collection)';
  return (src.sql || src.pipeline || '(query)').replace(/\s+/g, ' ').slice(0, 60);
}

function quoteIdent(name, engine) {
  if (!IDENT.test(name)) throw new DataSourceError(`"${name}" is not a plain table or column name`);
  return engine === 'mysql' ? `\`${name}\`` : `"${name}"`;
}

const SQL_COMMENT_OR_BREAK = /--|\/\*|;/;

/** SELECT for the table mode. Names are checked and quoted; `where` / `orderBy` are the user's own text, run read-only. */
function buildTableQuery(src, engine) {
  if (!src.table) throw new DataSourceError('Choose a table');
  const from = [src.schema, src.table].filter(Boolean).map(n => quoteIdent(n, engine)).join('.');
  const cols = src.columns && src.columns.length ? src.columns.map(c => quoteIdent(c, engine)).join(', ') : '*';
  const limit = Math.min(Math.max(Math.floor(src.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  for (const [name, text] of [['filter', src.where], ['sort order', src.orderBy]]) {
    if (text && SQL_COMMENT_OR_BREAK.test(text)) throw new DataSourceError(`The ${name} cannot contain comments or semicolons (use the query mode for a full statement)`);
  }
  if (src.orderBy && /\b(limit|offset|fetch)\b/i.test(src.orderBy)) throw new DataSourceError('The sort order takes columns only: the number of rows is set by the limit');
  let sql = `SELECT ${cols} FROM ${from}`;
  if (src.where && src.where.trim()) sql += ` WHERE (${src.where.trim()})`;
  if (src.orderBy && src.orderBy.trim()) sql += ` ORDER BY ${src.orderBy.trim()}`;
  // one more than asked for tells whether the table has more rows than the limit
  return `${sql} LIMIT ${limit + 1}`;
}

/** One cell as the text a `{{variable}}` carries. */
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'object') {
    // ObjectId, Decimal128, Long...: their own text, not an object dump
    if (typeof v._bsontype === 'string') return String(v);
    if (Buffer.isBuffer(v)) return `(binary, ${v.length} bytes)`;
    try { return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : (x && typeof x._bsontype === 'string' ? String(x) : x))); } catch { return String(v); }
  }
  return String(v);
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);

/**
 * Rows as text, every row with the same columns (the Runner reads the columns from the first one).
 * `paths` fixes the columns (dotted paths into documents); without it they are the keys seen, in order.
 */
function normalizeRows(rows, paths) {
  const columns = paths && paths.length ? [...paths] : [];
  if (!paths || !paths.length) {
    const seen = new Set();
    for (const r of rows) for (const k of Object.keys(r || {})) if (!seen.has(k)) { seen.add(k); columns.push(k); }
  }
  const out = rows.map(r => {
    const row = {};
    for (const c of columns) row[c] = cellText(paths && paths.length ? (c in (r || {}) ? r[c] : getPath(r, c)) : (r || {})[c]);
    return row;
  });
  return { columns, rows: out };
}

const FORBIDDEN_MONGO_KEYS = new Set(['$where', '$function', '$accumulator']);
const FORBIDDEN_STAGES = new Set(['$out', '$merge']);

function assertReadOnlyMongo(value, isPipeline) {
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_MONGO_KEYS.has(k)) throw new DataSourceError(`${k} is not allowed in a data set query`);
      walk(x);
    }
  };
  if (isPipeline) {
    for (const stage of value) {
      for (const k of Object.keys(stage || {})) if (FORBIDDEN_STAGES.has(k)) throw new DataSourceError(`${k} writes data and is not allowed in a data set query`);
    }
  }
  walk(value);
}

function resolveText(src, vars) {
  const out = { ...src };
  for (const k of ['schema', 'table', 'database', 'collection', 'where', 'orderBy', 'sql', 'filter', 'pipeline', 'sort']) {
    if (typeof out[k] === 'string') out[k] = resolveVariables(out[k], vars);
  }
  if (out.columns) out.columns = out.columns.map(c => resolveVariables(c, vars));
  return out;
}

/**
 * Reads the rows of a data source.
 * @param {object} source  A DataSource (it is sanitized here).
 * @param {object} deps
 *   databases: DatabaseConnection[]; runtimeVars: variables for `{{..}}` in the source and in the connection;
 *   resolveConfig(config, vars); sqlRows(config, sql, { maxRows, timeoutMs }) => { rows, truncated };
 *   mongoRows(config, { database, collection, operation, filter, projection, sort, limit, pipeline }) => documents[];
 *   sqlEngines?: engines the caller can read (default postgres, mysql, sqlite).
 * @returns {Promise<{ columns: string[], rows: Record<string,string>[], truncated: boolean }>}
 */
async function loadDataSourceRows(source, deps) {
  const base = sanitizeDataSource(source);
  const vars = deps.runtimeVars || {};
  const src = resolveText(base, vars);
  const config0 = (deps.databases || []).find(d => d && d._id === src.connectionId);
  if (!config0) throw new DataSourceError(`Database connection "${src.connectionId}" not found`);
  const config = deps.resolveConfig ? deps.resolveConfig(config0, vars) : config0;
  const limit = src.limit;

  if (config.type === 'mongodb') {
    if (src.mode === 'table') throw new DataSourceError('A MongoDB connection has collections, not tables');
    const database = src.database || config.database || config.defaultDatabase;
    if (!database) throw new DataSourceError('Choose a database for this MongoDB connection');
    let docs;
    if (src.mode === 'collection') {
      if (!src.collection) throw new DataSourceError('Choose a collection');
      const filter = src.filter ? parseObject(src.filter, 'filter') : {};
      const sort = src.sort ? parseObject(src.sort, 'sort') : undefined;
      assertReadOnlyMongo(filter, false);
      const projection = src.columns && src.columns.length
        ? Object.fromEntries([...src.columns.map(c => { if (!PATH.test(c)) throw new DataSourceError(`"${c}" is not a field path`); return [c, 1]; }), ...(src.columns.includes('_id') ? [] : [['_id', 0]])])
        : undefined;
      docs = await deps.mongoRows(config, { database, collection: src.collection, operation: 'find', filter, projection, sort, limit: limit + 1 });
    } else {
      if (!src.collection) throw new DataSourceError('Choose the collection the pipeline starts from');
      if (!src.pipeline) throw new DataSourceError('Write an aggregation pipeline (a JSON array)');
      let pipeline;
      try { pipeline = parseJsonArray(src.pipeline, null); } catch (e) { throw new DataSourceError(`The pipeline is not valid: ${e.message}`); }
      if (!Array.isArray(pipeline) || pipeline.length === 0) throw new DataSourceError('The pipeline must be a non-empty JSON array');
      assertReadOnlyMongo(pipeline, true);
      docs = await deps.mongoRows(config, { database, collection: src.collection, operation: 'aggregate', pipeline: [...pipeline, { $limit: limit + 1 }] });
    }
    const truncated = docs.length > limit;
    const { columns, rows } = normalizeRows(docs.slice(0, limit), src.mode === 'collection' ? src.columns : undefined);
    return { columns, rows, truncated };
  }

  const engines = deps.sqlEngines || SQL_ENGINES;
  if (!SQL_ENGINES.includes(config.type) || !engines.includes(config.type)) {
    throw new DataSourceError(`Data sets can be read from ${engines.join(', ')} and mongodb connections, not ${config.type}`);
  }
  if (src.mode === 'collection') throw new DataSourceError('A SQL connection has tables, not collections');
  let sql;
  if (src.mode === 'table') sql = buildTableQuery(src, config.type);
  else {
    if (!src.sql || !src.sql.trim()) throw new DataSourceError('Write a SQL query');
    sql = src.sql.trim().replace(/;\s*$/, '');
  }
  const result = await deps.sqlRows(config, sql, { maxRows: limit + 1, timeoutMs: 30000 });
  const got = result.rows || [];
  const { columns, rows } = normalizeRows(got.slice(0, limit), undefined);
  return { columns, rows, truncated: !!result.truncated || got.length > limit };
}

function parseObject(text, what) {
  try {
    const v = parseJsonObject(text, null);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('it must be a JSON object');
    return v;
  } catch (e) {
    throw new DataSourceError(`The ${what} is not valid: ${e.message}`);
  }
}

/**
 * Heuristic: a limit other than the default (100) or the maximum (1000) was most likely typed on purpose.
 * The saved source does not record whether the user touched the field, so 100 and 1000 typed by hand still count as "not chosen".
 */
function isChosenLimit(src) {
  const limit = normalizeLimit(src ? src.limit : undefined);
  return limit !== DEFAULT_LIMIT && limit !== MAX_LIMIT;
}

module.exports = { isChosenLimit, DataSourceError, MODES, SQL_ENGINES, DEFAULT_LIMIT, MAX_LIMIT, sanitizeDataSource, describeDataSource, buildTableQuery, normalizeRows, cellText, loadDataSourceRows };
