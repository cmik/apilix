'use strict';

/**
 * Deny-by-default credential redaction for documentation export.
 * Pure functions, no I/O. {{variable}} references are always preserved.
 */

const REDACTED = '<redacted>';
const VAR_REF = /\{\{[^{}]+\}\}/g;

// Substring patterns: distinctive enough that false positives are unlikely.
const SENSITIVE_SUBSTR = /(token|secret|passw(or)?d|passphrase|passwd|pwd|api[-_ ]?key|apikey|signature|credential|private[-_ ]?key|access[-_ ]?key|session|cookie|bearer|jwt|csrf|xsrf|authori[sz]|authentic|oauth)/i;
// Whole-word patterns: matched only as a complete word after splitting on
// separators and camelCase, so "passenger", "bypass", "compass", "authors" and
// "monkey" are NOT flagged while "pass", "user_pass", "userPw", "auth" are.
const SENSITIVE_WORDS = new Set(['pass', 'pw', 'pwd', 'passwd', 'auth', 'sig', 'key', 'code', 'pin']);

const SENSITIVE_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'api-key', 'apikey', 'x-auth-token', 'x-access-token',
  'x-csrf-token', 'x-xsrf-token',
]);

/** True when the name looks like it carries a credential. */
function isSensitiveName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (SENSITIVE_SUBSTR.test(name)) return true;
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
  return words.some(w => SENSITIVE_WORDS.has(w.toLowerCase()));
}

/** A code or a key with one of these before it is no secret: `postal_code`, `primaryKey`. */
const PLAIN_CODES = 'country|postal|post|zip|status|area|lang|language|locale|currency|product|item|promo|coupon|discount|error|state|region|city|color|colour|primary|foreign|sort|cache|object|row|partition|idempotency'.split('|');
function isPlainCode(name) {
  const text = name.trim().toLowerCase();
  if (!text.endsWith('code') && !text.endsWith('key')) return false;
  let end = text.length - (text.endsWith('key') ? 3 : 4);
  while (end > 0 && !/[a-z0-9]/.test(text[end - 1])) end--;
  const kind = text.slice(0, end);
  return PLAIN_CODES.some((word) => kind.endsWith(word) && /^[a-z]*[^a-z0-9]*$/.test(kind.slice(0, -word.length)));
}
/** Is the value of an input of a flow hidden, by its name? */
const isSecretInput = (name) => isSensitiveName(name) && !isPlainCode(name);

/**
 * Like isSensitiveName but also looks at the percent-decoded form, so keys such
 * as `api%2Dkey` or the malformed `%74oken%ZZ` are still recognised.
 */
function isSensitiveKey(name) {
  if (typeof name !== 'string' || !name) return false;
  if (isSensitiveName(name)) return true;
  return name.includes('%') || name.includes('+') ? isSensitiveName(safeDecode(name)) : false;
}

// CORS flag ("true"), not a credential, although its name says "credentials".
const NOT_SENSITIVE_HEADERS = new Set(['access-control-allow-credentials']);

function isSensitiveHeader(name) {
  if (typeof name !== 'string') return false;
  if (NOT_SENSITIVE_HEADERS.has(name.trim().toLowerCase())) return false;
  return SENSITIVE_HEADERS.has(name.trim().toLowerCase()) || isSensitiveKey(name);
}

/**
 * True when the value is only variable references (optionally behind a
 * Bearer/Basic/Token scheme word) and so contains no literal credential.
 */
function isVarRefOnly(value) {
  if (typeof value !== 'string' || !value.includes('{{')) return false;
  const rest = value.replace(VAR_REF, '').trim();
  return /^(bearer|basic|token|digest)?\s*$/i.test(rest);
}

/** Redact a credential value. Variable references survive; literals do not. */
function redactValue(value, includeCredentials) {
  if (value === undefined || value === null || value === '') return '';
  const str = String(value);
  if (includeCredentials) return str;
  if (isVarRefOnly(str)) return str;
  return REDACTED;
}

/** Redact a value only when its name is sensitive. */
function redactByName(name, value, includeCredentials) {
  if (includeCredentials || !isSensitiveName(name)) return value;
  return redactValue(value, false);
}

