'use strict';

// Turns the simple script tests of a request into declarative assertions (see assertions.js).
//
// Only what is recognised with certainty is converted: a test is converted when EVERY statement of it is one of the
// forms below and means exactly what the assertion means, on any response. Anything else (a loop, a condition, a
// variable, a regular expression, a form whose assertion would be looser or stricter than the script) leaves the
// whole test as it is, in the script. Nothing is run: the script is read as text, and it is untrusted (no regular
// expression is applied to it, the scan is by hand and bounded).
//
// Recognised (`apx` or `pm`; `json` stands for `apx.response.json()` or a constant that holds it):
//   apx.response.to.have.status(200)  .to.have.header("X"[, "v"])  .to.have.body("t")  .to.have.jsonBody()  .to.be.ok()
//   apx.expect(apx.response.code)           .to.equal(200) / .to.not.equal(404) / .to.be.oneOf([200, 201])
//   apx.expect(apx.response.responseTime)   .to.be.below(500) / .to.be.at.most(500)
//   apx.expect(apx.response.headers.get("N")) .to.exist / .to.not.exist / .to.equal("v") / .to.include("v") / .to.startWith("v")
//   apx.expect(apx.response.text())         .to.include("t") / .to.not.include("t") / .to.equal("t")
//   apx.expect(json.a.b[0])                 .to.be.a("string"|"number"|"boolean"|"array") / .to.equal(literal) / .to.be.true|false|null
//   apx.expect(json)  or  apx.expect(json.a) .to.have.property("name"[, literal])
// Where the script and the assertion could disagree (a number compared as text, a type that the script ignores) the
// assertion is made stricter with a type check, so that the two always give the same verdict.

const { sanitizeAssertion, describeAssertion, parsePath } = require('./assertions');

const MAX_SOURCE = 300000;
const MAX_TOKENS = 30000;
const MAX_TEXT = 2000;
const NOOP_WORDS = new Set(['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'does', 'still', 'also']);
const EQ = new Set(['equal', 'equals', 'eq', 'eql', 'eqls']);
const INCLUDE = new Set(['include', 'includes', 'contain', 'contains']);
const BELOW = new Set(['below', 'lt', 'lessThan']);
const MOST = new Set(['most', 'lte']);
const GETTERS = new Set(['exist', 'true', 'false', 'null']);
const TYPES = new Set(['string', 'number', 'boolean', 'array']);

const isIdStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
const isDigit = (c) => c >= '0' && c <= '9';
const isIdPart = (c) => isIdStart(c) || isDigit(c);
const isRoot = (t) => t && t.t === 'id' && (t.v === 'apx' || t.v === 'pm');

/** A name that exists on every object, array or string: a script reads it from the prototype, an assertion does not. */
function inherited(name) {
  return name in Object.prototype || name in Array.prototype || name in String.prototype || name === '__proto__';
}

// ─── Tokens ──────────────────────────────────────────────────────────────────

/** @returns {Array<{ t: string, v: string, s: number, e: number, ok?: boolean }>|null} null = not safe to read */
function tokenize(src) {
  const toks = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); i = e < 0 ? n : e + 1; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) return null; i = e + 2; continue; }
    const s = i;
    if (isIdStart(c)) {
      i++;
      while (i < n && isIdPart(src[i])) i++;
      toks.push({ t: 'id', v: src.slice(s, i), s, e: i });
    } else if (isDigit(c)) {
      i++;
      while (i < n && isDigit(src[i])) i++;
      if (src[i] === '.' && isDigit(src[i + 1] || '')) { i++; while (i < n && isDigit(src[i])) i++; }
      // 1e5, 0x10, 10n, 1_000: not a plain number
      const plain = !(i < n && isIdPart(src[i]));
      while (i < n && isIdPart(src[i])) i++;
      toks.push({ t: 'num', v: src.slice(s, i), s, e: i, ok: plain });
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let ok = true;
      while (j < n && src[j] !== c) {
        if (src[j] === '\n') return null;
        if (src[j] === '\\') { ok = false; j++; }
        j++;
      }
      if (j >= n) return null;
      const v = src.slice(i + 1, j);
      i = j + 1;
      toks.push({ t: 'str', v, s, e: i, ok: ok && !v.includes('{{') && v.length <= MAX_TEXT });
    } else if (c === '`') {
      toks.push({ t: 'tpl', v: c, s, e: i + 1 });
      return toks; // a template literal can hide anything: nothing after it is read
    } else {
      i++;
      toks.push({ t: 'p', v: c, s, e: i });
    }
    if (toks.length > MAX_TOKENS) return null;
  }
  return toks;
}

