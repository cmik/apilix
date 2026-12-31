'use strict';

/**
 * A flow as a file of its own: the flow, the flows it runs and, unless told otherwise, the requests they send with what
 * those inherit (authentication, scripts and variables of their collection and folders).
 *
 * Pure and browser-safe. The file has the shape of a workspace (`flows`, `collections`, `environments`), so that what reads
 * one reads the other. Secret variables are always emptied, their values masked wherever they are repeated; what looks like
 * a credential is masked too unless `includeCredentials`. A file that is read is untrusted: it is rebuilt from known pieces.
 */

const { maskAnswer } = require('./flow-ai');
const { MAX_FLOWS, readFlows, sendsRequest, subFlows } = require('./flow-model');
const { encodedForms } = require('./script-secrets');
const redact = require('./docs/doc-redact');
const { isCredential, redactSentence, redactAnyText } = require('./docs/flow-text');

const { REDACTED } = redact;
const FLOW_FILE_VERSION = 1;
const MAX_REQUESTS = 2000;
const MAX_FOLDERS = 40;
const MAX_DEPTH = 150;
/** Above, a description is read like a body: the time it takes stays bounded. */
const MAX_SENTENCE = 25000;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const str = (v) => (typeof v === 'string' ? v : '');

// ─── Credentials ─────────────────────────────────────────────────────────────
// The documentation can hide too much; what is written here is imported and sent again. A text is only changed where a
// credential stands, and `Key`, `code` or `$1` are not one.

/** Ids and choices: never changed, or the pieces would not fit together any more. */
const STRUCTURE = new Set(['id', '_id', 'type', 'from', 'to', 'out', 'collectionId', 'requestId', 'flowId', 'environmentId', 'connectionId', 'schemaId', 'on', 'op', 'mode', 'pick', 'match', 'onFailure', 'status', 'listen', 'method', 'requestType', 'operation', 'databaseType', 'dialect', 'resultView', 'language', 'schema', 'grantType', 'presetProvider', 'descriptor', 'updatedAt', 'exportedAt']);
/** What things are called: a secret whose value is a plain word is not looked for there. */
const NAMES = new Set(['name', 'key', 'path', 'variable', 'header', 'itemVar', 'indexVar', 'distinctField', 'database', 'collection', 'service', 'tags']);
const CODE = new Set(['exec', 'script', 'apilixPendingScript', 'apilixPendingImport']);
/** What the user writes for others to read. */
const PROSE = new Set(['description', 'note', 'message', 'label']);
/** Of an AI block: a sentence, with a JSON in it or not. */
const AI_TEXTS = new Set(['prompt', 'system', 'saved']);
/** Under `auth`, all is taken for a credential but these. */
const PLAIN_AUTH = new Set(['key', 'in', 'username', 'clientId', 'scopes', 'authSource', 'headerPrefix', 'addTokenTo', 'algorithm', 'signatureMethod', 'version', 'realm', 'region', 'service', 'domain', 'workstation']);
/** Of an OAuth session, not of a configuration. */
const SESSION = new Set(['accessToken', 'refreshToken', 'expiresAt', 'tokensAt', 'refreshTokenTypedAt', 'state', 'codeChallenge', 'codeVerifier']);
const HEADERS = new Set(['header', 'metadata', 'customHeaders']);

const REF = '\\{\\{[^{}]{0,200}\\}\\}';
const PLAIN_WORD = /^[A-Za-z]+(?:[_ -][A-Za-z]+)*$/;
const quote = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isCommon = (v) => (PLAIN_WORD.test(v) && v.length < 16) || /^\d{1,8}$/.test(v);
/** Before a quote: what is between them is the name of something. */
const NAMING = '(?<!\\b(?:get|has|set|unset|executeRequest|matchSchema)\\(\\s{0,3})(?<!\\w\\[)(?<!\\w)';

/**
 * Hides these values wherever they are written, but in a `{{variable}}`. One that is a word or a short number ("admin",
 * "1234") is only hidden where it stands for a value of its own: not in "/admin", nor in the name of something.
 * `guessed`: they were taken for credentials after their name, so that "shop-2024" is left in "shop-2024.example.com".
 */
function maskText(values, guessed = false) {
  const forms = new Map();
  for (const v of values) {
    if (typeof v !== 'string' || v.length < 4) continue;
    const common = isCommon(v);
    for (const form of encodedForms(v)) if (!forms.has(form)) forms.set(form, common ? 'common' : guessed && !looksLikeKey(v) ? 'short' : 'any');
  }
  const sorted = [...forms].sort(([a], [b]) => b.length - a.length).map(([form, kind]) => ({
    form, common: kind === 'common',
    pattern: new RegExp(kind === 'short' ? `${REF}|(?<![\\w/.-])${quote(form)}(?![\\w-]|[./]\\w)` : kind === 'common' ? `${REF}|(^|[=:][ \\t]{0,3}["'\`]?|${NAMING}["'\`])${quote(form)}(?=$|["'\`&,;@}\\]\\s])(?!["'\`]\\s{0,3}:)` : `${REF}|${quote(form)}`, 'g'),
  }));
  return (text, key) => sorted.reduce((t, { form, common, pattern }) => (!t.includes(form) || (common && NAMES.has(key)) ? t : t.replace(pattern, (m, before) => (m.startsWith('{{') && m !== form ? m : (common ? before : '') + REDACTED))), text);
}

