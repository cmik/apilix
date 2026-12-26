'use strict';
/**
 * Runs the script of a MongoDB request. The driver, its connection and its session stay here: the script names a
 * collection, a method and its arguments (see ./guest/mongo.js).
 */
const { createSandbox } = require('./host');

const METHODS = new Set(['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'countDocuments', 'distinct']);
const SOURCES = new Set(['find', 'aggregate']);
const STEPS = new Set(['sort', 'limit', 'skip', 'project', 'batchSize', 'maxTimeMS', 'hint', 'comment', 'collation', 'min', 'max', 'allowDiskUse', 'returnKey', 'showRecordId',
  'match', 'group', 'unwind', 'lookup', 'addFields', 'out', 'redact', 'geoNear']);
const ACTIONS = new Set(['toArray', 'next', 'tryNext', 'hasNext', 'count', 'explain', 'close']);

/**
 * @param {string} script
 * @param {{ api: object, BSON: object, timeout: number }} deps  `api` is what buildMongoDbApi returns
 */
async function runMongoScript(script, { api, BSON, timeout }) {
  const cursors = new Map();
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
    leaf: {
      out: (v) => (typeof v._bsontype === 'string' ? ['s', Buffer.from(BSON.serialize({ v })).toString('base64')] : undefined),
      in: (tag, data) => (tag === 's' ? BSON.deserialize(Buffer.from(String(data[1]), 'base64'), { promoteValues: false, promoteLongs: false }).v : undefined),
    },
    later: {
      mongoRun: async (request) => {
        if (!METHODS.has(request.method)) throw new Error('Unknown operation');
        return collectionOf(request)[request.method](...request.args);
      },
      mongoCursor: async (request) => {
        const { action } = request;
        if (!ACTIONS.has(action)) throw new Error('Unknown operation');
        let { handle } = request;
        const cursor = cursors.get(handle) || openCursor(request);
        if (typeof cursor[action] !== 'function') throw new TypeError(`${action} is not available on ${request.method}()`);
        if (['next', 'tryNext', 'hasNext'].includes(action) && !cursors.has(handle)) {
          handle = cursors.size + 1;
          cursors.set(handle, cursor);
        }
        return { handle, value: await cursor[action]() };
      },
    },
  });

  try {
    const failure = await sandbox.runToEnd(script, timeout);
    if (failure !== null) throw new Error(failure);
    return sandbox.finish();
  } finally {
    sandbox.end();
    for (const cursor of cursors.values()) await cursor.close().catch(() => {});
  }
}

module.exports = { runMongoScript };