// ─── Parser ──────────────────────────────────────────────────────────────────

class Unrecognised extends Error {}
const no = (why) => { throw new Unrecognised(why); };

class Reader {
  constructor(src, toks, from, to) { this.src = src; this.toks = toks; this.i = from; this.end = to; }
  peek(k = 0) { return this.i + k < this.end ? this.toks[this.i + k] : undefined; }
  isP(v, k = 0) { const t = this.peek(k); return !!t && t.t === 'p' && t.v === v; }
  isId(v, k = 0) { const t = this.peek(k); return !!t && t.t === 'id' && (v === undefined || t.v === v); }
  next() { const t = this.peek(); if (!t) no('The test ends unexpectedly'); this.i++; return t; }
  p(v) { if (!this.isP(v)) no(`Expected "${v}"`); this.i++; }
  id(v) { if (!this.isId(v)) no(v ? `Expected "${v}"` : 'Expected a name'); return this.next().v; }
  done() { return this.i >= this.end; }
  /** A line break between the previous token and the next one. */
  newlineBefore() {
    const a = this.toks[this.i - 1]; const b = this.toks[this.i];
    return !!a && !!b && this.src.slice(a.e, b.s).includes('\n');
  }
}

function literal(r) {
  const t = r.peek();
  if (!t) no('A value is missing');
  if (t.t === 'str') { r.i++; if (!t.ok) no('A text with an escape or a {{variable}}'); return { kind: 'string', value: t.v }; }
  let neg = false;
  if (r.isP('-')) { neg = true; r.i++; }
  const u = r.peek();
  if (u && u.t === 'num') {
    r.i++;
    if (!u.ok || u.v.length > 15) no('A number that is not plain');
    const value = (neg ? -1 : 1) * Number(u.v);
    return { kind: 'number', value };
  }
  if (neg) no('A minus sign');
  if (u && u.t === 'id' && (u.v === 'true' || u.v === 'false')) { r.i++; return { kind: 'boolean', value: u.v === 'true' }; }
  if (u && u.t === 'id' && u.v === 'null') { r.i++; return { kind: 'null', value: null }; }
  return no('A value that is not a plain text, number, true, false or null');
}

function args(r) {
  r.p('(');
  const out = [];
  if (r.isP(')')) { r.i++; return out; }
  for (;;) {
    if (r.isP('[')) {
      r.i++;
      const list = [];
      while (!r.isP(']')) { list.push(literal(r)); if (r.isP(',')) r.i++; else break; }
      r.p(']');
      out.push({ kind: 'array', value: list });
    } else {
      out.push(literal(r));
    }
    if (r.isP(',')) { r.i++; continue; }
    break;
  }
  r.p(')');
  return out;
}

/** `.name`, `["text"]`, `[0]` after a value: the steps of a JSON path. */
function accessors(r, steps) {
  const out = steps.slice();
  for (;;) {
    if (r.isP('.') && r.isId(undefined, 1)) {
      const name = r.peek(1).v;
      // `.length`, `.toString`...: read from the prototype, which a path does not do
      if (inherited(name)) no(`".${name}" is not a field of the response`);
      r.i += 2;
      out.push(name);
    } else if (r.isP('[') && r.peek(1) && r.peek(1).t === 'str' && r.isP(']', 2)) {
      const t = r.peek(1);
      if (!t.ok || inherited(t.v) || t.v === '') no('A key that is not plain');
      r.i += 3;
      out.push(t.v);
    } else if (r.isP('[') && r.peek(1) && r.peek(1).t === 'num' && r.isP(']', 2)) {
      const t = r.peek(1);
      if (!t.ok || t.v.length > 9 || t.v.includes('.')) no('An index that is not plain');
      r.i += 3;
      out.push(Number(t.v));
    } else {
      break;
    }
    if (out.length > 30) no('A path that is too long');
  }
  return out;
}

