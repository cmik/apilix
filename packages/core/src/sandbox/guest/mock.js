'use strict';
/** The API of a mock route's script: `req`, `db` and `respond()`. */
const DB = ['get', 'set', 'has', 'delete', 'clear', 'keys', 'list', 'push', 'findById', 'upsertById', 'removeById'];

function createMock(input, io) {
  let result = null;
  const db = {};
  for (const name of DB) db[name] = { [name](...args) { return io.call('mockDb', name, args); } }[name];
  const noop = () => {};
  return {
    globals: {
      req: input.req,
      db,
      respond(status, body, headers) {
        result = {
          status: parseInt(status, 10) || 200,
          body: body != null ? (typeof body === 'object' ? JSON.stringify(body) : String(body)) : '',
          headers: Array.isArray(headers) ? headers.filter((h) => h && h.key).map((h) => ({ key: String(h.key), value: String(h.value) })) : [],
        };
      },
      console: { log: noop, warn: noop, error: noop, info: noop },
    },
    finish: () => result,
  };
}

module.exports = { createMock };
