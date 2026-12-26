'use strict';
/** The API of a MongoDB script: `db`, `ObjectId`, `BSON`, `result`. The connection stays with the app. */
const { Buffer } = require('./platform');

const CHAIN = ['sort', 'limit', 'skip', 'project', 'batchSize', 'maxTimeMS', 'hint', 'comment', 'collation', 'min', 'max', 'allowDiskUse', 'returnKey', 'showRecordId',
  'match', 'group', 'unwind', 'lookup', 'addFields', 'out', 'redact', 'geoNear'];

function createMongo(input, io, extra) {
  const BSON = io.library('bson');
  // BSON types (ObjectId, Decimal128...) cross as a one-field BSON document
  extra.out = (v) => (typeof v._bsontype === 'string' ? ['s', Buffer.from(BSON.serialize({ v })).toString('base64')] : undefined);
  extra.in = (tag, data) => BSON.deserialize(Uint8Array.from(Buffer.from(data[1], 'base64')), { promoteValues: false, promoteLongs: false }).v;

  function cursor(target, method, args) {
    const steps = [];
    let handle = null; // set once the first document is read one by one
    let map = (doc) => doc;
    const ask = (action) => io.request('mongoCursor', { ...target, method, args, steps, action, handle });
    const read = async (action) => {
      const reply = await ask(action);
      handle = reply.handle;
      return reply.value;
    };
    const api = {
      toArray: async () => (await ask('toArray')).value.map((d) => map(d)),
      next: async () => { const doc = await read('next'); return doc === null ? null : map(doc); },
      tryNext: async () => { const doc = await read('tryNext'); return doc === null ? null : map(doc); },
      hasNext: () => read('hasNext'),
      count: async () => (await ask('count')).value,
      explain: async () => (await ask('explain')).value,
      close: async () => { if (handle !== null) await read('close'); },
      async forEach(fn) { for (const doc of await api.toArray()) if (fn(doc) === false) break; },
      map(fn) { const before = map; map = (doc) => fn(before(doc)); return api; },
      async *[Symbol.asyncIterator]() { while (await api.hasNext()) yield await api.next(); },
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