/** `apx.response.json()` or an alias, then accessors. */
function jsonExpr(r, aliases) {
  if (isRoot(r.peek()) && r.isP('.', 1) && r.isId('response', 2) && r.isP('.', 3) && r.isId('json', 4) && r.isP('(', 5) && r.isP(')', 6)) {
    r.i += 7;
    return accessors(r, []);
  }
  const t = r.peek();
  if (t && t.t === 'id' && aliases.has(t.v) && !isRoot(t)) {
    r.i++;
    return accessors(r, aliases.get(t.v));
  }
  return null;
}

function expectedTarget(r, aliases) {
  const j = jsonExpr(r, aliases);
  if (j) return { kind: 'json', steps: j };
  if (!(isRoot(r.peek()) && r.isP('.', 1) && r.isId('response', 2) && r.isP('.', 3))) no('This value is not read from the response');
  r.i += 4;
  const what = r.id();
  if (what === 'code') return { kind: 'status' };
  if (what === 'responseTime') return { kind: 'time' };
  if (what === 'text') { r.p('('); r.p(')'); return { kind: 'body' }; }
  if (what === 'headers') {
    r.p('.'); r.id('get'); r.p('(');
    const t = r.next();
    if (t.t !== 'str' || !t.ok || t.v.trim() === '' || t.v.length > 200) no('A header name that is not plain');
    // several values: a script gets the raw list, an assertion their joined text
    if (t.v.toLowerCase() === 'set-cookie') no('Set-Cookie can hold several values');
    r.p(')');
    return { kind: 'header', name: t.v };
  }
  return no(`apx.response.${what} has no assertion`);
}

// ─── Assertions from a recognised form ───────────────────────────────────────

const text = (v) => String(v);

/** The text of a JSON path from its steps, checked by reading it back. */
function pathText(steps) {
  let out = '';
  for (const step of steps) {
    if (typeof step === 'number') out += `[${step}]`;
    else if (step !== '' && isIdStart(step[0]) && [...step].every(isIdPart)) out += out === '' ? step : `.${step}`;
    else if (!step.includes('"')) out += `["${step}"]`;
    else if (!step.includes("'")) out += `['${step}']`;
    else no('A key with both kinds of quote');
  }
  const back = parsePath(out);
  if (!back || back.length !== steps.length || back.some((s, k) => s !== steps[k])) no('A path that cannot be written back');
  return out;
}

function jsonNameOk(name) {
  if (inherited(name) || name === '' || [...name].every(isDigit)) no('A field name that an assertion reads differently');
}

/** Checks that make `equals` mean what `===` means in the script. */
function equalsOnJson(path, lit) {
  if (lit.kind === 'null') return [{ type: 'json', path, op: 'type', value: 'null' }];
  if (lit.kind === 'string') {
    let parsable = true;
    try { JSON.parse(lit.value); } catch { parsable = false; }
    const eq = { type: 'json', path, op: 'equals', value: lit.value };
    return parsable ? [{ type: 'json', path, op: 'type', value: 'string' }, eq] : [eq];
  }
  if (lit.kind === 'number') {
    if (!Number.isFinite(lit.value)) no('A number that is not finite');
    return [{ type: 'json', path, op: 'type', value: 'number' }, { type: 'json', path, op: 'equals', value: text(lit.value) }];
  }
  return [{ type: 'json', path, op: 'type', value: 'boolean' }, { type: 'json', path, op: 'equals', value: text(lit.value) }];
}