function redactHeaderValue(name, value, includeCredentials) {
  if (includeCredentials || !isSensitiveHeader(name)) return value;
  return redactValue(value, false);
}

// A scheme (also tolerating leading junk such as '-https://') or a protocol-relative '//'.
const SCHEME_AUTH = /^((?:[a-z0-9+.-]+:)?\/\/)/i;

function isVarOnlyUserinfo(info) {
  return info.includes('{{') && info.replace(VAR_REF, '').replace(/:/g, '').trim() === '';
}

/**
 * Strip user:pass@ from a URL string. The userinfo ends at the LAST '@' before
 * the first '?' or '#' (passwords may contain '/' and '@'). A prefix that
 * contains '/' only counts as userinfo when a ':' precedes the first '/'.
 */
function redactUrlUserinfo(url, includeCredentials, lenient = false) {
  if (includeCredentials || typeof url !== 'string') return url;
  const sm = url.match(SCHEME_AUTH);
  const scheme = sm ? sm[1] : '';
  const rest = url.slice(scheme.length);
  const end = rest.search(/[?#]/);
  const seg = end >= 0 ? rest.slice(0, end) : rest;
  const at = seg.lastIndexOf('@');
  if (at < 0) return url;
  const info = seg.slice(0, at);
  const slash = info.indexOf('/');
  const colon = info.indexOf(':');
  if (slash >= 0 && !(colon >= 0 && colon < slash)) return url;
  // Scheme-less text is only treated as userinfo in the explicit user:pass@host form.
  if (!scheme && (colon < 0 || /\s/.test(info) || /^mailto:/i.test(info))) return url;
  if (!info || isVarOnlyUserinfo(info)) return url;
  if (lenient && isVarRefOnly(info.slice(colon + 1)) && colon >= 0) return url;
  // the address of a user in a path, after a port: http://localhost:3000/users/ada@example.com
  if (lenient && scheme && /^[\w.-]{1,253}:\d{1,5}\/[^:]*$/.test(info)) return url;
  return `${scheme}${REDACTED}${url.slice(scheme.length + at)}`;
}

/**
 * Percent-decode a key. Falls back to a tolerant per-sequence %XX decode when
 * the string is not valid UTF-8/percent-encoding (e.g. `%E0`, `%ZZ`), so an
 * attacker cannot hide a sensitive name behind one malformed sequence. A
 * double-encoded sequence (%252D) is intentionally decoded only once.
 */
function safeDecode(s) {
  const t = String(s).replace(/\+/g, ' ');
  try { return decodeURIComponent(t); } catch {
    return t.replace(/%([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16)));
  }
}

/** In the code of a script a regex is not a value, and "code=FR" is not a credential while "key=AIzaSy..." is one. */
const harmless = (key, val) => /^(?:[([\\]|\.[*+])/.test(val) || (/^(?:code|key|pin)$/i.test(key) && /^[a-z]{1,7}$/i.test(val));

function redactPairs(str, lenient = false) {
  return str.split('&').map(pair => {
    const i = pair.indexOf('=');
    if (i < 0) return pair;
    const key = pair.slice(0, i);
    const val = pair.slice(i + 1);
    if (!isSensitiveKey(key) || val === '' || isVarRefOnly(val) || (lenient === 'code' && harmless(key, val))) return pair;
    return `${key}=${REDACTED}`;
  }).join('&');
}

/** Redact sensitive query/fragment parameter values in a URL-ish string. */
function redactUrlQuery(url, includeCredentials, lenient = false) {
  if (includeCredentials || typeof url !== 'string') return url;
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  if (q < 0 && h < 0) return url;
  let head = url;
  let query = '';
  let frag = '';
  let hasFrag = false;
  if (h >= 0) { frag = url.slice(h + 1); head = url.slice(0, h); hasFrag = true; }
  const q2 = head.indexOf('?');
  if (q2 >= 0) { query = head.slice(q2 + 1); head = head.slice(0, q2); }
  let out = head;
  if (q2 >= 0) out += `?${redactPairs(query, lenient)}`;
  if (hasFrag) out += `#${frag.includes('=') ? redactPairs(frag, lenient) : frag}`;
  return out;
}

/** Userinfo + sensitive query params, applied to one URL. */
function redactUrl(url, includeCredentials, lenient = false) {
  if (includeCredentials || typeof url !== 'string') return url;
  return redactUrlQuery(redactUrlUserinfo(url, false, lenient), false, lenient);
}

/**
 * Scrub URLs inside an arbitrary string (e.g. a Location or Link header value):
 * every scheme URL is redacted individually; otherwise the whole value is.
 */
// A scheme URL (tolerating leading junk like '-https://' or '9https://') or a
// protocol-relative '//host' URL. The lookbehind stops matching mid-run, so the
// scan is linear.
const URL_IN_TEXT = /(?<![a-z0-9+.\-:/])(?:[a-z0-9+.-]+:)?\/\/[^\s<>"',;]+/gi;
const BEARER_IN_TEXT = /\b(Bearer|Basic)([ \t]+)([^\s,;"']+)/gi;

/** Redact literal `Bearer <value>` / `Basic <value>` credentials in free text. */
function redactAuthSchemesInText(text, prose) {
  if (prose === 'code') {
    // the value ends with the text it is in: `Bearer ${tok}`}; and "(.+)" is a regex
    return text.replace(BEARER_IN_TEXT, (m, scheme, ws, value) => {
      const from = /^[`(]?/.exec(value)[0].length;
      const end = value.slice(from).search(/[`\\]/);
      const own = end < 0 ? value : value.slice(0, from + end);
      return isVarRefOnly(own) || noLiteral(scheme, own) || /^\(?[([.\\]/.test(value) ? m : `${scheme}${ws}${REDACTED}${value.slice(own.length)}`;
    });
  }
  return text.replace(BEARER_IN_TEXT, (m, scheme, ws, value) => (isVarRefOnly(value) || (prose && noLiteral(scheme, value)) ? m : `${scheme}${ws}${REDACTED}`));
}

/**
 * "Basic authentication" or "a Bearer token", in a comment or a name, is a sentence. What follows "Basic" for real is the
 * base64 of "user:password", never a plain word; a Bearer token can be anything, so its words are listed.
 */
const BEARER_WORD = /^(?:auth|authentication|authorization|tokens?|scheme|header|headers|credentials?|required|missing|expired|invalid|null|undefined|[a-z]{1,5})[`)\]}.:!?]*$/i;
const PLAIN_WORD = /^(?:[A-Za-z]?[a-z]{1,14}|[A-Z]{1,15})[`)\]}.:!?]*$/;
const noLiteral = (scheme, value) => (/^basic$/i.test(scheme) ? PLAIN_WORD : BEARER_WORD).test(value) || isVarRefOnly(value.replace(/^[`(]/, '').replace(/[`)\]]{1,20}$/, ''));

/** Redact one URL candidate while keeping unbalanced trailing closers like ')'. */
function redactUrlCandidate(m, lenient = false) {
  let end = m.length;
  const pairs = { ')': '(', ']': '[', '}': '{' };
  // counted once: a text can end with thousands of them
  const extra = {};
  while (end > 0 && pairs[m[end - 1]]) {
    const closer = m[end - 1];
    extra[closer] ??= m.split(closer).length - m.split(pairs[closer]).length;
    if (extra[closer] <= 0) break;
    extra[closer]--;
    end--;
  }
  return redactUrl(m.slice(0, end), false, lenient) + m.slice(end);
}

/** What is left of a query after a "," or a ";", where the URL was taken to end. */
const PARAM_IN_TEXT = /(?<!&)&([\w%.[\]-]{1,200})=([^\s&#<>"',;]+)/g;
const redactParams = (text) => text.replace(PARAM_IN_TEXT, (m, key, val) => (!isSensitiveKey(key) || isVarRefOnly(val) ? m : `&${key}=${REDACTED}`));

/**
 * Scrub URLs inside an arbitrary string (e.g. a Location or Link header value):
 * every scheme URL is redacted individually; otherwise the whole value is.
 * Literal Bearer/Basic credentials in the text are redacted as well.
 * `prose`: a name or a message, where "Basic authentication" is not one.
 */
function redactUrlsInText(text, includeCredentials, prose = false) {
  if (includeCredentials || typeof text !== 'string' || text === '') return text;
  const scrubbed = redactAuthSchemesInText(text, prose);
  URL_IN_TEXT.lastIndex = 0;
  if (URL_IN_TEXT.test(scrubbed)) {
    URL_IN_TEXT.lastIndex = 0;
    return redactParams(scrubbed.replace(URL_IN_TEXT, (m) => redactUrlCandidate(m, prose && 'prose')));
  }
  // a JSON: each of its texts, so that "email":"ada@example.com" is not taken for user:password@host
  if (prose && /["']/.test(scrubbed)) return redactUrlQuery(scrubbed.replace(CODE_WORD, (word) => (USERINFO_WORD.test(word) ? redactUrlUserinfo(word, false, 'prose') : word)), false, 'prose');
  return redactUrl(scrubbed, false, prose && 'prose');
}

/** Where the `${...}` of a code stand, the outer ones: braces are counted, so one can hold another template. */
function templatesOf(code) {
  const open = [];
  const found = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') open.push(code[i - 1] === '$' ? i - 1 : -1);
    else if (code[i] === '}' && open.length > 0) {
      const from = open.pop();
      if (from < 0) continue;
      while (found.length > 0 && found[found.length - 1][0] > from) found.pop();
      found.push([from, i + 1]);
    }
  }
  return found;
}

const CODE_WORD = /[^\s<>"'`,;]+/g;
/** A query in a word of code: "/a?token=x", "{{url}}?token=x", "?token=x", "&token=x". Not `a?.key==b`, `a?b=c:d` or `a&&b=c`. */
const holdsQuery = (word) => {
  const at = word.search(/[?#][\w%]/);
  return at === 0 || (at > 0 && (word.lastIndexOf('/', at) >= 0 || word.lastIndexOf('{{', at) >= 0));
};
const PARAM_IN_WORD = /(?<!&)&[\w%.[\]-]{1,200}=(?!=)/;
/** With its scheme a URL goes on to the end of the text it is quoted in, commas included. */
const URL_IN_CODE = /[a-z][a-z0-9+.-]{0,20}:\/\/[^\s<>"'`]+/gi;
const USERINFO_WORD = /^[\w.%+{}-]{1,200}:[^\s\\^()[\]|]{1,200}@[\w{]/;

function redactCodeWord(word) {
  if (word.includes('//')) return word.replace(URL_IN_TEXT, (m) => redactUrlCandidate(m, 'code'));
  if (USERINFO_WORD.test(word) || holdsQuery(word)) return redactUrlCandidate(word, 'code');
  return !word.includes('&&') && PARAM_IN_WORD.test(word) ? redactPairs(word, 'code') : word;
}

/**
 * The same for the code of a script. `Bearer ${token}` and `https://h/?token=${t}` read variables, and only the words
 * that look like a URL or a query are taken for one. A literal inside a `${...}` is masked too.
 * A credential put together from pieces ('Bearer ' + 'abc') is not recognised.
 */
function redactUrlsInCode(code, includeCredentials, depth = 0) {
  if (includeCredentials || typeof code !== 'string' || code === '') return code;
  const templates = depth > 20 || code.includes('{{__tpl') ? [] : templatesOf(code);
  let flat = '';
  let at = 0;
  for (const [n, [from, to]] of templates.entries()) { flat += `${code.slice(at, from)}{{__tpl${n}__}}`; at = to; }
  flat += code.slice(at);
  const clean = redactAuthSchemesInText(flat, 'code').replace(URL_IN_CODE, (m) => redactUrlCandidate(m, 'code')).replace(CODE_WORD, redactCodeWord);
  if (templates.length === 0) return clean;
  return clean.replace(/\{\{__tpl(\d{1,9})__\}\}/g, (m, n) => `\${${redactUrlsInCode(code.slice(templates[n][0] + 2, templates[n][1] - 1), false, depth + 1)}}`);
}

function redactJsonValue(node, includeCredentials, forced = false) {
  if (includeCredentials) return node;
  if (Array.isArray(node)) return node.map(n => redactJsonValue(n, false, forced));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = redactJsonValue(v, false, forced || isSensitiveKey(k));
    return out;
  }
  if (forced && node !== null && node !== '') return redactValue(node, false);
  return node;
}

const NUM_BASE = 917000000000000;

/** Replace {{var}} with parse-safe placeholders (string-safe inside strings, numeric outside). */
function maskVars(text) {
  const vars = [];
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') { out += c + (text[i + 1] ?? ''); i++; continue; }
      if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
    }
    if (c === '{' && text[i + 1] === '{') {
      const m = text.slice(i).match(/^\{\{[^{}]+\}\}/);
      if (m) {
        vars.push(m[0]);
        out += inStr ? `__APXVAR${vars.length - 1}__` : String(NUM_BASE + vars.length - 1);
        i += m[0].length - 1;
        continue;
      }
    }
    out += c;
  }
  return { masked: out, vars };
}

function restoreVars(text, vars) {
  return text
    .replace(/__APXVAR(\d+)__/g, (m, n) => vars[Number(n)] ?? m)
    .replace(/\b9170000000\d{5}\b/g, m => vars[Number(m) - NUM_BASE] ?? m);
}

const REDACTED_TOKEN = `"${REDACTED}"`;

/** Same set of characters as JS `\s` (incl. NBSP, \v, U+2028/9, U+FEFF, U+2000-200A, U+3000). */
function isWs(c) {
  if (typeof c !== 'string' || c === '') return false;
  const k = c.charCodeAt(0);
  return k === 32 || (k >= 9 && k <= 13) || k === 0xa0 || k === 0x1680 || (k >= 0x2000 && k <= 0x200a)
    || k === 0x2028 || k === 0x2029 || k === 0x202f || k === 0x205f || k === 0x3000 || k === 0xfeff;
}

/** End index (exclusive) of the string starting at text[i] === '"', or -1 when unterminated. */
function stringEnd(text, i) {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (c === '"') return j + 1;
  }
  return -1;
}

/** End index (exclusive) of a {{var}} reference starting at text[i], or -1. */
function varRefEnd(text, i) {
  if (text[i] !== '{' || text[i + 1] !== '{') return -1;
  let j = i + 2;
  while (j < text.length && text[j] !== '{' && text[j] !== '}') j++;
  return j > i + 2 && text[j] === '}' && text[j + 1] === '}' ? j + 2 : -1;
}

function isBareStop(c) {
  return isWs(c) || c === ',' || c === ':' || c === '{' || c === '}' || c === '[' || c === ']' || c === '"';
}

/** End index (exclusive) of a /* *\/ or // comment starting at text[i], or -1 when text[i] does not start one. */
function commentEnd(text, i) {
  if (text[i] !== '/') return -1;
  if (text[i + 1] === '*') {
    const e = text.indexOf('*/', i + 2);
    return e < 0 ? text.length : e + 2;
  }
  if (text[i + 1] === '/') {
    let j = i + 2;
    while (j < text.length && text[j] !== '\n' && text[j] !== '\r' && text[j] !== '\u2028' && text[j] !== '\u2029') j++;
    return j;
  }
  return -1;
}

/** Index of the first character at or after p that is neither whitespace nor part of a comment. */
function skipGap(text, p) {
  const n = text.length;
  while (p < n) {
    if (isWs(text[p])) { p++; continue; }
    const ce = commentEnd(text, p);
    if (ce < 0) break;
    p = ce;
  }
  return p;
}

function keyName(text, from, to) {
  const inner = text.slice(from + 1, to - 1);
  if (!inner.includes('\\')) return inner;
  try { return JSON.parse(text.slice(from, to)); } catch { return inner; }
}

/**
 * Lenient single-pass scanner for JSON-like text (linear, no regular
 * expressions over untrusted input). Returns the ranges to replace and the end
 * of what was scanned. Everything under a sensitive key is redacted: scalars,
 * array elements and nested objects; `//` and block comments, any Unicode
 * whitespace and unquoted/single-quoted keys are tolerated. A forced state
 * (`keyForced`) lasts until the value ends (`,` `}` `]`), so comments or extra
 * tokens in between cannot clear it. Empty strings, null and pure {{var}}
 * values survive. With `stopAtEnd` the scan begins right after a key's colon
 * and stops where that value ends. `names`: which keys are sensitive, and
 * `keep`: the values left alone all the same.
 */
function scanJsonLike(text, start, forced0, stopAtEnd, names = isSensitiveKey, keep = () => false) {
  const n = text.length;
  const stack = []; // { f: forced flag of the open container }
  const edits = [];
  let keyForced = forced0;
  let valueSeen = false;
  let i = start;
  const forcedNow = () => keyForced || (stack.length > 0 && stack[stack.length - 1].f);
  const done = () => stopAtEnd && stack.length === 0;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      const e = stringEnd(text, i);
      if (e < 0) {
        if (forcedNow()) edits.push([i, n]);
        return { edits, end: n };
      }
      const p = skipGap(text, e);
      if (text[p] === ':' && !(done() && !valueSeen)) {
        if (done()) return { edits, end: i };
        keyForced = names(keyName(text, i, e));
        i = p + 1;
        continue;
      }
      if (forcedNow()) {
        const inner = text.slice(i + 1, e - 1);
        if (inner !== '' && inner !== REDACTED && !isVarRefOnly(inner) && !keep(inner)) edits.push([i, e]);
      }
      if (stack.length === 0) valueSeen = true;
      i = e;
    } else if (c === '{' && varRefEnd(text, i) < 0 || c === '[') {
      stack.push({ f: Boolean(forcedNow()) });
      keyForced = false;
      i++;
    } else if (c === '}' || c === ']') {
      if (stack.length === 0) {
        if (stopAtEnd) return { edits, end: i };
        keyForced = false;
      } else {
        stack.pop();
        keyForced = false; // the container was the value
        if (stack.length === 0) valueSeen = true;
      }
      i++;
    } else if (c === ',') {
      if (done()) return { edits, end: i };
      keyForced = false;
      i++;
    } else if (isWs(c) || c === ':') {
      i++;
    } else if (commentEnd(text, i) >= 0) {
      const ce = commentEnd(text, i);
      // An unterminated block comment swallows the rest of the text: under a sensitive key that is a value.
      if (text[i + 1] === '*' && ce === n && !text.endsWith('*/') && forcedNow()) edits.push([i, n]);
      i = ce;
    } else {
      let e = i;
      while (e < n) {
        const v = varRefEnd(text, e);
        if (v >= 0) { e = v; continue; }
        if (isBareStop(text[e])) break;
        e++;
      }
      if (e === i) e = i + 1; // stray '{' / '}' safety net (cannot happen, kept for termination)
      const tok = text.slice(i, e);
      if (forcedNow()) {
        if (tok !== 'null' && !isVarRefOnly(tok) && !keep(tok)) edits.push([i, e]);
      } else if (text[skipGap(text, e)] === ':') {
        // Unquoted / single-quoted key: {password: "x"}, {'password': 'x'}
        keyForced = names(tok.replace(/^'|'$/g, ''));
      }
      if (stack.length === 0) valueSeen = true;
      i = e;
    }
  }
  return { edits, end: n };
}

function applyEdits(text, edits) {
  if (edits.length === 0) return text;
  const parts = [];
  let last = 0;
  for (const [from, to] of edits) {
    if (from < last) continue;
    parts.push(text.slice(last, from), REDACTED_TOKEN);
    last = to;
  }
  parts.push(text.slice(last));
  return parts.join('');
}

/**
 * Defensive resynchronisation. A stray, missing or unbalanced quote shifts the
 * string parity of the main scan, so a real `"key":` may be read as the inside
 * of a string. Look at every pair of adjacent unescaped quotes as a possible
 * key (the way an unanchored search would) and force-scan the value after
 * every sensitive one. Ranges already scanned are skipped, so the cost stays
 * linear.
 */
function resyncEdits(text, names = isSensitiveKey, keep) {
  if (typeof text !== 'string') return []; // an object can claim any length
  const n = text.length;
  const edits = [];
  let covered = 0;
  let prev = -1;
  for (let j = 0; j < n; j++) {
    const c = text[j];
    if (c === '\\') { j++; continue; }
    if (c !== '"') continue;
    if (prev >= 0) {
      let p = j + 1;
      while (p < n && isWs(text[p])) p++;
      if (text[p] === ':' && p >= covered && names(keyName(text, prev, j + 1))) {
        const r = scanJsonLike(text, p + 1, true, true, names, keep);
        for (const e of r.edits) edits.push(e);
        covered = r.end;
      }
    }
    prev = j;
  }
  return edits;
}

function redactJsonLike(text, names, keep) {
  if (typeof text !== 'string') return redactJsonLike(String(text), names, keep);
  const first = applyEdits(text, scanJsonLike(text, 0, false, false, names, keep).edits);
  return applyEdits(first, resyncEdits(first, names, keep));
}

function redactUrlEncodedText(text) {
  return text.split('&').map(pair => {
    const i = pair.indexOf('=');
    if (i < 0) return pair;
    const val = pair.slice(i + 1);
    if (!isSensitiveKey(pair.slice(0, i)) || val.trim() === '' || isVarRefOnly(val)) return pair;
    return `${pair.slice(0, i)}=${REDACTED}`;
  }).join('&');
}

/** indexOf that remembers a failed search so repeated misses stay O(1). */
function makeFinder(text) {
  const failedFrom = new Map();
  return (term, from) => {
    const f = failedFrom.get(term);
    if (f !== undefined && from >= f) return -1;
    const i = text.indexOf(term, from);
    if (i < 0) failedFrom.set(term, from);
    return i;
  };
}

const isNameChar = c => /[\w.:-]/.test(c);

/** Redact sensitive attribute values in one opening tag (linear manual scan). */
function redactTagAttrs(tag, names = isSensitiveName, keep = () => false) {
  const n = tag.length;
  let k = 1;
  while (k < n && isNameChar(tag[k])) k++;
  let out = '';
  let last = 0;
  while (k < n) {
    if (!isNameChar(tag[k])) { k++; continue; }
    const ns = k;
    while (k < n && isNameChar(tag[k])) k++;
    const name = tag.slice(ns, k);
    let p = k;
    while (p < n && isWs(tag[p])) p++;
    if (tag[p] !== '=') continue;
    p++;
    while (p < n && isWs(tag[p])) p++;
    let vs; let ve;
    const q = tag[p];
    if (q === '"' || q === "'") {
      vs = p + 1;
      ve = tag.indexOf(q, vs);
      if (ve < 0) break;
      k = ve + 1;
    } else {
      vs = p;
      ve = p;
      while (ve < n && !isWs(tag[ve]) && tag[ve] !== '>' && !(tag[ve] === '/' && tag[ve + 1] === '>')) ve++;
      k = ve;
    }
    const val = tag.slice(vs, ve);
    const local = name.includes(':') ? name.split(':').pop() : name;
    if (name.startsWith('xmlns') || !names(local) || val === '' || isVarRefOnly(val) || keep(val)) continue;
    out += tag.slice(last, vs) + REDACTED;
    last = ve;
  }
  return last === 0 ? tag : out + tag.slice(last);
}

/**
 * Linear-time XML/SOAP redactor (no backtracking regexes). Element text of a
 * sensitive leaf element (text, CDATA and comments only, in any mix) and
 * sensitive attributes are replaced; everything else is preserved byte-for-byte.
 */
function redactXmlText(text, names = isSensitiveName, keep = () => false) {
  const find = makeFinder(text);
  const n = text.length;
  let out = '';
  let last = 0;
  let pos = 0;
  while (pos < n) {
    const i = text.indexOf('<', pos);
    if (i < 0) break;
    if (text.startsWith('<!--', i)) { const e = find('-->', i + 4); pos = e < 0 ? i + 1 : e + 3; continue; }
    if (text.startsWith('<![CDATA[', i)) { const e = find(']]>', i + 9); pos = e < 0 ? i + 1 : e + 3; continue; }
    if (text[i + 1] === '?') { const e = find('?>', i + 2); pos = e < 0 ? i + 1 : e + 2; continue; }
    if (text[i + 1] === '!') { const e = find('>', i + 2); pos = e < 0 ? i + 1 : e + 1; continue; }
    if (text[i + 1] === '/' || !isNameChar(text[i + 1] || ' ')) { pos = i + 1; continue; }
    // Opening tag: name, then attributes up to the first '>' (no '<' allowed).
    let k = i + 1;
    while (k < n && isNameChar(text[k])) k++;
    const qname = text.slice(i + 1, k);
    if (k < n && text[k] !== '>' && text[k] !== '/' && !isWs(text[k])) { pos = i + 1; continue; }
    let gt = -1;
    for (let j = k; j < n; j++) {
      const c = text[j];
      if (c === '>') { gt = j; break; }
      if (c === '<') break;
    }
    if (gt < 0) { pos = i + 1; continue; }
    const tagText = text.slice(i, gt + 1);
    const newTag = redactTagAttrs(tagText, names, keep);
    const selfClosing = text[gt - 1] === '/';
    const local = qname.includes(':') ? qname.split(':').pop() : qname;
    if (!selfClosing && local && names(local)) {
      // Leaf scan: text / CDATA / comments until the matching close tag.
      let eff = '';
      let q = gt + 1;
      let closeEnd = -1;
      for (;;) {
        const lt = text.indexOf('<', q);
        if (lt < 0) break;
        eff += text.slice(q, lt);
        if (text.startsWith('<!--', lt)) {
          const e = find('-->', lt + 4);
          if (e < 0) break;
          q = e + 3;
        } else if (text.startsWith('<![CDATA[', lt)) {
          const e = find(']]>', lt + 9);
          if (e < 0) break;
          eff += text.slice(lt + 9, e);
          q = e + 3;
        } else if (text.startsWith(`</${qname}`, lt)) {
          let j = lt + 2 + qname.length;
          while (j < n && isWs(text[j])) j++;
          if (text[j] === '>') closeEnd = j + 1;
          break;
        } else {
          break;
        }
      }
      if (closeEnd >= 0) {
        const t = eff.trim();
        if (t !== '' && !isVarRefOnly(t) && !keep(t)) {
          out += `${text.slice(last, i)}${newTag}${REDACTED}</${qname}>`;
          last = closeEnd;
          pos = closeEnd;
          continue;
        }
      }
    }
    if (newTag !== tagText) { out += text.slice(last, i) + newTag; last = gt + 1; }
    pos = gt + 1;
  }
  return out + text.slice(last);
}

/**
 * Redact sensitive values inside a body text: JSON (including bodies with
 * unquoted {{vars}}), urlencoded key=value pairs, and XML/SOAP elements.
 * Unchanged text is returned byte-for-byte.
 */
function redactBodyText(text, includeCredentials) {
  if (includeCredentials || typeof text !== 'string' || text === '') return text;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed;
    let vars = [];
    let ok = false;
    try { parsed = JSON.parse(text); ok = true; } catch { /* try masked */ }
    if (!ok) {
      const m = maskVars(text);
      vars = m.vars;
      try { parsed = JSON.parse(m.masked); ok = true; } catch { /* fall through */ }
    }
    if (ok) {
      const redacted = redactJsonValue(parsed, false);
      if (JSON.stringify(redacted) === JSON.stringify(parsed)) return text;
      return restoreVars(JSON.stringify(redacted, null, 2), vars);
    }
    return redactJsonLike(text);
  }
  if (trimmed.startsWith('<')) return redactXmlText(text);
  if (/^[^\s=&]+=[^\n]*$/.test(trimmed) || trimmed.includes('&')) {
    const single = !/\n/.test(trimmed);
    if (single && trimmed.includes('=')) return redactUrlEncodedText(text);
  }
  // Last resort for anything else that still embeds JSON-ish "key": "value" pairs.
  return /"\s*:\s*/.test(text) ? redactJsonLike(text) : text;
}

module.exports = {
  REDACTED,
  isSensitiveName, isSecretInput,
  isSensitiveKey,
  safeDecode,
  isSensitiveHeader,
  isVarRefOnly,
  redactValue,
  redactByName,
  redactHeaderValue,
  redactUrlUserinfo,
  redactUrlQuery,
  redactUrl,
  redactUrlsInCode,
  redactUrlsInText,
  redactBodyText,
  redactJsonLike,
  redactXmlText,
};
