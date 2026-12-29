'use strict';
/**
 * The `apx` object (alias `pm`) of pre-request and test scripts. It is built in the script's own context: see ./index.js.
 */

const messageOf = (err) => (err !== null && typeof err === 'object' && 'message' in err ? String(err.message) : String(err));

// ─── XML ─────────────────────────────────────────────────────────────────────
// The XML libraries are loaded on first use: most scripts never touch XML.

const nodeText = (val) => (val.textContent !== undefined ? val.textContent : (val.nodeValue !== undefined ? val.nodeValue : String(val)));

function parseXml(io, text) {
  const { DOMParser } = io.library('xml');
  return new DOMParser({ onError: () => {} }).parseFromString(text, 'text/xml');
}

/** The text of the first match; `raw` gives back a result that is neither text, a number, a boolean nor a list. */
function firstValue(io, text, expr, raw) {
  try {
    const result = io.library('xml').xpath.select(expr, parseXml(io, text));
    if (typeof result === 'string' || typeof result === 'number' || typeof result === 'boolean') return result;
    if (Array.isArray(result)) return result.length > 0 ? nodeText(result[0]) : null;
    return raw ? result : null;
  } catch (_) { return null; }
}

const xpathApi = (io) => ({
  select(expr, doc) { return io.library('xml').xpath.select(expr, doc); },
  select1(expr, doc) { return io.library('xml').xpath.select1(expr, doc); },
  value(expr, doc) {
    const result = io.library('xml').xpath.select(expr, doc);
    if (typeof result === 'string' || typeof result === 'number' || typeof result === 'boolean') return result;
    return Array.isArray(result) && result.length > 0 ? nodeText(result[0]) : null;
  },
});

// ─── Chainable expect ────────────────────────────────────────────────────────