/** A copy of `v` with every text through `fn(text, key)`. Too deep, it is left out. */
function mapTexts(v, fn, key = '', depth = 0) {
  if (typeof v === 'string') return STRUCTURE.has(key) ? v : fn(v, key);
  if (!v || typeof v !== 'object') return v;
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(v)) return v.map((x) => mapTexts(x, fn, key, depth + 1));
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== '__proto__').map(([k, x]) => [k, isSavedJson(v, k) ? maskAnswer(v.fields, x, (t) => fn(t, k)) : mapTexts(x, fn, k, depth + 1)]));
}
/** The saved answer of an AI block, when it is a JSON: it has to stay one. */
const isSavedJson = (o, key) => key === 'saved' && o.output === 'json' && typeof o.saved === 'string' && Array.isArray(o.fields);

/** Kinds of keys that are known by how they begin. */
const KNOWN_KEY = /(?<![\w-])(?:eyJ[\w-]{8,4000}(?:\.[\w-]{1,8000}){1,2}|(?:sk|pk|rk)_(?:live|test)_\w{8,300}|sk-[\w-]{16,300}|gh[a-z]_\w{16,300}|github_pat_\w{16,300}|glpat-[\w-]{16,300}|xox[a-z]-[\w-]{10,300}|AKIA[0-9A-Z]{12,40}|AIza[\w-]{16,100})/g;
const isKnownKey = (v) => /\d/.test(v);
const REF_OR_KEY = new RegExp(`${REF}|${KNOWN_KEY.source}`, 'g');
/** A key and not a word, a number or a name: long, with letters and digits. */
const looksLikeKey = (v) => (/^[\w+/=.~-]{16,}$/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v)) || (v.match(REF_OR_KEY) ?? []).some((m) => !m.startsWith('{{') && isKnownKey(m));

const MEASURE = /^(?:url|uri|endpoint|callback|host|domain|path|source|mechanism|method|scheme|provider|version|issuer|audience|realm|scopes?|name|type|timeout|ttl|count|size|length|limit|duration|lifetime|expiry|expires|expiration|enabled|required)$/i;
/** `api_key`, `password`, `token`; and not `key`, `code` or `sort_key`, that say nothing of the value. */
function isSecretName(name) {
  const n = String(name).slice(0, 200).trim();
  if (n.startsWith('#') || !redact.isSensitiveKey(n)) return false; // "#token": the alias of a column in DynamoDB
  const words = n.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9%]+/).filter(Boolean);
  // `token_type`, `auth_url`, `session_timeout`, `max_tokens` say something about it
  if (words.length > 1 && (MEASURE.test(words[words.length - 1]) || /^(?:max|min|num|total)$/i.test(words[0]))) return false;
  if (/(?:api|access|private|secret|client|encryption|signing|licen[cs]e|auth|master|shared)[-_ ]?key/i.test(n)) return true;
  return redact.isSensitiveKey(words.filter((w) => !/^(?:keys?|codes?)$/i.test(w)).join('_'));
}
/** A flag, or a number too short to be a credential. */
const isFlag = (v) => /^(?:true|false|null|undefined|-?\d{1,2})$/.test(v);

/** Is this value a credential, under this name? */
function isSecretValue(name, value) {
  const v = String(value).trim();
  if (v === '' || v === REDACTED || isFlag(v) || redact.isVarRefOnly(v)) return false;
  if (!isSecretName(name)) return redact.isSensitiveKey(String(name)) && looksLikeKey(v) && isCredential(name, v);
  return !(/tokens$/i.test(name) && /^\d+$/.test(v)); // how many
}

