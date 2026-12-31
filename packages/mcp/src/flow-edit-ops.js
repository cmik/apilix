'use strict';

/**
 * Creating and changing flows, as pure operations on a workspace document (see ops.js for the conventions). The agent
 * writes the blocks as get_flow shows them; ids of collections, requests, flows and environments are resolved here.
 *
 *  - A value get_flow masked or cut can only be sent back as it was shown, with what stands around it: it then keeps the
 *    real one. It cannot be moved, renamed or edited, and a literal credential is refused.
 *  - A change must not add a problem that keeps the flow from running.
 *  - Nothing here runs a flow.
 */

const model = require('@apilix/core/flow-model');
const { arrange, placeAfter } = require('@apilix/core/flow-layout');
const coreRedact = require('@apilix/core/redact');
const { redactAnyText } = require('@apilix/core/flow-text');
const { internals } = require('./ops');
const { findNode } = require('./model');
const { publicFlow, maskFlow, cleanMessage, comparedNames } = require('./flow-ops');

const { begin, fail, isPlain, cleanName, newId, PLACEHOLDER } = internals;
const { checkFlow, readFlows, findFlow, subFlows, flowContent, outputsOf, nodeLabel } = model;

const TRUNCATED = '...[truncated ';
/** What get_flow shows of a description: the app takes longer ones. */
const MAX_DESCRIPTION = 4000;
const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PENDING = ['apilixPendingScript', 'apilixPendingSync', 'apilixPendingImport'];
const list = (v) => (Array.isArray(v) ? v : []);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** The same content, whatever the order of the keys. */
function same(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a).filter((k) => a[k] !== undefined);
  return keys.length === Object.keys(b).filter((k) => b[k] !== undefined).length && keys.every((k) => has(b, k) && same(a[k], b[k]));
}

/** Does it hold a text that get_flow masked or cut? */
function hidden(v, depth = 0) {
  if (typeof v === 'string') return v.includes(PLACEHOLDER) || v.includes(TRUNCATED);
  return !!v && typeof v === 'object' && depth < 60 && Object.values(v).some((x) => hidden(x, depth + 1));
}

/** Settings as the agent sends them, with the real values behind what comes back as it was `shown`. */
function restore(given, shown, real, where, merge) {
  const refuse = () => fail(`${where}: a value shown as "${PLACEHOLDER}" (or cut) can only be sent back unchanged, with its name and what goes with it. Use a {{variable}} for a new value`);
  const out = {};
  const plain = (o) => Object.fromEntries(Object.entries(isPlain(o) ? o : {}).filter(([, v]) => !Array.isArray(v)));
  const own = plain(given);
  if (merge) {
    // what is not given stays (the ids are not settings, see links); a masked value stays with its name
    for (const [key, v] of Object.entries(real)) if (has(shown, key) && !has(given, key)) out[key] = structuredClone(v);
    for (const [key, v] of Object.entries(own)) {
      if (hidden(v) && !same(v, shown[key])) refuse();
      out[key] = hidden(v) ? real[key] : v;
    }
    const keepsValue = hidden(shown.value) && (own.value === undefined || hidden(own.value)) && out.mode !== 'response';
    // the saved answer of an AI block is masked for the name of its variable, when it is a text
    if (hidden(shown.saved) && (own.saved === undefined || hidden(own.saved)) && ['name', 'output'].some((key) => own[key] !== undefined && own[key] !== shown[key])) refuse();
    if (keepsValue && own.name !== undefined && own.name !== shown.name) refuse();
  } else {
    const kept = hidden(own);
    if (kept && !same(own, plain(shown))) refuse();
    Object.assign(out, kept ? plain(real) : own);
  }
  for (const [key, rows] of Object.entries(given)) {
    if (!Array.isArray(rows)) continue;
    const before = list(isPlain(shown) ? shown[key] : undefined);
    const used = new Set();
    for (const row of rows) {
      // rows that look the same once masked: which one went away cannot be told
      const alike = hidden(row) ? before.flatMap((x, i) => (same(x, row) ? [real[key][i]] : [])) : [];
      if (alike.length > 1 && rows.filter((x) => same(x, row)).length !== alike.length && alike.some((x) => hidden(x) || !same(x, alike[0]))) {
        fail(`${where}: several "${key}" look the same because their values are masked, so one of them cannot be removed or added here: the user does it in the app`);
      }
    }
    out[key] = rows.map((row) => {
      const i = before.findIndex((x, at) => !used.has(at) && same(x, row));
      if (i >= 0) { used.add(i); return structuredClone(real[key][i]); }
      if (hidden(row)) refuse();
      return row;
    });
  }
  // a case is masked for what the block compares: something else there would show it
  if (hidden(list(isPlain(shown) ? shown.cases : undefined)) && (has(given, 'cases') ? hidden(given.cases) : merge)
    && COMPARED.some((key) => (has(given, key) || !merge) && !same(given[key], shown[key]))) refuse();
  return out;
}