function createExpect(value, negated, onFail, checkSchema) {
  if (negated === undefined) negated = false;

  function assert(condition, message) {
    if (negated ? condition : !condition) {
      if (onFail) { onFail(message); return; }
      throw new Error(message);
    }
  }

  const n = negated ? 'not ' : '';

  const obj = {
    // Negation
    get not() {
      return createExpect(value, !negated, onFail, checkSchema);
    },

    // Chainable words (no-op getters)
    get to() { return obj; },
    get be() { return obj; },
    get been() { return obj; },
    get is() { return obj; },
    get that() { return obj; },
    get which() { return obj; },
    get and() { return obj; },
    get has() { return obj; },
    get have() { return obj; },
    get with() { return obj; },
    get at() { return obj; },
    get of() { return obj; },
    get same() { return obj; },
    get does() { return obj; },
    get still() { return obj; },
    get also() { return obj; },

    // Asserting getters
    get ok() {
      assert(value != null && value !== false && value !== 0 && value !== '', `Expected value to be ${n}truthy, got ${JSON.stringify(value)}`);
      return obj;
    },
    get true() {
      assert(value === true, `Expected ${JSON.stringify(value)} to ${n}be true`);
      return obj;
    },
    get false() {
      assert(value === false, `Expected ${JSON.stringify(value)} to ${n}be false`);
      return obj;
    },
    get null() {
      assert(value === null, `Expected ${JSON.stringify(value)} to ${n}be null`);
      return obj;
    },
    get undefined() {
      assert(value === undefined, `Expected ${JSON.stringify(value)} to ${n}be undefined`);
      return obj;
    },
    get NaN() {
      assert(Number.isNaN(value), `Expected ${JSON.stringify(value)} to ${n}be NaN`);
      return obj;
    },
    get exist() {
      assert(value != null, `Expected value to ${n}exist`);
      return obj;
    },
    get empty() {
      if (typeof value === 'string' || Array.isArray(value)) {
        assert(value.length === 0, `Expected value to ${n}be empty`);
      } else if (value !== null && typeof value === 'object') {
        assert(Object.keys(value).length === 0, `Expected object to ${n}be empty`);
      } else {
        assert(!value, `Expected value to ${n}be empty`);
      }
      return obj;
    },

    // Methods
    equal(expected) {
      assert(value === expected, `Expected ${JSON.stringify(value)} to ${n}equal ${JSON.stringify(expected)}`);
      return obj;
    },
    equals(expected) { return obj.equal(expected); },
    eq(expected) { return obj.equal(expected); },

    eql(expected) {
      assert(JSON.stringify(value) === JSON.stringify(expected), `Expected ${JSON.stringify(value)} to ${n}deep equal ${JSON.stringify(expected)}`);
      return obj;
    },
    eqls(expected) { return obj.eql(expected); },
    deep: {
      equal(expected) { return obj.eql(expected); },
    },

    include(expected) {
      if (typeof value === 'string') {
        assert(value.includes(expected), `Expected "${value}" to ${n}include "${expected}"`);
      } else if (Array.isArray(value)) {
        assert(value.includes(expected), `Expected array to ${n}include ${JSON.stringify(expected)}`);
      } else {
        throw new Error(`Cannot check include on ${typeof value}`);
      }
      return obj;
    },
    includes(expected) { return obj.include(expected); },
    contain(expected) { return obj.include(expected); },
    contains(expected) { return obj.include(expected); },

    above(n2) {
      assert(value > n2, `Expected ${value} to ${n}be above ${n2}`);
      return obj;
    },
    gt(n2) { return obj.above(n2); },
    greaterThan(n2) { return obj.above(n2); },

    below(n2) {
      assert(value < n2, `Expected ${value} to ${n}be below ${n2}`);
      return obj;
    },
    lt(n2) { return obj.below(n2); },
    lessThan(n2) { return obj.below(n2); },

    least(n2) {
      assert(value >= n2, `Expected ${value} to ${n}be at least ${n2}`);
      return obj;
    },
    gte(n2) { return obj.least(n2); },

    most(n2) {
      assert(value <= n2, `Expected ${value} to ${n}be at most ${n2}`);
      return obj;
    },
    lte(n2) { return obj.most(n2); },

    within(lo, hi) {
      assert(value >= lo && value <= hi, `Expected ${value} to ${n}be within ${lo}..${hi}`);
      return obj;
    },

    closeTo(expected, delta) {
      assert(Math.abs(value - expected) <= delta, `Expected ${value} to be close to ${expected} (+/- ${delta})`);
      return obj;
    },

    lengthOf(len) {
      assert((value != null && value.length === len), `Expected length ${value?.length} to ${n}equal ${len}`);
      return obj;
    },

    property(name, val) {
      assert(name in Object(value), `Expected object to ${n}have property "${name}"`);
      if (val !== undefined) {
        assert(value[name] === val, `Expected property "${name}" to equal ${JSON.stringify(val)}`);
      }
      return obj;
    },

    a(type) {
      const actual = Array.isArray(value) ? 'array' : typeof value;
      assert(actual === type || (type === 'array' && Array.isArray(value)), `Expected ${JSON.stringify(value)} to ${n}be a ${type}`);
      return obj;
    },
    an(type) { return obj.a(type); },

    instanceOf(ctor) {
      assert(value instanceof ctor, `Expected value to ${n}be instance of ${ctor.name}`);
      return obj;
    },

    match(regex) {
      assert(regex.test(value), `Expected "${value}" to ${n}match ${regex}`);
      return obj;
    },

    keys(keysArr) {
      const v = Object(value);
      const hasAll = (Array.isArray(keysArr) ? keysArr : [keysArr]).every(k => k in v);
      assert(hasAll, `Expected object to ${n}have all keys: ${(Array.isArray(keysArr) ? keysArr : [keysArr]).join(', ')}`);
      return obj;
    },
    key(k) { return obj.keys([k]); },

    string(expected) {
      assert(typeof value === 'string' && value.includes(expected), `Expected string to contain "${expected}"`);
      return obj;
    },

    // ── Number guards ────────────────────────────────────────────────────
    get positive() {
      assert(typeof value === 'number' && value > 0, `Expected ${value} to ${n}be positive`);
      return obj;
    },
    get negative() {
      assert(typeof value === 'number' && value < 0, `Expected ${value} to ${n}be negative`);
      return obj;
    },
    get integer() {
      assert(Number.isInteger(value), `Expected ${value} to ${n}be an integer`);
      return obj;
    },
    get finite() {
      assert(Number.isFinite(value), `Expected ${value} to ${n}be finite`);
      return obj;
    },

    // ── String boundaries ────────────────────────────────────────────────
    startWith(str) {
      assert(typeof value === 'string' && value.startsWith(str), `Expected "${value}" to ${n}start with "${str}"`);
      return obj;
    },
    endWith(str) {
      assert(typeof value === 'string' && value.endsWith(str), `Expected "${value}" to ${n}end with "${str}"`);
      return obj;
    },

    // ── Array membership ────────────────────────────────────────────────
    members(arr) {
      if (!Array.isArray(value) || !Array.isArray(arr)) {
        throw new Error('members() requires both values to be arrays');
      }
      const vSorted = [...value].map(x => JSON.stringify(x)).sort();
      const aSorted = [...arr].map(x => JSON.stringify(x)).sort();
      const equal = vSorted.length === aSorted.length && vSorted.every((v, i) => v === aSorted[i]);
      assert(equal, `Expected arrays to ${n}have the same members`);
      return obj;
    },
    includeMembers(arr) {
      if (!Array.isArray(value) || !Array.isArray(arr)) {
        throw new Error('includeMembers() requires both values to be arrays');
      }
      const vSet = value.map(x => JSON.stringify(x));
      const allPresent = arr.every(a => vSet.includes(JSON.stringify(a)));
      assert(allPresent, `Expected array to ${n}include all members ${JSON.stringify(arr)}`);
      return obj;
    },
    oneOf(arr) {
      assert(Array.isArray(arr) && arr.includes(value), `Expected ${JSON.stringify(value)} to ${n}be one of ${JSON.stringify(arr)}`);
      return obj;
    },
    everyItem(fn) {
      assert(Array.isArray(value) && value.every(fn), `Expected every item to ${n}satisfy predicate`);
      return obj;
    },
    someItem(fn) {
      assert(Array.isArray(value) && value.some(fn), `Expected some item to ${n}satisfy predicate`);
      return obj;
    },

    // ── Partial object match ─────────────────────────────────────────────
    subset(expected) {
      function isSubset(actual, exp) {
        if (typeof exp !== 'object' || exp === null) return JSON.stringify(actual) === JSON.stringify(exp);
        if (typeof actual !== 'object' || actual === null) return false;
        return Object.keys(exp).every(k => k in actual && isSubset(actual[k], exp[k]));
      }
      assert(isSubset(value, expected), `Expected object to ${n}contain subset ${JSON.stringify(expected)}`);
      return obj;
    },

    // ── Dot-path property ────────────────────────────────────────────────
    deepProperty(path, val) {
      const parts = String(path).split('.');
      let cursor = value;
      for (const part of parts) {
        if (cursor == null || !Object.prototype.hasOwnProperty.call(Object(cursor), part)) {
          assert(false, `Expected object to ${n}have deep property "${path}"`);
          return obj;
        }
        cursor = cursor[part];
      }
      if (val !== undefined) {
        assert(JSON.stringify(cursor) === JSON.stringify(val), `Expected deep property "${path}" to ${n}equal ${JSON.stringify(val)}`);
      }
      return obj;
    },

    // ── Custom predicate ─────────────────────────────────────────────────
    satisfy(fn) {
      const result = fn(value);
      assert(!!result, `Expected value to ${n}satisfy predicate`);
      return obj;
    },
    satisfies(fn) { return obj.satisfy(fn); },

    // ── JSON Schema validation ───────────────────────────────────────────
    matchSchema(schema) {
      // `schema` is a JSON Schema object or the name of a schema from the schema registry.
      const res = checkSchema(schema, value);
      const message = `Expected value to ${n}match schema${res.valid ? '' : `: ${res.detail}`}`;
      assert(res.valid, message);
      return obj;
    },
  };

  return obj;
}

