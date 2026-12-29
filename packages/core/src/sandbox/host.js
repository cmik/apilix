'use strict';
/**
 * Runs a script in a context where nothing of the app is visible.
 *
 * The API the script sees is built inside that context (./guest). The two sides exchange text only (./codec.js): the
 * script side asks for something by name, the app answers. So the app never receives an object of the script, and the
 * script never holds an object or a function of the app. What a handler receives was written by the script: it is
 * to be checked like any other input.
 *
 * `vm` is not a complete security boundary by itself (a flaw in V8 would go through it); this is what keeps a script
 * within its API.
 */
const { webcrypto, randomBytes, randomUUID } = require('crypto');
const { createCodec, isBson } = require('./codec');
const { createRealm, isProxy, bson } = require('./realm');

const SUBTLE = new Set(['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey']);
const MAX_RANDOM_BYTES = 65536;
const LIBRARIES = new Set(['xml', 'bson']);

// ─── Promises a script leaves rejected ──────────────────────────────────────
// A promise that rejects with nobody listening would end the whole Node process (the server, the CLI, the desktop
// app's server). One that comes from a script is reported on that script: its context tells which one. Any other
// keeps Node's behaviour: the listener replaces Node's default "throw", hence the explicit rethrow.
// A promise of another context is never the app's, whatever the script did to it: it must not end the process.
const contexts = new WeakMap(); // Promise.prototype of a script's context -> its sandbox
const running = new Set();
let rejectionHandlerInstalled = false;

/** 'app', the sandbox the promise comes from, or null when that cannot be told. Runs no code of the script. */
function ownerOf(promise) {
  for (let p = Object.getPrototypeOf(promise); p && !isProxy(p); p = Object.getPrototypeOf(p)) {
    if (p === Promise.prototype) return 'app';
    const found = contexts.get(p);
    if (found) return found;
  }
  return running.size === 1 ? [...running][0] : null;
}

/** Is it an error of the app? Runs no code of the script. */
function isOurs(error) {
  if (error === null || typeof error !== 'object') return false;
  for (let p = error; p && !isProxy(p); p = Object.getPrototypeOf(p)) if (p === Error.prototype) return true;
  return false;
}

