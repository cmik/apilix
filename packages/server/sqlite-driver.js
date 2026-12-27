'use strict';

/**
 * better-sqlite3, loaded on first use. Its compiled module needs Node-API 10 (Node 22.14): on an older Node, opening
 * a database would crash the whole server instead of failing.
 */
function loadSqlite(napi = process.versions.napi) {
  if (!(Number(napi) >= 10)) throw new Error(`SQLite needs Node.js 22.14, 23.6 or later (this is ${process.version})`);
  try {
    return require('better-sqlite3');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error('Driver "better-sqlite3" is not installed. Run: npm install better-sqlite3 in packages/server');
  }
}

module.exports = { loadSqlite };
