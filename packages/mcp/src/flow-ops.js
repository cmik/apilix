'use strict';

/** The flows of a workspace document, as the agent reads them (flow-edit-ops.js changes them). */

const { readFlows, checkFlow, subFlows, findFlow, nodeLabel, sendsRequest, indexRequests, MAX_FLOWS } = require('@apilix/core/flow-model');
const { redactAnyText } = require('@apilix/core/flow-text');
const { WorkspaceError } = require('./workspace');

const MAX_TEXT_SHOWN = 4000;
/** A script is edited as a whole: a longer part of it is shown. */
const MAX_SCRIPT_SHOWN = 20000;
/** For all the scripts of a flow: an answer holds 100000 characters. */
const MAX_SCRIPTS_SHOWN = 50000;
/** For all the notes of its blocks. */
const MAX_NOTES_SHOWN = 15000;
/** Of a description in the list of flows. */
const MAX_LISTED = 300;
/** The name of a missing request, cut in the message: a URL without its end could not be cleaned. The block gives the name. */
const CUT_NAME = /(uses a (?:request|flow) that no longer exists) \("[\s\S]*$/;
/** Same for the other names a message quotes: what looks like a URL goes, as its password could have lost the "@" that tells it. */
const cleanMessage = (message) => message.replace(CUT_NAME, '$1').split(' ').map((word) => (word.includes('://') ? '<url>' : word)).join(' ');
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

const collectionOf = (doc, file, node) => { const index = list(doc.collections).findIndex((c) => isObject(c) && c._id === node.data.collectionId); return index < 0 ? null : `${file}#${index}`; };
const environmentOf = (doc, file, id) => { const index = id ? list(doc.environments).findIndex((e) => isObject(e) && e._id === id) : -1; return index < 0 ? null : `${file}#${index}`; };
/** One that is gone is left out: null says that there is none. */
const orGone = (key, id, found) => (id && found === null ? {} : { [key]: found });
/** How a request block names its request: the collection as in list_collections, the request by its id and the name it has now (the one it had when it is gone). */
function requestOf(doc, file, names, node) {
  return { collection: collectionOf(doc, file, node), request: node.data.requestId, name: names.get(node.data.collectionId)?.get(node.data.requestId) || node.data.name };
}

const context = (doc) => ({ collections: list(doc.collections), environments: list(doc.environments), flows: list(doc.flows), checked: new Map() });
const flowName = (raw) => String(raw.name || 'Untitled flow').slice(0, 200);

/** Every flow; with `request` (an id or a name), those that send it, themselves or by a flow they run (`through`). */
function publicFlows(doc, file, request) {
  const wanted = request === undefined ? null : request.trim().toLowerCase();
  const out = [];
  const names = indexRequests(doc.collections);
  const known = context(doc);
  const checked = readFlows(doc.flows).slice(0, MAX_FLOWS).map((raw) => ({ raw, ...checkFlow(raw, known) }));
  const requestsOf = (flow) => (flow ? flow.nodes.filter(sendsRequest).map((n) => ({ block: n.id, ...requestOf(doc, file, names, n) })) : []);
  const sends = (requests) => requests.some((r) => r.request === request || r.name.trim().toLowerCase() === wanted);
  const senders = wanted === null ? null : new Set(checked.filter((c) => sends(requestsOf(c.flow))).map((c) => c.raw.id));
  for (const { raw, flow, issues } of checked) {
    const requests = requestsOf(flow);
    const through = senders && flow ? subFlows(flow, doc.flows).flows.filter((f) => f.id !== raw.id && senders.has(f.id)).map((f) => f.id) : [];
    if (senders && !senders.has(raw.id) && through.length === 0) continue;
    out.push({ id: raw.id, name: flowName(raw), ...(flow && flow.description ? { description: flow.description } : {}), blocks: list(raw.nodes).length, requests, ...(through.length > 0 ? { through } : {}), canRun: !issues.some((i) => i.level === 'error') });
  }
  return out;
}

/** One flow: its blocks, where each output goes, and what keeps it from running. */
function publicFlow(doc, file, wanted) {
  const { flow: raw, error } = findFlow(doc.flows, wanted);
  if (!raw) throw new WorkspaceError(`${error}: list_flows gives the ids`, 'ENOTFOUND');
  const { flow, issues } = checkFlow(raw, context(doc));
  const problems = issues.map((i) => ({ level: i.level, ...(i.nodeId ? { block: i.nodeId } : {}), message: cleanMessage(i.message) }));
  if (!flow) return { id: raw.id, name: flowName(raw), blocks: [], problems };
  const names = indexRequests(doc.collections);
  const known = readFlows(doc.flows);
  const blocks = flow.nodes.map((n) => {
    const { collectionId, requestId: _r, flowId, environmentId, ...settings } = n.data;
    if (sendsRequest(n) || n.type === 'flow') delete settings.name;
    // what it leads to is told by ids the other tools take, next to the settings
    const refs = {
      request: () => requestOf(doc, file, names, n),
      wait: () => requestOf(doc, file, names, n),
      script: () => orGone('collection', collectionId, collectionId ? collectionOf(doc, file, n) : null),
      flow: () => ({ flow: flowId, name: (known.find((f) => f.id === flowId) || n.data).name }),
      start: () => orGone('environment', environmentId, environmentOf(doc, file, environmentId)),
    }[n.type];
    const outputs = Object.fromEntries(flow.edges.filter((e) => e.from === n.id).map((e) => [e.out, e.to]));
    return { id: n.id, type: n.type, label: nodeLabel(n), ...(n.note ? { note: n.note } : {}), ...(refs ? refs() : {}), settings, outputs };
  });
  // as it is stored: a longer one is cut where it is seen (cleanTexts)
  return { id: flow.id, name: flow.name, ...(flow.description ? { description: raw.description } : {}), blocks, problems };
}

/** Every text of an answer without the passwords of its URLs and the known secrets: names, labels and messages quote each other. */
function cleanTexts(v, redactor, scriptMax = MAX_SCRIPT_SHOWN, depth = 0, isScript = false) {
  if (typeof v === 'string') return redactor.scrub(isScript ? redactor.code(v, scriptMax) : redactor.prose(v, MAX_TEXT_SHOWN));
  if (!v || typeof v !== 'object' || depth > 60) return v;
  if (Array.isArray(v)) return v.map((x) => cleanTexts(x, redactor, scriptMax, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanTexts(x, redactor, scriptMax, depth + 1, k === 'script')]));
}

