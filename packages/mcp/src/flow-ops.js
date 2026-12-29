'use strict';

/** The flows of a workspace document, for reading only (they are made in the app). */

const { readFlows, checkFlow, findFlow, nodeLabel, indexRequests, MAX_FLOWS } = require('@apilix/core/flow-model');
const { WorkspaceError } = require('./workspace');

const MAX_TEXT_SHOWN = 4000;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

/** How a request block names its request: the collection as in list_collections, the request by its id and the name it has now (the one it had when it is gone). */
function requestOf(doc, file, names, node) {
  const index = list(doc.collections).findIndex((c) => isObject(c) && c._id === node.data.collectionId);
  return { collection: index < 0 ? null : `${file}#${index}`, request: node.data.requestId, name: names.get(node.data.collectionId)?.get(node.data.requestId) || node.data.name };
}

const context = (doc) => ({ collections: list(doc.collections), environments: list(doc.environments) });
const flowName = (raw) => String(raw.name || 'Untitled flow').slice(0, 200);

/** Every flow; with `request` (an id or a name), those that send it. */
function publicFlows(doc, file, request) {
  const wanted = request === undefined ? null : request.trim().toLowerCase();
  const out = [];
  const names = indexRequests(doc.collections);
  for (const raw of readFlows(doc.flows).slice(0, MAX_FLOWS)) {
    const { flow, issues } = checkFlow(raw, context(doc));
    const requests = flow ? flow.nodes.filter((n) => n.type === 'request').map((n) => ({ block: n.id, ...requestOf(doc, file, names, n) })) : [];
    if (wanted !== null && !requests.some((r) => r.request === request || r.name.trim().toLowerCase() === wanted)) continue;
    out.push({ id: raw.id, name: flowName(raw), ...(flow && flow.description ? { description: flow.description } : {}), blocks: list(raw.nodes).length, requests, canRun: !issues.some((i) => i.level === 'error') });
  }
  return out;
}

/** One flow: its blocks, where each output goes, and what keeps it from running. */
function publicFlow(doc, file, wanted) {
  const { flow: raw, error } = findFlow(doc.flows, wanted);
  if (!raw) throw new WorkspaceError(`${error}: list_flows gives the ids`, 'ENOTFOUND');
  const { flow, issues } = checkFlow(raw, context(doc));
  const problems = issues.map((i) => ({ level: i.level, ...(i.nodeId ? { block: i.nodeId } : {}), message: i.message }));
  if (!flow) return { id: raw.id, name: flowName(raw), blocks: [], problems };
  const names = indexRequests(doc.collections);
  const blocks = flow.nodes.map((n) => {
    const { collectionId: _c, requestId: _r, name: _n, ...settings } = n.data;
    const outputs = Object.fromEntries(flow.edges.filter((e) => e.from === n.id).map((e) => [e.out, e.to]));
    return { id: n.id, type: n.type, label: nodeLabel(n), ...(n.type === 'request' ? { ...requestOf(doc, file, names, n), settings } : { settings: n.data }), outputs };
  });
  return { id: flow.id, name: flow.name, ...(flow.description ? { description: flow.description } : {}), blocks, problems };
}

/**
 * The answer without credentials: what stands under a name that looks like one, whatever its length, and the passwords in
 * URLs. Done on this answer only: a value of a flow ("CARD_DECLINED" under `error.code`) must not be masked elsewhere.
 */
function maskFlow(flow, redactor) {
  const text = (v) => (typeof v === 'string' ? redactor.text(v, MAX_TEXT_SHOWN) : v);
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
    const out = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, text(v)]));
    if (d.value !== undefined) out.value = named(d.name, d.value);
    if (Array.isArray(d.inputs)) out.inputs = d.inputs.map((x) => ({ ...x, value: named(x.name, x.value) }));
    if (Array.isArray(d.rules)) out.rules = d.rules.map(rule);
    return out;
  };
  return redactor.scrubDeep({ ...flow, name: text(flow.name), ...(flow.description ? { description: text(flow.description) } : {}), blocks: flow.blocks.map((b) => ({ ...b, label: text(b.label), settings: settings(b.settings) })) });
}

/** The same for a list: names and descriptions. */
const maskList = (flows, redactor) => redactor.scrubDeep(flows.map((f) => ({ ...f, name: redactor.text(f.name), ...(f.description ? { description: redactor.text(f.description, MAX_TEXT_SHOWN) } : {}) })));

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

module.exports = { publicFlows, publicFlow, maskFlow, maskList, sharedVariables };