/** Up to its end, or to the end of the text it is in. */
function withoutPrivateKeys(text) {
  const begin = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
  let out = '';
  let at = 0;
  for (let m = begin.exec(text); m; m = begin.exec(text)) {
    const from = begin.lastIndex;
    const end = /-----END [A-Z ]{0,40}PRIVATE KEY-----|["'`]|$/g;
    end.lastIndex = from;
    const stop = end.exec(text);
    out += text.slice(at, m.index) + REDACTED;
    at = stop[0].startsWith('-') ? end.lastIndex : stop.index;
    begin.lastIndex = Math.max(at, from);
  }
  return out + text.slice(at);
}

/** What a file must not hold of a request, a collection or a flow. `found`: the credentials it masked, to look for elsewhere. */
function cleaner(includeCredentials) {
  const found = new Set();
  const hide = (value) => {
    const v = String(value);
    if (v === '' || redact.isVarRefOnly(v)) return value;
    note(v);
    return REDACTED;
  };
  const note = (v) => {
    const own = v.replace(/^(?:bearer|basic|token|digest)[ \t]{1,20}/i, '');
    // a plain word is found everywhere
    if (own.length >= 6 && own.length <= 5000 && !PLAIN_WORD.test(own) && !own.includes('{{') && own !== REDACTED) found.add(own);
  };
  /** For the readers of a JSON and of an XML: which names hold a credential, and which of their values is one after all. */
  const judge = () => {
    let last = '';
    let own = '';
    return [
      (name) => { own = name; const yes = isSecretName(name); if (yes) last = name; return yes; },
      (value) => {
        // in "session": { "room": "A12" }, the room goes by its own name; in "token": { "S": "abc" } there is none
        const outer = !isSecretName(own) && own !== last;
        if (outer && !isFlag(value) && !/^\d+$/.test(value) && (/passw|pwd|secret/i.test(last) || (/key|token|credential/i.test(last) && !PLAIN_WORD.test(value)))) { note(value); return false; }
        if (!isSecretValue(/^(?:value|val|raw|text|#text|[SNB]|SS|NS|\$\w{1,20})$/.test(own) ? last : own, value)) return true;
        try { note(String(JSON.parse(`"${value}"`))); } catch { note(value); }
        return false;
      },
    ];
  };
  const pairs = (text) => text.split('&').map((pair) => {
    const at = pair.indexOf('=');
    return at > 0 && isSecretValue(redact.safeDecode(pair.slice(0, at)), redact.safeDecode(pair.slice(at + 1))) ? `${pair.slice(0, at)}=${hide(pair.slice(at + 1))}` : pair;
  }).join('&');
  function address(url) {
    const scheme = (/^[^/?#@]{0,40}\/\//.exec(url) || [''])[0];
    const rest = url.slice(scheme.length);
    const info = rest.split(/[?#]/, 1)[0];
    const at = info.lastIndexOf('@');
    const before = info.slice(0, Math.max(at, 0));
    // "host:3000/users/ada@example.com" has no password; without a scheme, neither has "users/a:b@c"
    const plain = at < 0 || /^[^/:]*(?::(?:\d{1,5}|\{\{[^{}]*\}\}))?\//.test(before) || (!scheme && !/^[^/:]+:[^/]*$/.test(before));
    if (!plain) note(redact.safeDecode(before.slice(before.indexOf(':') + 1)));
    const clean = plain ? url : scheme + redact.redactUrlUserinfo(`//${info}`, false, true).slice(2) + rest.slice(info.length);
    const query = clean.search(/[?#]/);
    return query < 0 ? clean : clean.slice(0, query + 1) + clean.slice(query + 1).split('#').map(pairs).join('#');
  }
  /** A URL, `Bearer abc` or a known kind of key in any text. */
  const spots = (text) => withoutPrivateKeys(text)
    .replace(/[a-z][a-z0-9+.-]{0,20}:\/\/(?:<redacted>|[^\s<>"'`])+/gi, (m) => (m.includes('${') ? m : address(m)))
    .replace(/\b(Bearer|Basic)([ \t]{1,10})([\w.~+/=-]{8,})/gi, (m, scheme, space, value) => (/\d/.test(value) || value.length >= 20 ? `${scheme}${space}${hide(value)}` : m))
    .replace(REF_OR_KEY, (m) => (!m.startsWith('{{') && isKnownKey(m) ? hide(m) : m));
  /** `password = 'abc'`, `token: "abc"`. In a script, a word can be the name of something. */
  const assigned = (text, code) => (code
    ? text.replace(/([\w-]{1,60})(["'`]?\]?\s{0,3}[=:]\s{0,3})(["'`])((?:\\.|(?!\3)[^\\\n]){1,500})\3/g, (m, name, sign, q, value) => (isName(value) || !isSecretValue(name, value) ? m : `${name}${sign}${q}${hide(value)}${q}`))
    : text.replace(/([\w-]{1,60})(["'`]?\s{0,3}(?::=|=|:)\s{0,3})(["'])([^"'\n]{1,500})\3/g, (m, name, sign, q, value) => (isSecretValue(name, value) ? `${name}${sign}${q}${hide(value)}${q}` : m)));
  /** A word, a text put together, or a piece of a regular expression. */
  const isName = (value) => PLAIN_WORD.test(value) || value.includes('${') || /^(?:[([\\]|\.[*+])/.test(value);

  /** A JSON written in a text: \"password\":\"abc\". */
  const escaped = (text) => text.replace(/([\w-]{1,60})(\\["']\s{0,3}:\s{0,3}\\["'])([^"'\\\n]{1,500})(?=\\["'])/g, (m, name, sign, value) => (isSecretValue(name, value) ? name + sign + hide(value) : m));
  /** `.set('token', 'abc')`, `{ key: 'Authorization', value: 'abc' }` */
  const stored = (code) => [
    /(\.(?:set|add|append|setHeader|setRequestHeader)\(\s{0,5}(["'`])([\w.-]{1,60})\2\s{0,5},\s{0,5}(["'`]))((?:\\.|(?!\4)[^\\\n]){1,500})(?=\4)/g,
    /(\b(?:key|name)["']?\s{0,3}:\s{0,3}(["'`])([\w.-]{1,60})\2\s{0,5},\s{0,5}["']?value["']?\s{0,3}:\s{0,3}(["'`]))((?:\\.|(?!\4)[^\\\n]){1,500})(?=\4)/g,
  ].reduce((text, form) => text.replace(form, (m, before, _q, name, _r, value) => (value.includes('${') || !isSecretValue(name, value) ? m : before + hide(value))), code);
  const commands = (text) => text.replace(/(\b(?:PASSWORD|IDENTIFIED\s{1,5}BY)\s{1,5}')([^'\n]{1,500})(?=')/gi, (m, before, value) => before + hide(value));
  /** `Server=h;Password=abc`; and not `password=$1`. */
  const connections = (text) => text.replace(/((?:^|[;\s"'])(?:password|passwd|pwd|pass)=)([^;\s"'&\\]{1,300})/gi, (m, before, value) => (/^(?:\?|[$:]\w{1,60}|\w{1,60}\.\w{1,60})$/.test(value) ? m : before + hide(value)));

  /** `password: abc` or `password=abc` on a line of a body, and the parts of a form written by hand. */
  const lines = (text) => text
    .replace(/^([ \t]{0,40}(?:- )?)([\w.-]{1,60})([ \t]{0,3}[=:][ \t]{0,3})([^\s"'][^\r\n]{0,2000})/gm, (m, before, name, sign, value) => (isSecretValue(name, value) ? before + name + sign + hide(value) : m))
    .replace(/(\bname="([^"\r\n]{1,100})"[^\r\n]{0,200}\r?\n(?:[^\r\n]{1,200}\r?\n){0,3}\r?\n)([^\r\n]{1,2000})/g, (m, before, name, value) => (isSecretValue(name, value) ? before + hide(value) : m));

  /** A body, a query, a value: whatever it is written in, it stays as it is around what is masked. */
  function sent(text, key) {
    const t = text.trim();
    // `{ user(token: $t) { id } }` is GraphQL
    if (/^(?:\{\s*["'}/]|\[)/.test(t)) return connections(escaped(spots(redact.redactJsonLike(text, ...judge()))));
    if (t.startsWith('<')) return spots(redact.redactXmlText(text, ...judge()));
    if (/^[^\s=&]+=[^\n]*$/.test(t)) return connections(spots(pairs(text)));
    return connections(commands(assigned(escaped(spots(key === 'raw' ? lines(text) : text)), false)));
  }
  function plain(text, key) {
    if (includeCredentials || STRUCTURE.has(key)) return text;
    if (CODE.has(key)) return assigned(stored(escaped(redact.redactUrlsInCode(spots(text)))), true);
    if (/(?:url|uri|proxy)$/i.test(key)) return spots(address(text));
    if (AI_TEXTS.has(key)) return spots(redactAnyText(withoutPrivateKeys(text)));
    // the message of a gRPC call is a JSON
    return PROSE.has(key) && text.length <= MAX_SENTENCE && !/^\s*[{[<]/.test(text) ? redactSentence(withoutPrivateKeys(text)) : sent(text, key);
  }
  /** The names a value goes by: a row, a check of a response or of a variable. */
  const namesOf = (o) => [o.key, o.name, str(o.path).split(/[.[\]]/).filter(Boolean).pop(), o.header].filter((n) => typeof n === 'string' && n);

  function walk(v, key, kind, depth, under = []) {
    if (depth > MAX_DEPTH) return undefined;
    if (typeof v === 'string') {
      if (includeCredentials || STRUCTURE.has(key)) return v;
      if (kind === 'auth' && !PLAIN_AUTH.has(key)) return /Url$/.test(key) ? address(v) : hide(v);
      if (kind === 'auth' && key === 'username' && looksLikeKey(v) && !v.includes('{{')) return hide(v);
      return isFieldSecret(key, v) ? hide(v) : plain(v, key);
    }
    if (!v || typeof v !== 'object') return v;
    // the text of a .proto: `string api_key = 1`
    if (key === 'proto') return v;
    const at = HEADERS.has(key) ? 'header' : key === 'auth' ? 'auth' : key === 'query' || key === 'authorizationParams' || key === 'variable' || key === 'urlencoded' || key === 'formdata' ? 'row' : kind;
    if (Array.isArray(v)) return v.filter((x) => !(at === 'auth' && isObject(x) && SESSION.has(x.key))).map((x) => walk(x, key, kind, depth + 1, under)).filter((x) => x !== undefined);
    const names = [...namesOf(v), ...under];
    const secret = v.secret === true || (v.type === 'secret' && v.secret !== false);
    const compared = typeof v.op === 'string';
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === '__proto__' || (at === 'auth' && SESSION.has(k))) continue;
      if (k === 'value' && secret) out[k] = '';
      else if (k === 'value' && names.length > 0 && x !== null && typeof x !== 'object') out[k] = !includeCredentials && isHidden(names, x, v.type === 'header' ? 'header' : at, compared) ? hide(x) : walk(x, 'value', 'row', depth + 1);
      // the saved answer of an AI block, kept in a variable of this name
      else if (k === 'saved' && typeof x === 'string' && v.output !== 'json' && !includeCredentials && isHidden(names, x, at, false)) out[k] = hide(x);
      else if (isSavedJson(v, k)) out[k] = maskAnswer(v.fields, x, (t) => plain(t, k));
      else if (k === 'key' || (k === 'name' && 'value' in v)) out[k] = x;
      // what the cases of a Switch block are compared with: a field of a response, or a variable
      else if (k === 'cases') out[k] = walk(x, k, at, depth + 1, [...namesOf(v), ...(str(v.value).match(/[^{}]{1,200}(?=\}\})/g) ?? [])]);
      else if (k === 'args' && typeof x === 'string' && !includeCredentials && /^\s*auth\b/i.test(str(v.command))) out[k] = /^\s*\[/.test(x) ? x.replace(/"([^"\\]{1,500})"/g, (m, arg) => `"${hide(arg)}"`) : hide(x);
      else if (k === 'command' && !includeCredentials && /^\s*auth\s+\S/i.test(str(x))) out[k] = `AUTH ${hide(x.trim().slice(4).trim())}`;
      else if (k === 'raw' && key === 'url') out[k] = walk(x, 'url', at, depth + 1);
      else out[k] = walk(x, k, at === 'header' || at === 'row' ? 'row' : at, depth + 1);
    }
    return out;
  }
  function isHidden(names, value, kind, compared) {
    if (kind === 'auth') return !PLAIN_AUTH.has(names[0]) || (names[0] === 'username' && looksLikeKey(String(value)) && !String(value).includes('{{'));
    // "token_type is bearer" checks a word
    if (compared && PLAIN_WORD.test(String(value))) return false;
    return names.some((n) => isSecretValue(n, value) || (kind === 'header' && redact.isSensitiveHeader(n) && /^(?:proxy-)?authorization$|^(?:set-)?cookie$/i.test(n) && !redact.isVarRefOnly(String(value)) && String(value) !== ''));
  }
  /** `passphrase`, `clientKey`: a field that says it is a credential. */
  const isFieldSecret = (key, value) => !PLAIN_AUTH.has(key) && !/(?:url|uri)$/i.test(key) && isSecretName(key) && isSecretValue(key, value);

  /** The samples a JSON Schema gives of a property that is a credential. What it describes stays. */
  function schema(node, hidden = false, depth = 0) {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return node;
    if (Array.isArray(node)) return node.map((x) => schema(x, hidden, depth + 1));
    const sample = (x, name) => (typeof x === 'string' ? (hidden || isSecretName(name)) && !PLAIN_WORD.test(x) ? hide(x) : sent(x) : typeof x === 'number' ? (hidden && !isFlag(String(x)) ? hide(x) : x) : Array.isArray(x) ? x.map((y) => sample(y, name)) : isObject(x) ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, sample(y, k)])) : x);
    return Object.fromEntries(Object.entries(node).filter(([k]) => k !== '__proto__').map(([k, x]) => {
      if (['default', 'example', 'examples', 'const', 'enum'].includes(k)) return [k, sample(x, '')];
      if (['properties', 'patternProperties', '$defs', 'definitions'].includes(k) && isObject(x)) return [k, Object.fromEntries(Object.entries(x).filter(([n]) => n !== '__proto__').map(([n, y]) => [n, schema(y, isSecretName(n), depth + 1)]))];
      return [k, typeof x === 'object' ? schema(x, hidden, depth + 1) : k === 'description' && typeof x === 'string' ? plain(x, k) : x];
    }));
  }
  return { clean: (v, key = '') => walk(v, key, '', 0), cleanSchema: (s) => (includeCredentials ? s : { ...s, ...(typeof s.description === 'string' ? { description: plain(s.description, 'description') } : {}), schema: schema(s.schema) }), found };
}

// ─── Writing ─────────────────────────────────────────────────────────────────

const ITEM_FIELDS = ['id', 'name', 'description', 'auth', 'event', 'apilixPendingEvent', 'variable', 'apilix'];
const pickFields = (o, fields) => Object.fromEntries(fields.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

/** Only what is sent is kept of an address: the other parts repeat it. Without it, it is made from them, as the engine does. */
function urlOf(url) {
  if (!isObject(url)) return url;
  if (typeof url.raw === 'string' && url.raw) return pickFields(url, ['raw', 'query', 'variable']);
  const joined = (v, by) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(by) : str(v));
  const encoded = (v) => String(v ?? '').split(/(\{\{[^{}]*\}\})/).map((t, i) => (i % 2 ? t : new URLSearchParams([['', t]]).toString().slice(1).replace(/\+/g, '%20'))).join('');
  const host = joined(url.host, '.');
  if (!host) return url;
  const query = list(url.query).filter((q) => !q.disabled).map((q) => `${encoded(q.key)}=${encoded(q.value)}`).join('&');
  return { raw: `${(str(url.protocol) || 'https').replace('://', '')}://${host}/${joined(url.path, '/').replace(/^\//, '')}${query ? `?${query}` : ''}`, ...pickFields(url, ['query', 'variable']) };
}

/** The values of the variables flagged secret, at any place. */
function addFlagged(v, found, depth = 0) {
  if (!v || typeof v !== 'object' || depth > MAX_DEPTH) return;
  if (typeof v.value === 'string' && v.value && (v.secret === true || (v.type === 'secret' && v.secret !== false))) found.add(v.value);
  for (const x of Object.values(v)) addFlagged(x, found, depth + 1);
}

/** The lines of a script as one text, or the text as lines: a private key stands on several. */
function mapScripts(v, fn, depth = 0) {
  if (!v || typeof v !== 'object' || depth > MAX_DEPTH) return v;
  if (Array.isArray(v)) return v.map((x) => mapScripts(x, fn, depth + 1));
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== '__proto__').map(([k, x]) => [k, k === 'exec' ? fn(x) : mapScripts(x, fn, depth + 1)]));
}
const asText = (exec) => (Array.isArray(exec) ? exec.filter((l) => typeof l === 'string').join('\n') : str(exec));
/** The code of a Script block, also when it waits for a review. */
const codeOfBlock = (d) => [d.script, d.apilixPendingScript, d.apilixPendingImport].filter((s) => typeof s === 'string' && s).join('\n');

/** The collection with these requests only, in their folders. The saved examples are left out: they are responses. */
function prune(collection, wanted) {
  const walk = (items) => list(items).flatMap((item) => {
    if (Array.isArray(item.item)) {
      const inside = walk(item.item);
      return inside.length > 0 ? [{ ...pickFields(item, ITEM_FIELDS), item: inside }] : [];
    }
    return wanted.has(item.id) ? [{ ...pickFields(item, ITEM_FIELDS), request: isObject(item.request) ? { ...item.request, url: urlOf(item.request.url) } : item.request }] : [];
  });
  const info = isObject(collection.info) ? collection.info : {};
  return {
    _id: collection._id,
    info: { ...pickFields(info, ['name', 'description']), schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    ...pickFields(collection, ['auth', 'event', 'apilixPendingEvent', 'variable']),
    item: walk(collection.item),
  };
}

const codeOf = (events) => list(events).map((e) => { const exec = isObject(e.script) ? e.script.exec : ''; return Array.isArray(exec) ? exec.join('\n') : str(exec); });
const testsOf = (events) => codeOf(list(events).filter((e) => e.listen === 'test'));

/** Every request of a collection, in order, with the codes that run with it; `approved`: without those that wait for a review; `tests`: of these, those that run after the response. */
function requestsOf(collection) {
  const out = [];
  const walk = (items, codes, approved, tests) => {
    for (const item of list(items)) {
      const own = [...codes, ...codeOf(item.event), ...codeOf(item.apilixPendingEvent)];
      const live = [...approved, ...codeOf(item.event)];
      const after = [...tests, ...testsOf(item.event)];
      if (Array.isArray(item.item)) walk(item.item, own, live, after);
      else out.push({ id: item.id, name: str(item.name), item, codes: own, approved: live, tests: after });
    }
  };
  walk(collection.item, [...codeOf(collection.event), ...codeOf(collection.apilixPendingEvent)], codeOf(collection.event), testsOf(collection.event));
  return out;
}

/** Does this code run a request that is not named by a text of its own, or that is not in the collection? */
function launchesUnknown(code, requests) {
  for (let at = code.indexOf('executeRequest'); at >= 0; at = code.indexOf('executeRequest', at + 14)) {
    const call = /^executeRequest\s{0,20}\(\s{0,20}(["'`])((?:\\.|(?!\1)[^\\]){0,500})\1\s{0,20}[,)]/.exec(code.slice(at, at + 1200));
    if (!call || (call[1] === '`' && call[2].includes('${')) || !requests.some((r) => r.name === unescaped(call[2]))) return true;
  }
  return false;
}
const unescaped = (text) => text.replace(/\\(["'`\\])/g, '$1');

/** Adds the requests that the scripts run by their name: `apx.executeRequest('Sign in')`. True when a script does not say which. */
function addLaunched(requests, wanted, codes) {
  let unknown = false;
  const read = new Set();
  let next = [...codes, ...requests.filter((r) => wanted.has(r.id)).flatMap((r) => r.codes)];
  while (next.length > 0) {
    const found = [];
    for (const code of next) {
      if (read.has(code) || !code.includes('executeRequest')) continue;
      read.add(code);
      if (launchesUnknown(code, requests)) unknown = true;
      const plain = unescaped(code);
      for (const r of requests) {
        if (!r.name || wanted.has(r.id) || !["'", '"', '`'].some((q) => plain.includes(q + r.name + q))) continue;
        wanted.add(r.id);
        found.push(...r.codes);
      }
    }
    next = found;
  }
  return unknown;
}

function connectionsOf(request) {
  const r = isObject(request) ? request : {};
  return [isObject(r.mongodb) && isObject(r.mongodb.connection) ? r.mongodb.connection.connectionId : '', isObject(r.sql) ? r.sql.connectionId : '', isObject(r.database) ? r.database.connectionId : ''].filter((x) => typeof x === 'string' && x);
}

const countMasked = (file) => { let n = 0; mapTexts(file, (t) => { n += t.split(REDACTED).length - 1; return t; }); return n; };

/**
 * @param {object} flow
 * @param {{ flows?: object[], collections?: object[], environments?: object[], databases?: object[] }} workspace
 * @param {object} [options] `includeRequests` (true by default), `includeCredentials` (false), `secretValues`: the values flagged
 *   secret in the workspace, `schemasOf(collections, scripts)`: the response schemas used by them and by the code of the Script blocks
 * @returns {{ file: object, warnings: string[], masked: number, requests: number }}
 */
function buildFlowPackage(flow, workspace, options = {}) {
  const warnings = [];
  const { flows: called, problems } = subFlows(flow, workspace.flows);
  for (const p of problems) if (p.message.includes('no longer exists')) warnings.push(p.message);
  const flows = [flow, ...called];
  const nodes = flows.flatMap((f) => list(f.nodes));
  const data = (n) => (isObject(n.data) ? n.data : {});

  const wanted = new Map(); // collection id -> request ids
  for (const n of nodes) {
    const { collectionId, requestId } = data(n);
    if ((!sendsRequest(n) && n.type !== 'script') || typeof collectionId !== 'string' || !collectionId) continue;
    if (!wanted.has(collectionId)) wanted.set(collectionId, new Set());
    if (sendsRequest(n) && typeof requestId === 'string') wanted.get(collectionId).add(requestId);
  }
  const collections = [];
  const links = [];
  for (const c of list(workspace.collections)) {
    if (!wanted.has(c._id)) continue;
    const ids = wanted.get(c._id);
    wanted.delete(c._id);
    const all = requestsOf(c);
    const lost = [...ids].filter((x) => !all.some((r) => r.id === x)).length;
    if (lost > 0) warnings.push(`${lost} request${lost === 1 ? '' : 's'} of "${str(isObject(c.info) && c.info.name)}" no longer exist${lost === 1 ? 's' : ''}: the block has to be given another one`);
    if (addLaunched(all, ids, nodes.filter((n) => n.type === 'script' && data(n).collectionId === c._id).map((n) => codeOfBlock(data(n))))) warnings.push(`A script of "${str(isObject(c.info) && c.info.name)}" chooses the request it runs with apx.executeRequest(): only the requests it names are in the file`);
    links.push({ _id: c._id, name: str(isObject(c.info) && c.info.name), requests: all.filter((r) => ids.has(r.id)).map((r) => ({ id: r.id, name: r.name, method: str(isObject(r.item.request) && r.item.request.method) })) });
    collections.push(prune(c, ids));
  }
  if (wanted.size > 0) warnings.push(`${wanted.size} collection${wanted.size === 1 ? '' : 's'} used by the flow no longer exist${wanted.size === 1 ? 's' : ''}`);

  const withRequests = options.includeRequests !== false;
  const environmentIds = new Set(nodes.filter((n) => n.type === 'start').map((n) => data(n).environmentId));
  const used = withRequests ? collections : [];
  const connections = new Set(used.flatMap(requestsOf).flatMap((r) => connectionsOf(r.item.request)));
  const databases = list(workspace.databases).filter((d) => connections.has(d._id)).map((d) => pickFields(d, ['_id', 'name', 'type']));
  const schemas = options.schemasOf ? options.schemasOf(used, nodes.filter((n) => n.type === 'script').map((n) => codeOfBlock(data(n))).filter(Boolean)) : [];
  const content = {
    name: flow.name,
    flows,
    collections: used,
    ...(withRequests ? {} : { links }),
    environments: list(workspace.environments).filter((e) => environmentIds.has(e._id)).map((e) => ({ _id: e._id, name: e.name, values: [] })),
    ...(databases.length > 0 ? { databases } : {}),
  };
  // the secret values first: once a text is cut around a credential, they would not be recognised
  const { clean, cleanSchema, found } = cleaner(options.includeCredentials === true);
  const secrets = new Set(options.secretValues ?? []);
  addFlagged(content, secrets); // those of the folders too
  const known = maskText(secrets);
  const cleaned = clean(mapTexts(mapScripts(content, asText), known));
  const cleanedSchemas = schemas.map((s) => cleanSchema(mapTexts(s, known)));
  const again = maskText(found, true);
  const file = {
    apilixFlowExport: FLOW_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    flow: flow.id,
    ...mapScripts(mapTexts(cleaned, again), (exec) => exec.split('\n')),
    ...(schemas.length > 0 ? { responseSchemas: mapTexts(cleanedSchemas, again) } : {}),
  };
  const common = [...secrets].filter((v) => typeof v === 'string' && v.length >= 4 && isCommon(v));
  let left = false;
  if (common.length > 0) mapTexts(file, (t, key) => { if (!left && !NAMES.has(key)) { const bare = t.replace(new RegExp(`${REF}|\\b(?:get|has|set|unset)\\(\\s{0,3}["'\`][^"'\`]{0,200}`, 'g'), ''); left = common.some((v) => bare.includes(v)); } return t; });
  if (left) warnings.push('The value of a secret variable is a plain word or a short number: it can still be read in a text or an address of this file');
  return { file, warnings, masked: countMasked(file), requests: used.reduce((n, c) => n + requestsOf(c).length, 0) };
}

// ─── Reading ─────────────────────────────────────────────────────────────────

const isFlowPackage = (v) => isObject(v) && v.apilixFlowExport !== undefined;

const rows = (v) => list(v).filter((r) => typeof r.key === 'string').map((r) => (r.value === undefined || typeof r.value === 'string' ? r : { ...r, value: ['number', 'boolean'].includes(typeof r.value) ? String(r.value) : '' }));
const readEvents = (v) => list(v).filter((e) => (e.listen === 'prerequest' || e.listen === 'test') && isObject(e.script)).map((e) => {
  const { exec } = e.script;
  return { listen: e.listen, script: { type: 'text/javascript', exec: Array.isArray(exec) ? exec.filter((l) => typeof l === 'string') : str(exec) } };
});
function readAuth(auth) {
  if (!isObject(auth) || typeof auth.type !== 'string') return undefined;
  return Object.fromEntries(Object.entries(auth).filter(([k, v]) => k === 'type' || isObject(v) || Array.isArray(v)).map(([k, v]) => [k, Array.isArray(v) ? rows(v) : v]));
}
/** What a request, a folder and a collection have in common. */
function readCommon(o) {
  const auth = readAuth(o.auth);
  return {
    ...(typeof o.description === 'string' ? { description: o.description } : {}),
    ...(auth ? { auth } : {}),
    ...(Array.isArray(o.event) ? { event: readEvents(o.event) } : {}),
    // still waiting for a review, for the command line too
    ...(Array.isArray(o.apilixPendingEvent) ? { apilixPendingEvent: readEvents(o.apilixPendingEvent) } : {}),
    ...(Array.isArray(o.variable) ? { variable: rows(o.variable) } : {}),
    ...(isObject(o.apilix) ? { apilix: { ...(Array.isArray(o.apilix.tags) ? { tags: o.apilix.tags.filter((t) => typeof t === 'string') } : {}), ...(Array.isArray(o.apilix.assertions) ? { assertions: list(o.apilix.assertions) } : {}) } } : {}),
  };
}
function readRequest(r) {
  const url = typeof r.url === 'string' ? r.url : isObject(r.url) ? { ...r.url, raw: str(r.url.raw), ...(r.url.query !== undefined ? { query: rows(r.url.query) } : {}), ...(r.url.variable !== undefined ? { variable: rows(r.url.variable) } : {}) } : '';
  const { auth: _auth, url: _url, header, body, description, apilix, method, ...rest } = r;
  void [_auth, _url];
  const auth = readAuth(r.auth);
  const out = { method: str(method) || 'GET', url, header: rows(header) };
  for (const [k, v] of Object.entries(rest)) if (['mongodb', 'grpc', 'sql', 'database', 'requestSettings'].includes(k) ? isObject(v) : k === 'requestType' && typeof v === 'string') out[k] = v;
  if (auth) out.auth = auth;
  if (typeof description === 'string') out.description = description;
  if (isObject(body)) out.body = { ...body, ...(body.raw !== undefined ? { raw: str(body.raw) } : {}), ...(body.urlencoded !== undefined ? { urlencoded: rows(body.urlencoded) } : {}), ...(body.formdata !== undefined ? { formdata: rows(body.formdata) } : {}), ...(body.graphql !== undefined ? { graphql: { query: str(isObject(body.graphql) && body.graphql.query), variables: str(isObject(body.graphql) && body.graphql.variables) } } : {}) };
  if (isObject(apilix) && Array.isArray(apilix.schemaLinks)) out.apilix = { schemaLinks: list(apilix.schemaLinks).filter((l) => typeof l.schemaId === 'string' && typeof l.match === 'string') };
  return out;
}

/**
 * The content of a file, rebuilt.
 * @param {unknown} raw  the parsed JSON
 * @returns {{ flow: object, flows: object[], collections: object[], links: object[], environments: object[], databases: object[], responseSchemas: unknown[], masked: number }}
 * @throws {Error} with a message for the user
 */
function readFlowPackage(raw) {
  if (!isFlowPackage(raw)) throw new Error('This is not a flow file: export the flow from Apilix (Flows, "Export")');
  if (raw.apilixFlowExport !== FLOW_FILE_VERSION) throw new Error('This file was made with a newer version of Apilix');
  const file = mapTexts(raw, (t) => t);
  const flows = readFlows(file.flows);
  if (flows.length === 0) throw new Error('There is no flow in this file');
  if (flows.length > MAX_FLOWS) throw new Error(`A file holds ${MAX_FLOWS} flows at most`);
  const flow = flows.find((f) => f.id === file.flow) || flows[0];

  let count = 0;
  const readItems = (items, depth) => list(items).flatMap((item) => {
    const id = str(item.id);
    const base = { ...(id ? { id } : {}), name: str(item.name) || 'Untitled', ...readCommon(item) };
    if (Array.isArray(item.item)) {
      if (depth >= MAX_FOLDERS) throw new Error(`This file has folders on more than ${MAX_FOLDERS} levels`);
      return [{ ...base, item: readItems(item.item, depth + 1) }];
    }
    if (!isObject(item.request)) return [];
    if (++count > MAX_REQUESTS) throw new Error(`A file holds ${MAX_REQUESTS} requests at most`);
    return [{ ...base, request: readRequest(item.request) }];
  });
  const ids = new Set();
  const once = (v) => list(v).filter((x) => typeof x._id === 'string' && x._id && !ids.has(x._id) && ids.add(x._id));
  const collections = once(file.collections).map((c) => {
    const info = isObject(c.info) ? c.info : {};
    return { _id: c._id, info: { name: str(info.name) || 'Imported requests', ...(typeof info.description === 'string' ? { description: info.description } : {}), schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, ...readCommon(c), item: readItems(c.item, 0) };
  });
  const links = once(file.links).map((l) => ({ _id: l._id, name: str(l.name), requests: list(l.requests).filter((r) => typeof r.id === 'string' && r.id).map((r) => ({ id: r.id, name: str(r.name), method: str(r.method) })) }));
  const named = (v) => list(v).filter((x) => typeof x._id === 'string' && x._id && typeof x.name === 'string');
  return {
    flow, flows, collections, links,
    environments: named(file.environments).map((e) => ({ _id: e._id, name: e.name })),
    databases: named(file.databases).map((d) => ({ _id: d._id, name: d.name, type: str(d.type) })),
    responseSchemas: Array.isArray(file.responseSchemas) ? file.responseSchemas : [],
    masked: countMasked({ flows, collections, schemas: file.responseSchemas }),
  };
}

module.exports = { FLOW_FILE_VERSION, buildFlowPackage, isFlowPackage, readFlowPackage, requestsOf, connectionsOf };