function intIn(lit, lo, hi) {
  if (lit.kind !== 'number' || !Number.isInteger(lit.value) || lit.value < lo || lit.value > hi) no('A number out of range');
  return lit.value;
}
function plainStr(lit) {
  if (lit.kind !== 'string') no('A text is expected');
  return lit.value;
}
function plainNum(lit) {
  if (lit.kind !== 'number' || !Number.isFinite(lit.value) || lit.value < 0) no('A number is expected');
  return lit.value;
}

/** The assertions for one terminal (`equal(200)`, `exist`...) on a target; `neg` = under `.not`. */
function terminal(target, name, call, neg) {
  const one = (...a) => { if (a.length !== 1) no(`${name}() takes one value`); return a[0]; };
  switch (target.kind) {
    case 'status':
      if (EQ.has(name) && call) return [{ type: 'status', op: neg ? 'not-equals' : 'equals', value: text(intIn(one(...call), 100, 599)) }];
      if (name === 'oneOf' && call && !neg) {
        const list = one(...call);
        if (list.kind !== 'array' || list.value.length === 0 || list.value.length > 20) no('A list of status codes is expected');
        return [{ type: 'status', op: 'in', value: list.value.map(x => intIn(x, 100, 599)) }];
      }
      break;
    case 'time':
      if (!neg && call && BELOW.has(name)) return [{ type: 'time', op: 'lt', value: text(plainNum(one(...call))) }];
      if (!neg && call && MOST.has(name)) return [{ type: 'time', op: 'lte', value: text(plainNum(one(...call))) }];
      break;
    case 'header':
      if (!call && name === 'exist') return [{ type: 'header', name: target.name, op: neg ? 'not-exists' : 'exists' }];
      if (!neg && call && EQ.has(name)) return [{ type: 'header', name: target.name, op: 'equals', value: plainStr(one(...call)) }];
      if (!neg && call && INCLUDE.has(name)) return [{ type: 'header', name: target.name, op: 'contains', value: plainStr(one(...call)) }];
      if (!neg && call && name === 'startWith') return [{ type: 'header', name: target.name, op: 'starts-with', value: plainStr(one(...call)) }];
      break;
    case 'body':
      if (call && INCLUDE.has(name)) return [{ type: 'body', op: neg ? 'not-contains' : 'contains', value: plainStr(one(...call)) }];
      if (!neg && call && EQ.has(name)) return [{ type: 'body', op: 'equals', value: plainStr(one(...call)) }];
      break;
    default: { // json
      if (neg) break;
      const steps = target.steps;
      if ((name === 'a' || name === 'an') && call && steps.length > 0) {
        const t = plainStr(one(...call));
        if (!TYPES.has(t)) no(`"${t}" is not checked the same way by an assertion`);
        return [{ type: 'json', path: pathText(steps), op: 'type', value: t }];
      }
      if (EQ.has(name) && call && steps.length > 0) return equalsOnJson(pathText(steps), one(...call));
      if (!call && steps.length > 0 && (name === 'true' || name === 'false')) return equalsOnJson(pathText(steps), { kind: 'boolean', value: name === 'true' });
      if (!call && steps.length > 0 && name === 'null') return equalsOnJson(pathText(steps), { kind: 'null', value: null });
      if (name === 'property' && call && (call.length === 1 || call.length === 2)) {
        const field = plainStr(call[0]);
        jsonNameOk(field);
        const path = pathText([...steps, field]);
        if (call.length === 1) return [{ type: 'json', path, op: 'exists' }];
        if (call[1].kind === 'array') no('An array value');
        return equalsOnJson(path, call[1]);
      }
    }
  }
  return no(`${neg ? 'not.' : ''}${name} has no exact assertion here`);
}