function installRejectionHandler() {
  if (rejectionHandlerInstalled) return;
  rejectionHandlerInstalled = true;
  process.on('unhandledRejection', (reason, promise) => {
    const owner = ownerOf(promise);
    if (owner === 'app') throw reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${errorText(reason)}`);
    if (owner) owner.reject(reason);
    else console.warn('[script] Unhandled promise rejection');
  });
}

// A script can call the app with the stack nearly full. Work must not stop halfway for that reason: this asks for
// enough room first (the arguments of a call are put on the stack), and fails before anything has begun.
const ROOM = new Array(32768).fill(0);
const nothing = () => {};
const makeSureOfRoom = () => { Reflect.apply(nothing, null, ROOM); };

/** A function given to the script side, with nothing to climb from. */
const bare = (fn) => Object.freeze(Object.setPrototypeOf((a, b) => { makeSureOfRoom(); return fn(a, b); }, null));

const nextTurn = () => new Promise((resolve) => { setImmediate(resolve); });
const errorText = (e) => (e && typeof e === 'object' && typeof e.message === 'string' ? e.message : String(e));

function errorReply(err) {
  const error = { name: 'Error', message: errorText(err) };
  if (err && typeof err === 'object') {
    if (typeof err.name === 'string') error.name = err.name;
    if (typeof err.code === 'string' || typeof err.code === 'number') error.code = err.code;
  }
  return { ok: false, error };
}

// Node.js 22.13 to 22.21 decode windows-1252 as latin1: the bytes 0x80 to 0x9f come out as control characters.
// Correct Node.js versions only give those for the five bytes the encoding does not define, kept as they are here.
const WINDOWS_1252 = '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178';
const fixWindows1252 = (text) => text.replace(/[\x80-\x9f]/g, (c) => WINDOWS_1252[c.charCodeAt(0) - 0x80]);

/** Random numbers, digests and text decoding, for scripts that use `crypto` and `TextDecoder`. */
function platformHandlers() {
  const decoders = [];
  return {
    now: {
      randomUUID: () => randomUUID(),
      randomBytes: (size) => randomBytes(Math.min(Math.max(0, Number(size) || 0), MAX_RANDOM_BYTES)),
      newDecoder: (label, options) => {
        const decoder = new TextDecoder(String(label), options || {});
        return { id: decoders.push(decoder) - 1, encoding: decoder.encoding };
      },
      decodeText: (id, bytes, stream) => {
        const text = decoders[id].decode(bytes, { stream: stream === true });
        return decoders[id].encoding === 'windows-1252' ? fixWindows1252(text) : text;
      },
    },
    later: {
      subtle: (name, args) => {
        if (!SUBTLE.has(name) || !Array.isArray(args)) throw new TypeError('Unknown operation');
        return webcrypto.subtle[name](...args);
      },
    },
  };
}

// Keys stay with the app: the script holds a number.
/** Types that are neither JSON nor bytes: keys, and the BSON types of a MongoDB document (ObjectId...). */
function specialTypes() {
  const keys = new Map();
  const isKey = (v) => typeof webcrypto?.CryptoKey === 'function' ? v instanceof webcrypto.CryptoKey : typeof CryptoKey === 'function' && v instanceof CryptoKey;
  return {
    out(v) {
      if (isBson(v)) return ['s', Buffer.from(bson().serialize({ v })).toString('base64')];
      if (!isKey(v)) return undefined;
      keys.set(keys.size + 1, v);
      const algorithm = { ...v.algorithm };
      if (algorithm.publicExponent) algorithm.publicExponent = [...algorithm.publicExponent];
      return ['k', keys.size, { type: v.type, extractable: v.extractable, algorithm, usages: [...v.usages] }];
    },
    in(tag, data) {
      if (tag === 'k') return keys.get(data[1]);
      if (tag === 's') return bson().deserialize(Buffer.from(String(data[1]), 'base64'), { promoteValues: false, promoteLongs: false }).v;
      return undefined;
    },
  };
}

/**
 * @param {object} options
 * @param {'apx'|'mongo'|'mock'} options.kind  Which API the script gets
 * @param {object} options.input               What that API is built from
 * @param {object} [options.now]               Handlers that answer at once: { name(...args) => value }
 * @param {object} [options.later]             Handlers that take time: { name(...args) => promise }
 * @param {Function} [options.over]             Why nothing more may be asked of the app, or null: the script is then cut short
 * @param {object} [options.texts]             Large texts read on demand: { name() => string }
 */
function createSandbox({ kind, input, now = {}, later = {}, texts = {}, over = () => null }) {
  installRejectionHandler();
  const platform = platformHandlers();
  const answers = Object.assign(Object.create(null), platform.now, now);
  const tasks = Object.assign(Object.create(null), platform.later, later);
  const readers = Object.assign(Object.create(null), texts);
  const codec = createCodec({ Buffer, leaf: specialTypes() });
  const realm = createRealm();
  const inFlight = new Set();
  let limit = 5000;
  let stopped = null; // why the script was cut short
  let nextId = 1;
  let ended = false;
  let prepared = null;

  const reply = (value) => { try { return codec.pack({ ok: true, value }); } catch (e) { return codec.pack(errorReply(e)); } };
  const unpackArgs = (packed) => {
    const args = codec.unpack(packed);
    if (!Array.isArray(args)) throw new TypeError('Unexpected arguments');
    return args;
  };

  const call = bare((name, packed) => {
    try {
      if (ended || typeof name !== 'string' || !answers[name]) throw new Error('Not available');
      return reply(answers[name](...unpackArgs(packed)));
    } catch (e) { return codec.pack(errorReply(e)); }
  });

  const start = bare((name, packed) => {
    const id = nextId++;
    const task = (async () => {
      let text;
      try {
        if (stopped === null) stopped = over();
        if (ended || stopped !== null || typeof name !== 'string' || !tasks[name]) throw new Error('Not available');
        text = reply(await tasks[name](...unpackArgs(packed)));
      } catch (e) { text = codec.pack(errorReply(e)); }
      if (!ended && stopped === null) { guest.settle(id, text); goOn(); }
    })();
    inFlight.add(task);
    task.finally(() => inFlight.delete(task));
    return id;
  });

  const text = bare((name) => (typeof name === 'string' && readers[name] ? String(readers[name]()) : ''));

  const prepare = bare((code) => {
    if (typeof code !== 'string') return 'The code is not text';
    try { prepared = realm.compile(code); return ''; } catch (e) { return errorText(e) || 'Invalid code'; }
  });
  const run = bare(() => { const script = prepared; prepared = null; return script ? realm.run(script) : undefined; });
  const library = bare((name) => (LIBRARIES.has(name) ? realm.library(name) : undefined));

  const guest = realm.library('guest')(call, start, text, prepare, run, library);
  const globals = guest.open(kind, codec.pack(input));
  realm.install(guest, globals);

  // From the moment the script has run, a call to the guest only leaves it something to do: goOn() lets it do it,
  // within the time limit, with everything that follows from it.
  function goOn() {
    try { realm.drain(limit); } catch (e) { stopped = errorText(e); }
  }
  const errorsOfScript = () => Array.from({ length: guest.errorCount() }, (_, i) => guest.errorAt(i));

  const self = {
    codec,
    reject(reason) {
      if (ended) { console.warn('[script] Unhandled promise rejection (after the script had ended)'); return; }
      guest.reject(reason);
      goOn();
    },
    /** Runs code and returns at once: for a script that has nothing to wait for. */
    runNow(code, timeout) { realm.run(realm.compile(code), timeout); },
    /** Runs code, then waits for it and for everything it started. Resolves with what went wrong (a list of messages). */
    async runToEnd(code, timeout) {
      limit = timeout;
      let script;
      try { script = realm.compile(code); } catch (e) { return [errorText(e)]; }
      try {
        guest.track(realm.run(script, timeout));
      } catch (e) {
        // the time limit, or what a script without a function around it throws
        if (isOurs(e)) return [errorText(e)];
        guest.fail(e);
      }
      goOn();
      for (;;) {
        await nextTurn(); // everything the script could do by itself is done
        const status = stopped === null ? guest.status() : 'error';
        if (status !== 'error' && inFlight.size) { await Promise.race(inFlight); continue; }
        // no timers here: with nothing under way, nothing can ever wake it up
        const stuck = status === 'running' ? ['The script waits for something that never happens'] : [];
        return [...new Set([...errorsOfScript(), ...stuck, ...(stopped === null ? [] : [stopped])])];
      }
    },
    /** What the script leaves: read once, after it has ended. */
    finish() {
      guest.finish();
      goOn();
      return self.result();
    },
    /** The same where drain() does nothing (the web version). */
    async finishLater() {
      guest.finish();
      goOn();
      await nextTurn();
      return self.result();
    },
    result() {
      try {
        const text = guest.result();
        if (typeof text !== 'string') throw new Error(stopped || guest.broken() || 'no result');
        return codec.unpack(text);
      } finally { self.end(); }
    },
    end() { ended = true; running.delete(self); },
  };
  contexts.set(guest.promisePrototype(), self);
  running.add(self);
  return self;
}

module.exports = { createSandbox };