/** What the cases of a Switch block are compared with. */
const COMPARED = ['mode', 'value', 'pick', 'path', 'header'];

/** Names that say a value is a credential. Others ("code", "key") are masked when read, but a condition must be able to compare them. */
const CREDENTIAL_NAME = /pass(word|wd|phrase)|secret|token|authori[sz]ation|api[-_]?key|pwd|jwt|session[-_]?(id|key)|access[-_ ]?key|(client|sign(ing)?|encryption)[-_ ]?key|credential|cookie|private[-_]?key/i;
const ORDER = /^(gt|gte|lt|lte|length-.*)$/;
/** The value of these is a word of the comparison ("string", "uuid"). */
const isKind = (check) => /^(type|format|class)$/.test(check.op) && /^[a-z0-9-]{1,12}$/i.test(String(check.value));

/** Names and values that are about a credential without being one. */
const ABOUT = /(token|secret|cookie)[-_]?(type|name|count|length|expir\w*)$/i;
const NOT_A_SECRET = /^(true|false|null|bearer|basic|mac|jwt|httponly|secure|samesite(=\w{1,6})?|path=\/)$/i;
/** A value under a name that says it is a credential. */
const isCredentialName = (name) => CREDENTIAL_NAME.test(name)
  // "pass", "userPw", "bearer", "signature"...: what is masked when read, but for the words that mean other things too ("countryCode", "sort_key")
  || coreRedact.isSensitiveName(name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter((w) => !/^(code|key)$/i.test(w)).join(' '));
const underName = (name, value) => isCredentialName(String(name)) && !ABOUT.test(String(name)) && typeof value === 'string' && value !== '' && !NOT_A_SECRET.test(value) && coreRedact.redactValue(value, false) !== value;