/** `.to.not.include("x").and.equal(...)`: words, then terminals, from just after `apx.expect(...)`. */
function chain(r, target) {
  const out = [];
  let neg = false;
  let terminals = 0;
  while (r.isP('.')) {
    r.i++;
    const name = r.id();
    if (name === 'not') { neg = !neg; continue; }
    if (r.isP('(')) {
      out.push(...terminal(target, name, args(r), neg));
      terminals++;
    } else if (GETTERS.has(name)) {
      out.push(...terminal(target, name, null, neg));
      terminals++;
    } else if (!NOOP_WORDS.has(name)) {
      no(`".${name}" is not a plain word of the chain`);
    }
  }
  if (terminals === 0) no('There is no check');
  return out;
}

/** `apx.response.to.have.status(200)` and the other short forms. */
function responseSugar(r) {
  r.i += 4; // apx . response . (to follows)
  r.id('to'); r.p('.');
  const w = r.id();
  r.p('.');
  const name = r.id();
  const list = args(r);
  if (w === 'have' && name === 'status' && list.length === 1) return [{ type: 'status', op: 'equals', value: text(intIn(list[0], 100, 599)) }];
  if (w === 'have' && name === 'header' && (list.length === 1 || list.length === 2)) {
    const h = plainStr(list[0]);
    if (h.trim() === '' || h.length > 200 || h.toLowerCase() === 'set-cookie') no('A header name that is not plain');
    return list.length === 1 ? [{ type: 'header', name: h, op: 'exists' }] : [{ type: 'header', name: h, op: 'equals', value: plainStr(list[1]) }];
  }
  if (w === 'have' && name === 'body' && list.length === 1) return [{ type: 'body', op: 'contains', value: plainStr(list[0]) }];
  if (w === 'have' && name === 'jsonBody' && list.length === 0) return [{ type: 'body', op: 'is-json' }];
  if (w === 'be' && name === 'ok' && list.length === 0) return [{ type: 'status', op: 'class', value: '2xx' }];
  return no(`to.${w}.${name}() has no exact assertion`);
}

/** One statement of a test body: assertions, or a constant that holds the parsed body. */
function statement(r, aliases) {
  if ((r.isId('const') || r.isId('let') || r.isId('var')) && r.isId(undefined, 1) && r.isP('=', 2)) {
    const name = r.peek(1).v;
    if (isRoot(r.peek(1)) || inherited(name)) no('A name that is reserved');
    r.i += 3;
    const steps = jsonExpr(r, aliases);
    if (!steps) no('A constant that does not hold the parsed response');
    aliases.set(name, steps);
    return [];
  }
  if (!isRoot(r.peek()) || !r.isP('.', 1)) no('A statement that is not a check');
  if (r.isId('response', 2) && r.isP('.', 3) && r.isId('to', 4)) return responseSugar(r);
  if (!(r.isId('expect', 2) && r.isP('(', 3))) no('A statement that is not a check');
  r.i += 4;
  const target = expectedTarget(r, aliases);
  r.p(')');
  return chain(r, target);
}

/** The assertions of the tokens [from, to) of a test body. Throws Unrecognised. */
function parseBody(src, toks, from, to, topAliases) {
  const r = new Reader(src, toks, from, to);
  const aliases = new Map(topAliases);
  const out = [];
  while (!r.done()) {
    if (r.isP(';')) { r.i++; continue; }
    out.push(...statement(r, aliases));
    if (r.done()) break;
    if (r.isP(';')) { r.i++; continue; }
    if (!r.newlineBefore()) no('Two statements on one line without a semicolon');
  }
  return out;
}

// ─── The script ──────────────────────────────────────────────────────────────

/** From the `{` at toks[i], the index of its matching `}`; -1 if none. */
function matching(toks, i) {
  let depth = 0;
  for (let k = i; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === 'tpl') return -1;
    if (t.t !== 'p') continue;
    if (t.v === '{') depth++;
    else if (t.v === '}') { depth--; if (depth === 0) return k; }
  }
  return -1;
}

