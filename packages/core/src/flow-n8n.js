'use strict';

// A flow as a workflow of n8n (https://n8n.io), to paste or import there. One way: nothing reads an n8n workflow back.
// It starts from a flow file (see flow-package.js), so that what is masked there is masked here.
//
// n8n passes items from node to node and has no variables that a workflow can change: a {{variable}} becomes an
// expression that reads the node which gave it its value (`reader` below). Every node runs for one item only
// (`executeOnce`), as a block does. What has no equivalent is not left out silently: `notes` says it, on the canvas too.
//
// The flow and its requests are untrusted, and n8n runs what stands between {{ }}: every text goes through `emit` or
// `code`, where the braces of a text are never those of an expression. Pure functions, no Node API: the client shares them.

const { checkFlow, nodeLabel, outputsOf } = require('./flow-model');
const { requestsOf } = require('./flow-package');
const { applyInheritedAuth } = require('./inherit-auth');
const { sanitizeAssertions, describeAssertion, parsePath } = require('./assertions');

const MAX_N8N_NODES = 1000; // with those of the flows it runs, each time it runs them
const MAX_N8N_CHARS = 5e6;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const REDACTED = '<redacted>';
const COLUMN = 240;
const ROW = 180;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const quoted = (v, max = 80) => `"${v.length > max ? `${v.slice(0, max)}…` : v}"`;

// ─── Texts and expressions ───────────────────────────────────────────────────

