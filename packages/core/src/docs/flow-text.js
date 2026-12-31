'use strict';

/**
 * The texts of the documentation of a flow: what is a credential in them, and how they are written in Markdown.
 * They are short sentences and descriptions, not the URLs and bodies that doc-redact.js and doc-markdown.js are made for.
 */
const redact = require('./doc-redact');
const { escHtml, escapeKeepingImages } = require('./doc-markdown');

const { REDACTED } = redact;

// ─── Credentials ─────────────────────────────────────────────────────────────

/** Names of a code or a key that is no secret: `postal_code`, `primaryKey`. */
const PLAIN_NAME = /^(?:[a-z]{1,40}[\W_]{0,5})?(?:country|postal|post|zip|status|area|lang|language|locale|currency|product|item|promo|coupon|discount|error|state|region|city|color|colour|primary|foreign|sort|cache|object|row|partition|idempotency)[\W_]{0,5}(?:code|key)$/i;
/** A `code` or a `key` is often one of a list: NOT_FOUND, FR, 200. */
const PLAIN_VALUE = /^(?:[A-Z][A-Z_]{0,40}|[a-z]{1,7}|\d{1,3})$/;

/** Does this value, under this name, look like a credential? */
function isCredential(name, value) {
  const n = String(name).slice(0, 200).trim();
  return redact.isSensitiveName(n) && !PLAIN_NAME.test(n) && !(/^(?:code|key)$/i.test(n) && PLAIN_VALUE.test(value)) && !redact.isVarRefOnly(value);
}

