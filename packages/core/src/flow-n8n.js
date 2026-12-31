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
  if (call[1] === 'randomInt') return `String(Math.floor(Math.random() * ${Math.trunc(n(1, 9999)) - Math.trunc(n(0, 0)) + 1}) + ${Math.trunc(n(0, 0))})`;
  if (call[1] === 'randomFloat' && call[2] !== undefined) return `(Math.random() * ${n(1, 1) - n(0, 0)} + ${n(0, 0)}).toFixed(2)`;
  if (call[1] === 'randomItem' && call[2] !== undefined) return `[${args.map(literal).join(', ')}][Math.floor(Math.random() * ${args.length})]`;
  if (call[2] !== undefined) return null;
  if (call[1] === 'timestamp') return 'String(Date.now())';
  if (call[1] === 'isoTimestamp' || call[1] === 'isoDate') return 'new Date().toISOString()';
  if (call[1] === 'guid' || call[1] === 'uuid') return `"xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".split("").map(c => c === "x" ? Math.floor(Math.random() * 16).toString(16) : c).join("")`;
  return null;
}

/** A template as a value of a node: itself, or an expression (n8n: a value that starts with "="). */
function emit(template, read) { return emitParts(partsOf(template).map((p) => (p.name === undefined ? p : { code: read(p.name, p.raw) }))); }

/** The same for texts and pieces of code: `[{ text } | { code }]`. */
function emitParts(pieces) {
  const parts = pieces.reduce((all, p) => { const last = all[all.length - 1]; if (p.text !== undefined && last && last.text !== undefined) last.text += p.text; else all.push({ ...p }); return all; }, []);
  const template = parts.map((p) => p.text).join('');
  if (parts.every((p) => p.code === undefined)) return template.startsWith('=') || template.includes('{{') ? `={{ ${literal(template)} }}` : template;
  if (parts.length === 1) return `={{ ${parts[0].code} }}`;
  const plain = parts.every((p, i) => p.code !== undefined || (!p.text.includes('{{') && !p.text.includes('\\\\') && !(parts[i + 1] && /[{\\]$/.test(p.text))));
  if (plain) return `=${parts.map((p) => (p.code === undefined ? p.text : `{{ ${p.code} }}`)).join('')}`;
  return `={{ ${parts.map((p) => (p.code === undefined ? literal(p.text) : `(${p.code})`)).join(' + ')} }}`;
}

/** A template in code. */
const code = (template, read) => partsOf(template).map((p) => (p.name === undefined ? literal(p.text) : `(${read(p.name, p.raw)})`)).join(' + ') || '""';

/** A template as a part of an address or of a form. */
function encodedPart(template, read) {
  const safe = (text) => { try { return text.split(REDACTED).map(encodeURIComponent).join(REDACTED); } catch { return text; } }; // a masked value is still seen as one
  return partsOf(template).some((p) => p.name !== undefined) ? { code: `encodeURIComponent(${code(template, read)})` } : { text: safe(template) };
}
const JSON_OR_NOTHING = '((t) => { try { return JSON.parse(t) } catch (e) { return undefined } })';
const JSON_OR_TEXT = '((t) => { try { return JSON.parse(t) } catch (e) { return t } })';
/** A list or an object, or the text: "12" keeps its length. */
const LIST_OR_TEXT = '((t) => { try { const v = JSON.parse(t); return v && typeof v === "object" ? v : t } catch (e) { return t } })';

/** `.a[0]["b c"]`, for steps that come from parsePath. */
function access(steps) {
  if (steps.some((s) => s === '__proto__' || s === 'constructor' || s === 'prototype')) return null;
  return steps.map((s) => (typeof s === 'number' ? `?.[${s}]` : /^[A-Za-z_]\w{0,99}$/.test(s) ? `?.${s}` : `?.[${literal(s)}]`)).join('');
}
/** What stands at a path, as assertions.js reads it: only what the JSON holds, not the length of a list. */
function valueAt(from, steps) {
  let text = from;
  let plainSteps = [];
  const flush = () => { const more = access(plainSteps); plainSteps = []; text = more === null ? 'undefined' : `${text}${more}`; };
  for (const step of steps) {
    if (typeof step === 'number') {
      flush();
      text = `((o) => (Array.isArray(o) ? o[${step}] : undefined))(${text})`; // not a letter of a text
    } else if (BUILT_IN.has(step)) {
      flush();
      text = `((o) => (o !== null && typeof o === "object" && !Array.isArray(o) ? o[${literal(step)}] : undefined))(${text})`;
    } else plainSteps.push(step);
  }
  flush();
  return text;
}
const BUILT_IN = new Set([Array, String, Number].flatMap((x) => Object.getOwnPropertyNames(x.prototype)).filter((name) => !['__proto__', 'constructor', 'prototype'].includes(name)));

/** An address without the parameter of this name. */
function withoutParameter(address, name) {
  const hash = address.indexOf('#') < 0 ? address.length : address.indexOf('#');
  const from = address.indexOf('?');
  if (from < 0 || from > hash) return address;
  const nameOf = (pair) => { const text = pair.split('=')[0]; try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; } };
  const rest = address.slice(from + 1, hash).split('&').filter((pair) => nameOf(pair) !== name);
  return `${address.slice(0, from)}${rest.length > 0 ? `?${rest.join('&')}` : ''}${address.slice(hash)}`;
}

/** A variable in the item of a node; `from` is empty for the item that arrives. */
const field = (from, name) => `${from ? `${from}.json` : '$json'}${/^[A-Za-z_]\w{0,99}$/.test(name) ? `.${name}` : `[${literal(name)}]`}`;

const NOTE_NAME = 'About this export';

// ─── One flow ────────────────────────────────────────────────────────────────

/**
 * @param {object} raw  the flow as it is stored
 * @param {object} all  what the flows share: `{ flows, requests, collections, note(block, text, kind), count, depth }`
 */
