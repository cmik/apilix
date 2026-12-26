'use strict';
/**
 * Values that cross between the app and a script travel as text. This file is used on both sides.
 * Plain JSON data is written as JSON ('J' + text); anything else (dates, bytes, undefined, BigInt...) is written with
 * type tags ('C' + text). Functions and symbols do not cross: they read as undefined, as in JSON.
 *
 * `leaf` lets each side add its own types: { out(value) => [tag, ...data] | undefined, in(tag, data) => value }.
 */
const parse = JSON.parse;
const stringify = JSON.stringify;
const protoOf = Object.getPrototypeOf;
const keysOf = Object.keys;
const isArray = Array.isArray;
const toTag = Object.prototype.toString;
const tagOf = (v) => Reflect.apply(toTag, v, []);

function isPlain(v) {
  if (v === null) return true;
  switch (typeof v) {
    case 'string': case 'boolean': return true;
    case 'number': return Number.isFinite(v) && !Object.is(v, -0);
    case 'object': break;
    default: return false;
  }
  if (isArray(v)) {
    for (let i = 0; i < v.length; i++) if (!isPlain(v[i])) return false;
    return true;
  }
  const proto = protoOf(v);
  if (proto !== null && protoOf(proto) !== null) return false;
  if (v.toJSON !== undefined || tagOf(v) !== '[object Object]') return false;
  for (const k of keysOf(v)) if (k === '__proto__' || !isPlain(v[k])) return false;
  return true;
}

function createCodec({ Buffer, leaf }) {
  const bytesOf = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');

  function encode(v) {
    switch (typeof v) {
      case 'string': case 'boolean': return v;
      case 'number': return Number.isFinite(v) && !Object.is(v, -0) ? v : ['n', Object.is(v, -0) ? '-0' : String(v)];
      case 'bigint': return ['i', String(v)];
      case 'object': break;
      default: return ['u'];
    }
    if (v === null) return null;
    const own = leaf && leaf.out(v);
    if (own) return own;
    if (isArray(v)) {
      const out = ['a'];
      for (let i = 0; i < v.length; i++) out.push(encode(v[i]));
      return out;
    }
    if (ArrayBuffer.isView(v)) return ['b', bytesOf(v)];
    const tag = tagOf(v);
    if (tag === '[object ArrayBuffer]') return ['B', Buffer.from(v).toString('base64')];
    if (tag === '[object Date]') return ['d', Number(v)];
    if (tag === '[object RegExp]') return ['r', String(v.source), String(v.flags)];
    if (tag === '[object Map]') { const out = ['m']; for (const [k, x] of v) out.push(encode(k), encode(x)); return out; }
    if (tag === '[object Set]') return ['S', ...[...v].map(encode)];
    if (tag === '[object Error]') return ['e', String(v.name), String(v.message)];
    if (typeof v.toJSON === 'function') return encode(v.toJSON());
    const out = ['o'];
    for (const k of keysOf(v)) if (k !== '__proto__') out.push(k, encode(v[k]));
    return out;
  }

  function decode(v) {
    if (!isArray(v)) return v;
    switch (v[0]) {
      case 'u': return undefined;
      case 'n': return Number(v[1]);
      case 'i': return BigInt(v[1]);
      case 'a': { const out = []; for (let i = 1; i < v.length; i++) out.push(decode(v[i])); return out; }
      case 'o': {
        const out = {};
        for (let i = 1; i < v.length; i += 2) if (v[i] !== '__proto__') out[v[i]] = decode(v[i + 1]);
        return out;
      }
      case 'm': { const out = new Map(); for (let i = 1; i < v.length; i += 2) out.set(decode(v[i]), decode(v[i + 1])); return out; }
      case 'S': return new Set(v.slice(1).map(decode));
      case 'b': return Buffer.from(String(v[1]), 'base64');
      case 'B': { const b = Uint8Array.from(Buffer.from(String(v[1]), 'base64')); return b.buffer; }
      case 'd': return new Date(v[1] === null ? NaN : v[1]);
      case 'r': return new RegExp(String(v[1]), String(v[2]));
      case 'e': { const e = new Error(String(v[2])); e.name = String(v[1]); return e; }
      default: return leaf ? leaf.in(v[0], v) : undefined;
    }
  }

  return {
    pack(value) {
      try {
        return isPlain(value) ? `J${stringify(value)}` : `C${stringify(encode(value))}`;
      } catch (e) {
        if (e instanceof RangeError && /string length/i.test(e.message)) throw new Error('The value is too large');
        if (e instanceof RangeError) throw new Error('The value is too deeply nested, or refers to itself');
        throw e;
      }
    },
    unpack(text) {
      if (typeof text !== 'string') throw new TypeError('Unexpected value');
      const body = text.slice(1);
      if (text[0] === 'C') return decode(parse(body));
      return body.includes('__proto__') || body.includes('\\u') ? parse(body, (k, v) => (k === '__proto__' ? undefined : v)) : parse(body);
    },
  };
}

const BSON_VERSION = Symbol.for('@@mdb.bson.version');
/** A value of the MongoDB driver (ObjectId, Decimal128...), not data that only has a `_bsontype` field. */
const isBson = (v) => typeof v._bsontype === 'string' && v[BSON_VERSION] !== undefined;

module.exports = { createCodec, isBson };