/** A text in the code of an expression. No brace is written as such: n8n looks for the end of the expression first. */
const literal = (text) => JSON.stringify(text).replace(/[{}\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The texts and the {{names}} of a template, as variable-resolver.js reads them: `[{ text } | { name }]`. */
function partsOf(template) {
  const parts = [];
  let last = 0;
  let close = -1;
  for (let i = template.indexOf('{{'); i !== -1;) {
    if (close < i + 2) close = template.indexOf('}', i + 2);
    if (close === -1) break;
    if (close > i + 2 && template[close + 1] === '}') {
      if (i > last) parts.push({ text: template.slice(last, i) });
      parts.push({ name: template.slice(i + 2, close).trim(), raw: template.slice(i, close + 2) });
      last = close + 2;
      i = template.indexOf('{{', last);
    } else i = template.indexOf('{{', i + 1);
  }
  if (last < template.length) parts.push({ text: template.slice(last) });
  return parts;
}

/** `$guid`, `$randomInt(1,5)`...: the code that makes one, or null. */
function dynamicCode(name) {
  const call = /^\$(\w{1,30})(?:\(([^)]{0,2000})\))?$/.exec(name);
  if (!call) return null;
  const args = call[2] === undefined ? [] : call[2].split(',').map((s) => s.trim());
  const n = (i, fallback) => (Number.isFinite(parseFloat(args[i])) ? parseFloat(args[i]) : fallback);
  if (call[1] === 'randomInt') return `Math.floor(Math.random() * ${Math.trunc(n(1, 9999)) - Math.trunc(n(0, 0)) + 1}) + ${Math.trunc(n(0, 0))}`;
  if (call[1] === 'randomFloat' && call[2] !== undefined) return `(Math.random() * ${n(1, 1) - n(0, 0)} + ${n(0, 0)}).toFixed(2)`;
  if (call[1] === 'randomItem' && call[2] !== undefined) return `[${args.map(literal).join(', ')}][Math.floor(Math.random() * ${args.length})]`;
  if (call[2] !== undefined) return null;
  if (call[1] === 'timestamp') return 'Date.now()';
  if (call[1] === 'isoTimestamp' || call[1] === 'isoDate') return 'new Date().toISOString()';
  if (call[1] === 'guid' || call[1] === 'uuid') return `"xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".split("").map(c => c === "x" ? Math.floor(Math.random() * 16).toString(16) : c).join("")`;
  return null;
}

/** A template as a value of a node: itself, or an expression (n8n: a value that starts with "="). */
function emit(template, read) {
  const parts = partsOf(template).map((p) => (p.name === undefined ? p : { code: read(p.name, p.raw) }));
  if (parts.every((p) => p.code === undefined)) return template.startsWith('=') || template.includes('{{') ? `={{ ${literal(template)} }}` : template;
  if (parts.length === 1) return `={{ ${parts[0].code} }}`;
  const plain = parts.every((p, i) => p.code !== undefined || (!p.text.includes('{{') && !(parts[i + 1] && /[{\\]$/.test(p.text))));
  if (plain) return `=${parts.map((p) => (p.code === undefined ? p.text : `{{ ${p.code} }}`)).join('')}`;
  return `={{ ${parts.map((p) => (p.code === undefined ? literal(p.text) : `(${p.code})`)).join(' + ')} }}`;
}

/** A template in code. */
const code = (template, read) => partsOf(template).map((p) => (p.name === undefined ? literal(p.text) : `(${read(p.name, p.raw)})`)).join(' + ') || '""';

/** `.a[0]["b c"]`, for steps that come from parsePath. */
function access(steps) {
  if (steps.some((s) => s === '__proto__' || s === 'constructor' || s === 'prototype')) return null;
  return steps.map((s) => (typeof s === 'number' ? `?.[${s}]` : /^[A-Za-z_]\w{0,99}$/.test(s) ? `?.${s}` : `?.[${literal(s)}]`)).join('');
}
/** A variable in the item of a node; `from` is empty for the item that arrives. */
const field = (from, name) => `${from ? `${from}.json` : '$json'}${/^[A-Za-z_]\w{0,99}$/.test(name) ? `.${name}` : `[${literal(name)}]`}`;

// ─── One flow ────────────────────────────────────────────────────────────────

/**
 * @param {object} raw  the flow as it is stored
 * @param {object} all  what the flows share: `{ flows, requests, collections, note(block, text, kind), count, depth }`
 */
function convertFlow(raw, all, isMain) {
  const { flow } = checkFlow(raw);
  if (!flow) throw new Error('This flow was made with a newer version of Apilix');
  const blocks = new Map(flow.nodes.map((n) => [n.id, n]));
  const links = new Map(flow.edges.map((e) => [`${e.out} ${e.from}`, e.to]));
  const next = (block, out) => blocks.get(links.get(`${out} ${block.id}`));
  const nodes = [];
  const names = new Set();
  const wires = []; // { from, out, to, in }
  const prefix = isMain ? '' : `${flow.name}: `;
  const note = (block, text, kind = 'todo') => all.note(block ? prefix + nodeLabel(block) : prefix.slice(0, -2), text, kind);

  // ── nodes and links ──
  /** `writes`: the variables it gives a value to (`{ [name]: expression }`), `responses`: the blocks whose response it is. */
  function add(name, type, typeVersion, parameters, more = {}) {
    if (++all.count > MAX_N8N_NODES) throw new Error(`This flow makes more than ${MAX_N8N_NODES} nodes in n8n`);
    const base = name.replace(/[^\p{L}\p{N} .,:;?!()+/_#&-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Block';
    let own = base;
    for (let i = 2; names.has(own.toLowerCase()); i++) own = `${base} ${i}`;
    names.add(own.toLowerCase());
    const { writes = {}, response, params: _p, ...settings } = more;
    void _p;
    const node = { name: own, type: `n8n-nodes-base.${type}`, typeVersion, parameters, settings: { executeOnce: true, ...settings }, writes, response, index: nodes.length };
    nodes.push(node);
    return node;
  }
  /** `to`: where to enter a node, or `{ lazy }`, a link followed once all the nodes of the block are there. */
  const wire = (from, output, to) => { if (from && to) wires.push({ from, out: output, to }); };
  const at = (node, input = 0) => ({ node, in: input });

  // ── where a value comes from ──
  // once all is linked: of each node, those that lead to it, and those it leads to
  const into = new Map();
  const out = new Map();
  const reachCache = new Map();
  function reaches(from) {
    if (!reachCache.has(from)) {
      const seen = new Set();
      const todo = [from];
      while (todo.length > 0) { const n = todo.pop(); for (const w of out.get(n) || []) if (!seen.has(w)) { seen.add(w); todo.push(w); } }
      reachCache.set(from, seen);
    }
    return reachCache.get(from);
  }
  /** The nodes that `gives` finds before `node`, the one that ran last first, as far as the links say it. */
  function givers(node, gives) {
    const found = [];
    const seen = new Set([node]);
    let open = false; // a path from the start without any
    let level = [node];
    while (level.length > 0) {
      const before = [];
      for (const n of level) {
        const from = into.get(n) || [];
        if (from.length === 0) open = true;
        for (const f of from) {
          if (seen.has(f)) { if (f === node && gives(f) !== undefined && !found.includes(f)) found.push(f); continue; }
          seen.add(f);
          if (gives(f) !== undefined) found.push(f); else before.push(f);
        }
      }
      level = before;
    }
    const later = (a, b) => reaches(a).has(b) && !reaches(b).has(a);
    const sorted = [];
    for (const f of found) { const i = sorted.findIndex((g) => later(g, f)); if (i < 0) sorted.push(f); else sorted.splice(i, 0, f); }
    return { found: sorted, open };
  }
  /** Code that reads what the last of these nodes gave. */
  function latest({ found, open }, gives, fallback) {
    let text = open || found.length === 0 ? fallback : undefined;
    for (const f of [...found].reverse()) text = text === undefined ? gives(f) : `$(${literal(f.name)}).isExecuted ? ${gives(f)} : ${text}`;
    return found.length > 1 || (found.length === 1 && open) ? `(${text})` : text;
  }
  const several = new Set();
  /** Reads `{{name}}` for one node. `collectionId`: of the request, whose variables come first. */
  const reader = (node, block, collectionId) => (name, asWritten) => {
    if (/[{}]/.test(name)) return literal(asWritten || name);
    if (name.startsWith('$')) {
      const made = dynamicCode(name);
      if (made) return made;
      note(block, `{{${name}}} has no equivalent: it is left as it is`);
      return literal(asWritten === undefined ? `{{${name}}}` : asWritten);
    }
    const gives = (n) => (Object.prototype.hasOwnProperty.call(n.writes, name) ? n.writes[name] : n.writesUnder && name.startsWith(n.writesUnder) ? n.reads(name) : undefined);
    const sources = givers(node, gives);
    if (sources.found.length > 1 && !several.has(name)) { several.add(name); note(null, `The variable "${name}" is given a value in several places: check the expressions that read it`, 'check'); }
    const value = valueFor(name, collectionId);
    return sources.found.length === 0 || sources.open ? latest(sources, gives, value(node)) : latest(sources, gives);
  };
  /** The code that reads the response of a block, or the last one. */
  const responseOf = (node, blockId) => {
    const gives = (n) => (n.response !== undefined && (!blockId || n.response === blockId) ? `$(${literal(n.name)}).last().json` : undefined);
    return latest(givers(node, gives), gives, '({})');
  };

  // ── the values the flow starts with ──
  /** That of the variables of the blocks that send nothing. */
  const firstCollection = (flow.nodes.find((n) => n.data.collectionId) || { data: {} }).data.collectionId || '';
  const start = flow.nodes.find((n) => n.type === 'start');
  if (!start) throw new Error('The flow has no Start block');
  const trigger = isMain ? add('Start', 'manualTrigger', 1, {}) : add('Start', 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
  const values = add('Values', 'set', 3.4, () => ({ assignments: { assignments: [...known.values()].map((v, i) => ({ id: `v${i + 1}`, name: v.key, value: v.value(), type: 'string' })) }, options: { dotNotation: false } }));
  wire(trigger, 0, at(values));
  const known = new Map(); // key -> { key, value() }
  const ownValue = (key) => field(`$(${literal(values.name)}).last()`, key);
  const inputs = new Map(start.data.inputs.map((i) => [i.name, i.value]));
  const plainRead = (trail) => (name, asWritten) => {
    if (name.startsWith('$')) return dynamicCode(name) || literal(asWritten);
    if (trail.includes(name)) return '""';
    const at = lookup(name, firstCollection);
    return at === undefined ? literal(asWritten) : code(at, plainRead([...trail, name]));
  };
  for (const [name, value] of inputs) {
    known.set(name, { key: name, value: () => (isMain ? emit(value, plainRead([name])) : `={{ ${field('', name)} ?? ${code(value, plainRead([name]))} }}`) });
    values.writes[name] = ownValue(name);
  }
  function lookup(name, collectionId) {
    const own = all.collections.find((c) => c._id === collectionId);
    const row = list(own && own.variable).filter((v) => v.key === name && !v.disabled).pop();
    return row ? str(row.value) : undefined;
  }
  /** A variable no block gives: from the collection, or to fill in. */
  function valueFor(name, collectionId) {
    return () => {
      const using = [collectionId, ...all.collections.map((c) => c._id)].filter(Boolean);
      const from = using.find((id) => lookup(name, id) !== undefined);
      const value = from === undefined ? '' : lookup(name, from);
      const other = known.get(name);
      const key = other && other.text !== undefined && other.text !== value ? `${name} (${(all.collections.find((c) => c._id === from) || {}).name || 'other'})` : name;
      if (!known.has(key)) {
        known.set(key, { key, text: value, value: () => emit(value, plainRead([name])) });
        if (value === '' || value === REDACTED) all.missing.add(prefix + key);
      }
      return ownValue(key);
    };
  }

  // ── rules ──
  const TRUE = { type: 'boolean', operation: 'true', singleValue: true };
  const isTrue = (expression) => ({ leftValue: `={{ ${expression} }}`, rightValue: '', operator: TRUE });
  /** `value` (code) compared with a template, as the assertions on a JSON do; null when it cannot be. */
  function compare(value, op, against, read) {
    const expected = () => code(against, read);
    const text = (operation) => ({ leftValue: `={{ ${value} }}`, rightValue: emit(against, read), operator: { type: 'string', operation } });
    switch (op) {
      case 'exists': return isTrue(`${value} !== undefined`);
      case 'not-exists': return isTrue(`${value} === undefined`);
      // to n8n, a value that is not there equals an empty one
      case 'equals': return against.trim() && !against.includes('{{') ? text('equals') : isTrue(`${value} !== undefined && String(${value}) === ${expected()}`);
      case 'not-equals': return isTrue(`${value} !== undefined && String(${value}) !== ${expected()}`);
      case 'contains': return isTrue(`(Array.isArray(${value}) ? ${value}.map(String) : String(${value} ?? "")).includes(${expected()})`);
      case 'not-contains': return isTrue(`${value} !== undefined && !(Array.isArray(${value}) ? ${value}.map(String) : String(${value})).includes(${expected()})`);
      case 'gt': case 'gte': case 'lt': case 'lte': return { leftValue: `={{ Number(${value} ?? NaN) }}`, rightValue: `={{ Number(${expected()}) }}`, operator: { type: 'number', operation: op } };
      case 'type': return isTrue(`(${value} === null ? "null" : Array.isArray(${value}) ? "array" : typeof ${value}) === ${literal(against.trim().toLowerCase())}`);
      case 'length-equals': case 'length-gt': case 'length-lt': return isTrue(`(typeof ${value} === "object" && ${value} !== null && !Array.isArray(${value}) ? Object.keys(${value}) : ${value})?.length ${{ 'length-equals': '===', 'length-gt': '>', 'length-lt': '<' }[op]} Number(${expected()})`);
      case 'starts-with': return isTrue(`String(${value} ?? "").startsWith(${expected()})`);
      default: return null;
    }
  }
  const bodyText = (r) => `(typeof (${r}.body ?? ${r}.data) === "object" ? JSON.stringify(${r}.body ?? ${r}.data) : String(${r}.body ?? ${r}.data ?? ""))`;
  /** The code that reads a part of a response (`pick`: see flow-model.js). */
  function pick(d, response) {
    if (d.pick === 'status') return `${response}.statusCode`;
    if (d.pick === 'body') return bodyText(response);
    if (d.pick === 'header') return `${response}.headers?.[${literal(d.header.toLowerCase())}]`;
    const steps = access(parsePath(d.path) || []);
    return steps === null ? 'undefined' : `${response}.body${steps}`;
  }
  function checkOf(a, response, read) {
    const against = str(a.value);
    if (a.type === 'status') {
      const status = `${response}.statusCode`;
      if (a.op === 'in') return isTrue(`${JSON.stringify([].concat(a.value).map(Number))}.includes(${status})`);
      if (a.op === 'class') return isTrue(`String(${status})[0] === ${literal(against.trim()[0] || '')}`);
      return compare(status, a.op, against.trim(), read);
    }
    if (a.type === 'header') return compare(pick({ pick: 'header', header: a.name }, response), a.op, against, read);
    if (a.type === 'body') {
      const text = bodyText(response);
      if (a.op === 'is-empty') return isTrue(`${text}.trim() === ""`);
      if (a.op === 'not-empty') return isTrue(`${text}.trim() !== ""`);
      if (a.op === 'is-json') return isTrue(`typeof ${response}.body === "object"`);
      return compare(text, a.op, against, read);
    }
    return a.type === 'json' ? compare(pick({ pick: 'json', path: a.path }, response), a.op, against, read) : null;
  }
  const group = (conditions, match) => ({ options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 }, combinator: match === 'any' ? 'or' : 'and', conditions: conditions.map((c, i) => ({ id: `c${i + 1}`, ...c })) });
  const looseIf = (conditions, match) => ({ conditions: group(conditions, match), looseTypeValidation: true, options: {} });
  /** The conditions of a block, and what could not be one. */
  function rulesOf(block, node, rules, ownResponse) {
    const read = reader(node, block, block.data.collectionId);
    return rules.flatMap((rule) => {
      let made;
      let said;
      if (rule.on === 'variable') {
        said = `${rule.name} ${rule.op}`;
        const text = read(rule.name);
        const steps = rule.path ? access(parsePath(rule.path) || []) : '';
        made = compare(rule.path ? (steps === null ? 'undefined' : `JSON.parse(${text} || "null")${steps}`) : rule.op === 'type' || rule.op.startsWith('length-') ? `(String(${text} ?? "").match(/^\\s*[\\[\\d"tfn]/) ? JSON.parse(${text}) : ${text})` : text, rule.op, str(rule.value), read);
      } else {
        said = describeAssertion(rule.assertion);
        made = checkOf(rule.assertion, ownResponse || responseOf(node, rule.from), read);
      }
      if (!made) note(block, `This rule has no equivalent and is left out: ${said}`);
      return made || [];
    });
  }

  // ── requests ──
  /** The node that sends a request; `soft`: an error status is a response like another. */
  function requestNode(block, soft, stops) {
    const { collectionId, requestId } = block.data;
    const entry = all.requests.get(`${collectionId} ${requestId}`);
    const label = nodeLabel(block);
    const refuse = (why) => {
      note(block, why);
      return add(label, 'code', 2, { jsCode: `// ${why.replace(/[\r\n\u2028\u2029]+/g, ' ')}\nthrow new Error(${literal(`To do: ${label}`)});` }, { response: block.id, ...(stops ? {} : { onError: 'continueErrorOutput' }) });
    };
    if (!entry) return refuse('Its request is not in the collections: make it again');
    const r = isObject(entry.item.request) ? entry.item.request : {};
    const method = (str(r.method) || 'GET').toUpperCase();
    if (!METHODS.includes(method) || r.mongodb || r.sql || r.database || r.grpc || r.websocket) return refuse(`A ${['mongodb', 'sql', 'database', 'grpc', 'websocket'].find((k) => r[k]) || method.slice(0, 20)} request: use the node of n8n for it`);
    if (entry.codes.some((c) => c.trim())) scriptNotes(block, entry);
    if (isObject(entry.item.apilix) && list(entry.item.apilix.schemaLinks).length > 0) note(block, 'The check of its response against a schema is left out');
    const node = add(label, 'httpRequest', 4.2, () => httpParameters(block, node, r, method, soft), { response: block.id, ...(stops ? {} : { onError: 'continueErrorOutput' }) });
    const retries = block.type === 'request' ? block.data.retries : 0;
    if (retries > 0) {
      Object.assign(node.settings, { retryOnFail: true, maxTries: Math.min(5, retries + 1), waitBetweenTries: Math.min(5000, block.data.retryDelay) });
      note(block, `n8n sends again after an error only, not after a check that fails${retries + 1 > 5 ? ', and 5 times at most' : ''}${block.data.retryDelay > 5000 ? ', and waits 5 s at most in between' : ''}`, 'check');
    }
    return node;
  }

  function httpParameters(block, node, r, method, soft) {
    const read = reader(node, block, block.data.collectionId);
    const headers = [];
    const setHeader = (name, value) => { const i = headers.findIndex((h) => h.name.toLowerCase() === name.toLowerCase()); if (i >= 0) headers.splice(i, 1); headers.push({ name, value }); };
    for (const h of list(r.header)) if (!h.disabled && str(h.key).trim()) setHeader(emit(str(h.key), read), emit(str(h.value), read));
    const p = { method, url: '', authentication: 'none' };
    const url = isObject(r.url) ? r.url : { raw: str(r.url) };
    // :id in the path, but not the port nor what is in a variable
    const variables = new Map(list(url.variable).filter((v) => !v.disabled && str(v.key)).map((v) => [str(v.key), str(v.value)]));
    p.url = emit(str(url.raw).split(/(:[^/?#:{}\s]{1,200}(?=[/?#]|$))/).map((piece) => (piece[0] === ':' && variables.has(piece.slice(1)) ? variables.get(piece.slice(1)) : piece)).join(''), read);
    const query = [];

    const auth = isObject(r.auth) ? r.auth : {};
    const setting = (key) => { const rows = auth[auth.type]; return str(Array.isArray(rows) ? (list(rows).find((x) => x.key === key) || {}).value : isObject(rows) ? rows[key] : ''); };
    if (auth.type === 'bearer') setHeader('Authorization', emit(`Bearer ${setting('token')}`, read));
    else if (auth.type === 'apikey') (setting('in').trim() === 'query' ? (name, value) => query.push({ name, value }) : setHeader)(emit(setting('key') || 'X-API-Key', read), emit(setting('value'), read));
    else if (auth.type === 'basic') {
      Object.assign(p, { authentication: 'genericCredentialType', genericAuthType: 'httpBasicAuth' });
      const user = setting('username');
      note(block, `Choose a "Basic Auth" credential${user && user !== REDACTED ? ` (user ${quoted(user)})` : ''}`);
    } else if (auth.type === 'oauth2') {
      Object.assign(p, { authentication: 'genericCredentialType', genericAuthType: 'oAuth2Api' });
      note(block, 'Choose an "OAuth2 API" credential');
    } else if (auth.type && auth.type !== 'noauth') note(block, `The ${quoted(str(auth.type), 30)} authentication is left out`);

    const body = isObject(r.body) ? r.body : {};
    const ofType = (fallback) => { const i = headers.findIndex((h) => h.name.toLowerCase() === 'content-type'); return i >= 0 ? headers.splice(i, 1)[0].value : fallback; };
    const pairs = (rows) => list(rows).filter((x) => !x.disabled && str(x.key));
    const send = (contentType, more) => Object.assign(p, { sendBody: true, contentType, ...more });
    if (body.mode === 'raw' && str(body.raw)) {
      const soap = isObject(body.soap) ? body.soap : null;
      if (soap && soap.version !== '1.2' && str(soap.action)) setHeader('SOAPAction', emit(`"${str(soap.action)}"`, read));
      const language = isObject(body.options) && isObject(body.options.raw) ? body.options.raw.language : '';
      const type = soap ? (soap.version === '1.2' ? `application/soap+xml; charset=utf-8${str(soap.action) ? `; action="${str(soap.action)}"` : ''}` : 'text/xml; charset=utf-8') : null;
      const own = ofType(({ json: 'application/json', xml: 'application/xml', html: 'text/html' })[language] || 'text/plain');
      send('raw', { rawContentType: type ? emit(type, read) : own, body: emit(str(body.raw), read) });
    } else if (body.mode === 'graphql' && isObject(body.graphql)) {
      let given;
      try { given = JSON.parse(str(body.graphql.variables)); } catch { /* as when it is sent: without them */ }
      ofType();
      send('raw', { rawContentType: 'application/json', body: emit(JSON.stringify({ query: str(body.graphql.query), ...(given === undefined ? {} : { variables: given }) }), (name, raw) => literal(raw)) });
    } else if (body.mode === 'urlencoded') {
      ofType();
      send('form-urlencoded', { bodyParameters: { parameters: pairs(body.urlencoded).map((x) => ({ name: emit(str(x.key), read), value: emit(str(x.value), read) })) } });
    } else if (body.mode === 'formdata') {
      ofType();
      if (pairs(body.formdata).some((x) => x.type === 'file')) note(block, 'The files of its form are left out: add them as binary data');
      send('multipart-form-data', { bodyParameters: { parameters: pairs(body.formdata).filter((x) => x.type !== 'file').map((x) => ({ parameterType: 'formData', name: emit(str(x.key), read), value: emit(str(x.value), read) })) } });
    } else if (body.mode === 'file') note(block, 'The file it sends is left out: add it as binary data');

    if (query.length > 0) Object.assign(p, { sendQuery: true, queryParameters: { parameters: query } });
    if (headers.length > 0) Object.assign(p, { sendHeaders: true, headerParameters: { parameters: headers } });
    return { ...p, options: { response: { response: { fullResponse: true, ...(soft ? { neverError: true } : {}) } } } };
  }

  /** The one thing of a script that is made again: a value of the JSON response kept in a variable. */
  function storedBy(entry) {
    const writes = {};
    let rest = false;
    for (const codeText of entry.codes) {
      const bodies = new Set();
      for (const rawLine of codeText.slice(0, 100000).split(/[\n;]/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('//')) continue;
        const json = /^(?:const|let|var) (\w{1,60})\s?=\s?(?:apx|pm)\.response\.json\(\)$/.exec(line);
        if (json) { bodies.add(json[1]); continue; }
        const set = /^(?:apx|pm)\.(?:environment|globals|collectionVariables|variables)\.set\(\s?(["'])([^"'{}\\]{1,200})\1\s?,\s?((?:apx|pm)\.response\.json\(\)|\w{1,60})((?:\??\.[A-Za-z_]\w{0,99}|\[\d{1,9}\]){0,30})\s?\)$/.exec(line);
        const steps = set && (set[3].endsWith('json()') || bodies.has(set[3])) ? access(parsePath(`$${set[4].replace(/\?/g, '')}`) || []) : null;
        if (steps === null || set[2].startsWith('$')) rest = true; else writes[set[2].trim()] = steps;
      }
    }
    return { writes, rest };
  }
  function scriptNotes(block, entry) {
    if (storedBy(entry).rest) note(block, 'Its scripts (or those of its folders) are not converted: what they do has to be made again');
  }

  /** The request, the variables its script keeps, then its checks. `ready`, `failed`: where to go. */
  function sendAndCheck(block, passed, failed) {
    const entry = all.requests.get(`${block.data.collectionId} ${block.data.requestId}`);
    const asked = entry && isObject(entry.item.apilix) ? sanitizeAssertions(entry.item.apilix.assertions).filter((a) => a.enabled !== false) : [];
    const checks = asked.filter((a) => a.type !== 'time' && a.op !== 'format');
    for (const a of asked) if (!checks.includes(a)) note(block, `This check has no equivalent and is left out: ${describeAssertion(a)}`);
    // without a check, an error status is a failure: n8n says so itself, but then the failure path cannot read the response
    const needsIf = checks.length > 0 || (!!failed && !block.data.retries);
    const node = requestNode(block, needsIf, !failed);
    let last = keep(block, entry, node);
    if (node.type.endsWith('.httpRequest') && needsIf) {
      const response = `$(${literal(node.name)}).last().json`;
      const test = add(`${nodeLabel(block)}: OK?`, 'if', 2.2, () => looseIf(checks.length > 0 ? checks.flatMap((a) => checkOf(a, response, reader(test, block, block.data.collectionId)) || []) : [isTrue(`${response}.statusCode < 400`)]));
      wire(last, 0, at(test));
      wire(test, 1, failed || at(stop(`${nodeLabel(block)}: failed`, `${nodeLabel(block)}: a check failed`)));
      last = test;
    }
    wire(last, 0, passed);
    if (failed) wire(node, 1, failed);
    return node;
  }
  /** The variables that the script of a request takes out of its response. */
  function keep(block, entry, node) {
    const { writes } = entry && node.type.endsWith('.httpRequest') ? storedBy(entry) : { writes: {} };
    if (Object.keys(writes).length === 0) return node;
    const set = setNode(`${nodeLabel(block)}: variables`, () => Object.entries(writes).map(([name, steps]) => [name, textOf(`$(${literal(node.name)}).last().json.body${steps}`)]), Object.keys(writes));
    wire(node, 0, at(set));
    return set;
  }
  /** What a variable holds is a text. */
  const textOf = (value) => `={{ typeof ${value} === "object" ? JSON.stringify(${value}) : ${value} }}`;
  function setNode(name, entries, written) {
    const node = add(name, 'set', 3.4, () => ({ assignments: { assignments: entries().map(([key, value], i) => ({ id: `v${i + 1}`, name: key, value, type: 'string' })) }, options: { dotNotation: false } }));
    for (const key of written) node.writes[key] = field(`$(${literal(node.name)}).last()`, key);
    return node;
  }
  const stop = (name, message) => add(name, 'stopAndError', 1, () => ({ errorMessage: message.trim() || 'The flow ended as a failure' }));

  // ── blocks ──
  const made = new Map(); // where a block goes on without a link -> block -> where to enter it
  const bodies = []; // the turns of the loops and the branches, made after what comes next: a link from there to it leaves them
  /**
   * Where the link of an output goes. `after`: where to go without one, the next turn of a loop or the end of a branch;
   * its `back` says the same of a link to a loop the block is in.
   */
  function follow(block, output, after) {
    const to = next(block, output);
    if (!to) return after;
    if (after && after.back && after.back.has(to.id)) return after.back.get(to.id);
    // in a turn of a loop, what comes last goes back to it: the same block outside goes on elsewhere, and is made twice
    const here = after && ends(to, after.back) ? after : null;
    if (!made.has(here)) made.set(here, new Map());
    if (!made.get(here).has(to.id)) { place = made.get(here); make[to.type](to, after); }
    return made.get(here).get(to.id);
  }
  let place;
  /** Does a path from this block stop without an End block, or lead back to one of these loops? */
  function ends(block, back) {
    const seen = new Set([block]);
    for (const at of seen) {
      if (back && back.has(at.id)) return true;
      for (const output of outputsOf(at)) {
        const to = next(at, output);
        if (to) seen.add(to); else if (output !== 'failure' && output !== 'timeout') return true;
      }
    }
    return false;
  }
  const lazy = (block, output, after) => ({ lazy: () => follow(block, output, after) });
  const lazyIf = (block, output, after) => (next(block, output) ? lazy(block, output, after) : null);
  function entry(block, node) {
    place.set(block.id, at(node));
    if (block.note) node.settings.notes = block.note;
    return node;
  }

  const make = {
    request(block, after) {
      entry(block, sendAndCheck(block, lazy(block, 'success', after), lazyIf(block, 'failure', after)));
    },
    wait(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      const from = add(`${label}: since`, 'set', 3.4, { assignments: { assignments: [{ id: 'v1', name: 'since', value: '={{ Date.now() }}', type: 'number' }] }, options: {} });
      entry(block, from);
      const failure = lazyIf(block, 'failure', after);
      const node = requestNode(block, true, !failure);
      wire(from, 0, at(node));
      if (failure) wire(node, 1, failure);
      if (node.type.endsWith('.code')) return;
      const response = `$(${literal(node.name)}).last().json`;
      const ready = add(`${label}: ready?`, 'if', 2.2, () => looseIf(rulesOf(block, ready, d.rules, response), d.match));
      wire(keep(block, all.requests.get(`${d.collectionId} ${d.requestId}`), node), 0, at(ready));
      wire(ready, 0, lazy(block, 'ready', after));
      const late = add(`${label}: too late?`, 'if', 2.2, () => looseIf([isTrue(`Date.now() - $(${literal(from.name)}).last().json.since >= ${d.timeout}`)]));
      wire(ready, 1, at(late));
      wire(late, 0, lazyIf(block, 'timeout', after) || at(stop(`${label}: not ready`, `${label}: not ready after ${d.timeout / 1000} s`)));
      const pause = add(`${label}: wait`, 'wait', 1.1, { amount: d.interval / 1000, unit: 'seconds' });
      wire(late, 1, at(pause));
      wire(pause, 0, at(node));
    },
    condition(block, after) {
      const node = entry(block, add(nodeLabel(block), 'if', 2.2, () => looseIf(rulesOf(block, node, block.data.rules), block.data.match)));
      wire(node, 0, lazy(block, 'true', after));
      wire(node, 1, lazy(block, 'false', after));
    },
    switch(block, after) {
      const d = block.data;
      const node = entry(block, add(nodeLabel(block), 'switch', 3.2, () => {
        const read = reader(node, block, firstCollection);
        const value = d.mode === 'response' ? pick(d, responseOf(node, d.from)) : `(${code(d.value, read)})`;
        return { rules: { values: d.cases.map((c, i) => ({ conditions: group([compare(value, c.op, c.value, read)]), renameOutput: true, outputKey: (c.name || `case ${i + 1}`).replace(/[{}=]/g, ' ') })) }, looseTypeValidation: true, options: { fallbackOutput: 'extra', renameFallbackOutput: 'otherwise' } };
      }));
      [...d.cases.map((c) => c.id), 'other'].forEach((output, i) => wire(node, i, lazy(block, output, after)));
    },
    loop(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      const items = entry(block, add(`${label}: items`, 'code', 2, () => {
        const read = reader(items, block, firstCollection);
        const source = d.mode === 'count' ? `Array.from({ length: Number(${code(d.count, read)}) }, (_, i) => i + 1)`
          : d.mode === 'variable' ? `JSON.parse(${read(d.variable)})` : pick({ ...d, pick: 'json' }, responseOf(items, d.from));
        return { jsCode: `// The turns of the loop, one item for each\nconst list = ${source};\nif (!Array.isArray(list)) throw new Error(${literal(`${label}: this is not a list`)});\nconst text = (v) => (typeof v === "object" ? JSON.stringify(v) : String(v));\nreturn list.slice(0, ${d.max}).map((item, index) => ({\n  json: {\n    ...(item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).map(([k, v]) => [${literal(`${d.itemVar}.`)} + k, text(v)])) : {}),\n    [${literal(d.itemVar)}]: text(item),\n    [${literal(d.indexVar)}]: String(index),\n  },\n}));` };
      }, { alwaysOutputData: true }));
      const any = add(`${label}: any?`, 'if', 2.2, () => looseIf([isTrue(`${field('', d.indexVar)} !== undefined`)]), { executeOnce: false });
      const node = add(label, 'splitInBatches', 3, { options: { reset: `={{ $prevNode.name === ${literal(any.name)} }}` } }, { executeOnce: false });
      const reads = (name) => field(`$(${literal(node.name)}).last(1)`, name);
      Object.assign(node, { writes: { [d.itemVar]: reads(d.itemVar), [d.indexVar]: reads(d.indexVar) }, writesUnder: `${d.itemVar}.`, reads });
      wire(items, 0, at(any));
      wire(any, 0, at(node));
      if (d.together > 1) note(block, 'Its turns run one after the other', 'check');
      const done = lazy(block, 'done', after);
      wire(any, 1, done);
      wire(node, 0, done);
      const turn = at(node);
      turn.back = new Map([...((after && after.back) || []), [block.id, turn]]);
      bodies.push(() => wire(node, 1, follow(block, 'each', turn)));
    },
    parallel(block, after) {
      const outs = Array.from({ length: block.data.branches }, (_, i) => `b${i + 1}`).filter((o) => next(block, o));
      const node = entry(block, add(nodeLabel(block), 'noOp', 1, {}));
      const done = lazy(block, 'done', after);
      note(block, 'n8n runs the branches one after the other, not at the same time', 'check');
      if (next(block, 'failure')) note(block, 'A branch that fails stops the workflow: "when a branch fails" is left out');
      if (outs.length === 0) { wire(node, 0, done); return; }
      const merge = add(`${nodeLabel(block)}: all done`, 'merge', 3.1, { mode: 'append', numberInputs: Math.max(2, outs.length) });
      wire(merge, 0, done);
      outs.forEach((o, i) => {
        const end = at(merge, i);
        end.back = new Map([...((after && after.back) || new Map()).keys()].map((loop) => [loop, end])); // going back ends the branch
        bodies.push(() => wire(node, 0, follow(block, o, end)));
      });
    },
    flow(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      const called = all.flows.find((f) => f.id === d.flowId);
      if (!called) throw new Error(`${quoted(label)} runs a flow that is not there`);
      const given = entry(block, setNode(`${label}: inputs`, () => { const read = reader(given, block, firstCollection); return d.inputs.map((i) => [i.name, emit(i.value, read)]); }, []));
      const failed = lazyIf(block, 'failure', after);
      const inner = convertFlow(called, all, false);
      const text = JSON.stringify(inner.workflow);
      if (text.length > MAX_N8N_CHARS) throw new Error('This flow is too large for one n8n workflow');
      const node = add(label, 'executeWorkflow', 1.2, { source: 'parameter', workflowJson: text, mode: 'once', options: { waitForSubWorkflow: true } }, failed ? { onError: 'continueErrorOutput' } : {});
      for (const name of inner.outputs) node.writes[name] = field(`$(${literal(node.name)}).last()`, name);
      wire(given, 0, at(node));
      wire(node, 0, lazy(block, 'success', after));
      if (failed) wire(node, 1, failed);
      note(block, 'The flow it runs is written inside its node: to edit it, make a workflow of it', 'check');
    },
    script(block, after) {
      const label = nodeLabel(block);
      const failed = lazyIf(block, 'failure', after);
      const node = entry(block, add(label, 'code', 2, { jsCode: `// The script of the flow. It uses the functions of Apilix (apx.*): write it again for n8n.\nthrow new Error(${literal(`To do: ${label}`)});\n\n${scriptOf(block).split(/\r\n|[\n\r\u2028\u2029]/).map((l) => `// ${l}`).join('\n')}` }, failed ? { onError: 'continueErrorOutput' } : {}));
      note(block, 'Write its script again: the node stops with an error until then');
      wire(node, 0, lazy(block, 'success', after));
      if (failed) wire(node, 1, failed);
    },
    variable(block, after) {
      const d = block.data;
      const node = entry(block, setNode(nodeLabel(block), () => [[d.name, d.mode === 'response' ? textOf(pick(d, responseOf(node, d.from))) : emit(d.value, reader(node, block, firstCollection))]], [d.name]));
      wire(node, 0, lazy(block, 'next', after));
    },
    delay(block, after) {
      wire(entry(block, add(nodeLabel(block), 'wait', 1.1, { amount: block.data.ms / 1000, unit: 'seconds' })), 0, lazy(block, 'next', after));
    },
    end(block) {
      const d = block.data;
      if (d.status === 'failure') {
        const node = entry(block, add(nodeLabel(block), 'stopAndError', 1, () => ({ errorMessage: d.message.trim() ? emit(d.message, reader(node, block, firstCollection)) : 'The flow ended as a failure' })));
        return;
      }
      const node = entry(block, setNode(nodeLabel(block), () => { const read = reader(node, block, firstCollection); return d.values.map((v) => [v.name, emit(v.value, read)]); }, []));
      for (const v of d.values) outputs.add(v.name);
      wire(node, 0, cleaning);
    },
  };

  /** Also one that waits for a review: it is only a comment there. */
  function scriptOf(block) {
    const d = raw.nodes.find((x) => isObject(x) && x.id === block.id).data;
    return [d.apilixPendingScript, d.apilixPendingImport, d.script].find((x) => typeof x === 'string' && x.trim()) || '';
  }
  const outputs = new Set();
  const cleanup = flow.nodes.find((n) => n.type === 'cleanup' && next(n, 'next'));
  let cleaning = null;
  place = new Map();
  if (cleanup) {
    const node = entry(cleanup, add(nodeLabel(cleanup), 'noOp', 1, {}));
    note(cleanup, 'It runs when the flow succeeds, not after an error: n8n has an "error workflow" for that');
    if (!isMain) note(cleanup, 'What a flow returns is what its last node gives: here, one of the cleanup', 'check');
    cleaning = at(node);
    wire(node, 0, lazy(cleanup, 'next', null));
  }
  wire(values, 0, lazy(start, 'next', cleaning));
  for (let i = 0; ;) {
    if (i < wires.length) { const w = wires[i++]; if (w.to.lazy) w.to = w.to.lazy(); } else if (bodies.length > 0) bodies.shift()(); else break;
  }
  const linked = wires.filter((w) => w.to).map((w) => ({ from: w.from, out: w.out, to: w.to.node, in: w.to.in }));
  for (const w of linked) { into.set(w.to, [...(into.get(w.to) || []), w.from]); out.set(w.from, [...(out.get(w.from) || []), w.to]); }
  // "Values" comes last: the others say what it holds
  for (const n of [...nodes.filter((x) => x !== values), values]) if (typeof n.parameters === 'function') n.parameters = n.parameters();
  if (flow.nodes.some((n) => n.type !== 'cleanup' && n !== start && ![...made.values()].some((m) => m.has(n.id)))) note(null, 'The blocks that nothing leads to are left out', 'check');
  return { workflow: workflowOf(flow, nodes, linked), outputs };
}

/** The nodes in columns, in the order they run. */
function workflowOf(flow, nodes, linked) {
  const column = new Map([[nodes[0], 0]]);
  const rows = [];
  const place = new Map();
  for (const [n, x] of column) { // a Map is walked while it grows
    place.set(n, [x * COLUMN, (rows[x] = (rows[x] || 0) + 1) * ROW - ROW]);
    for (const w of linked) if (w.from === n && !column.has(w.to)) column.set(w.to, x + 1);
  }
  const kept = nodes.filter((n) => column.has(n));
  const connections = {};
  for (const n of kept) {
    const mine = linked.filter((w) => w.from === n).sort((a, b) => a.out - b.out);
    if (mine.length === 0) continue;
    const main = Array.from({ length: mine[mine.length - 1].out + 1 }, () => []);
    for (const w of mine) if (!main[w.out].some((t) => t.node === w.to.name && t.index === w.in)) main[w.out].push({ node: w.to.name, type: 'main', index: w.in });
    connections[n.name] = { main };
  }
  return {
    name: flow.name,
    nodes: kept.map((n) => ({ id: `node-${n.index + 1}`, name: n.name, type: n.type, typeVersion: n.typeVersion, position: place.get(n), parameters: n.parameters, ...n.settings })),
    connections,
    settings: { executionOrder: 'v1' },
  };
}

// ─── The file ────────────────────────────────────────────────────────────────

/** A name from the workspace in the Markdown of a note: never a link or an image. */
const plain = (text) => text.replace(/[\r\n`<>[\]()!*_#|{}=]+/g, ' ').replace(/:\/\//g, ' ').trim();

/**
 * @param {object} file  a flow file with its requests: what readFlowPackage() gives
 * @returns {{ workflow: object, notes: Array<{ block: string, text: string, kind: 'todo'|'check' }> }}
 *   `todo`: what is not converted, or has to be filled in; `check`: what does not work quite the same way
 * @throws {Error} with a message for the user
 */
function flowToN8n(file) {
  const notes = [];
  const seen = new Set();
  const all = {
    flows: file.flows, collections: file.collections, count: 0, missing: new Set(),
    requests: new Map(file.collections.flatMap((c) => requestsOf({ ...c, item: applyInheritedAuth(c.item, c.auth) }).map((r) => [`${c._id} ${r.id}`, r]))),
    note(block, text, kind) { const key = `${block} ${text}`; if (!seen.has(key)) { seen.add(key); notes.push({ block, text, kind }); } },
  };
  const { workflow } = convertFlow(file.flow, all, true);
  if (all.missing.size > 0) all.note('Values', `Fill in: ${[...all.missing].slice(0, 20).join(', ')}${all.missing.size > 20 ? '…' : ''}`, 'todo');
  const masked = JSON.stringify(workflow).split(REDACTED).length - 1;
  if (masked > 0) all.note('', `Replace the ${masked} masked value${masked === 1 ? '' : 's'} (<redacted>), better with credentials of n8n`, 'todo');
  if (workflow.nodes.some((n) => n.type === 'n8n-nodes-base.httpRequest')) all.note('', 'The cookies that a response sets are not sent again by the next requests', 'check');
  notes.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'todo' ? -1 : 1));
  const lines = (kind) => notes.filter((n) => n.kind === kind).slice(0, 40).map((n) => `- ${n.block ? `**${plain(n.block)}**: ` : ''}${plain(n.text)}`);
  const content = [`## Exported from Apilix`, ...(lines('todo').length > 0 ? ['### To do', ...lines('todo')] : []), ...(lines('check').length > 0 ? ['### Not quite the same', ...lines('check')] : [])].join('\n');
  const height = Math.min(1200, 120 + 44 * notes.length);
  workflow.nodes.push({ id: 'node-note', name: 'About this export', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, -height - 60], parameters: { content, width: 620, height } });
  if (JSON.stringify(workflow).length > MAX_N8N_CHARS) throw new Error('This flow is too large for one n8n workflow');
  return { workflow, notes };
}

module.exports = { flowToN8n };