function convertFlow(raw, all, isMain) {
  const { flow, issues } = checkFlow(raw);
  if (!flow) throw new Error('This flow was made with a newer version of Apilix');
  // what was wrong is no longer in it: a condition without its rule would always be true
  const wrong = issues.find((i) => i.level === 'error' && !i.message.endsWith('waits for your review'));
  if (wrong) throw new Error(`${isMain ? 'This flow' : `The flow ${quoted(flow.name)}`} cannot run as it is, correct it first: ${wrong.message}`);
  const blocks = new Map(flow.nodes.map((n) => [n.id, n]));
  const links = new Map(flow.edges.map((e) => [`${e.out} ${e.from}`, e.to]));
  const next = (block, out) => blocks.get(links.get(`${out} ${block.id}`));
  const nodes = [];
  const names = new Set([NOTE_NAME.toLowerCase(), '__proto__']);
  const wires = []; // { from, out, to, in }
  const prefix = isMain ? '' : `${flow.name}: `;
  const note = (block, text, kind = 'todo') => all.note(block ? prefix + nodeLabel(block) : prefix.slice(0, -2), text, kind);

  // ── nodes and links ──
  /** `writes`: the variables it gives a value to (`{ [name]: expression }`); `scopes`: of those a script keeps outside the flow (name -> 'environment', 'globals' or `collection <id>`); `response`: the block whose response it is. */
  function add(name, type, typeVersion, parameters, more = {}) {
    if (++all.count > MAX_N8N_NODES) throw new Error(`This flow makes more than ${MAX_N8N_NODES} nodes in n8n`);
    const base = name.replace(/[^\p{L}\p{N} .,:;?!()+/_#&-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Block';
    let own = base;
    for (let i = 2; names.has(own.toLowerCase()); i++) own = `${base} ${i}`;
    names.add(own.toLowerCase());
    const { writes = {}, response, collection, scopes, ...settings } = more;
    const node = { name: own, type: `n8n-nodes-base.${type}`, typeVersion, parameters, settings: { executeOnce: true, ...settings }, writes, response, collection, scopes, index: nodes.length };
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
    const over = new Set(); // loops that are done: their item is no longer there
    let level = [node];
    while (level.length > 0) {
      const before = [];
      for (const n of level) {
        const from = into.get(n) || [];
        if (from.length === 0) open = true;
        for (const { from: f, out: by } of [...from].reverse()) { // of the branches of a Parallel block, the last one wins
          if (f.loops && by === 0) over.add(f);
          const has = !over.has(f) && gives(f) !== undefined;
          if (seen.has(f)) { if (f === node && has && !found.includes(f)) found.push(f); continue; }
          seen.add(f);
          if (has) found.push(f); else before.push(f);
        }
      }
      level = before;
    }
    const later = (a, b) => reaches(a).has(b) && !reaches(b).has(a);
    const sorted = [];
    for (const f of found) { const i = sorted.findIndex((g) => later(g, f) || (!reaches(f).has(g) && !reaches(g).has(f) && f.index > g.index)); if (i < 0) sorted.push(f); else sorted.splice(i, 0, f); }
    return { found: sorted, open };
  }
  /** Code that reads what the last of these nodes gave. */
  function latest({ found, open }, gives, fallback) {
    let text = open || found.length === 0 ? fallback : undefined;
    for (const f of [...found].reverse()) text = text === undefined ? gives(f) : `$(${literal(f.name)}).isExecuted ? ${gives(f)} : ${text}`;
    return found.length > 1 || (found.length === 1 && open) ? `(${text})` : text;
  }
  const several = new Set();
  /** n8n does not say which of these nodes ran last: in a loop, that of an earlier turn can be read. */
  function severalOf(found, what) {
    const again = found.some((a, i) => found.some((b, j) => i < j && reaches(a).has(b) && reaches(b).has(a)));
    note(null, again ? `${what} in several blocks of a loop: n8n can read that of an earlier turn. Correct the expressions that read it` : `${what} in several places: check the expressions that read it`, again ? 'todo' : 'check');
  }
  /**
   * Reads `{{name}}` for one node. `collectionId`: of the request, or that of the last one before; `orNothing`: a
   * variable without a value is not an empty text.
   */
  const reader = (node, block, collectionId, { orNothing = false } = {}) => (name, asWritten) => {
    if (/[{}]/.test(name)) return literal(asWritten || name);
    if (name.startsWith('$')) {
      const made = dynamicCode(name);
      if (made) return made;
      note(block, `{{${name}}} has no equivalent: it is left as it is`);
      return literal(asWritten === undefined ? `{{${name}}}` : asWritten);
    }
    const gives = (n) => (n.scopes ? undefined : Object.prototype.hasOwnProperty.call(n.writes, name) ? n.writes[name] : n.writesUnder && name.startsWith(n.writesUnder) ? n.reads(name) : undefined);
    // a variable of the flow wins over one that a script keeps in the environment, whatever the order
    const own = givers(node, gives);
    oneOf(name, own);
    const from = collectionId || collectionBefore(node, name);
    const wider = () => {
      const scopes = scopesOf(name, from);
      if (!scopes.includes('globals') && givers(node, inScope(name, 'globals')).found.length > 0) note(null, `"${name}" is kept in the globals by a script, but the value of the collection is used`, 'check');
      return readScopes(node, name, scopes, () => valueFor(name, from, { orNothing }));
    };
    // what a flow gives back can be missing: another End block, or a failure
    const unsure = own.found.some((n) => n.returns) && fromCollections(name, from).value !== undefined ? wider() : null;
    return latest(own, (n) => (unsure && n.returns ? `(${gives(n)} ?? ${unsure})` : gives(n)), own.found.length > 0 && !own.open ? undefined : unsure || wider());
  };
  const oneOf = (name, { found }) => { if (found.length > 1 && !several.has(name)) { several.add(name); severalOf(found, `The variable "${name}" is given a value`); } };
  /** Where a script can keep a variable for the requests of this collection, the one that wins first. */
  const scopesOf = (name, collectionId) => ['environment', ...(collectionId ? [`collection ${collectionId}`] : []), ...(fromCollections(name, collectionId).value === undefined ? ['globals'] : [])];
  const inScope = (name, scope) => (n) => (n.scopes && n.scopes.get(name) === scope ? n.writes[name] : undefined);
  /** Code that reads what a script kept, or `fallback()`. */
  function readScopes(node, name, [scope, ...others], fallback) {
    if (!scope) return fallback();
    const from = givers(node, inScope(name, scope));
    oneOf(name, from);
    return latest(from, inScope(name, scope), from.found.length > 0 && !from.open ? undefined : readScopes(node, name, others, fallback));
  }
  /** What a request node gave: its first output, since a failure can leave by the other. */
  const responseIn = (node) => `$(${literal(node.name)}).last(0)?.json`;
  /** The code that reads the response of a block, or the last one. */
  const responseOf = (node, blockId) => {
    const gives = (n) => (n.response !== undefined && (!blockId || n.response === blockId) ? responseIn(n) : undefined);
    const sources = givers(node, gives);
    if (sources.found.length > 1 && !several.has('')) { several.add(''); severalOf(sources.found, 'The last response is given'); }
    return latest(sources, gives, '(undefined)');
  };

  // ── the values the flow starts with ──
  const start = flow.nodes.find((n) => n.type === 'start');
  if (!start) throw new Error('The flow has no Start block');
  const trigger = isMain ? add('Start', 'manualTrigger', 1, {}) : add('Start', 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
  const values = add('Values', 'set', 3.4, () => ({ assignments: { assignments: [...known.values()].map((v, i) => ({ id: `v${i + 1}`, name: emitParts([{ text: v.key }]), value: v.value(), type: 'string' })) }, options: { dotNotation: false } }));
  const generated = new Set();
  const known = new Map(); // key -> { key, value() }
  const ownValue = (key) => field(`$(${literal(values.name)}).last()`, key);
  const inputs = new Map(start.data.inputs.map((i) => [i.name, i.value]));
  const given = (name) => (isMain ? '' : `${field('', name)} ?? `);
  /** For the values themselves, which cannot read each other: what they use is written in them. */
  const plainRead = (trail) => (name, asWritten) => {
    if (/[{}]/.test(name)) return literal(asWritten);
    if (name.startsWith('$')) return dynamicCode(name) || literal(asWritten);
    if (generated.has(name)) return field('', name);
    const value = inputs.get(name); // no request was sent yet: no collection gives anything
    all.expanded += String(value ?? '').length + 20;
    if (all.expanded > MAX_N8N_CHARS) throw new Error('This flow is too large for one n8n workflow');
    if (!trail.includes(name) && inputs.has(name)) return `${given(name)}(${code(value, plainRead([...trail, name]))})`;
    all.missing.add(`${prefix}${name} (in ${trail[0]})`);
    return literal(asWritten);
  };
  const overridden = (name) => { if (all.elsewhere.has(name)) note(null, `The environment or the globals give another value to "${name}", which is not in the export: change it in the node "Values"`); };
  // an input with a generated value ({{$guid}}) that others use is made before them: they all get the same
  const variablesOf = (value) => partsOf(value).map((x) => x.name).filter((x) => x !== undefined);
  let first = trigger;
  const visited = new Set();
  const generate = (name) => {
    if (visited.has(name) || visited.size > 1000) return;
    visited.add(name);
    const value = inputs.get(name);
    for (const other of variablesOf(value)) if (inputs.has(other)) generate(other);
    if (!variablesOf(value).some((x) => dynamicCode(x)) || ![...inputs].some(([other, text]) => other !== name && variablesOf(text).includes(name))) return;
    const node = add(`Generated: ${name}`, 'set', 3.4, { assignments: { assignments: [{ id: 'v1', name: emitParts([{ text: name }]), value: `={{ ${given(name)}(${code(value, plainRead([name]))}) }}`, type: 'string' }] }, includeOtherFields: true, options: { dotNotation: false } });
    wire(first, 0, at(node));
    first = node;
    generated.add(name);
  };
  for (const name of inputs.keys()) generate(name);
  wire(first, 0, at(values));
  for (const [name, value] of inputs) {
    known.set(name, { key: name, input: true, value: () => (generated.has(name) ? `={{ ${field('', name)} }}` : isMain ? emit(value, plainRead([name])) : `={{ ${given(name)}(${code(value, plainRead([name]))}) }}`) });
    values.writes[name] = ownValue(name);
  }
  /** The value a collection gives; a {{name}} in it is not looked for, as in a request. */
  function fromCollections(name, collectionId) {
    const c = all.collections.find((x) => x._id === collectionId);
    const row = c && list(c.variable).filter((v) => v.key === name && !v.disabled).pop();
    return { value: row ? str(row.value) : undefined, collection: c && isObject(c.info) ? str(c.info.name) : '' };
  }
  /** Of a block that sends nothing: the collection of the last request before it, as in Apilix. */
  function collectionBefore(node, name) {
    const ids = [...new Set(givers(node, (n) => n.collection).found.map((n) => n.collection))];
    if (new Set(ids.map((id) => fromCollections(name, id).value)).size > 1) note(null, `"${name}" has another value in each collection: check the expressions that read it`, 'check');
    return ids[0];
  }
  /** A variable no block gives: from the collection, from the flow that runs this one, or to fill in. */
  function valueFor(name, collectionId, { onlyShared, orNothing }) {
    const { value: found, collection } = fromCollections(name, collectionId);
    const value = found ?? '';
    // one name can have a value for each collection, also when it has to be filled in: it may be a secret of that one
    const blank = value === '' || value === REDACTED;
    const owner = blank && found !== undefined ? collectionId : null;
    const from = collectionId || null; // what a script keeps for one collection is not for the others
    let key = name;
    for (let i = 1; known.has(key) && (known.get(key).input ? onlyShared || !inputs.has(name) || key !== name : known.get(key).text !== value || known.get(key).owner !== owner || (!isMain && known.get(key).from !== from)); i++) key = `${name} (${known.get(name).input && i === 1 ? 'environment' : collection || 'other'}${i > 1 ? ` ${i}` : ''})`;
    if (!known.has(key)) {
      // the environment is common to the flows: the one that runs this one gives what its scripts kept
      const wider = scopesOf(name, from).map((scope) => ({ key: askName(name, scope), scope }));
      if (!isMain) { for (const w of wider) asks.set(w.key, { name, scope: w.scope }); if (blank) blanks.set(blankName(name, owner), { name, owner }); }
      known.set(key, { key, text: value, owner, from, value: () => (isMain ? emitParts([{ text: value }]) : `={{ ${wider.map((w) => field('', w.key)).join(' ?? ')} ?? ${blank ? `${field('', blankName(name, owner))} ?? ` : ''}${literal(value)} }}`) });
      if (blank) { if (isMain) all.missing.add(key); } else overridden(name);
    }
    return orNothing && found === undefined ? `(${ownValue(key)} || undefined)` : ownValue(key);
  }
  const asks = new Map(); // what a script of the flow that runs this one may have kept: name in the item -> { name, scope }
  const askName = (name, scope) => `${name} (${scope})`;
  const blanks = new Map(); // and what has to be filled in there, for one collection or for all: name in the item -> { name, owner }
  const blankName = (name, owner) => `${name} (to fill in${owner ? `, ${owner}` : ''})`;

  // ── rules ──
  const TRUE = { type: 'boolean', operation: 'true', singleValue: true };
  const isTrue = (expression) => ({ leftValue: `={{ ${expression} }}`, rightValue: '', operator: TRUE });
  /** `value` (code) compared with a template, as the assertions on a JSON do; null when it cannot be. `typed`: a number written in a text is not one. */
  function compare(value, op, against, read, typed = false) {
    const expected = code(against, read);
    const deep = /[{[]/.test(against); // a list or an object to compare with: the order of the keys does not count
    const sorted = 'const c = (x) => Array.isArray(x) ? x.map(c) : x !== null && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, c(x[k])])) : x; const j = (x) => JSON.stringify(c(x));';
    const parsedE = '((t) => { try { return JSON.parse(t) } catch (x) { return undefined } })(e)';
    const test = (body) => isTrue(deep ? `((v, e) => { ${sorted} return ${body} })(${value}, ${expected})` : `((v, e) => ${body})(${value}, ${expected})`);
    const same = `(typeof v === "object" && v !== null ? ${deep ? `j(v) === j(${parsedE})` : 'false'} : typeof v === "string" ? v === e : String(v) === e.trim())`;
    const holds = `(typeof v === "object" && v !== null ? Array.isArray(v) && v.some((x) => (typeof x === "object" && x !== null ? ${deep ? `j(x) === j(${parsedE})` : 'false'} : String(x) === e)) : typeof v === "string" && v.includes(e))`;
    const size = '(typeof v === "string" || Array.isArray(v) ? v.length : typeof v === "object" && v !== null ? Object.keys(v).length : NaN)';
    const sign = { gt: '>', gte: '>=', lt: '<', lte: '<=', 'length-equals': '===', 'length-gt': '>', 'length-lt': '<' }[op];
    switch (op) {
      case 'exists': return isTrue(`${value} !== undefined`);
      case 'not-exists': return isTrue(`${value} === undefined`);
      // the comparison of n8n when it says the same: to it, a value that is not there equals an empty one
      case 'equals': return /^[^\s{}[\]"]+$/.test(against) && against !== 'null' ? { leftValue: `={{ ${value} }}`, rightValue: emit(against, read), operator: { type: 'string', operation: 'equals' } } : test(`v !== undefined && ${same}`);
      case 'not-equals': return test(`v !== undefined && !${same}`);
      case 'contains': return test(holds);
      case 'not-contains': return test(`(typeof v === "string" || Array.isArray(v)) && !${holds}`);
      case 'gt': case 'gte': case 'lt': case 'lte': return test(`${typed ? 'typeof v === "number"' : 'String(v ?? "").trim() !== ""'} && e.trim() !== "" && Number(v) ${sign} Number(e)`);
      case 'type': return test('(v === null ? "null" : Array.isArray(v) ? "array" : typeof v) === e.trim().toLowerCase()');
      case 'length-equals': case 'length-gt': case 'length-lt': return test(`e.trim() !== "" && ${size} ${sign} Number(e)`);
      case 'starts-with': return test('typeof v === "string" && v.startsWith(e)');
      default: return null;
    }
  }
  const bodyText = (r) => `((r) => { const b = r && "body" in r ? r.body : r?.data; return b === undefined ? "" : typeof b === "object" ? JSON.stringify(b) : String(b) })(${r})`;
  /** The JSON of a response: n8n reads that of an "application/json" one only. */
  const bodyJson = (r) => `((r) => (r && "body" in r ? r.body : ${JSON_OR_NOTHING}(r?.data)))(${r})`; // the JSON can be null
  /** The code that reads a part of a response (`pick`: see flow-model.js). */
  function pick(d, response) {
    if (d.pick === 'status') return `${response}?.statusCode`;
    if (d.pick === 'body') return bodyText(response);
    if (d.pick === 'header') {
      const value = `${response}?.headers?.[${literal(d.header.toLowerCase())}]`;
      return d.header.toLowerCase() === 'set-cookie' ? `((h) => (Array.isArray(h) ? h.join(", ") : h))(${value})` : value;
    }
    return valueAt(bodyJson(response), parsePath(d.path) || []);
  }
  function checkOf(a, response, read) {
    const against = str(a.value);
    if (a.type === 'status') {
      const status = `${response}?.statusCode`;
      if (a.op === 'in') return isTrue(`${JSON.stringify([].concat(a.value).map(Number))}.includes(${status})`);
      if (a.op === 'class') return isTrue(`String(${status})[0] === ${literal(against.trim()[0] || '')}`);
      return compare(status, a.op, against.trim(), read);
    }
    if (a.type === 'header' && a.op === 'not-exists') return isTrue(`${response} !== undefined && ${pick({ pick: 'header', header: a.name }, response)} === undefined`);
    if (a.type === 'header') return compare(pick({ pick: 'header', header: a.name }, response), a.op, against, read);
    if (a.type === 'body') {
      const text = bodyText(response);
      // a file is apart, and an empty JSON becomes {}
      const filled = `(!!${response.replace(/\.last\(0\)\?\.json/g, '.last(0)?.binary')} || (${response}?.headers?.["content-length"] !== "0" && ${text}.trim() !== ""))`;
      if (a.op === 'is-empty') return isTrue(`${response} !== undefined && !${filled}`);
      if (a.op === 'not-empty') return isTrue(filled);
      if (a.op === 'is-json') return isTrue(`${filled} && ${bodyJson(response)} !== undefined`);
      return compare(text, a.op, against, read);
    }
    if (a.type === 'json' && a.op === 'not-exists') return isTrue(`${bodyJson(response)} !== undefined && ${pick({ pick: 'json', path: a.path }, response)} === undefined`);
    return a.type === 'json' ? compare(pick({ pick: 'json', path: a.path }, response), a.op, against, read, true) : null;
  }
  const group = (conditions, match) => ({ options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 }, combinator: match === 'any' ? 'or' : 'and', conditions: conditions.map((c, i) => ({ id: `c${i + 1}`, ...c })) });
  const looseIf = (conditions, match) => ({ conditions: group(conditions, match), looseTypeValidation: true, options: {} });
  /** The conditions of a block, and what could not be one. */
  function rulesOf(block, node, rules, ownResponse) {
    const read = reader(node, block, block.data.collectionId);
    return rules.map((rule) => {
      let made;
      let said;
      if (rule.on === 'variable') {
        said = `${rule.name} ${rule.op}`;
        const text = reader(node, block, block.data.collectionId, { orNothing: true })(rule.name);
        const asList = rule.op.startsWith('length-') || rule.op === 'contains' || rule.op === 'not-contains';
        const value = rule.path ? valueAt(`${JSON_OR_NOTHING}(${text})`, parsePath(rule.path) || []) : rule.op === 'type' ? `${JSON_OR_TEXT}(${text})` : asList ? `${LIST_OR_TEXT}(${text})` : text;
        made = compare(value, rule.op, str(rule.value), read, !!rule.path);
      } else {
        said = describeAssertion(rule.assertion);
        made = checkOf(rule.assertion, ownResponse || responseOf(node, rule.from), read);
      }
      if (!made) note(block, `This rule has no equivalent, and counts as false: ${said}`);
      return made || isTrue('false');
    });
  }

  // ── requests ──
  /** The node that sends a request; `soft`: an error status is a response like another. */
  function requestNode(block, soft, stops) {
    const { collectionId, requestId } = block.data;
    const entry = all.requests.get(`${collectionId} ${requestId}`);
    const label = nodeLabel(block);
    const refuse = (why) => {
      note(block, stops ? why : `${why}. Until then, it goes by its failure link`);
      return add(label, 'code', 2, { jsCode: `// ${why.replace(/[\r\n\u2028\u2029]+/g, ' ')}\nthrow new Error(${literal(`To do: ${label}`)});` }, { response: block.id, collection: collectionId, ...(stops ? {} : { onError: 'continueErrorOutput' }) });
    };
    if (!entry) return refuse('Its request is not in the collections: make it again');
    const r = isObject(entry.item.request) ? entry.item.request : {};
    const method = (str(r.method) || 'GET').toUpperCase();
    const other = [r.requestType === 'grpc' && 'gRPC', r.requestType === 'websocket' && 'WebSocket', r.mongodb && 'MongoDB', r.sql && 'SQL', r.database && 'database'].find(Boolean);
    if (other || !METHODS.includes(method)) return refuse(`A ${other || method.slice(0, 20)} request: use the node of n8n for it`);
    if (entry.approved.some((c) => c.trim())) scriptNotes(block, entry);
    if (entry.codes.length > entry.approved.length) note(block, 'Its scripts (or those of its folders) that wait for your review are left out');
    if (isObject(r.apilix) && list(r.apilix.schemaLinks).length > 0) note(block, 'The check of its response against a schema is left out');
    const node = add(label, 'httpRequest', 4.2, () => httpParameters(block, node, r, method, soft), { response: block.id, collection: collectionId, ...(stops ? {} : { onError: 'continueErrorOutput' }) });
    if (isObject(r.body) && (r.body.soap || (isObject(r.body.options) && isObject(r.body.options.raw) && r.body.options.raw.language === 'xml'))) note(block, 'n8n does not read a value in an XML response: add its XML node');
    const retries = block.type === 'request' ? block.data.retries : 0;
    if (retries > 0) {
      Object.assign(node.settings, { retryOnFail: true, maxTries: Math.min(5, retries + 1), waitBetweenTries: Math.min(5000, block.data.retryDelay) });
      note(block, `n8n sends again ${soft ? 'only when there is no answer, not after an error status or' : 'after an error only, not after'} a check that fails${retries + 1 > 5 ? ', and 5 times at most' : ''}${block.data.retryDelay > 5000 ? ', and waits 5 s at most in between' : ''}`, 'check');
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
    const pieces = (template) => partsOf(template).map((x) => (x.name === undefined ? x : { code: read(x.name, x.raw) }));
    const auth = isObject(r.auth) ? r.auth : {};
    const setting = (key) => { const rows = auth[auth.type]; return str(Array.isArray(rows) ? (list(rows).find((x) => x.key === key) || {}).value : isObject(rows) ? rows[key] : ''); };
    const inQuery = auth.type === 'apikey' && setting('in').trim() === 'query';
    const address = inQuery ? withoutParameter(str(url.raw), setting('key') || 'X-API-Key') : str(url.raw); // the key takes the place of one in the address
    p.url = emitParts(address.split(/(:[^/?#:{}\s]{1,200}(?=[/?#]|$))/).flatMap((piece) => (piece[0] === ':' && variables.has(piece.slice(1)) ? encodedPart(variables.get(piece.slice(1)), read) : pieces(piece))));
    const query = [];
    if (auth.type === 'bearer') setHeader('Authorization', emit(`Bearer ${setting('token')}`, read));
    else if (auth.type === 'apikey') (inQuery ? (name, value) => query.push({ name, value }) : setHeader)(emit(setting('key') || 'X-API-Key', read), emit(setting('value'), read));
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
      const rows = pairs(body.urlencoded);
      // n8n keeps the last one of the fields that have the same name
      if (new Set(rows.map((x) => str(x.key))).size < rows.length) send('raw', { rawContentType: 'application/x-www-form-urlencoded', body: emitParts(rows.flatMap((x, i) => [{ text: i > 0 ? '&' : '' }, encodedPart(str(x.key), read), { text: '=' }, encodedPart(str(x.value), read)])) });
      else send('form-urlencoded', { bodyParameters: { parameters: pairs(body.urlencoded).map((x) => ({ name: emit(str(x.key), read), value: emit(str(x.value), read) })) } });
    } else if (body.mode === 'formdata') {
      ofType();
      if (pairs(body.formdata).some((x) => x.type === 'file')) note(block, 'The files of its form are left out: add them as binary data');
      send('multipart-form-data', { bodyParameters: { parameters: pairs(body.formdata).filter((x) => x.type !== 'file').map((x) => ({ parameterType: 'formData', name: emit(str(x.key), read), value: emit(str(x.value), read) })) } });
    } else if (body.mode === 'file') note(block, 'The file it sends is left out: add it as binary data');

    if (query.length > 0) Object.assign(p, { sendQuery: true, queryParameters: { parameters: query } });
    if (headers.length > 0) Object.assign(p, { sendHeaders: true, headerParameters: { parameters: headers } });
    return { ...p, options: { response: { response: { fullResponse: true, ...(soft ? { neverError: true } : {}) } }, ...settingsOf(block, r) } };
  }

  function settingsOf(block, r) {
    const wanted = { ...all.settings, ...(isObject(r.requestSettings) ? r.requestSettings : {}) };
    const options = {};
    if (wanted.followRedirects === false) options.redirect = { redirect: { followRedirects: false } };
    // as Apilix does: 30 s without a setting (n8n waits 5 minutes), and never more than the block may wait
    const timeout = wanted.timeout === 0 ? Infinity : Number(wanted.timeout) > 0 ? Number(wanted.timeout) : 30000;
    const limit = Math.min(timeout, block.type === 'wait' ? block.data.timeout : Infinity);
    options.timeout = limit === Infinity ? 3600000 : limit;
    options.sendCredentialsOnCrossOriginRedirect = false;
    if (wanted.sslVerification === false) options.allowUnauthorizedCerts = true;
    if (Object.keys(wanted).some((key) => /proxy/i.test(key) && wanted[key])) note(block, 'Its proxy is left out: set it in the options of the node');
    return options;
  }

  /** The one thing of a script that is made again: a value of the JSON response kept in a variable. */
  function storedBy(entry) {
    const writes = {};
    const scopes = new Map();
    // they run as one script: after a line that is not understood, nothing is
    let rest = false;
    for (const codeText of entry.tests) {
      if (rest) break;
      const bodies = new Set();
      // a comment goes to the end of its line, whatever it holds
      const pieces = codeText.slice(0, 100000).split(/[\r\n\u2028\u2029]/).flatMap((row) => { const all = row.split(';').map((x) => x.trim()); const end = all.findIndex((x) => x.startsWith('//')); return end < 0 ? all : all.slice(0, end); });
      for (const line of pieces) {
        if (!line) continue;
        const json = /^(?:const|let|var) (\w{1,60})\s?=\s?(?:apx|pm)\.response\.json\(\)$/.exec(line);
        if (json) { bodies.add(json[1]); continue; }
        const set = /^(?:apx|pm)\.(environment|globals|collectionVariables|variables)\.set\(\s?(["'])([^"'{}\\]{1,200})\2\s?,\s?((?:apx|pm)\.response\.json\(\)|\w{1,60})((?:\??\.[A-Za-z_]\w{0,99}|\[\d{1,9}\]){0,30})\s?\)$/.exec(line);
        const steps = set && (set[4].endsWith('json()') || bodies.has(set[4])) ? access(parsePath(`$${set[5].replace(/\?/g, '')}`) || []) : null;
        const name = set ? set[3].trim() : '';
        // without a scope: the environment when it has the name, or the collection
        const scope = !set ? '' : set[1] === 'environment' || set[1] === 'globals' ? set[1] : set[1] === 'variables' && all.elsewhere.has(name) ? 'environment' : 'collection';
        if (steps === null || name.startsWith('$') || (scopes.has(name) && scopes.get(name) !== scope)) { rest = true; break; } // what comes next can depend on it
        writes[name] = steps;
        scopes.set(name, scope);
      }
    }
    return { writes, scopes, rest: rest || entry.approved.filter((c) => c.trim()).length > entry.tests.filter((c) => c.trim()).length };
  }
  function scriptNotes(block, entry) {
    if (storedBy(entry).rest) note(block, 'Its scripts (or those of its folders) are not converted, or only their beginning: what they do has to be made again');
  }

  /** The request, the variables its script keeps, then its checks. `ready`, `failed`: where to go. */
  function sendAndCheck(block, passed, failed, onward) {
    const entry = all.requests.get(`${block.data.collectionId} ${block.data.requestId}`);
    const asked = entry && isObject(entry.item.apilix) ? sanitizeAssertions(entry.item.apilix.assertions).filter((a) => a.enabled !== false) : [];
    const checks = asked.filter((a) => a.type !== 'time' && a.op !== 'format');
    for (const a of asked) if (!checks.includes(a)) note(block, `This check has no equivalent and is left out: ${describeAssertion(a)}`);
    // without a check, an error status is a failure: n8n says so itself, but then the failure path cannot read the response
    const direct = entry && isObject(entry.item.request) && ({ ...all.settings, ...(isObject(entry.item.request.requestSettings) ? entry.item.request.requestSettings : {}) }).followRedirects === false; // to n8n, a redirect is then an error
    const needsIf = asked.length > 0 || direct || (!!failed && !block.data.retries);
    if (failed && !needsIf) note(block, 'After a failure, nothing can be read in its response (status, body)');
    const node = requestNode(block, needsIf, !failed);
    if (onward && !failed) node.settings.onError = 'continueRegularOutput'; // in a cleanup, a failure does not keep the rest from running
    let last = keep(block, entry, node);
    if (node.type.endsWith('.httpRequest') && needsIf && (checks.length > 0 || asked.length === 0)) { // with checks, also those left out, an error status is not a failure by itself
      const response = responseIn(node);
      const test = add(`${nodeLabel(block)}: OK?`, 'if', 2.2, () => looseIf(checks.length > 0 ? checks.flatMap((a) => checkOf(a, response, reader(test, block, block.data.collectionId)) || []) : [isTrue(`${response}?.statusCode < 400`)]));
      wire(last, 0, at(test));
      wire(test, 1, failed || (onward && passed) || at(stop(`${nodeLabel(block)}: failed`, `${nodeLabel(block)}: a check failed`)));
      last = test;
    }
    wire(last, 0, passed);
    if (failed) wire(node, 1, failed);
    return node;
  }
  /** The variables that the script of a request takes out of its response. */
  function keep(block, entry, node, last = node) {
    const { writes, scopes } = entry && node.type.endsWith('.httpRequest') ? storedBy(entry) : { writes: {} };
    if (Object.keys(writes).length === 0) return last;
    const set = setNode(`${nodeLabel(block)}: variables`, () => Object.entries(writes).map(([name, steps]) => [name, textOf(`${bodyJson(responseIn(node))}${steps}`)]), Object.keys(writes));
    set.scopes = new Map([...scopes].map(([name, scope]) => [name, scope === 'collection' ? `collection ${block.data.collectionId}` : scope]));
    for (const name of Object.keys(writes)) kept.add(name);
    wire(last, 0, at(set));
    return set;
  }
  /** What a variable holds is a text. */
  const textOf = (value) => `={{ ((v) => (typeof v === "object" ? JSON.stringify(v) : v))(${value}) }}`;
  function setNode(name, entries, written) {
    const node = add(name, 'set', 3.4, () => ({ assignments: { assignments: entries().map(([key, value], i) => ({ id: `v${i + 1}`, name: emitParts([{ text: key }]), value, type: 'string' })) }, options: { dotNotation: false } }));
    for (const key of written) node.writes[key] = field(`$(${literal(node.name)}).last()`, key);
    return node;
  }
  const stop = (name, message) => add(name, 'stopAndError', 1, () => ({ errorMessage: emitParts([{ text: message.trim() || 'The flow ended as a failure' }]) }));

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
    if (to.type === 'end' && to.data.status !== 'failure' && after && after.branch) note(to, 'In a branch, it ends this branch only: the others go on, and what comes after them runs');
    if (after && after.back && after.back.has(to.id)) return after.back.get(to.id);
    // in a turn of a loop, what comes last goes back to it: the same block outside goes on elsewhere, and is made twice
    const here = after && (after.last || after.branch || ends(to, after.back)) ? after : null;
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
  /** `last`: in the cleanup, which nothing follows; `branch`: in a branch of a Parallel block, where it ends. */
  const within = (to, after) => Object.assign(to, after && after.last ? { last: true } : {}, after && after.branch ? { branch: after.branch } : {});
  const lazy = (block, output, after) => ({ lazy: () => follow(block, output, after) });
  const lazyIf = (block, output, after) => (next(block, output) ? lazy(block, output, after) : null);
  function entry(block, node) {
    place.set(block.id, at(node));
    if (block.note) node.settings.notes = block.note;
    return node;
  }

  const make = {
    request(block, after) {
      entry(block, sendAndCheck(block, lazy(block, 'success', after), lazyIf(block, 'failure', after), !!(after && after.last)));
    },
    wait(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      const from = add(`${label}: since`, 'set', 3.4, { assignments: { assignments: [{ id: 'v1', name: 'since', value: '={{ Date.now() }}', type: 'number' }] }, options: {} });
      entry(block, from);
      const failure = lazyIf(block, 'failure', after);
      const node = requestNode(block, true, false);
      wire(from, 0, at(node));
      if (node.type.endsWith('.code')) {
        if (failure) wire(node, 1, failure);
        else if (after && after.last) { node.settings.onError = 'continueRegularOutput'; wire(node, 0, lazy(block, 'ready', after)); } else delete node.settings.onError;
        return;
      }
      const response = responseIn(node);
      const answer = add(`${label}: answered`, 'set', 3.4, { assignments: { assignments: [{ id: 'v1', name: 'at', value: '={{ Date.now() }}', type: 'number' }] }, options: {} });
      wire(node, 0, at(answer));
      const ready = add(`${label}: ready?`, 'if', 2.2, () => looseIf(rulesOf(block, ready, d.rules, response), d.match));
      wire(keep(block, all.requests.get(`${d.collectionId} ${d.requestId}`), node, answer), 0, at(ready));
      wire(ready, 0, lazy(block, 'ready', after));
      const late = add(`${label}: too late?`, 'if', 2.2, () => looseIf([isTrue(`Date.now() - $(${literal(from.name)}).last().json.since >= ${d.timeout}`)]));
      wire(ready, 1, at(late));
      wire(node, 1, at(late)); // no answer yet: it is sent again
      const onward = after && after.last ? lazy(block, 'ready', after) : null; // in a cleanup, a failure does not keep the rest from running
      const tooLate = lazyIf(block, 'timeout', after) || onward || at(stop(`${label}: not ready`, `${label}: not ready after ${d.timeout / 1000} s`));
      const answered = add(`${label}: any answer?`, 'if', 2.2, () => looseIf([isTrue(`$(${literal(answer.name)}).isExecuted && $(${literal(answer.name)}).last().json.at >= $(${literal(from.name)}).last().json.since`)]));
      wire(late, 0, at(answered));
      wire(answered, 0, tooLate);
      wire(answered, 1, failure || onward || at(stop(`${label}: no answer`, `${label}: no answer after ${d.timeout / 1000} s`)));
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
        const read = reader(node, block);
        const alone = partsOf(d.value || '').length === 1 && partsOf(d.value)[0].name;
        const value = d.mode === 'response' ? pick(d, responseOf(node, d.from)) : alone ? reader(node, block, undefined, { orNothing: true })(alone, d.value) : `(${code(d.value, read)})`;
        // "contains" looks for an item in a list, and in the text of anything else
        const searched = d.mode === 'response' ? `((v) => (v === undefined || typeof v === "string" || Array.isArray(v) ? v : JSON.stringify(v)))(${value})` : `((t) => { try { const v = JSON.parse(t); return Array.isArray(v) ? v : t } catch (e) { return t } })(${value})`;
        return { rules: { values: d.cases.map((c, i) => ({ conditions: group([compare(c.op === 'contains' ? searched : value, c.op, c.value, read)]), renameOutput: true, outputKey: (c.name || `case ${i + 1}`).replace(/[{}=]/g, ' ') })) }, looseTypeValidation: true, options: { fallbackOutput: 'extra', renameFallbackOutput: 'otherwise' } };
      }));
      [...d.cases.map((c) => c.id), 'other'].forEach((output, i) => wire(node, i, lazy(block, output, after)));
    },
    loop(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      const items = entry(block, add(`${label}: items`, 'code', 2, () => {
        const read = reader(items, block);
        const source = d.mode === 'count' ? `((n) => (/^\\d+$/.test(n) ? Array.from({ length: Math.min(Number(n), ${d.max}) }, (_, i) => i + 1) : undefined))((${code(d.count, read)}).trim())`
          : d.mode === 'variable' ? `JSON.parse(${read(d.variable)})` : pick({ ...d, pick: 'json' }, responseOf(items, d.from));
        return { jsCode: `// The turns of the loop, one item for each\nconst list = ${source};\nif (!Array.isArray(list)) throw new Error(${literal(`${label}: this is not a list`)});\nconst text = (v) => (typeof v === "object" ? JSON.stringify(v) : String(v));\nreturn list.slice(0, ${d.max}).map((item, index) => ({\n  json: {\n    ...(item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).map(([k, v]) => [${literal(`${d.itemVar}.`)} + k, text(v)])) : {}),\n    [${literal(d.itemVar)}]: text(item),\n    [${literal(d.indexVar)}]: String(index),\n  },\n}));` };
      }, { alwaysOutputData: true, ...(after && after.last ? { onError: 'continueRegularOutput' } : {}) }));
      const any = add(`${label}: any?`, 'if', 2.2, () => looseIf([isTrue(`${field('', d.indexVar)} !== undefined`)]), { executeOnce: false });
      const node = add(label, 'splitInBatches', 3, { options: { reset: `={{ $prevNode.name === ${literal(any.name)} }}` } }, { executeOnce: false });
      const reads = (name) => field(`$(${literal(node.name)}).last(1)`, name);
      Object.assign(node, { writes: { [d.itemVar]: reads(d.itemVar), [d.indexVar]: reads(d.indexVar) }, writesUnder: `${d.itemVar}.`, reads, loops: true });
      wire(items, 0, at(any));
      wire(any, 0, at(node));
      if (d.together > 1) note(block, 'Its turns run one after the other', 'check');
      const done = lazy(block, 'done', after);
      wire(any, 1, done);
      wire(node, 0, done);
      const turn = within(at(node), after);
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
        const end = within(at(merge, i), after);
        end.branch = end;
        end.back = new Map([...((after && after.back) || new Map()).keys()].map((loop) => [loop, end])); // going back ends the branch
        end.back.set(block.id, end);
        bodies.push(() => wire(node, 0, follow(block, o, end)));
      });
    },
    flow(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      const called = all.flows.find((f) => f.id === d.flowId);
      if (!called) throw new Error(`${quoted(label)} runs a flow that is not there`);
      const passed = entry(block, setNode(`${label}: inputs`, () => {
        const read = reader(passed, block);
        // under names of their own, never those of the inputs: only the scripts give them, here or in the flow that runs this one
        const received = (name) => field(`$(${literal(trigger.name)}).last()`, name);
        if (!isMain) { for (const [key, ask] of inner.asks) asks.set(key, ask); for (const [key, blank] of inner.blanks) blanks.set(key, blank); }
        return [...d.inputs.map((i) => [i.name, emit(i.value, read)]), ...[...inner.asks].filter(([, { name, scope }]) => !isMain || givers(passed, inScope(name, scope)).found.length > 0).map(([key, { name, scope }]) => [key, `={{ ${readScopes(passed, name, [scope], () => (isMain ? 'undefined' : received(key)))} }}`]),
          ...[...inner.blanks].map(([key, { name, owner }]) => [key, `={{ ${isMain ? valueFor(name, owner, { onlyShared: true }) : received(key)} }}`])];
      }, []));
      const failed = lazyIf(block, 'failure', after);
      const inner = convertFlow(called, all, false);
      const text = JSON.stringify(inner.workflow);
      if (text.length > MAX_N8N_CHARS) throw new Error('This flow is too large for one n8n workflow');
      const node = add(label, 'executeWorkflow', 1.2, { source: 'parameter', workflowJson: text, mode: 'once', options: { waitForSubWorkflow: true } }, failed ? { onError: 'continueErrorOutput' } : after && after.last ? { onError: 'continueRegularOutput' } : {});
      node.returns = true;
      for (const name of inner.outputs) node.writes[name] = field(`$(${literal(node.name)}).last()`, name);
      wire(passed, 0, at(node));
      const lost = [...inner.kept].filter((name) => !inner.outputs.has(name));
      if (lost.length > 0) note(block, `What the scripts of the flow it runs keep does not come back: add ${lost.slice(0, 10).join(', ')} to the outputs of its End block`);
      wire(node, 0, lazy(block, 'success', after));
      if (failed) wire(node, 1, failed);
      note(block, 'The flow it runs is written inside its node: to edit it, make a workflow of it', 'check');
    },
    script(block, after) {
      const label = nodeLabel(block);
      const failed = lazyIf(block, 'failure', after);
      const node = entry(block, add(label, 'code', 2, { jsCode: `// The script of the flow. It uses the functions of Apilix (apx.*): write it again for n8n.\nthrow new Error(${literal(`To do: ${label}`)});\n\n${scriptOf(block).split(/\r\n|[\n\r\u2028\u2029]/).map((l) => `// ${l}`).join('\n')}` }, { collection: block.data.collectionId || undefined, ...(failed ? { onError: 'continueErrorOutput' } : after && after.last ? { onError: 'continueRegularOutput' } : {}) }));
      note(block, `Write its script again: until then, the node ${failed ? 'goes by its failure link' : after && after.last ? 'does nothing' : 'stops with an error'}`);
      wire(node, 0, lazy(block, 'success', after));
      if (failed) wire(node, 1, failed);
    },
    ai(block) {
      throw new Error(`${quoted(nodeLabel(block))} is an AI block: it cannot be exported to n8n yet`);
    },
    variable(block, after) {
      const d = block.data;
      const label = nodeLabel(block);
      // in code when it reads a response: a value that is not there stops the flow
      const node = entry(block, d.mode === 'response'
        ? add(label, 'code', 2, () => ({ jsCode: `const value = ${pick(d, responseOf(node, d.from))};\nif (value === undefined) throw new Error(${literal(`${label}: this is not in the response`)});\nreturn [{ json: { [${literal(d.name)}]: typeof value === "object" ? JSON.stringify(value) : String(value) } }];` }), after && after.last ? { onError: 'continueRegularOutput' } : {})
        : setNode(label, () => [[d.name, emit(d.value, reader(node, block))]], [d.name]));
      node.writes[d.name] = field(`$(${literal(node.name)}).last()`, d.name);
      wire(node, 0, lazy(block, 'next', after));
    },
    delay(block, after) {
      wire(entry(block, add(nodeLabel(block), 'wait', 1.1, { amount: block.data.ms / 1000, unit: 'seconds' })), 0, lazy(block, 'next', after));
    },
    end(block, after) {
      const d = block.data;
      if (d.status === 'failure') {
        if (d.values.length > 0) note(block, `A flow that fails gives nothing back in n8n: its outputs are left out (${d.values.map((v) => v.name).slice(0, 10).join(', ')})`);
        const node = entry(block, add(nodeLabel(block), 'stopAndError', 1, () => ({ errorMessage: d.message.trim() ? emit(d.message, reader(node, block)) : 'The flow ended as a failure' })));
        return;
      }
      const node = entry(block, setNode(nodeLabel(block), () => { const read = reader(node, block); return [...d.values.map((v) => [v.name, emit(v.value, read)]), ...(!isMain && d.values.some((v) => v.name === 'error') ? [['ended', 'success']] : [])]; }, [])); // to n8n, an item with only an "error" is a failure
      for (const v of d.values) outputs.add(v.name);
      wire(node, 0, after && after.branch ? after.branch : after && after.last ? null : cleaning);
    },
  };

  /** Also one that waits for a review: it is only a comment there. */
  function scriptOf(block) {
    const d = raw.nodes.find((x) => isObject(x) && x.id === block.id).data;
    return [d.apilixPendingScript, d.apilixPendingImport, d.script].find((x) => typeof x === 'string' && x.trim()) || '';
  }
  const outputs = new Set();
  const kept = new Set(); // by the scripts, in the environment
  const cleanup = flow.nodes.find((n) => n.type === 'cleanup' && next(n, 'next'));
  // n8n gives back what the last node gave: a flow that another one runs always ends on a node that gives something
  const done = isMain ? { node: null } : at(add('Done', 'noOp', 1, {}));
  let cleaning = null;
  place = new Map();
  if (cleanup) {
    const node = entry(cleanup, add(nodeLabel(cleanup), 'noOp', 1, {}));
    note(cleanup, 'It runs when the flow succeeds, not after an error: n8n has an "error workflow" for that');
    note(cleanup, 'What fails in it is not reported: the workflow still ends as a success', 'check');
    if (!isMain) note(cleanup, 'What a flow returns is what its last node gives: here, one of the cleanup', 'check');
    cleaning = at(node);
    node.writes.flowStatus = '"passed"';
    wire(node, 0, lazy(cleanup, 'next', { ...done, last: true }));
  }
  wire(values, 0, lazy(start, 'next', cleaning || done));
  for (let i = 0; ;) {
    if (i < wires.length) { const w = wires[i++]; if (w.to.lazy) w.to = w.to.lazy(); } else if (bodies.length > 0) bodies.shift()(); else break;
  }
  const everyLink = wires.filter((w) => w.to && w.to.node).map((w) => ({ from: w.from, out: w.out, to: w.to.node, in: w.to.in }));
  // what nothing leads to is not in the workflow: nothing may read it
  const reached = new Set([trigger]);
  const leads = new Map();
  for (const w of everyLink) leads.set(w.from, [...(leads.get(w.from) || []), w.to]);
  for (const n of reached) for (const to of leads.get(n) || []) reached.add(to);
  const linked = everyLink.filter((w) => reached.has(w.from));
  for (const w of linked) { into.set(w.to, [...(into.get(w.to) || []), w]); out.set(w.from, [...(out.get(w.from) || []), w.to]); }
  // "Values" comes last: the others say what it holds
  for (const n of [...nodes.filter((x) => x !== values && reached.has(x)), values]) if (typeof n.parameters === 'function') n.parameters = n.parameters();
  if (flow.nodes.some((n) => n.type !== 'cleanup' && n !== start && ![...made.values()].some((m) => m.has(n.id)))) note(null, 'The blocks that nothing leads to are left out', 'check');
  return { workflow: workflowOf(flow, nodes, linked), outputs, asks, blanks, kept };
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
  const placed = nodes.filter((n) => column.has(n));
  const connections = {};
  for (const n of placed) {
    const mine = linked.filter((w) => w.from === n).sort((a, b) => a.out - b.out);
    if (mine.length === 0) continue;
    const main = Array.from({ length: mine[mine.length - 1].out + 1 }, () => []);
    for (const w of mine) if (!main[w.out].some((t) => t.node === w.to.name && t.index === w.in)) main[w.out].push({ node: w.to.name, type: 'main', index: w.in });
    connections[n.name] = { main };
  }
  return {
    name: flow.name,
    nodes: placed.map((n) => ({ id: `node-${n.index + 1}`, name: n.name, type: n.type, typeVersion: n.typeVersion, position: place.get(n), parameters: n.parameters, ...n.settings })),
    connections,
    settings: { executionOrder: 'v1' },
  };
}

// ─── The file ────────────────────────────────────────────────────────────────

/** A name from the workspace in the Markdown of a note: never a link or an image. */
const plain = (text) => text.replace(/[\r\n`<>[\]()!*_#|{}=]+/g, ' ').replace(/:\/\//g, ' ').trim();

/** Is the text of a response used as it was received? n8n reads a JSON one, and it is written again, without its spaces. */
function readsText({ flows, collections }) {
  const text = (a) => isObject(a) && a.type === 'body' && !['is-json', 'is-empty', 'not-empty'].includes(a.op);
  const inFlow = flows.some((f) => list(f.nodes).some((n) => isObject(n.data) && ((n.data.pick === 'body' && n.data.mode === 'response') || list(n.data.rules).some((x) => text(x.assertion)))));
  return inFlow || collections.some((c) => requestsOf(c).some((x) => isObject(x.item.apilix) && list(x.item.apilix.assertions).some(text)));
}

/**
 * @param {object} file  a flow file with its requests: what readFlowPackage() gives
 * @param {{ otherVariables?: Iterable<string> }} [options] the names that the environment and the globals give a value to: it wins over that of the collection;
 *   `settings`: those of the requests in the app (`timeout`, `followRedirects`, `sslVerification`), and the names of those that n8n has to be given (`leftOut`); `checkDomains`: are they kept to the allowed domains?
 * @returns {{ workflow: object, notes: Array<{ block: string, text: string, kind: 'todo'|'check' }> }}
 *   `todo`: what is not converted, or has to be filled in; `check`: what does not work quite the same way
 * @throws {Error} with a message for the user
 */
function flowToN8n(file, { otherVariables = [], settings = {} } = {}) {
  const notes = [];
  const seen = new Set();
  const all = {
    flows: file.flows, collections: file.collections, count: 0, missing: new Set(), elsewhere: new Set(otherVariables), expanded: 0, settings,
    requests: new Map(file.collections.flatMap((c) => requestsOf({ ...c, item: applyInheritedAuth(c.item, c.auth) }).map((r) => [`${c._id} ${r.id}`, r]))),
    note(block, text, kind) { const key = `${block} ${text}`; if (!seen.has(key)) { seen.add(key); notes.push({ block, text, kind }); } },
  };
  const { workflow } = convertFlow(file.flow, all, true);
  if (readsText(file)) all.note('', 'The text of a JSON response is not kept as it was received: its spaces and line breaks are lost where the whole body is read', 'check');
  const { leftOut = [], checkDomains } = settings;
  if (checkDomains) all.note('', 'Nothing limits the domains the requests are sent to: the allowed domains of the collections are not in the export', 'check');
  if (leftOut.length > 0) all.note('', `Settings of Apilix that are not in the export, to set in n8n: ${leftOut.join(', ')}`, 'todo');
  if (all.missing.size > 0) all.note('Values', `Fill in: ${[...all.missing].slice(0, 20).join(', ')}${all.missing.size > 20 ? '…' : ''}`, 'todo');
  const masked = JSON.stringify(workflow).split(REDACTED).length - 1;
  if (masked > 0) all.note('', `Replace the ${masked} masked value${masked === 1 ? '' : 's'} (<redacted>), better with credentials of n8n`, 'todo');
  if (JSON.stringify(workflow).includes('n8n-nodes-base.httpRequest')) all.note('', 'n8n reads a JSON response itself: whole numbers of more than 15 digits are rounded, an empty one becomes an empty object, and so does one that cannot be read when the request has checks or a failure link (it is an error otherwise). What comes as a file (application/octet-stream) cannot be read by the next blocks, nor a value in an XML response without the XML node of n8n', 'check');
  if (JSON.stringify(workflow).includes('n8n-nodes-base.httpRequest')) all.note('', 'The cookies that a response sets are not sent again by the next requests', 'check');
  notes.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'todo' ? -1 : 1));
  const lines = (kind) => notes.filter((n) => n.kind === kind).slice(0, 40).map((n) => `- ${n.block ? `**${plain(n.block)}**: ` : ''}${plain(n.text)}`);
  const content = [`## Exported from Apilix`, ...(lines('todo').length > 0 ? ['### To do', ...lines('todo')] : []), ...(lines('check').length > 0 ? ['### Not quite the same', ...lines('check')] : [])].join('\n');
  const height = Math.min(1200, 120 + 44 * notes.length);
  workflow.nodes.push({ id: 'node-note', name: NOTE_NAME, type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, -height - 60], parameters: { content, width: 620, height } });
  if (JSON.stringify(workflow).length > MAX_N8N_CHARS) throw new Error('This flow is too large for one n8n workflow');
  return { workflow, notes };
}

module.exports = { flowToN8n };