/** `apx.test("name", function () { ... })` or `(...) => { ... }` at toks[i]: its parts, or null. */
function testCall(src, toks, i) {
  const r = new Reader(src, toks, i, toks.length);
  try {
    if (!isRoot(r.peek()) || !r.isP('.', 1) || !r.isId('test', 2) || !r.isP('(', 3)) return null;
    r.i += 4;
    const nameTok = r.next();
    if (nameTok.t !== 'str') return null;
    r.p(',');
    if (r.isId('function')) { r.i++; r.p('('); r.p(')'); }
    else if (r.isP('(') && r.isP(')', 1) && r.isP('=', 2) && r.isP('>', 3) && toks[r.i + 2].e === toks[r.i + 3].s) r.i += 4;
    else return null;
    if (!r.isP('{')) return null;
    const open = r.i;
    const close = matching(toks, open);
    if (close < 0) return null;
    r.i = close + 1;
    r.p(')');
    const afterCall = r.i;
    if (r.isP(';')) r.i++;
    else if (r.i < toks.length && !r.newlineBefore()) return null; // `.then(...)`, another statement on the line...
    return { name: nameTok.v, nameOk: nameTok.ok, open, close, startTok: i, endTok: r.i, afterCall };
  } catch (e) {
    if (e instanceof Unrecognised) return null;
    throw e;
  }
}


// ─── Values of the response that the script may change ──────────────────────

/** Callees that only read their arguments. Anything else could change a value passed to it. */
const READ_ONLY_CALLEES = new Set([
  'apx.environment.set', 'apx.globals.set', 'apx.collectionVariables.set', 'apx.variables.set',
  'pm.environment.set', 'pm.globals.set', 'pm.collectionVariables.set', 'pm.variables.set',
  'console.log', 'console.info', 'console.warn', 'console.error', 'if', 'while',
]);

/** The dotted name written just before the "(" at index `open`: `apx.environment.set`, `if`. */
function calleeBefore(toks, open) {
  const parts = [];
  let j = open - 1;
  while (j >= 0 && toks[j].t === 'id') {
    parts.unshift(toks[j].v);
    if (j >= 1 && toks[j - 1].t === 'p' && toks[j - 1].v === '.') j -= 2; else break;
  }
  return parts.join('.');
}

/** The index of the "(" that opens the call the token `k` is an argument of (-1 when there is none). */
function enclosingParen(toks, k) {
  let depth = 0;
  for (let j = k - 1; j >= 0 && k - j < 400; j--) {
    const t = toks[j];
    if (t.t !== 'p') continue;
    if (t.v === ')' || t.v === ']' || t.v === '}') depth++;
    else if (t.v === '(' || t.v === '[' || t.v === '{') {
      if (depth === 0) return t.v === '(' ? j : -1;
      depth--;
    }
  }
  return -1;
}

/**
 * Whether the use of a name at token `k` only reads a value of the response: `json.data.id` handed to a function that
 * is known to only read it, or compared. A bare name, an assignment, a call on it (`json.items.push(1)`), `delete`, `++`
 * and any call that could change what it is given are not: the converted test would then check a value that is not the
 * one of the response.
 */