/** A JSON or a form with a password in it. */
function bodyHolds(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    if (/^[^\s=&<{[]+=[^\n]*$/.test(text.trim())) return text.trim().split('&').some((pair) => { const at = pair.indexOf('='); return at > 0 && underName(coreRedact.safeDecode(pair.slice(0, at)), pair.slice(at + 1)); });
    return isCredentialName(text) && String(coreRedact.redactBodyText(text, false)).includes(PLACEHOLDER);
  }
  const walk = (v, name, depth) => {
    if (depth > 60) return true;
    if (Array.isArray(v)) return v.some((x) => walk(x, name, depth + 1));
    if (isPlain(v)) return Object.entries(v).some(([k, x]) => walk(x, isCredentialName(k) ? k : name, depth + 1));
    return name !== '' && v !== null && underName(name, String(v));
  };
  return walk(parsed, '', 0);
}

/** Does it hold a literal credential: a password in a URL or in a JSON body, a known secret? Whatever the server may show (--include-credentials). */
function holdsCredential(value, redactor, { body = false, code = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes(PLACEHOLDER)) return false;
  const clean = code ? coreRedact.redactUrlsInCode(value, false) : coreRedact.redactUrlsInText(value, false, true);
  return [clean, redactor.scrub(value)].some((v) => String(v).includes(PLACEHOLDER)) || (body && bodyHolds(value));
}

/** A literal password or token is typed by the user in the app, never by an agent. `known`: what was there already, as it is stored and as it is read. */
function noCredential(data, known, redactor, where) {
  const refuse = (name) => fail(`${where}: ${name} would hold a literal credential. Use a {{variable}}: the user types its value in the app`);
  const fresh = (key) => list(data[key]).filter((r) => !known.some((k) => list(k[key]).some((b) => same(b, r))));
  /** The texts of an AI block: also in the middle of a sentence. */
  const inProse = (v) => holdsCredential(v, redactor, { body: true }) || (typeof v === 'string' && !v.includes(PLACEHOLDER) && redactAnyText(v) !== v);
  const kept = (...keys) => known.some((k) => keys.every((key) => k[key] === data[key]));
  for (const { name, value } of [...fresh('inputs'), ...fresh('values'), ...(data.mode === 'value' && !kept('name', 'value') ? [data] : [])]) {
    if (underName(name, value) || holdsCredential(value, redactor, { body: true })) refuse(`"${String(name ?? 'value').slice(0, 80)}"`);
  }
  for (const { name, description } of [...fresh('inputs'), ...fresh('values')]) if (holdsCredential(description, redactor, { body: true })) refuse(`the description of "${String(name).slice(0, 80)}"`);
  for (const r of fresh('rules')) {
    const check = isPlain(r.assertion) ? r.assertion : r;
    const names = [r.name, check.name, check.path].filter((n) => typeof n === 'string');
    if ((!ORDER.test(check.op) && !isKind(check) && names.some((n) => underName(n, check.value))) || holdsCredential(check.value, redactor, { body: true })) refuse('a rule');
  }
  // the same case can be a credential once the block compares something else
  for (const c of kept(...COMPARED) ? fresh('cases') : list(data.cases)) {
    if ((!ORDER.test(c.op) && comparedNames(data).some((n) => underName(n, c.value))) || [c.value, c.name].some((v) => holdsCredential(v, redactor, { body: true }))) refuse('a case');
  }
  for (const { name, description } of fresh('fields')) if (inProse(description)) refuse(`the description of "${String(name).slice(0, 80)}"`);
  if (!kept('name', 'saved') && data.output !== 'json' && underName(data.name, data.saved)) refuse('"saved"');
  for (const key of ['prompt', 'system', 'saved']) if (!kept(key) && inProse(data[key])) refuse(`"${key}"`);
  for (const key of ['message', 'script', 'count']) if (!kept(key) && holdsCredential(data[key], redactor, { code: key === 'script' })) refuse(`"${key}"`);
}

/** The settings that would not be stored as they were given: what the agent wrote, what it would become. */
function altered(given, stored, path = '') {
  const flat = (v) => (Array.isArray(v) ? v.join(',') : String(v)).replace(/\s+/g, '');
  const out = { changed: [], ignored: [] };
  for (const [key, value] of Object.entries(given)) {
    const at = `${path}${key}`;
    if (value === undefined) continue;
    if (!has(stored, key)) { out.ignored.push(at); continue; }
    let inner = [];
    if (isPlain(value) && isPlain(stored[key])) inner = [altered(value, stored[key], `${at}.`)];
    else if (Array.isArray(value) && value.some(isPlain)) {
      // the empty line of a form is left out; what cannot be read is refused elsewhere
      if (Array.isArray(stored[key]) && value.length === stored[key].length) inner = value.map((v, i) => (isPlain(v) ? altered(v, stored[key][i], `${at}[${i}].`) : { changed: [], ignored: [] }));
    } else if (flat(value) !== flat(stored[key])) out.changed.push(`"${at}" cannot be ${JSON.stringify(value).slice(0, 80)} (it would become ${JSON.stringify(stored[key]).slice(0, 80)})`);
    for (const i of inner) { out.changed.push(...i.changed); out.ignored.push(...i.ignored); }
  }
  return out;
}

/** Id of a collection of this workspace, from the id list_collections gives. */
function collectionOf(doc, file, ref, where) {
  const m = /^(.*\.json)#(\d{1,6})$/.exec(ref);
  const collection = m && m[1] === file ? list(doc.collections)[Number(m[2])] : undefined;
  if (!isPlain(collection) || !collection._id) fail(`${where}: "${String(ref).slice(0, 80)}" is not a collection of this workspace; get ids from list_collections`);
  return collection;
}

/** The ids in the settings of a block, from what it names. What is not given stays as it was (`old`). */
function links(doc, file, block, old, shown, where) {
  const before = (old && old.data) || {};
  const text = (key) => { if (block[key] === undefined || block[key] === null) return null; if (typeof block[key] !== 'string') fail(`${where}: "${key}" must be a text`); return block[key]; };
  /** Not given, or given as get_flow showed it (even when it is gone since). */
  const unchanged = (...keys) => !!old && keys.every((k) => block[k] === undefined || block[k] === shown[k]);
  /** null takes it away; one that is gone is not shown, and stays when it is not given. */
  const kept = (key, stored) => unchanged(key) && !(block[key] === null && stored);
  switch (block.type) {
    case 'request':
    case 'wait': {
      if (unchanged('collection', 'request')) return { collectionId: before.collectionId, requestId: before.requestId, name: before.name };
      const ref = block.collection === undefined ? shown && shown.collection : text('collection');
      if (!ref || !text('request')) fail(`${where}: a ${block.type} block needs "collection" and "request"`);
      const collection = collectionOf(doc, file, ref, where);
      let hit;
      try { hit = findNode(collection, block.request, { type: 'request' }); } catch (e) { fail(`${where}: ${e.message}`); }
      if (typeof hit.node.id !== 'string' || !hit.node.id) fail(`${where}: this request has no id yet; the user must open the workspace in the app once`);
      return { collectionId: collection._id, requestId: hit.node.id, name: String(hit.node.name || '').slice(0, 200) };
    }
    case 'script':
      if (kept('collection', before.collectionId)) return { collectionId: before.collectionId || '' };
      return { collectionId: text('collection') ? collectionOf(doc, file, block.collection, where)._id : '' };
    case 'flow': {
      if (unchanged('flow')) return { flowId: before.flowId, name: before.name };
      if (!text('flow')) fail(`${where}: a flow block needs "flow" (id or name)`);
      const { flow, error } = findFlow(doc.flows, block.flow);
      if (!flow) fail(`${where}: ${error}`);
      return { flowId: flow.id, name: flow.name.slice(0, 200) };
    }
    case 'start': {
      if (kept('environment', before.environmentId)) return { environmentId: before.environmentId || '' };
      if (!text('environment')) return { environmentId: '' };
      const m = /^(.*\.json)#(\d{1,6})$/.exec(block.environment);
      const environment = m && m[1] === file ? list(doc.environments)[Number(m[2])] : undefined;
      if (!isPlain(environment) || !environment._id) fail(`${where}: "${block.environment.slice(0, 80)}" is not an environment of this workspace; get ids from list_collections`);
      return { environmentId: environment._id };
    }
    default: return {};
  }
}

const KEYS = {
  request: ['collection', 'request'], wait: ['collection', 'request'], script: ['collection'], flow: ['flow'], start: ['environment'],
};
const ID_SETTINGS = new Set(['collectionId', 'requestId', 'flowId', 'environmentId', ...PENDING]);

/** A block of the flow, from what the agent wrote. `merge`: what is not given stays. */
function buildBlock(doc, file, block, old, shown, merge, ignored, redactor) {
  const where = `block "${block.id}"`;
  const type = block.type === undefined && old ? old.type : block.type;
  if (!model.NODE_TYPES.includes(type)) fail(`${where}: "type" must be one of ${model.NODE_TYPES.join(', ')}`);
  if (old && !shown) fail(`${where} is beyond the ${model.MAX_NODES} blocks a flow can have: the user must repair it in the app first`);
  if (old && old.type !== type) fail(`${where} is a ${old.type} block: remove it and add another one to change its kind`);
  for (const key of ['collection', 'request', 'flow', 'environment']) if (block[key] !== undefined && !list(KEYS[type]).includes(key)) fail(`${where}: "${key}" does not go with a ${type} block`);
  const given = block.settings === undefined ? {} : block.settings;
  if (!isPlain(given)) fail(`${where}: "settings" must be an object`);
  const wrong = Object.keys(given).find((k) => ID_SETTINGS.has(k));
  if (wrong) fail(`${where}: "${wrong}" is not written in "settings"; use ${list(KEYS[type]).map((k) => `"${k}"`).join(' and ') || 'nothing'} on the block`);
  const { data: cleaned, errors: knownErrors } = old ? cleanBlock(old) : { errors: [] };
  const settings = restore(given, old ? shown.settings : undefined, cleaned, where, merge && !!old);
  const node = { id: block.id, type, x: old ? old.x : 0, y: old ? old.y : 0, data: { ...settings, ...links(doc, file, { ...block, type }, old, shown, where) } };

  const own = old && typeof old.label === 'string' ? old.label : undefined;
  let label = own;
  if (block.label !== undefined && !(old && block.label === shown.label)) {
    if (typeof block.label !== 'string' || hidden(block.label)) fail(`${where}: "label" must be a text, not a masked one`);
    if (holdsCredential(block.label, redactor)) fail(`${where}: "label" would hold a literal credential`);
    label = block.label.trim().slice(0, model.MAX_NAME);
  }
  if (label && label !== nodeLabel({ type, data: node.data })) node.label = label;

  const ownNote = old && typeof old.note === 'string' ? old.note : undefined;
  let note = ownNote;
  if (block.note !== undefined && !(old && block.note === shown.note)) {
    if (block.note !== null && (typeof block.note !== 'string' || hidden(block.note))) fail(`${where}: "note" must be a text, not a masked one`);
    if (holdsCredential(block.note, redactor, { body: true })) fail(`${where}: "note" would hold a literal credential`);
    if (block.note && block.note.length > model.MAX_NOTE) fail(`${where}: "note": ${model.MAX_NOTE} characters at most`);
    note = block.note || undefined;
  }
  if (note !== undefined) node.note = note;

  const raw = old && isPlain(old.data) ? old.data : {};
  /** What the agent did not touch stays as it is stored, even when it cannot be read: a rule must not go away without a word. */
  const touched = (key) => !old || (has(given, key) ? !same(given[key], shown.settings[key]) : !merge && has(shown.settings, key));
  const asStored = Object.keys(settings).filter((key) => has(raw, key) && !touched(key));
  for (const key of asStored) node.data[key] = raw[key];
  const { data } = cleanBlock(node);
  for (const key of asStored) if (has(data, key)) data[key] = raw[key];
  // a script that waits for the user's review keeps waiting: only another script takes its place
  // so does an AI block, until each text it came with is another one
  const textsOf = (d) => (type === 'ai' ? [d.prompt, d.system, d.saved, ...list(d.fields).map((f) => f && f.description)] : type === 'script' ? [d.script] : []).map((v) => String(v || ''));
  const [before, now] = [textsOf(raw), textsOf(data)];
  if (old && before.length > 0 && (before.some((v) => v && now.includes(v)) || before.every((v) => !v) && now.every((v) => !v))) for (const key of PENDING) if (raw[key] !== undefined) { data[key] = raw[key]; node.data[key] = raw[key]; }
  // an error that was there is no reason to refuse, unless it is in what the agent wrote
  const rest = cleanBlock({ ...node, data: Object.fromEntries(Object.entries(node.data).filter(([key]) => !touched(key))) }).errors;
  const left = knownErrors.filter((e) => rest.includes(e));
  const errors = cleanBlock(node).errors.filter((e) => { const i = left.indexOf(e); if (i >= 0) left.splice(i, 1); return i < 0; });
  if (errors.length > 0) fail(`${where}: ${errors.map(cleanMessage).join('; ')}. Nothing was changed`);
  const mine = Object.fromEntries(Object.entries(settings).filter(([key]) => has(given, key) && touched(key)));
  const lost = altered(mine, data);
  if (lost.changed.length > 0) fail(`${where}: ${lost.changed.slice(0, 5).join('; ')}. Nothing was changed`);
  ignored.push(...lost.ignored.map((key) => `${block.id}.${key}`));
  for (const key of ['rules', 'cases', 'inputs', 'values']) {
    const gone = Array.isArray(raw[key]) && touched(key) ? raw[key].length - list(cleaned[key]).length : 0;
    if (gone > 0) ignored.push(`${block.id}.${key}: ${gone} that could not be read before ${gone === 1 ? 'is' : 'are'} gone`);
  }
  noCredential(data, old ? [raw, cleaned] : [], redactor, where);
  if (old && node.label === own && note === ownNote && same(data, Object.fromEntries(Object.keys(data).map((k) => [k, has(raw, k) ? raw[k] : cleaned[k]])))) return old;
  // what this version does not know, the user's app may
  const unknown = Object.fromEntries(Object.entries(raw).filter(([key]) => !has(data, key) && !has(given, key) && !PENDING.includes(key) && !has(cleaned || {}, key)));
  const { label: _label, note: _note, ...around } = old || {};
  return { ...around, ...node, data: { ...unknown, ...data } };
}

/** What is wrong, without the name of the block: that can change. */
const bare = (message, node) => (node && message.startsWith(`"${nodeLabel(node)}" `) ? message.slice(nodeLabel(node).length + 3) : message);

/** The settings of one block as the app reads them, and what is wrong in them. */
function cleanBlock(node) {
  const { flow, issues } = checkFlow({ id: 'x', nodes: [{ ...node, id: 'x' }], edges: [] });
  const errors = issues.filter((i) => i.level === 'error' && i.nodeId && !/ reads the response of a block that is not there$/.test(i.message)).map((i) => bare(i.message, node));
  return { data: flow && flow.nodes[0] ? flow.nodes[0].data : {}, errors };
}

/** The links of a block, from its `outputs`: { success: "id of the next block" }, null for none. */
function linksOf(node, outputs, byId, before, merge) {
  const where = `block "${node.id}"`;
  if (outputs !== undefined && !isPlain(outputs)) fail(`${where}: "outputs" must be an object, such as { "success": "id of the next block" }`);
  const allowed = outputsOf(node);
  // the outputs that are not given keep their links as they are, even two on the same one
  const kept = merge ? before.filter((e) => allowed.includes(e.out) && byId.has(e.to) && !(outputs && has(outputs, e.out))) : [];
  const to = [];
  for (const [out, next] of Object.entries(outputs || {})) {
    if (!allowed.includes(out)) fail(`${where} has no output "${out.slice(0, 40)}" (it has: ${allowed.join(', ') || 'none'})`);
    if (next === null) continue;
    if (typeof next !== 'string' || !byId.has(next)) fail(`${where}: output "${out}" leads to a block that is not there: ${String(next).slice(0, 80)}`);
    if (model.isEntry(byId.get(next))) fail(`${where}: nothing can lead to the ${nodeLabel({ type: byId.get(next).type })} block`);
    to.push([out, next]);
  }
  return [...kept, ...to.map(([out, next]) => before.find((e) => e.out === out && e.to === next) || { id: newId(), from: node.id, out, to: next })];
}

const context = (doc) => ({ collections: list(doc.collections), environments: list(doc.environments), flows: list(doc.flows) });
const errorsOf = (raw, doc) => checkFlow(raw, context(doc)).issues.filter((i) => i.level === 'error');

/** Flows that ran before a change and do not any more. */
function brokenBy(before, after, changed) {
  const runs = (doc) => new Set(readFlows(doc.flows).filter((f) => f.id !== changed && subFlowIds(f, before).has(changed)).filter((f) => errorsOf(f, doc).length === 0).map((f) => f.id));
  const now = runs(after);
  return [...runs(before)].filter((id) => !now.has(id)).map((id) => ({ flow: id, name: String(readFlows(after.flows).find((f) => f.id === id).name) }));
}
const subFlowIds = (flow, doc) => new Set(subFlows(flow, doc.flows).flows.map((f) => f.id));

/** Put the result in the document, once it is known to add no problem. */
function finish(workspace, doc, next, old, changes, ignored) {
  const at = old ? doc.flows.findIndex((f) => isPlain(f) && f.id === old.id) : doc.flows.length;
  doc.flows[at] = next;
  // a message can quote the name of this flow, which can change
  const keyOf = (i, flow) => `${i.nodeId || ''} ${bare(i.message, flow.nodes.find((n) => isPlain(n) && n.id === i.nodeId)).split(`"${String(flow.name).trim()}"`).join('""')}`;
  const before = new Map();
  for (const i of old ? errorsOf(old, workspace) : []) before.set(keyOf(i, old), (before.get(keyOf(i, old)) || 0) + 1);
  const { issues } = checkFlow(next, context(doc));
  const left = new Map(before);
  const added = issues.filter((i) => { if (i.level !== 'error') return false; const key = keyOf(i, next); const n = left.get(key) || 0; if (n > 0) left.set(key, n - 1); return n === 0; });
  if (added.length > 0) fail(`The flow could not run, so nothing was changed: ${added.slice(0, 10).map((i) => `${i.nodeId ? `[${i.nodeId}] ` : ''}${cleanMessage(i.message)}`).join('; ')}`);
  const sensitive = !old || !same(flowContent(old), flowContent(next));
  if (sensitive || !same(old, next)) next.updatedAt = new Date().toISOString();
  const problems = issues.map((i) => ({ level: i.level, ...(i.nodeId ? { block: i.nodeId } : {}), message: cleanMessage(i.message) }));
  return { doc, id: next.id, created: !old, blocks: next.nodes.length, changes, sensitive, problems, ignored, breaks: old ? brokenBy(workspace, doc, old.id) : [] };
}

/** Where the new blocks go: everything in columns for a new flow, next to the block before them in one the user arranged. */
function place(flow, fresh, all) {
  if (all) return arrange(flow);
  const waiting = new Map(flow.nodes.filter((n) => fresh.has(n.id)).map((n) => [n.id, n]));
  const placed = flow.nodes.filter((n) => !waiting.has(n.id));
  const at = new Map();
  while (waiting.size > 0) {
    const link = flow.edges.find((e) => waiting.has(e.to) && !waiting.has(e.from));
    const node = link ? waiting.get(link.to) : waiting.values().next().value;
    const spot = { ...node, ...placeAfter({ nodes: placed, edges: [] }, link ? link.from : null, node) };
    waiting.delete(node.id); placed.push(spot); at.set(node.id, spot);
  }
  return { ...flow, nodes: flow.nodes.map((n) => at.get(n.id) || n) };
}

function readBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > model.MAX_NODES) fail(`blocks must list 1 to ${model.MAX_NODES} entries`);
  const seen = new Set();
  for (const b of blocks) {
    if (!isPlain(b) || typeof b.id !== 'string' || !b.id) fail('Each block needs an "id" (letters, digits, "-" and "_")');
    if (seen.has(b.id)) fail(`Two blocks have the id "${b.id.slice(0, 80)}"`);
    seen.add(b.id);
  }
  return blocks;
}

