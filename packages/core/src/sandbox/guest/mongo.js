'use strict';
/** The API of a MongoDB script: `db`, `ObjectId`, `BSON`, `result`. The connection stays with the app. */
const CHAIN = ['sort', 'limit', 'skip', 'project', 'batchSize', 'maxTimeMS', 'hint', 'comment', 'collation', 'min', 'max', 'allowDiskUse', 'returnKey', 'showRecordId',
  'filter', 'addCursorFlag', 'withReadPreference', 'withReadConcern', 'maxAwaitTimeMS', 'addStage',
  'match', 'group', 'unwind', 'lookup', 'addFields', 'out', 'redact', 'geoNear'];

function createMongo(input, io) {
  const BSON = io.library('bson');
  let lastCursor = 0;

  function cursor(target, method, args, steps = []) {
    let id = ++lastCursor; // the app opens it when the first document is asked
    let map = (doc) => doc;
    const ask = (action, ...rest) => io.request('mongoCursor', { ...target, method, args, steps, action, rest, id });
    const one = async (action) => { const doc = await ask(action); return doc === null ? null : map(doc); };
    const api = {
      toArray: async () => (await ask('toArray')).map((d) => map(d)),
      next: () => one('next'),
      tryNext: () => one('tryNext'),
      hasNext: () => ask('hasNext'),
      count: (...a) => ask('count', ...a),
      explain: (...a) => ask('explain', ...a),
      close: async () => { await ask('close'); },
      async forEach(fn) {
        for (let doc = await ask('next'); doc !== null; doc = await ask('next')) if (fn(map(doc)) === false) { await api.close(); break; }
      },
      map(fn) { const before = map; map = (doc) => fn(before(doc)); return api; },
      clone: () => cursor(target, method, args, [...steps]),
      rewind() { id = ++lastCursor; },
      async *[Symbol.asyncIterator]() { try { while (await api.hasNext()) yield await api.next(); } finally { await api.close(); } },
    };
    for (const name of CHAIN) api[name] = (...a) => { steps.push([name, a]); return api; };
    return api;
  }

  const withId = (doc) => { if (doc && typeof doc === 'object' && doc._id === undefined) doc._id = new BSON.ObjectId(); return doc; };

  function database(name) {
    return {
      collection(collection) {
        const target = { database: name, collection: String(collection) };
        const run = (method, args) => io.request('mongoRun', { ...target, method, args });
        return {
          find: (filter = {}, options = {}) => cursor(target, 'find', [filter, options]),
          aggregate: (pipeline = [], options = {}) => cursor(target, 'aggregate', [pipeline, options]),
          insertOne: async (doc, options = {}) => run('insertOne', [withId(doc), options]),
          insertMany: async (docs, options = {}) => run('insertMany', [Array.isArray(docs) ? docs.map(withId) : docs, options]),
          updateOne: (filter, update, options = {}) => run('updateOne', [filter, update, options]),
          updateMany: (filter, update, options = {}) => run('updateMany', [filter, update, options]),
          deleteOne: (filter, options = {}) => run('deleteOne', [filter, options]),
          deleteMany: (filter, options = {}) => run('deleteMany', [filter, options]),
          countDocuments: (filter = {}, options = {}) => run('countDocuments', [filter, options]),
          distinct: (field, filter = {}, options = {}) => run('distinct', [field, filter, options]),
        };
      },
      getSiblingDB(sibling) {
        if (typeof sibling !== 'string' || !sibling.trim()) throw new Error('getSiblingDB requires a non-empty database name');
        return database(sibling.trim());
      },
      ObjectId: BSON.ObjectId,
    };
  }

  const noop = () => {};
  return {
    globals: {
      db: database(null),
      BSON: { ObjectId: BSON.ObjectId },
      ObjectId: BSON.ObjectId,
      result: null,
      console: { log: noop, warn: noop, error: noop, info: noop },
    },
    // a cursor given back is read to the end
    settle: async (value) => { const v = await value; return v && typeof v === 'object' && typeof v.toArray === 'function' ? v.toArray() : v; },
    finish: (value) => (value === undefined ? globalThis.result : value),
  };
}

module.exports = { createMongo };