function onlyReads(toks, k) {
  let j = k + 1;
  let accessors = 0;
  for (;;) {
    const a = toks[j];
    if (a && a.t === 'p' && a.v === '.' && toks[j + 1] && toks[j + 1].t === 'id') { j += 2; accessors++; continue; }
    if (a && a.t === 'p' && a.v === '[' && toks[j + 1] && (toks[j + 1].t === 'str' || toks[j + 1].t === 'num') && toks[j + 2] && toks[j + 2].v === ']') { j += 3; accessors++; continue; }
    break;
  }
  if (accessors === 0) return false;
  const nx = toks[j];
  const nx2 = toks[j + 1];
  if (nx) {
    const closes = nx.t === 'p' && (nx.v === ')' || nx.v === ',' || nx.v === ';' || nx.v === '}' || nx.v === ']');
    const compares = nx.t === 'p' && ((nx.v === '=' && nx2 && nx2.t === 'p' && nx2.v === '=') || (nx.v === '!' && nx2 && nx2.v === '=') || ((nx.v === '<' || nx.v === '>') && !(nx2 && nx2.t === 'p' && nx2.v === nx.v)));
    if (!closes && !compares) return false;
  }
  const pv = toks[k - 1];
  if (!pv) return false;
  if (pv.t === 'p' && (pv.v === '(' || pv.v === ',')) {
    const open = pv.v === '(' ? k - 1 : enclosingParen(toks, k);
    return open >= 0 && READ_ONLY_CALLEES.has(calleeBefore(toks, open));
  }
  if (pv.t === 'p' && (pv.v === '=' || pv.v === '!') && k >= 2) {
    // `a === json.x`, `a !== json.x` (a bare `=` would be an assignment of an object that is then free to change)
    return pv.v === '=' ? !!toks[k - 2] && toks[k - 2].t === 'p' && (toks[k - 2].v === '=' || toks[k - 2].v === '!') : false;
  }
  return false;
}

/** A constant at the top level holding the parsed response: `const json = apx.response.json();` */
function topAlias(src, toks, i, aliases, groups) {
  const r = new Reader(src, toks, i, toks.length);
  if (!(r.isId('const') && r.isId(undefined, 1) && r.isP('=', 2))) return i;
  const name = r.peek(1).v;
  if (isRoot(r.peek(1)) || inherited(name)) return i;
  r.i += 3;
  try {
    const from = r.i;
    const steps = jsonExpr(r, aliases);
    if (!steps) return i;
    if (r.isP(';')) r.i++;
    else if (r.i < toks.length && !r.newlineBefore()) return i;
    // the group: the values that are the same object in memory. A fresh `apx.response.json()` is a group of its own.
    const source = toks[from] && toks[from].t === 'id' && aliases.has(toks[from].v) ? groups.get(toks[from].v) : name;
    aliases.set(name, steps);
    groups.set(name, source);
    return r.i;
  } catch (e) {
    if (e instanceof Unrecognised) return i;
    throw e;
  }
}

/** The script without the given [start, end) spans, without the blank lines they leave. */
function cut(src, spans) {
  let out = src;
  for (const [s, e] of [...spans].sort((a, b) => b[0] - a[0])) {
    let from = s;
    let to = e;
    while (from > 0 && (out[from - 1] === ' ' || out[from - 1] === '\t')) from--;
    if (out[to] === '\r') to++;
    if (out[to] === '\n') to++;
    out = out.slice(0, from) + out.slice(to);
  }
  const lines = out.split('\n');
  const kept = [];
  let blank = 0;
  for (const line of lines) {
    if (line.trim() === '') { blank++; if (blank > 1) continue; } else blank = 0;
    kept.push(line);
  }
  let a = 0;
  let b = kept.length;
  while (a < b && kept[a].trim() === '') a++;
  while (b > a && kept[b - 1].trim() === '') b--;
  return a === b ? '' : `${kept.slice(a, b).join('\n')}\n`;
}

/**
 * Find the script tests that can be turned into assertions.
 * @param {string} source  the test script of a request
 * @returns {{
 *   tests: Array<{ name: string, assertions: object[], start: number, end: number }>,
 *   kept: Array<{ name: string, reason: string }>,
 *   remaining: string,
 *   unread: string|null }}
 * `tests` are the convertible ones (`start`/`end` locate them in `source`), `kept` the tests that stay in the script
 * with the reason, `remaining` the script without the converted tests, `unread` why the end of the script was not read.
 */