function openFlow(workspace, file, wanted, redactor) {
  const { flow, error } = findFlow(workspace.flows, wanted);
  if (!flow) fail(`${error}: list_flows gives the ids`);
  if (!checkFlow(flow).flow) fail('This flow was made with a newer version of Apilix: it cannot be changed here');
  const ids = list(flow.nodes).map((n) => (isPlain(n) ? n.id : undefined));
  if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) fail('This flow has blocks that cannot be read: the user must repair it in the app first');
  const plain = publicFlow(workspace, file, flow.id);
  const shown = maskFlow(plain, redactor);
  return { flow, shown, blocks: new Map(shown.blocks.map((b, i) => [plain.blocks[i].id, b])) };
}

function texts(next, args, old, shown, changes, redactor, flows) {
  for (const key of ['name', 'description']) if (args[key] !== undefined && !(old && args[key] === shown[key]) && holdsCredential(args[key], redactor, { body: key === 'description' })) fail(`${key}: a literal credential cannot be written`);
  if (args.name !== undefined && !(old && args.name === shown.name)) {
    if (hidden(args.name)) fail('name: a masked text cannot be written');
    const name = cleanName(args.name, 'name').slice(0, model.MAX_NAME);
    if (old && name !== old.name.trim() && readFlows(flows).some((f) => f.id !== old.id && f.name.trim() === name)) fail(`A flow named "${name.slice(0, 80)}" already exists here`);
    if (!old || name !== old.name) changes.push('name');
    next.name = name;
  }
  if (args.description !== undefined && !(old && args.description === (shown.description || ''))) {
    if (hidden(args.description)) fail('description: a masked text cannot be written');
    if (old && String(old.description || '').length > MAX_DESCRIPTION) fail(`description: the present one is longer than the ${MAX_DESCRIPTION} characters get_flow shows, so the user changes it in the app`);
    if (args.description.length > MAX_DESCRIPTION) fail(`description: ${MAX_DESCRIPTION} characters at most`);
    if (args.description) next.description = args.description; else delete next.description;
    changes.push('description');
  }
}

