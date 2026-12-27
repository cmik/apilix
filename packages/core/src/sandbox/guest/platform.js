'use strict';
/**
 * The non-language globals a script has (Buffer, TextEncoder, crypto...), built from the script's own built-ins.
 * What only the app can do (random numbers, digests, other text encodings) is asked through `io`.
 */
const { Buffer: BaseBuffer } = require('buffer/');

// The library has no 'base64url'
const isUrl = (enc) => typeof enc === 'string' && enc.toLowerCase() === 'base64url';
const baseFrom = BaseBuffer.from;
const baseToString = BaseBuffer.prototype.toString;
const baseIsEncoding = BaseBuffer.isEncoding;
const baseByteLength = BaseBuffer.byteLength;
const ownFrom = function from(value, encoding, length) {
  return baseFrom(value, typeof value === 'string' && isUrl(encoding) ? 'base64' : encoding, length);
};
BaseBuffer.from = ownFrom;
BaseBuffer.isEncoding = (enc) => isUrl(enc) || baseIsEncoding(enc);
BaseBuffer.byteLength = (value, enc) => baseByteLength(value, isUrl(enc) ? 'base64' : enc);
BaseBuffer.prototype.toString = function toString(encoding, start, end) {
  if (!isUrl(encoding)) return baseToString.apply(this, arguments);
  return baseToString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
};
for (const name of ['write', 'fill', 'indexOf', 'lastIndexOf', 'includes']) {
  const base = BaseBuffer.prototype[name];
  BaseBuffer.prototype[name] = { [name](value, ...rest) { return Reflect.apply(base, this, [value, ...rest.map((a) => (isUrl(a) ? 'base64' : a))]); } }[name];
}
const Buffer = BaseBuffer;

const SUBTLE = ['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey'];

/** `io` is filled by the caller after this returns: the codec needs the key type made here. */
function createPlatform(io) {
  const keyIds = new WeakMap();
  class CryptoKey {
    constructor() { throw new TypeError('Illegal constructor'); }
    get [Symbol.toStringTag]() { return 'CryptoKey'; }
  }
  const leaf = {
    out: (v) => (keyIds.has(v) ? ['k', keyIds.get(v)] : undefined),
    in(tag, data) {
      if (tag !== 'k') return undefined;
      const key = Object.create(CryptoKey.prototype);
      const info = data[2] || {};
      for (const name of ['type', 'extractable', 'algorithm', 'usages']) Object.defineProperty(key, name, { value: info[name], enumerable: true });
      keyIds.set(key, data[1]);
      return key;
    },
  };

  class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(text = '') { return Uint8Array.from(Buffer.from(String(text), 'utf8')); }
    encodeInto(text, target) {
      let read = 0; let written = 0;
      for (const ch of String(text)) {
        const bytes = Buffer.from(ch, 'utf8');
        if (written + bytes.length > target.length) break;
        target.set(bytes, written);
        written += bytes.length; read += ch.length;
      }
      return { read, written };
    }
  }
  class TextDecoder {
    #id; #encoding; #options;
    constructor(label = 'utf-8', options = {}) {
      this.#options = { fatal: !!(options && options.fatal), ignoreBOM: !!(options && options.ignoreBOM) };
      const made = io.call('newDecoder', String(label), this.#options);
      this.#id = made.id;
      this.#encoding = made.encoding;
    }
    get encoding() { return this.#encoding; }
    get fatal() { return this.#options.fatal; }
    get ignoreBOM() { return this.#options.ignoreBOM; }
    decode(input = new Uint8Array(0), options = {}) {
      return io.call('decodeText', this.#id, ArrayBuffer.isView(input) ? input : new Uint8Array(input), !!(options && options.stream));
    }
  }

  const subtle = {};
  for (const name of SUBTLE) {
    subtle[name] = { [name](...args) { return io.request('subtle', name, args); } }[name];
  }
  const crypto = {
    subtle,
    randomUUID() { return io.call('randomUUID'); },
    getRandomValues(array) {
      if (!ArrayBuffer.isView(array) || array instanceof DataView || array instanceof Float32Array || array instanceof Float64Array) {
        throw new TypeError('getRandomValues needs an integer typed array');
      }
      if (array.byteLength > 65536) throw new Error('getRandomValues gives 65536 bytes at most');
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(io.call('randomBytes', array.byteLength));
      return array;
    },
  };

  return {
    leaf,
    globals: {
      Buffer,
      TextEncoder,
      TextDecoder,
      CryptoKey,
      crypto,
      btoa: (s) => Buffer.from(s).toString('base64'),
      atob: (s) => Buffer.from(s, 'base64').toString('utf8'),
      setTimeout() {},
      clearTimeout() {},
      setInterval() {},
      clearInterval() {},
      XMLHttpRequest: undefined,
      fetch: undefined,
    },
  };
}

module.exports = { Buffer, createPlatform };