/** What the value of a Switch block goes by: its variables, or the names in its path. */
function comparedNames(d) {
  const from = d.mode === 'response' ? [d.header, d.path] : [...String(d.value ?? '').matchAll(/\{\{([^{}]*)\}\}/g)].map((m) => m[1]);
  return ['value', ...from.flatMap((name) => String(name ?? '').split(/[.[\]'"]+/))].filter(Boolean);
}

/**
 * The answer without credentials: what stands under a name that looks like one, whatever its length, and the passwords in
 * URLs. Done on this answer only: a value of a flow ("CARD_DECLINED" under `error.code`) must not be masked elsewhere.
 */
function maskFlow(flow, redactor) {
  const text = (v) => (typeof v === 'string' ? redactor.prose(v, MAX_TEXT_SHOWN) : v);
  // a value can also be a JSON or a form with a password in it
  const named = (name, v) => (v === undefined || v === null || v === '' ? v : text(redactor.body(redactor.byName(String(name ?? ''), v))));
  const namesOf = (path) => String(path ?? '').split(/[.[\]'"]+/).filter(Boolean);
  const rule = (r) => {
    const check = isObject(r.assertion) ? r.assertion : r;
    if (check.value === undefined) return r;
    // `password` in the path "$.user.password", `tokens` in "tokens[0]", or the variable itself
    const value = [r.name, check.name || 'value', ...namesOf(check.path)].filter(Boolean).reduce((v, name) => named(name, v), check.value);
    return r.assertion ? { ...r, assertion: { ...check, value } } : { ...r, value };
  };
  const settings = (d) => {
    const out = { ...d };
    if (d.value !== undefined) out.value = named(d.name, d.value);
    for (const key of ['inputs', 'values']) if (Array.isArray(d[key])) out[key] = d[key].map((x) => ({ ...x, value: named(x.name, x.value), ...(x.description ? { description: text(redactor.body(x.description)) } : {}) }));
    for (const key of ['prompt', 'system', 'saved']) if (typeof d[key] === 'string') out[key] = text(redactAnyText(redactor.body(d[key])));
    if (d.saved && d.output !== 'json') out.saved = named(d.name, out.saved);
    if (Array.isArray(d.fields)) out.fields = d.fields.map((f) => (f.description ? { ...f, description: text(redactAnyText(redactor.body(f.description))) } : f));
    if (Array.isArray(d.rules)) out.rules = d.rules.map(rule);
    // a case compares with what the block reads: {{password}}, or a field of this name
    if (Array.isArray(d.cases)) out.cases = d.cases.map((c) => ({ ...c, value: comparedNames(d).reduce((v, name) => named(name, v), c.value) }));
    return out;
  };
  /** The short ones are shown whole; the long ones share what is left. */
  const fairMax = (texts, each, all) => {
    const lengths = texts.map((t) => Math.min(t.length, each)).sort((a, b) => a - b);
    let left = all;
    for (const [i, length] of lengths.entries()) {
      const share = Math.floor(left / (lengths.length - i));
      if (length > share) return share;
      left -= length;
    }
    return each;
  };
  const scriptMax = fairMax(flow.blocks.flatMap((b) => (typeof b.settings.script === 'string' ? [b.settings.script] : [])), MAX_SCRIPT_SHOWN, MAX_SCRIPTS_SHOWN);
  const noteMax = fairMax(flow.blocks.flatMap((b) => (b.note ? [b.note] : [])), MAX_TEXT_SHOWN, MAX_NOTES_SHOWN);
  return cleanTexts({ ...flow, ...(flow.description ? { description: redactor.body(flow.description) } : {}), blocks: flow.blocks.map((b) => ({ ...b, ...(b.note ? { note: redactor.prose(redactor.body(b.note), noteMax) } : {}), settings: settings(b.settings) })) }, redactor, scriptMax);
}

/** The same for a list. */
function maskList(flows, redactor) {
  // a description can hold a sample of a body, with a password in it
  const clean = cleanTexts(Array.isArray(flows) ? flows.map((f) => (f.description ? { ...f, description: redactor.body(f.description) } : f)) : flows, redactor);
  return Array.isArray(clean) ? clean.map((f) => (f.description ? { ...f, description: redactor.prose(f.description, MAX_LISTED) } : f)) : clean;
}

/** The variables of the workspace that are not in an environment, with their secret flag. */
function sharedVariables(doc) {
  const meta = isObject(doc.globalVariableMeta) ? doc.globalVariableMeta : {};
  const rows = isObject(doc.globalVariables) ? Object.entries(doc.globalVariables).map(([key, value]) => ({ key, value, secret: isObject(meta[key]) && meta[key].secret === true })) : [];
  for (const c of list(doc.collections)) {
    if (!isObject(c)) continue;
    const own = isObject(doc.collectionVariables) && isObject(doc.collectionVariables[c._id]) ? doc.collectionVariables[c._id] : {};
    const secret = new Set(list(c.variable).filter((v) => isObject(v) && (v.secret === true || v.type === 'secret')).map((v) => v.key));
    rows.push(...list(c.variable).filter(isObject), ...Object.entries(own).map(([key, value]) => ({ key, value, secret: secret.has(key) })));
  }
  return rows;
}

module.exports = { cleanMessage, comparedNames, publicFlows, publicFlow, maskFlow, maskList, sharedVariables };