/** Create a flow (no `flow`), or replace the blocks of one. */
function upsertFlow(workspace, args, { file, redactor }) {
  const doc = begin(workspace);
  if (!Array.isArray(doc.flows)) doc.flows = [];
  const opened = args.flow === undefined ? null : openFlow(workspace, file, args.flow, redactor);
  const old = opened && opened.flow;
  if (!old) {
    if (args.name === undefined || args.blocks === undefined) fail('A new flow needs a name and blocks');
    if (doc.flows.length >= model.MAX_FLOWS) fail(`A workspace holds ${model.MAX_FLOWS} flows at most`);
    if (readFlows(doc.flows).some((f) => f.name.trim() === args.name.trim())) fail(`A flow named "${args.name.trim().slice(0, 80)}" already exists here; edit it instead`);
  }
  const what = [];
  let next = old ? structuredClone(old) : { id: newId(), name: '', version: model.FLOW_VERSION, nodes: [], edges: [] };
  texts(next, args, old, opened && opened.shown, what, redactor, doc.flows);
  const ignored = [];
  if (args.blocks !== undefined) next = graph(workspace, file, next, readBlocks(args.blocks), opened, { merge: false, redactor, remove: [], arrangeAll: args.arrange === true }, what, ignored);
  const changes = old ? [`~ flow "${redactor.prose(old.name)}": ${what.join(', ') || 'no change'}`] : [`+ flow "${next.name}": ${next.nodes.length} blocks${scriptsIn(next)}`];
  return finish(workspace, doc, next, old, changes, ignored);
}