// ─── apx object factory ─────────────────────────────────────────────────────
// apx is the primary API; pm is an alias for Postman compatibility

/**
 * @param {object} input  What the script may know (see scriptInput in ../../script-runtime.js). A secret variable is
 *                        named in `hidden`; its value is not here.
 * @param {object} io     The way to the app (see ./index.js).
 */
function createApx(input, io) {
  const updatedVariables = Object.create(null);
  const updatedGlobalMutations = Object.create(null);
  const updatedEnvMutations = Object.create(null);
  const updatedCollVarMutations = Object.create(null);
  const tests = [];
  const signals = { skipRequest: false, nextRequest: undefined, nextRequestById: undefined };
  const newHeaders = {};
  const variables = Object.assign(Object.create(null), input.variables);
  const checkSchema = (schema, value) => io.call('schema', schema, value);

  // Secret variables: not readable here, except a value this script wrote itself.
  const hidden = new Set(input.hidden);
  // What the script itself wrote into a hidden name: all apx.variables may give back, never the stored value.
  const scriptWrites = new Map();
  const warned = new Set();
  const isHidden = (key) => hidden.has(key);
  const dataRow = input.dataRow || {};
  const inDataRow = (key) => Object.prototype.hasOwnProperty.call(dataRow, key);
  const omit = (object, drop) => Object.fromEntries(Object.entries(object).filter(([key]) => !drop(key.trim())));
  function refused(key) {
    if (!isHidden(key)) return false;
    if (!warned.has(key)) {
      warned.add(key);
      io.call('warn', `"${key}" is a secret variable: scripts cannot read it. You can allow it for this collection (Settings of the collection), or turn the protection off (Settings > Requests; CLI: --allow-script-secrets).`);
    }
    return true;
  }

  /** Calls an error-first callback; what the callback throws is given back to it, as the last resort it ends the script. */
  function answer(promise, callback) {
    promise.then((value) => {
      if (typeof callback === 'function') callback(null, value);
    }).catch((err) => {
      if (typeof callback === 'function') callback(err, null);
    }).catch((err) => io.fail(err));
  }

  // The names this script removed, by scope: a value written later takes its name out.
  const removed = { environment: new Set(), collectionVariables: new Set(), globals: new Set() };
  // drops what a store remembers of its own writes, by the set of its removed names
  const forget = new Map();
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  // from the strongest scope to the weakest, as in buildVariables (request-engine.js)
  const scopes = [
    [updatedEnvMutations, input.environment || {}, removed.environment],
    [updatedCollVarMutations, input.collectionVariables || {}, removed.collectionVariables],
    [updatedGlobalMutations, input.globals || {}, removed.globals],
  ];
  /** What apx.variables gives for a name nobody wrote: once removed from its scope, the value of the next one. */
  function flatValue(k) {
    if (inDataRow(k) || !scopes.some(([, , gone]) => gone.has(k))) return own(variables, k) ? variables[k] : undefined;
    for (const [bucket, src, gone] of scopes) {
      if (own(bucket, k)) return bucket[k];
      if (own(src, k) && !gone.has(k)) return src[k];
    }
    return own(input.defaults || {}, k) ? input.defaults[k] : undefined;
  }

  const makeVarStore = (namespaceBucket, namespaceSrc, deletedKeys) => {
    const isNamespaced = namespaceSrc !== undefined;
    // a hidden name only ever gives back what was written into this very scope by this script
    const ownWrites = new Map();
    if (deletedKeys) forget.set(deletedKeys, (k) => ownWrites.delete(k));
    const written = (k) => (isNamespaced ? ownWrites : scriptWrites);
    return {
      get(key) {
        const k = String(key).trim();
        if (isHidden(k)) {
          if (written(k).has(k)) return written(k).get(k);
          refused(k);
          return undefined;
        }
        if (isNamespaced) {
          if (deletedKeys.has(k)) return undefined;
          if (namespaceBucket && Object.prototype.hasOwnProperty.call(namespaceBucket, k)) return namespaceBucket[k];
          if (namespaceSrc && Object.prototype.hasOwnProperty.call(namespaceSrc, k)) return namespaceSrc[k];
          return undefined;
        }
        // Generic (apx.variables): mutations overlay takes priority over original flat
        if (updatedVariables[k] !== undefined) return updatedVariables[k];
        return flatValue(k);
      },
      set(key, value) {
        const k = String(key).trim();
        updatedVariables[k] = String(value);
        ownWrites.set(k, String(value));
        scriptWrites.set(k, String(value));
        if (deletedKeys) deletedKeys.delete(k);
        if (namespaceBucket) namespaceBucket[k] = String(value);
      },
      unset(key) {
        const k = String(key).trim();
        delete updatedVariables[k];
        ownWrites.delete(k);
        scriptWrites.delete(k);
        if (namespaceBucket) delete namespaceBucket[k];
        if (isNamespaced) deletedKeys.add(k);
      },
      has(key) {
        const k = String(key).trim();
        if (isHidden(k)) {
          if (written(k).has(k)) return true;
          refused(k);
          return false;
        }
        if (isNamespaced) {
          if (deletedKeys.has(k)) return false;
          if (namespaceBucket && Object.prototype.hasOwnProperty.call(namespaceBucket, k)) return true;
          return !!(namespaceSrc && Object.prototype.hasOwnProperty.call(namespaceSrc, k));
        }
        return k in updatedVariables || flatValue(k) !== undefined;
      },
      clear() {
        if (isNamespaced) {
          for (const k of ownWrites.keys()) scriptWrites.delete(k);
          ownWrites.clear();
          Object.keys(namespaceSrc || {}).forEach(k => deletedKeys.add(k));
          Object.keys(namespaceBucket || {}).forEach(k => {
            delete updatedVariables[k];
            delete namespaceBucket[k];
            if (!isHidden(k)) deletedKeys.add(k); // a saved secret is only removed by name
          });
        }
      },
      toObject() {
        if (isNamespaced) {
          const result = { ...(namespaceSrc || {}) };
          Object.assign(result, namespaceBucket || {});
          deletedKeys.forEach(k => delete result[k]);
          return { ...omit(result, (name) => isHidden(name.trim())), ...Object.fromEntries(ownWrites) };
        }
        return {};
      },
    };
  };

  // The variables of the flow a Script block runs in: the columns of the data row, for a script that can change them.
  const flowSet = Object.create(null);
  const flowRemoved = new Set();
  /** Set with apx.variables.set(): it says no scope, and goes to the flow. */
  const loose = (k) => k in updatedVariables && !scopes.some(([bucket]) => own(bucket, k));
  const flowApi = input.flow ? {
    get(name) {
      const k = String(name).trim();
      if (loose(k)) return updatedVariables[k];
      if (k in flowSet) return flowSet[k];
      if (flowRemoved.has(k) || refused(k)) return undefined;
      return inDataRow(k) ? dataRow[k] : undefined;
    },
    /** A text is kept as it is, anything else as JSON. */
    set(name, value) {
      const k = String(name).trim();
      if (!k || k.length > 200 || /[{}\u0000-\u001f]/.test(k) || k.startsWith('$') || ['__proto__', 'constructor', 'prototype'].includes(k)) throw new Error(`apx.flow.set: "${k.slice(0, 80)}" cannot name a variable`);
      const json = typeof value === 'string' ? value : JSON.stringify(value);
      const text = json === undefined ? '' : json;
      flowSet[k] = text;
      flowRemoved.delete(k);
      dataRow[k] = text;
      variables[k] = text;
      scriptWrites.set(k, text);
      delete updatedVariables[k];
    },
    unset(name) {
      const k = String(name).trim();
      if (loose(k)) delete updatedVariables[k];
      delete flowSet[k];
      flowRemoved.add(k);
      delete dataRow[k];
      scriptWrites.delete(k);
      // what the name means now that the flow has no value for it
      const scope = scopes.find(([bucket, src, gone]) => own(bucket, k) || (own(src, k) && !gone.has(k)));
      const value = scope ? (own(scope[0], k) ? scope[0][k] : scope[1][k]) : (input.defaults || {})[k];
      if (value === undefined) delete variables[k]; else variables[k] = value;
    },
    has(name) {
      const k = String(name).trim();
      return loose(k) || k in flowSet || (!flowRemoved.has(k) && !refused(k) && inDataRow(k));
    },
    toObject() { return { ...dataRow }; },
    /** The last response of a request block, by the name of the block (or its id); without a name, the last response of all. Null when there is none. */
    response(name) {
      if (name === undefined) return apx.response;
      const wanted = String(name);
      const list = input.flow.responses;
      let i = list.findIndex((r) => r.id === wanted);
      if (i < 0) i = list.findLastIndex((r) => r.label === wanted);
      return i < 0 ? null : (opened[i] = opened[i] || buildResponse(list[i], io, ` ${i}`));
    },
  } : null;
  const opened = [];
  const flowChanges = () => (flowApi ? { flow: { set: { ...flowSet }, removed: [...flowRemoved] } } : {});

  const removedNames = () => Object.fromEntries(Object.entries(removed).map(([scope, names]) => [scope, [...names]]));

  let softFailures = [];

  function testFn(name, fn) {
    name = String(name);
    const previousSoftFailures = softFailures;
    softFailures = [];
    try {
      fn();
      tests.push({ name, passed: true, error: null, skipped: false });
    } catch (err) {
      tests.push({ name, passed: false, error: messageOf(err), skipped: false });
    } finally {
      softFailures = previousSoftFailures;
    }
  }
  testFn.skip = function skipTest(name) {
    tests.push({ name: String(name), passed: null, error: null, skipped: true });
  };

  const apx = {
    test: testFn,

    ...(flowApi ? { flow: flowApi } : {}),

    expect(value) {
      return createExpect(value, false, undefined, checkSchema);
    },

    softExpect(value) {
      return createExpect(value, false, (msg) => softFailures.push(msg), checkSchema);
    },

    assertAll(label) {
      if (softFailures.length > 0) {
        const msgs = softFailures.splice(0);
        const prefix = label ? `${label}: ` : '';
        throw new Error(`${prefix}${msgs.length} soft assertion(s) failed:\n  - ${msgs.join('\n  - ')}`);
      }
    },

    environment: makeVarStore(updatedEnvMutations, input.environment || {}, removed.environment),
    collection: makeVarStore(updatedCollVarMutations, input.collectionVariables || {}, removed.collectionVariables),
    get collectionVariables() { return this.collection; }, // Postman compatibility alias
    globals: (() => {
      const globalStore = makeVarStore(updatedGlobalMutations, input.globals || {}, removed.globals);
      return {
        get(key) { return globalStore.get(key); },
        has(key) { return globalStore.has(key); },
        toObject() { return globalStore.toObject(); },
        set(key, value) { globalStore.set(key, value); },
        unset(key) { globalStore.unset(key); },
        clear() { globalStore.clear(); },
      };
    })(),
    variables: makeVarStore(null), // generic store — falls back to flat routing in executeRequest
    iterationData: {
      // a column of the data row is not the secret that shares its name
      get(key) {
        const k = String(key);
        if (inDataRow(k)) return dataRow[k];
        return refused(k.trim()) ? undefined : flatValue(k);
      },
      has(key) {
        const k = String(key);
        return inDataRow(k) || (!refused(k.trim()) && flatValue(k) !== undefined);
      },
    },

    info: {
      requestId: input.requestId,
      iteration: input.iteration,
      eventName: 'test',
    },

    response: input.response ? buildResponse(input.response, io) : null,

    request: {
      headers: {
        upsert({ key, value }) {
          if (typeof key !== 'string' || !key.trim()) return;
          newHeaders[key.trim()] = value === undefined || value === null ? value : Array.isArray(value) ? value.map(String) : String(value);
        },
        /** Header value as sent (case-insensitive). Test scripts only. */
        get(name) {
          const sent = { ...input.requestHeaders };
          const k = Object.keys(sent).find(h => h.toLowerCase() === String(name).toLowerCase());
          return k === undefined ? undefined : sent[k];
        },
        has(name) { return this.get(name) !== undefined; },
        /** Copy of all headers as sent. */
        toObject() { return { ...input.requestHeaders }; },
      },
      url: input.url || '',
      method: input.method || '',
      /** Request body as sent (variables resolved). Test scripts only; '' otherwise or for binary/multipart bodies. */
      body: input.requestBody ?? '',
      /** Parse the request body as JSON; null when it is empty or not valid JSON. */
      json() {
        const text = input.requestBody;
        if (typeof text !== 'string') return null;
        try { return JSON.parse(text); } catch (_) { return null; }
      },
    },

    execution: {
      skipRequest() {
        signals.skipRequest = true;
      },
      setNextRequest(name) {
        signals.nextRequest = name === null ? null : String(name);
      },
      setNextRequestById(id) {
        if (id === undefined) return;
        signals.nextRequestById = id === null ? null : String(id);
      },
    },

    sendRequest(opts, callback) {
      answer((async () => {
        let request;
        if (typeof opts === 'string') {
          request = { url: opts, method: 'GET', headers: {}, body: undefined };
        } else {
          const url = typeof opts.url === 'object' && opts.url.raw ? opts.url.raw : (opts.url || '');
          const headers = {};
          (opts.header || []).forEach(h => {
            if (h && h.key && !h.disabled) headers[h.key] = h.value;
          });
          // Body: handle Postman-style { mode, raw } or plain string/object
          let body;
          let form;
          if (typeof opts.body === 'string') body = opts.body || undefined;
          else if (opts.body && opts.body.mode === 'raw') body = opts.body.raw || '';
          else if (opts.body && opts.body.mode === 'urlencoded') {
            form = (opts.body.urlencoded || []).filter(p => !p.disabled).map(p => [String(p.key), String(p.value)]);
            if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
          }
          request = { url: String(url), method: (opts.method || 'GET').toUpperCase(), headers, body, form };
        }
        const res = await io.request('send', request);
        return {
          code: res.code,
          status: res.status,
          responseTime: 0,
          headers: {
            get(name) {
              const key = Object.keys(res.headers).find(k => k.toLowerCase() === name.toLowerCase());
              return key ? String(res.headers[key]) : undefined;
            },
          },
          json() {
            try { return JSON.parse(res.body); } catch (_) { return null; }
          },
          text() { return res.body; },
        };
      })(), callback);
    },

    executeRequest(requestName, callback) {
      answer((async () => {
        const buckets = { environment: updatedEnvMutations, collectionVariables: updatedCollVarMutations, globals: updatedGlobalMutations };
        const sent = Object.fromEntries(Object.entries({ ...buckets, variables: updatedVariables }).map(([scope, values]) => [scope, { ...values }]));
        const reply = await io.request('child', requestName, {
          variables: updatedVariables, environment: updatedEnvMutations, collectionVariables: updatedCollVarMutations, globals: updatedGlobalMutations, removed: removedNames(), ...flowChanges(),
        });
        tests.push(...reply.tests);
        if (reply.error) throw new Error(reply.error);
        // What the child request changed is seen by the rest of this script, and by the request it belongs to.
        const { environment, collectionVariables, globals } = reply.changes;
        const before = { ...updatedVariables };
        for (const scope of Object.keys(removed)) {
          for (const key of Object.keys(reply.changes[scope] || {})) removed[scope].delete(key);
          for (const key of (reply.changes.removed || {})[scope] || []) {
            // written by this script while the child was running: the script has the last word
            if (buckets[scope][key] !== sent[scope][key] || before[key] !== sent.variables[key]) continue;
            removed[scope].add(key);
            delete buckets[scope][key];
            forget.get(removed[scope])(key);
            scriptWrites.delete(key);
            const holder = scopes.find(([bucket]) => own(bucket, key));
            if (holder) updatedVariables[key] = holder[0][key];
            else delete updatedVariables[key];
          }
        }
        Object.assign(updatedEnvMutations, environment);
        Object.assign(updatedCollVarMutations, collectionVariables);
        Object.assign(updatedGlobalMutations, globals);
        // The environment has the highest priority, so it comes last.
        Object.assign(updatedVariables, collectionVariables, globals, environment);
        return reply.result;
      })(), callback);
    },

    // ─── Database API ──────────────────────────────────────────────────────
    db: {
      /**
       * Execute a SQL query on a named database connection.
       * @param {string} connectionId  The _id of a DatabaseConnection
       * @param {string} sql           SQL statement (supports {{variable}} tokens)
       * @param {Array}  [params]      Parameterized query values
       * @param {Function} [callback]  Optional error-first callback
       * @returns {Promise<{success: boolean, rows?: object[], columns?: string[], rowCount?: number, error?: string}>}
       */
      query(connectionId, sql, params = []) {
        return io.request('sqlQuery', connectionId, sql, params);
      },

      /**
       * Execute a MongoDB operation on a named database connection.
       * @param {string} connectionId  The _id of a DatabaseConnection
       * @param {string} operation     e.g. 'findOne', 'find', 'insertOne', 'updateOne', etc.
       * @param {object} document      Operation descriptor: { database, collection, query?, update?, pipeline?, ... }
       * @param {object} [options]     Additional driver options (sort, limit, skip, etc.)
       * @param {Function} [callback]  Optional error-first callback
       * @returns {Promise<{success: boolean, data?: any, error?: string}>}
       */
      mongoQuery(connectionId, operation, document, options = {}) {
        return io.request('mongoQuery', connectionId, operation, document, options);
      },
    },
  };

  const log = (level) => (...args) => { io.call('log', level, args.map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x)))); };

  return {
    globals: {
      apx,
      // pm is a full alias to apx for Postman script compatibility
      pm: apx,
      console: { log: log('log'), warn: log('warn'), error: log('error'), info: log('info') },
      _xp: xpathText,
      xpath: xpathApi(io),
    },
    finish: () => ({
      tests,
      updatedVariables,
      updatedEnvMutations,
      updatedCollVarMutations,
      updatedGlobalMutations,
      removed: removedNames(),
      headers: newHeaders,
      ...flowChanges(),
      ...signals,
    }),
  };

  function xpathText(html, expr) { return firstValue(io, html, expr, true); }
}

