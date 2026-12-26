'use strict';
/**
 * The part of the script engine that lives with the script, in its own context (see ../host.js). Everything a script
 * can touch is made here, from the context's own built-ins. The five functions received from the app are only ever
 * called directly, with text or numbers: they must never be stored where a script could find them, passed on, or
 * used through call/apply.
 */
const { createCodec, isBson } = require('../codec');
const { Buffer, createPlatform } = require('./platform');
const { createApx } = require('./apx');
const { createMongo } = require('./mongo');
const { createMock } = require('./mock');

const apply = Reflect.apply;
const thenOf = Promise.prototype.then;
const protoOf = Object.getPrototypeOf;
const rootProto = Object.prototype;

/** What an error says, as text, whatever was thrown. */
function describe(e) {
  let text;
  try {
    if (e !== null && typeof e === 'object') {
      const { message } = e; // read once: it can be anything
      text = typeof message === 'string' ? message : JSON.stringify(e) || String(e);
    } else text = String(e);
  } catch (_) { /* below */ }
  return typeof text === 'string' ? text : 'Unknown error';
}

/** False for an object that was not made in this context. */
function isOwn(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return true;
  let last = value;
  for (let p = protoOf(value); p !== null; p = protoOf(p)) last = p;
  return last === rootProto;
}

module.exports = function createGuest(hostCall, hostStart, hostText, hostPrepare, hostRun, hostLibrary) {
  const waiting = new Map();
  const state = { status: 'running', errors: [], value: undefined, result: undefined, broken: '' };
  // Work asked by the app is done as a promise reaction, so that it falls under the time limit of the script.
  const ready = Promise.resolve();
  Object.defineProperty(ready, 'constructor', { value: undefined });
  const soon = (fn) => { apply(thenOf, ready, [() => { try { fn(); } catch (e) { state.broken = describe(e); } }]); };
  const libraries = {};
  let finish = () => null;
  let settleValue = null;

  const io = {
    /** Ask the app for something it answers at once. */
    call(name, ...args) {
      const packed = codec.pack(args);
      let reply;
      try { reply = hostCall(name, packed); } catch (_) { throw new Error(`${name}: not available`); }
      return open(reply);
    },
    /** Ask the app for something that takes time. */
    request(name, ...args) {
      return new Promise((resolve, reject) => {
        const packed = codec.pack(args);
        let id;
        try { id = hostStart(name, packed); } catch (_) { throw new Error(`${name}: not available`); }
        waiting.set(id, { resolve, reject });
      });
    },
    /** A large text the app holds, read only when the script asks for it. */
    text(name) {
      let text;
      try { text = hostText(name); } catch (_) { throw new Error(`${name}: not available`); }
      return text;
    },
    canCross(value) { try { codec.pack(value); return true; } catch (_) { return false; } },
    unpack: (text) => codec.unpack(text),
    library(name) {
      if (!libraries[name]) {
        let lib;
        try { lib = hostLibrary(name); } catch (_) { throw new Error(`${name}: not available`); }
        libraries[name] = lib;
      }
      return libraries[name];
    },
    /** Report an error of the script; what is still under way goes on. */
    fail(e) { state.errors[state.errors.length] = describe(e); },
  };
  const platform = createPlatform(io);
  const codec = createCodec({
    Buffer,
    leaf: {
      // BSON types (ObjectId, Decimal128...) cross as a one-field BSON document
      out: (v) => (isBson(v) ? ['s', Buffer.from(io.library('bson').serialize({ v })).toString('base64')] : platform.leaf.out(v)),
      in: (tag, data) => (tag === 's'
        ? io.library('bson').deserialize(Uint8Array.from(Buffer.from(data[1], 'base64')), { promoteValues: false, promoteLongs: false }).v
        : platform.leaf.in(tag, data)),
    },
  });

  function open(reply) {
    const value = codec.unpack(reply);
    if (value.ok) return value.value;
    const E = { TypeError, RangeError, SyntaxError }[value.error.name] || Error;
    const err = new E(value.error.message);
    if (value.error.name && err.name !== value.error.name) err.name = value.error.name;
    if (value.error.code !== undefined) err.code = value.error.code;
    throw err;
  }

  /** Text to code goes through the app, which refuses what scripts may not use. */
  function evaluate(text) {
    let problem;
    try { problem = hostPrepare(text); } catch (_) { throw new Error('The code could not be read'); }
    if (problem !== '') throw new SyntaxError(problem);
    try {
      return hostRun();
    } catch (e) {
      if (isOwn(e)) throw e;
    }
    throw new RangeError('The code could not be run');
  }

  const codeGlobals = {
    // its own block, as strict code: what it declares with let, const or function stays inside
    eval: { eval(text) { return typeof text === 'string' ? evaluate(`'use strict';{\n${text}\n}`) : text; } }.eval,
  };
  const factory = (prefix, proto) => {
    const make = function (...args) {
      const body = args.length ? String(args.pop()) : '';
      return evaluate(`(${prefix} anonymous(${args.map(String).join(',')}\n) {\n${body}\n})`);
    };
    Object.defineProperty(make, 'name', { value: proto.constructor.name });
    Object.defineProperty(make, 'prototype', { value: proto, writable: false });
    Object.defineProperty(proto, 'constructor', { value: make, writable: true, configurable: true, enumerable: false });
    return make;
  };

  const kinds = { apx: createApx, mongo: createMongo, mock: createMock };

  return {
    /** Builds the API of this kind of script. Returns the globals (used where there is no context of its own: the web version). */
    open(kind, packed) {
      const made = kinds[kind](codec.unpack(packed), io);
      finish = made.finish;
      settleValue = made.settle || null;
      return { ...platform.globals, ...made.globals };
    },
    /** Puts the globals in place, and closes what a script has no use for. */
    install(globals) {
      codeGlobals.Function = factory('function', Function.prototype);
      factory('async function', protoOf(async () => {}));
      factory('function*', protoOf(function* () {}));
      factory('async function*', protoOf(async function* () {}));
      for (const name of ['WebAssembly', 'SharedArrayBuffer', 'Atomics']) delete globalThis[name];
      Object.defineProperty(Error, 'prepareStackTrace', { get() { return undefined; }, set() {}, configurable: false });
      for (const set of [globals, codeGlobals]) {
        for (const name of Object.keys(set)) Object.defineProperty(globalThis, name, { value: set[name], writable: true, configurable: true, enumerable: false });
      }
    },
    promisePrototype: () => Promise.prototype,
    /** Follows what the script returned until it settles. */
    track: (value) => soon(() => {
      const result = settleValue ? settleValue(value) : value;
      const promise = result instanceof Promise ? result : new Promise((resolve) => { resolve(result); });
      apply(thenOf, promise, [
        (v) => { if (state.status === 'running') { state.status = 'done'; state.value = v; } },
        (e) => { if (state.status === 'running') { state.status = 'error'; io.fail(e); } },
      ]);
    }),
    fail: (e) => soon(() => { state.status = 'error'; io.fail(e); }),
    reject: (reason) => soon(() => { state.errors[state.errors.length] = `Unhandled promise rejection: ${describe(reason)}`; }),
    status: () => state.status,
    errorCount: () => state.errors.length,
    errorAt: (i) => state.errors[i],
    settle: (id, reply) => soon(() => {
      const entry = waiting.get(id);
      if (!entry) return;
      waiting.delete(id);
      try { entry.resolve(open(reply)); } catch (e) { entry.reject(e); }
    }),
    finish: () => soon(() => { state.result = codec.pack(finish(state.value)); }),
    result: () => state.result,
    broken: () => state.broken,
  };
};