const scriptsIn = (flow) => { const n = flow.nodes.filter((x) => x.type === 'script').length; return n ? ` (${n} script${n === 1 ? '' : 's'})` : ''; };

/** Add, change and remove some blocks. */
function patchFlow(workspace, args, { file, redactor }) {
  const doc = begin(workspace);
  const opened = openFlow(workspace, file, args.flow, redactor);
  const what = [];
  let next = structuredClone(opened.flow);
  texts(next, args, opened.flow, opened.shown, what, redactor, doc.flows);
  const ignored = [];
  const remove = list(args.remove);
  if (args.blocks !== undefined || remove.length > 0 || args.arrange === true) {
    next = graph(workspace, file, next, args.blocks === undefined ? [] : readBlocks(args.blocks), opened, { merge: true, redactor, remove, arrangeAll: args.arrange === true }, what, ignored);
  }
  return finish(workspace, doc, next, opened.flow, [`~ flow "${redactor.prose(opened.flow.name)}": ${what.join(', ') || 'no change'}`], ignored);
}

/** The flow with the blocks that were given. `merge`: over those it has; otherwise in their place. */
function graph(workspace, file, flow, given, opened, { merge, redactor, remove, arrangeAll }, what, ignored) {
  const before = new Map(flow.nodes.map((n) => [n.id, n]));
  for (const id of remove) {
    if (!before.has(id)) fail(`There is no block "${String(id).slice(0, 80)}" to remove`);
    if (before.get(id).type === 'start') fail('The Start block cannot be removed');
    if (given.some((b) => b.id === id)) fail(`Block "${id}" is both changed and removed`);
  }
  const fresh = new Set();
  const written = new Map(given.map((b) => {
    const old = before.get(b.id);
    if (!old) { if (!BLOCK_ID.test(b.id)) fail(`"${b.id.slice(0, 80)}" cannot be the id of a new block: use letters, digits, "-" and "_"`); fresh.add(b.id); }
    const node = buildBlock(workspace, file, b, old, opened ? opened.blocks.get(b.id) : undefined, merge, ignored, redactor);
    if (!old) what.push(`+ ${node.type} "${b.id}"`); else if (node !== old) what.push(`~ ${node.type} "${b.id}"`);
    return [b.id, node];
  }));
  const nodes = merge ? [...flow.nodes.filter((n) => !remove.includes(n.id)).map((n) => written.get(n.id) || n), ...[...written.values()].filter((n) => fresh.has(n.id))] : [...written.values()];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const id of before.keys()) if (!byId.has(id)) what.push(`- ${before.get(id).type} "${id}"`);
  const outputs = new Map(given.map((b) => [b.id, b.outputs]));
  const oldEdges = flow.edges.filter(isPlain);
  const edges = nodes.flatMap((n) => {
    const mine = oldEdges.filter((e) => e.from === n.id);
    return written.has(n.id) ? linksOf(n, outputs.get(n.id), byId, mine, merge) : mine.filter((e) => byId.has(e.to));
  });
  const wires = (l) => l.map((e) => `${e.from} ${e.out} ${e.to}`).sort().join('\n');
  if (opened && wires(edges) !== wires(oldEdges)) what.push('links');
  // the order of the blocks and links says nothing: kept when nothing else changed
  const unchanged = nodes.length === flow.nodes.length && nodes.every((n) => before.get(n.id) === n);
  const next = { ...flow, nodes: unchanged ? flow.nodes : nodes, edges: wires(edges) === wires(oldEdges) ? flow.edges : edges };
  return place(next, fresh, arrangeAll || !opened || ![...before.values()].some((n) => n.type !== 'start' && byId.has(n.id)));
}

function deleteFlow(workspace, { flow: wanted }, { redactor }) {
  const doc = begin(workspace);
  const { flow, error } = findFlow(doc.flows, wanted);
  if (!flow) fail(`${error}: list_flows gives the ids`);
  doc.flows = doc.flows.filter((f) => !isPlain(f) || f.id !== flow.id);
  return { doc, id: flow.id, changes: [`- flow "${redactor.prose(flow.name)}"`], sensitive: false, breaks: brokenBy(workspace, doc, flow.id) };
}

module.exports = { upsertFlow, patchFlow, deleteFlow };