/** Does the text hold a whole JSON? Its `{{variables}}` can stand for anything. */
function isJson(text) {
  const t = text.trim();
  if (!/^(?:\{(?!\{)|\[)/.test(t)) return false;
  try { JSON.parse(t.replace(/\{\{[^{}]{0,200}\}\}/g, '0')); return true; } catch { return false; }
}

/** `text` without quotes nor spaces. */
function redactWord(word) {
  // the Markdown and the punctuation around it stay
  let from = 0;
  let to = word.length;
  while (from < to && '*_(['.includes(word[from])) from++;
  while (to > from && '*_)].,;:'.includes(word[to - 1])) to--;
  let start = word.slice(0, from);
  let core = word.slice(from, to);
  const end = word.slice(to);
  const pair = /^([\w.-]{1,60})=([^&]*)$/.exec(core);
  if (pair) {
    if (pair[2] && isCredential(pair[1], pair[2])) return `${start}${pair[1]}=${REDACTED}${end}`;
    start += `${pair[1]}=`;
    core = pair[2];
  }
  const slashes = core.indexOf('//');
  if (slashes >= 0) {
    // "jdbc:postgresql://", "URL:https://", "[here](https://": the address starts at its last scheme
    const scheme = /[a-z][a-z0-9+.-]{0,30}:$/i.exec(core.slice(Math.max(0, slashes - 32), slashes));
    const at = scheme ? slashes - scheme[0].length : slashes;
    const url = core.slice(at);
    return start + core.slice(0, at) + (url.indexOf('//', 2 + slashes - at) >= 0 ? redact.redactUrlsInText(url, false, true) : redact.redactUrl(url, false, 'prose')) + end;
  }
  if (/[?#@]/.test(core)) return start + redact.redactUrl(core, false, 'prose') + end;
  return start + (core.includes('&') ? redact.redactBodyText(core, false) : core) + end;
}

const AUTH = /\b(?:Bearer|Basic)[ \t]{1,20}[^\s,;"'`<>]+/gi;
/** `Authorization: Token abc`, `curl -u user:abc`, `--password abc`. */
const SCHEME = /\b(Authorization["'`*]{0,3} ?[:=] ?["'`*]{0,3}(?:Token|Digest|ApiKey|Api-Key)[ \t]{1,20})([^\s,;"'`<>]+)/gi;
const USER_OPTION = /((?:^|\s)(?:-u|--user)[ =]["']?[^\s:"'<>]{1,200}:)([^\s"'`<>]+)/g;
const OPTION = /((?:^|\s)--([a-z][\w-]{0,60})[ \t]["']?)([^\s"'`<>-][^\s"'`<>]*)/gi;
/** "password": "abc" in a sentence. */
const JSON_PAIR = /"([^"\\\n]{1,100})"(\s{0,5}:\s{0,5})(?:"((?:[^"\\]|\\.)*)"|(\d{4,}))/g;
/** `password: abc123`: a word with a digit after such a name is taken for the credential, others can be the rest of a sentence. */
const NAMED = /(?<![\w-])([a-z][\w-]{0,60})(["'`*]{0,3} ?[:=] ?["'`*]{0,3})([^\s"'`<>,;]{6,})/gi;

/**
 * A text without what looks like a credential. A password in the middle of a sentence cannot always be told from the words
 * around it: the values that are known to be secret are masked before, wherever they are.
 */
function redactSentence(text) {
  // a variable can have a space in its name: each one is a single word while the text is read
  const refs = [];
  const kept = text.replace(/\{\{[^{}]{0,200}\}\}/g, (ref) => `{{__v${refs.push(ref) - 1}__}}`);
  return redactWords(kept).replace(/\{\{__v(\d{1,9})__\}\}/g, (m, n) => refs[n] ?? m);
}

/** The code of an error more than one that opens something: E1234, ERR-12, P0001. */
const SHORT_CODE = /^[A-Z]{1,8}[-_]?\d{1,5}$/;
/** "the code of the error": said in words. */
const WORDS = /^[A-Za-z]{1,40}(?: [A-Za-z]{1,40}){1,20}$/;
/** What a `code` under one of these is: `error.code`, `country.code`. */
const CODE_OF = /^(?:error|err|fault|failure|reason|status|country|postal|post|zip|area|lang|language|locale|currency|region|city|promo|coupon|discount)s?$/i;
const isCodeOrKey = (name) => /^(?:code|key)$/i.test(name);
/** The same as `isCredential`, for what is read in a response. `parent`: the name it stands under, `error` for `error.code`. */
function isCredentialIn(name, value, parent = '') {
  if (!isCredential(name, value)) return false;
  return !(isCodeOrKey(name) && (SHORT_CODE.test(value) || WORDS.test(value) || (/^code$/i.test(name) && CODE_OF.test(parent))));
}

/** Without the private keys (PEM) in it, each up to its end, or to the end of the text it is in. */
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

const LABEL = /^(?:name|key|header|field|param|parameter)$/i;
const VALUE = /^(?:value|val)$/i;
const MAX_LABELS = 20;
const MAX_NESTED = 3; // a JSON in a text of a JSON...

/**
 * The texts of a JSON, or of the beginning of one: each read as a sentence or as a JSON, and the value of a row by its
 * label (`{ "name": "X-Api-Key", "value": "abc" }`). One pass; what is not changed stays as it was written.
 */
function redactJsonTexts(text, depth, parent = '') {
  if (typeof text !== 'string') return '';
  const edits = new Map(); // where they begin: one by the label of a row takes the place of the one of its text
  const hide = ({ from, to }) => edits.set(from, [to, `"${REDACTED}"`]);
  const newRow = (under = '', above = '') => ({ under, above, prop: null, labels: [], values: [] });
  // the objects and the lists it is in. A list goes by the name it stands under: `"value": ["a", "b"]`
  const root = newRow();
  const stack = [root];
  const nameOver = (top) => top.prop || (top === root || top.row === root ? parent : '');
  const close = ({ labels, values }) => {
    if (values.length > 0) {
      // only those that name a credential, once each: `{ "name": […], "value": […] }` can be long
      const names = [...new Set(labels.filter((l) => isCredential(l.text, 'x-0')).map((l) => l.text))];
      for (const v of values) if (names.length > MAX_LABELS || names.some((name) => isCredentialIn(name, v.text))) hide(v);
    }
    // `{ "key": "secret_9f8a" }` without a value beside it is a key, not a label
    if (values.length === 0) for (const l of labels) if (isCredentialIn(l.name, l.text)) hide(l);
  };
  /** A text or a number under the current name. */
  const note = (from, to, content) => {
    const top = stack[stack.length - 1];
    const { row, prop } = top.row ? top : { row: top, prop: top.prop };
    if (prop === null) return;
    if (/^code$/i.test(prop) && isCredentialIn(prop, content, row.under)) { hide({ from, to }); return; }
    // `{ "code": { "value": "4/0AX" } }`
    if (VALUE.test(prop) && /^code$/i.test(row.under) && isCredentialIn(row.under, content, row.above)) { hide({ from, to }); return; }
    if (VALUE.test(prop)) row.values.push({ from, to, text: content });
    else if (LABEL.test(prop)) row.labels.push({ name: prop, from, to, text: content });
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = stack[stack.length - 1];
    if (c === '{') stack.push(newRow(nameOver(top), top.under || ''));
    else if (c === '[') stack.push(top.row ? { row: top.row, prop: top.prop } : { row: top, prop: top.prop });
    else if (c === '}' && !top.row) { close(top); if (stack.length > 1) stack.pop(); else stack[0] = newRow(); } else if (c === ']' && top.row) stack.pop();
    else if (c === ',' && !top.row) top.prop = null;
    else if (/[\d-]/.test(c)) {
      const from = i;
      while (i + 1 < text.length && /[\w.+-]/.test(text[i + 1])) i++;
      note(from, i + 1, text.slice(from, i + 1));
    }
    if (c !== '"') continue;
    let end = i + 1;
    while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
    const cut = end >= text.length;
    let content = text.slice(i + 1, Math.min(end, text.length));
    try { content = JSON.parse(`"${content}"`); } catch { /* cut, or not quite a JSON: as it is written */ }
    let after = end + 1;
    while (after < text.length && /\s/.test(text[after])) after++;
    if (!cut && text[after] === ':' && !top.row) { top.prop = content; i = after; continue; }
    const to = cut ? text.length : end + 1;
    note(i, to, content);
    // nothing to find in a plain word
    if (content.length >= 6 && !edits.has(i) && /[\s:=@/"'\\-]/.test(content)) {
      const read = depth < MAX_NESTED ? redactAnyText(content, depth + 1) : redactSentence(content);
      const clean = content.includes('\n') && !readsAsJson(content) ? maskLines(read) : read; // a YAML, a log
      if (clean !== content) edits.set(i, [to, cut ? JSON.stringify(clean).slice(0, -1) : JSON.stringify(clean)]);
    }
    i = to - 1;
  }
  for (const row of stack) if (!row.row) close(row); // those of a JSON that was cut
  let out = '';
  let last = 0;
  for (const [from, [to, by]] of [...edits].sort((a, b) => a[0] - b[0])) { out += text.slice(last, from) + by; last = to; }
  return out + text.slice(last);
}

/** A JSON, or the beginning of one that was cut; not a sentence that begins with "[Ticket]" or "{{name}}". */
function readsAsJson(text) {
  if (!/^\s*[{[]/.test(text)) return false;
  if (/^[\s[]*\{\s*"/.test(text)) return true;
  try { JSON.parse(text); return true; } catch { return false; }
}

/** Where the JSON objects of a sentence stand ("Sort this: {…}"), one that is cut to the end of the text. One pass. */
function objectsIn(text) {
  if (typeof text !== 'string') return [];
  const found = [];
  const start = /\{\s*"/g;
  for (let hit = start.exec(text); hit; hit = start.exec(text)) {
    let depth = 0;
    let i = hit.index;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === '"') { i++; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; } else if (c === '{') depth++; else if (c === '}' && --depth === 0) break;
    }
    const end = Math.min(i + 1, text.length);
    found.push([hit.index, end]);
    start.lastIndex = end;
  }
  return found;
}

/** `<password><value>abc</value></password>`: every text of an element that has the name of a credential. One pass. */
function maskElements(text) {
  const tags = /<(\/?)([A-Za-z_][\w.:-]{0,100})(?=[\s/>])([^<>]*)>/g;
  let out = '';
  let last = 0;
  let open = null; // the outermost of these elements: { name, label, depth, texts }
  const closed = new Map(); // where each name is closed for the last time: an element that is not has no end
  for (const m of text.matchAll(/<\/([A-Za-z_][\w.:-]{0,100})\s{0,20}>/g)) closed.set(m[1], m.index);
  let from = 0; // where the text before the next tag begins
  for (let tag = tags.exec(text); tag; tag = tags.exec(text)) {
    const [all, closing, name, rest] = tag;
    if (name === 'redacted') continue; // our own mark
    if (open) {
      if (text.slice(from, tag.index).trim() !== '') open.texts.push([from, tag.index]);
      if (name === open.name && !rest.endsWith('/')) open.depth += closing ? -1 : 1;
      if (open.depth === 0) {
        for (const [a, b] of open.texts) { const value = text.slice(a, b); if (isCredentialIn(open.label, value.trim()) && value.trim() !== REDACTED) { out += text.slice(last, a) + REDACTED; last = b; } }
        open = null;
      }
    } else if (!closing && !rest.endsWith('/') && closed.get(name) > tag.index) {
      // `<code>` is a piece of program in an HTML; `<param name="password">abc</param>` goes by its label
      const own = name.split(':').pop();
      const label = !/^code$/i.test(own) && isCredential(own, 'x-0') ? own : rest.includes('=') ? labelOf(rest) : null;
      if (label !== null) open = { name, label, depth: 1, texts: [] };
    }
    from = tag.index + all.length;
  }
  return out + text.slice(last);
}

function byParts(text, depth) {
  const objects = depth >= MAX_NESTED ? [] : objectsIn(text);
  if (/^\s*<(?!redacted>)/.test(text)) {
    // an XML or an HTML is read as a whole, after the JSON it holds
    let whole = '';
    let at = 0;
    for (const [from, to] of objects) { whole += text.slice(at, from) + redactAnyText(text.slice(from, to), depth + 1); at = to; }
    const rows = maskAttributes(whole + text.slice(at))
      .replace(XML_ROW, (m, tag, name, space, box, value) => (isCredentialIn(name.trim(), value.trim()) ? `<${tag}>${name}</${tag}>${space}<${box}>${REDACTED}</${box}>` : m));
    return redactSentence(maskElements(rows));
  }
  let out = '';
  let last = 0;
  for (const [from, to] of objects) { out += redactSentence(text.slice(last, from)) + redactAnyText(text.slice(from, to), depth + 1); last = to; }
  return out + redactSentence(text.slice(last));
}

/**
 * A text of any kind (a sentence, a JSON or a part of one, XML) without its credentials, the rest as it was written: the
 * words of a sentence, and the digits of a long id, are left alone.
 */
function redactAnyText(text, depth = 0, parent = '') {
  if (!readsAsJson(text)) return byParts(text, depth);
  let last = ''; // the name the value that is asked about stands under
  const names = (name) => { const yes = redact.isSensitiveName(name) && !PLAIN_NAME.test(name); if (yes) last = name; return yes; };
  // in `{ "key": "X-Api-Key", "value": … }` the key is a label: the row is read below
  // so is a `code`, by what it stands under
  const keep = (value) => /^code$/i.test(last) || (LABEL.test(last) && redact.isSensitiveName(value)) || !isCredentialIn(last, value);
  return redactJsonTexts(redact.redactJsonLike(text, names, keep), depth, parent);
}

/** The name of a setting, not the beginning of a sentence ("Question about my password: …"). */
const SETTING = /^(?:[\w.-]+|(?:api|access|secret|private|client|auth|session|refresh|bearer) (?:key|token|password|secret))$/i;
const EMPTY = /^(?:null|~|none|true|false)$/i;
/**
 * `password: supersecret` or `password = supersecret` alone on its line, in a YAML, an INI or a log: what is there is the
 * credential, whatever it looks like. So are the lines further in than a `password: |` or a `password:`.
 */
function maskLines(text, parent = '') {
  if (typeof text !== 'string') return '';
  let under = null; // of such a line: { indent, block }
  const parents = []; // the names that lead to a line: `error:` for the `code:` in it
  return text.split('\n').map((line) => {
    const indent = line.length - line.trimStart().length;
    if (under !== null && line.trim() !== '') {
      const item = line.startsWith('- ', indent);
      if (indent > under.indent || (!under.block && indent === under.indent && item)) {
        if (under.block) return `${line.slice(0, indent)}${REDACTED}`;
        const at = line.indexOf(': ');
        const from = at >= 0 ? at + 2 : item ? indent + 2 : indent;
        const value = line.slice(from).trim();
        // more than a word is a sentence under a title
        return value === '' || value.endsWith(':') || /\s/.test(value) || EMPTY.test(value) ? line : `${line.slice(0, from)}${REDACTED}`;
      }
      under = null;
    }
    const at = line.slice(0, 101).search(/[:=]/);
    if (at < 1 || (line[at] === ':' && at + 1 < line.length && !/\s/.test(line[at + 1]))) return line;
    const label = line.slice(0, at).trim().replace(/^- */, '');
    const name = label.replace(/^(["'])(.*)\1$/, '$2');
    if (!SETTING.test(name)) return line;
    const value = line.slice(at + 1).trim();
    // a line of a JSON: it is read as one
    if (EMPTY.test(value) || (label !== name && /^["']|,$/.test(value))) return line;
    while (parents.length > 0 && parents[parents.length - 1].indent >= indent) parents.pop();
    if (value === '' || /^[|>][+-]?\d?[+-]?$/.test(value)) {
      if (line[at] === ':' && !isCodeOrKey(name) && isCredential(name, 'x-0')) under = { indent, block: value !== '' };
      else parents.push({ indent, name });
      return line;
    }
    return !/^[[{&*]/.test(value) && isCredentialIn(name, value, parents.length > 0 ? parents[parents.length - 1].name : parent) ? `${line.slice(0, at + 1)} ${REDACTED}` : line;
  }).join('\n');
}

/** What was received, a body or a part of one (`parent`: the name it stood under): `redactAnyText`, and line by line when it is no JSON. */
const redactReceived = (text, parent = '') => (readsAsJson(text) ? redactAnyText(text, 0, parent) : maskLines(redactAnyText(text), parent));

/** `'password': 'abc'`, `{password: "abc"}`: as Python and JavaScript write it. */
const QUOTED_PAIR = /(?:(["'])([^"'\\\n]{1,100})\1|(?<=[{,]\s{0,20})([A-Za-z_$][\w$-]{0,60}))(\s{0,5}:\s{0,5})(["'])((?:(?!\5)[^\\\n]|\\.){1,2000})\5/g;
/** `Server=h;Password=abc;` */
const IN_CONNECTION = /(;\s{0,3})([A-Za-z][\w-]{0,40})(\s{0,3}=\s{0,3})([^;"'<>\s]{1,300})/g;
const FIRST_IN_CONNECTION = /(^|[\s"'])([A-Za-z][\w-]{0,40})(=)([^;"'<>\s]{1,300})(?=;)/g;
/** `curl -H 'X-Api-Key: abc'` */
const HEADER_OPTION = /(\s(?:-H|--header)[ =]{1,3}(["']))([A-Za-z][\w-]{0,60})(:\s{0,3})([^"'\n<]{1,2000})(?=\2)/g;
/** `<name>password</name><value>abc</value>`. */
const XML_ROW = /<(name|key|header|field|param|parameter)>([^<>]{1,200})<\/\1>(\s{0,200})<(value|val)>([^<>]{1,20000})<\/\4>/gi;
/** `<add key="password" value="abc"/>`, `<meta content="abc" name="csrf-token">`: in any order. */
const XML_ATTRIBUTE = /([\w:.-]{1,60})(\s{0,3}=\s{0,3})("[^"]*"|'[^']*')/g;
const labelOf = (attributes) => {
  for (const [, name, , quoted] of attributes.matchAll(XML_ATTRIBUTE)) if (/^(?:name|key|property)$/i.test(name) && isCredential(quoted.slice(1, -1).trim(), 'x-0')) return quoted.slice(1, -1).trim();
  return null;
};
const maskAttributes = (text) => text.replace(/<([A-Za-z_][\w.:-]{0,100})(\s[^<>]*)>/g, (m, tag, attributes) => {
  const label = labelOf(attributes);
  // `password="abc"`; a `key` is most often a label
  const own = (name) => !isCodeOrKey(name) && name.split(':').pop();
  return `<${tag}${attributes.replace(XML_ATTRIBUTE, (all, name, sign, quoted) => ((label !== null && /^(?:value|val|content)$/i.test(name) && isCredentialIn(label, quoted.slice(1, -1))) || (own(name) && quoted.length > 2 && isCredentialIn(own(name), quoted.slice(1, -1))) ? `${name}${sign}${quoted[0]}${REDACTED}${quoted[0]}` : all))}>`;
});

const literalPart = (value) => value.replace(/\{\{[^{}]*\}\}/g, '');

function redactWords(text) {
  const whole = isJson(text) || (/^\s*</.test(text) && text.includes('</')) ? redact.redactBodyText(text, false) : text;
  return whole
    .replace(JSON_PAIR, (m, name, sign, value, number) => (isCredential(name, value ?? number) && (value ?? number) !== REDACTED ? `"${name}"${sign}"${REDACTED}"` : m))
    .replace(QUOTED_PAIR, (m, q, quoted, bare, sign, q2, value) => { const name = quoted ?? bare; return !/^code$/i.test(name) && isCredentialIn(name, value) && value !== REDACTED ? `${m.slice(0, m.length - value.length - 1)}${REDACTED}${q2}` : m; })
    .replace(IN_CONNECTION, (m, before, name, sign, value) => (isCredential(name, value) ? `${before}${name}${sign}${REDACTED}` : m))
    .replace(FIRST_IN_CONNECTION, (m, before, name, sign, value) => (isCredential(name, value) ? `${before}${name}${sign}${REDACTED}` : m))
    .replace(HEADER_OPTION, (m, before, q, name, sign, value) => (isCredential(name, value) ? `${before}${name}${sign}${REDACTED}` : m))
    .replace(SCHEME, (m, before, value) => (redact.isVarRefOnly(value) ? m : before + REDACTED))
    .replace(USER_OPTION, (m, before, value) => (redact.isVarRefOnly(value) ? m : before + REDACTED))
    .replace(OPTION, (m, before, name, value) => (isCredential(name, value) ? before + REDACTED : m))
    .replace(AUTH, (m) => redact.redactUrlsInText(m, false, true))
    .split(/([\s"'`<>]+)/).map((word, i) => (i % 2 ? word : redactWord(word))).join('')
    .replace(NAMED, (m, name, sign, value) => (/\d/.test(literalPart(value)) && !value.includes('//') && isCredential(name, value) ? `${name}${sign}${REDACTED}` : m));
}

// ─── Markdown ────────────────────────────────────────────────────────────────

const LINE_END = /\r\n?|\n/;

/**
 * Reads a Markdown text line by line: is this line in a code fence?
 * Not sure for a fence that is indented or in a list or a quote (see `prose`).
 */
function fenceReader() {
  let open = null;
  let before = ''; // the line before this one
  const read = (line) => {
    const paragraph = before.trim() !== '';
    before = open || /^ {0,3}(?:#|[-*+] |\d{1,9}[.)] )/.test(line) ? '' : line; // what goes on in the next line is a paragraph
    const indent = /^ */.exec(line)[0].length;
    let body = line.slice(indent);
    if (open) {
      if (open.item && body.trim() !== '' && indent < open.at) open = null; // the end of the list item ends its fence
      else {
        const end = /^(`{3,}|~{3,})[ \t]*$/.exec(body);
        if (end && end[1][0] === open.mark[0] && end[1].length >= open.mark.length && indent <= open.at + 3) open = null;
        return true;
      }
    }
    if (indent > 3) return false;
    const item = /^(?:[-*+]|\d{1,9}[.)]) {1,4}(?=[^ ])/.exec(body);
    if (item && paragraph && /^\d/.test(body) && !/^0*1[.)]/.test(body)) return false; // only a list that starts at 1 cuts a paragraph
    if (item) body = body.slice(item[0].length);
    const start = /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(body);
    if (start) { open = { mark: start[1] || start[2], item: !!item, at: item ? indent + item[0].length : 0, indent: item ? indent + item[0].length : indent }; before = ''; }
    return !!start;
  };
  return { read, open: () => open };
}

/** Is there a fence that readers do not all see in the same place? Those at the start of a line, with nothing odd on it, are sure. */
const doubtfulFences = (lines) => lines.some((line) => /`{3}|~{3}/.test(line) && !/^(?:`{3,}|~{3,})[^`~]*$/.test(line));

/** Where the spans of a text are not sure, one with a tag in it is written as HTML: read as code or not, the tag stays a text. */
const codeSpan = (span) => (/<[a-z/!?]/i.test(span) ? `<code>${escHtml(span.slice(1, -1)).replace(/[*_[\]\\]/g, (c) => `&#${c.charCodeAt(0)};`)}</code>` : span);

/**
 * Escape the HTML of a Markdown text. A code keeps its text as it is when every reader sees it as code. In doubt (a fence
 * in a list, for instance) its tags are escaped, which shows in the code but cannot run.
 */
function flowProse(text) {
  const raw = String(text == null ? '' : text).split(LINE_END);
  if (doubtfulFences(raw)) return raw.join('\n').replace(/<(?=[a-z/!?])/gi, '&lt;');
  const fences = fenceReader();
  const lines = raw.map((line) => { const inside = !!fences.open(); const code = fences.read(line); return { line, starts: code && !inside, code: code && (inside || !line.includes('<')) }; });
  // spans that all end on their line cannot be read in another way, but in a table: they stay as they are written
  const plain = lines.every(({ line, code }) => code || (!/``|\\`/.test(line) && !(line.includes('|') && line.includes('<')) && line.split('`').length % 2 === 1));
  return lines
    // a blank line before a fence: some readers take it for the text of a title when a "-" comes after
    .map(({ line, starts, code }, at) => (starts && at > 0 && lines[at - 1].line !== '' ? '\n' : '') + (code ? line : line.split(/(`[^`]*`)/).map((part, i) => (i % 2 ? (plain ? part : codeSpan(part)) : escapeKeepingImages(part))).join('')))
    .join('\n');
}

/** A text whose last code fence is closed: what comes after it is not code. */
function closed(text) {
  const fences = fenceReader();
  for (const line of text.split(LINE_END)) fences.read(line);
  return fences.open() ? `${text}\n${' '.repeat(fences.open().indent)}${fences.open().mark}` : text;
}

module.exports = { isCredential, isCredentialIn, redactSentence, redactAnyText, redactReceived, withoutPrivateKeys, flowProse, closed };
