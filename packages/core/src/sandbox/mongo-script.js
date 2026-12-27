'use strict';
/**
 * Runs the script of a MongoDB request. The driver, its connection and its session stay here: the script names a
 * collection, a method and its arguments (see ./guest/mongo.js).
 */
const { createSandbox } = require('./host');

const METHODS = new Set(['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'countDocuments', 'distinct']);
const SOURCES = new Set(['find', 'aggregate']);
const STEPS = new Set(['sort', 'limit', 'skip', 'project', 'batchSize', 'maxTimeMS', 'hint', 'comment', 'collation', 'min', 'max', 'allowDiskUse', 'returnKey', 'showRecordId',
  'filter', 'addCursorFlag', 'withReadPreference', 'withReadConcern', 'maxAwaitTimeMS', 'addStage',
  'match', 'group', 'unwind', 'lookup', 'addFields', 'out', 'redact', 'geoNear']);
const READS = new Set(['next', 'tryNext', 'hasNext']);
const ACTIONS = new Set(['toArray', 'next', 'tryNext', 'hasNext', 'count', 'explain', 'close']);

/**
 * @param {string} script
 * @param {{ api: object, timeout: number }} deps  `api` is what buildMongoDbApi returns
 */
async function runMongoScript(script, { api, timeout }) {
  const cursors = new Map();
  const refused = []; // the driver's own errors: a transaction is tried again according to what they carry
  const watched = (task) => async (request) => {
    try { return await task(request); } catch (err) { refused.push(err); throw err; }
  };
  const collectionOf = ({ database, collection }) => (database === null ? api : api.getSiblingDB(database)).collection(String(collection));

  function openCursor(request) {
    if (!SOURCES.has(request.method)) throw new Error('Unknown operation');
    let cursor = collectionOf(request)[request.method](...request.args);
    for (const [name, args] of request.steps) {
      if (!STEPS.has(name) || typeof cursor[name] !== 'function') throw new TypeError(`${name} is not available on ${request.method}()`);
      cursor = cursor[name](...args);
    }
    return cursor;
  }

  const sandbox = createSandbox({
    kind: 'mongo',
    input: {},
    later: {
      mongoRun: watched(async (request) => {
        if (!METHODS.has(request.method)) throw new Error('Unknown operation');
        return collectionOf(request)[request.method](...request.args);
      }),
      mongoCursor: watched(async (request) => {
        const { action, id } = request;
        if (!ACTIONS.has(action)) throw new Error('Unknown operation');
        const known = cursors.get(id);
        if (action === 'close' && !known) return undefined;
        const cursor = known || openCursor(request);
        if (typeof cursor[action] !== 'function') throw new TypeError(`${action} is not available on ${request.method}()`);
        if (READS.has(action)) cursors.set(id, cursor);
        return cursor[action](...request.rest);
      }),
    },
  });

  try {
    const [failure] = await sandbox.runToEnd(script, timeout);
    if (failure !== undefined) throw refused.find((err) => err && [err.message, `Unhandled promise rejection: ${err.message}`].includes(failure)) || new Error(failure);
    return await sandbox.finishLater();
  } finally {
    sandbox.end();
    for (const cursor of cursors.values()) await cursor.close().catch(() => {});
  }
}

module.exports = { runMongoScript };