function convertScript(source) {
  const empty = { tests: [], kept: [], remaining: typeof source === 'string' ? source : '', unread: null };
  if (typeof source !== 'string' || source.trim() === '') return empty;
  if (source.length > MAX_SOURCE) return { ...empty, unread: 'The script is too long to be read' };
  const toks = tokenize(source);
  if (!toks) return { ...empty, unread: 'The script could not be read' };

  const tests = [];
  const kept = [];
  const aliases = new Map();
  const groups = new Map(); // alias name -> the group of names that are the same object
  const declared = []; // [first, end) token ranges of the accepted `const x = ...` lines
  let unread = toks.length > 0 && toks[toks.length - 1].t === 'tpl' ? 'The script has a template literal: what follows it is not read' : null;
  let depth = 0;
  let boundary = true;
  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    if (t.t === 'tpl') break;
    if (depth === 0 && boundary) {
      const call = testCall(source, toks, i);
      if (call) {
        let result;
        try {
          if (!call.nameOk) no('The name of the test has an escape or a {{variable}}');
          const assertions = parseBody(source, toks, call.open + 1, call.close, aliases);
          if (assertions.length === 0) no('The test has no check');
          const clean = assertions.map(a => sanitizeAssertion(a));
          if (clean.some(a => !a)) no('A check that an assertion cannot hold');
          result = { name: call.name, assertions: clean, start: toks[call.startTok].s, end: toks[call.endTok - 1].e, from: call.startTok, to: call.endTok };
        } catch (e) {
          if (!(e instanceof Unrecognised)) throw e;
          kept.push({ name: call.name, reason: e.message });
        }
        if (result) tests.push(result);
        i = call.endTok;
        boundary = true;
        continue;
      }
      const next = topAlias(source, toks, i, aliases, groups);
      if (next !== i) { declared.push([i, next]); i = next; boundary = true; continue; }
    }
    if (t.t === 'p') {
      if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
      else if (t.v === ')' || t.v === ']' || t.v === '}') depth = Math.max(0, depth - 1);
      else if (t.v === '/' && depth === 0) { unread = 'A "/" outside the tests (a division or a pattern): what follows it is not read'; break; }
    }
    boundary = depth === 0 && t.t === 'p' && (t.v === ';' || t.v === '}');
    i++;
  }
  if (tests.length === 0) return { tests, kept, remaining: source, unread };

  // A value of the response that the script changes (or hands to code that could) is not the value of the response any
  // more: a test that reads it cannot become an assertion. Every use of the names outside the tests that are converted
  // is looked at, wherever it is (a function written before the constant is still called after it).
  const inside = (k, ranges) => ranges.some(([a, b]) => k >= a && k < b);
  const covered = declared.concat(tests.map(x => [x.from, x.to]));
  const changed = new Set();
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t !== 'id' || !groups.has(t.v)) continue;
    if (k > 0 && toks[k - 1].t === 'p' && toks[k - 1].v === '.') continue; // a property, not the constant
    if (inside(k, covered)) continue;
    if (!onlyReads(toks, k)) changed.add(groups.get(t.v));
  }
  const converted = [];
  for (const x of tests) {
    let touched = false;
    for (let k = x.from; k < x.to && !touched; k++) {
      const t = toks[k];
      if (t.t === 'id' && groups.has(t.v) && !(k > 0 && toks[k - 1].t === 'p' && toks[k - 1].v === '.') && changed.has(groups.get(t.v))) touched = true;
    }
    if (touched) kept.push({ name: x.name, reason: 'The script changes the response it reads, or hands it to code that could' });
    else converted.push(x);
  }
  if (converted.length === 0) return { tests: converted, kept, remaining: source, unread };
  return { tests: converted, kept, remaining: cut(source, converted.map(x => [x.start, x.end])), unread };
}

/** The script without some of the tests `convertScript` found (the ones the user chose), as written otherwise. */
function removeTests(source, tests) {
  if (typeof source !== 'string' || !Array.isArray(tests) || tests.length === 0) return source;
  const spans = tests
    .filter(t => t && Number.isInteger(t.start) && Number.isInteger(t.end) && t.start >= 0 && t.end <= source.length && t.start < t.end)
    .map(t => [t.start, t.end]);
  return spans.length === 0 ? source : cut(source, spans);
}

module.exports = { convertScript, removeTests, describeAssertion };