function buildResponse(meta, io, which = '') {
  // the body can be large: read when the script asks for it
  let bodyText;
  let json;
  const r = {
    ...meta,
    get body() {
      if (bodyText === undefined && meta.hasBody) bodyText = io.text(`body${which}`);
      return bodyText;
    },
    get jsonData() {
      if (json === undefined) json = { value: io.unpack(io.text(`json${which}`)) };
      return json.value;
    },
  };
  const obj = {
    code: r.code,
    status: r.status,
    responseTime: r.responseTime,
    json() {
      if (typeof r.jsonData === 'string') {
        try { return JSON.parse(r.jsonData); } catch (_) { return null; }
      }
      return r.jsonData;
    },
    text() { return r.body; },
    xml() {
      try { return parseXml(io, r.body || ''); } catch (_) { return null; }
    },
    /** One-liner: parse response body as XML and return the text value of the first XPath match. */
    xmlPath(expr) { return firstValue(io, r.body || '', expr, false); },
    /** One-liner: parse response body as XML and return text values of all XPath matches. */
    xmlPathAll(expr) {
      try {
        const result = io.library('xml').xpath.select(expr, parseXml(io, r.body || ''));
        if (!Array.isArray(result)) return result != null ? [String(result)] : [];
        return result.map(nodeText);
      } catch (_) { return []; }
    },
    headers: {
      get(name) {
        const key = Object.keys(r.headers || {}).find(k => k.toLowerCase() === name.toLowerCase());
        return key ? r.headers[key] : undefined;
      },
      has(name) {
        return Object.keys(r.headers || {}).some(k => k.toLowerCase() === name.toLowerCase());
      },
      toObject() {
        const out = {};
        Object.entries(r.headers || {}).forEach(([k, v]) => { out[k] = v; });
        return out;
      },
    },
    // Chai-like assertion sugar on response
    to: {
      have: {
        status(code) {
          if (r.code !== code) throw new Error(`Expected response status to be ${code} but got ${r.code}`);
        },
        header(name, val) {
          const key = Object.keys(r.headers || {}).find(k => k.toLowerCase() === name.toLowerCase());
          if (!key) throw new Error(`Expected response to have header "${name}"`);
          if (val !== undefined && r.headers[key] !== val) {
            throw new Error(`Expected header "${name}" to equal "${val}" but got "${r.headers[key]}"`);
          }
        },
        body(text) {
          if (!r.body.includes(text)) throw new Error(`Expected response body to include "${text}"`);
        },
        jsonBody() {
          try { JSON.parse(r.body); } catch (_) { throw new Error('Expected response to have valid JSON body'); }
        },
      },
      be: {
        ok() {
          if (r.code < 200 || r.code >= 300) throw new Error(`Expected response to be OK (2xx) but got ${r.code}`);
        },
      },
    },
    get size() {
      return r.body ? r.body.length : 0;
    },
  };
  return obj;
}

module.exports = { createApx };
