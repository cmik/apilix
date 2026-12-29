'use strict';

/** The flows of a workspace document, for reading only (they are made in the app). */

const { readFlows, checkFlow, findFlow, nodeLabel, MAX_FLOWS } = require('@apilix/core/flow-model');
const { WorkspaceError } = require('./workspace');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

/** How a request block names its request: the collection as in list_collections, the request by its id and name. */
function requestOf(doc, file, node) {
  const index = list(doc.collections).findIndex((c) => isObject(c) && c._id === node.data.collectionId);
  return { collection: index < 0 ? null : `${file}#${index}`, request: node.data.requestId, name: node.data.name };
}

const context = (doc) => ({ collections: list(doc.collections), environments: list(doc.environments) });
const flowName = (raw) => String(raw.name || 'Untitled flow').slice(0, 200);

/** Every flow; with `request` (an id or a name), those that send it. */
function publicFlows(doc, file, request) {
  const wanted = request === undefined ? null : request.trim().toLowerCase();
  const out = [];
  for (const raw of readFlows(doc.flows).slice(0, MAX_FLOWS)) {
    const { flow, issues } = checkFlow(raw, context(doc));
    const requests = flow ? flow.nodes.filter((n) => n.type === 'request').map((n) => ({ block: n.id, ...requestOf(doc, file, n) })) : [];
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
  const blocks = flow.nodes.map((n) => {
    const { collectionId: _c, requestId: _r, name: _n, ...settings } = n.data;
    const outputs = Object.fromEntries(flow.edges.filter((e) => e.from === n.id).map((e) => [e.out, e.to]));
    return { id: n.id, type: n.type, label: nodeLabel(n), ...(n.type === 'request' ? { ...requestOf(doc, file, n), settings } : { settings: n.data }), outputs };
  });
  return { id: flow.id, name: flow.name, ...(flow.description ? { description: flow.description } : {}), blocks, problems };
}

/** Literal values under names that look like a credential, as rows for the redactor. */
function namedValues(doc) {
  const rows = [];
  const add = (key, value) => { if (typeof key === 'string' && typeof value === 'string') rows.push({ key, value }); };
  for (const raw of readFlows(doc.flows)) {
    for (const n of list(raw.nodes)) {
      const d = isObject(n) && isObject(n.data) ? n.data : {};
      for (const input of list(d.inputs)) if (isObject(input)) add(input.name, input.value);
      add(d.name, d.value);
      for (const rule of list(d.rules)) {
        if (!isObject(rule)) continue;
        const check = isObject(rule.assertion) ? rule.assertion : rule;
        for (const key of [rule.name, check.path, check.name, check.target]) add(typeof key === 'string' ? key.split(/[.[\]'"]+/).filter(Boolean).pop() : undefined, check.value);
      }
    }
  }
  return rows;
}

/** The variables of the workspace that are not in an environment, with their secret flag. */
function sharedVariables(doc) {
  const meta = isObject(doc.globalVariableMeta) ? doc.globalVariableMeta : {};
  const rows = isObject(doc.globalVariables) ? Object.entries(doc.globalVariables).map(([key, value]) => ({ key, value, secret: isObject(meta[key]) && meta[key].secret === true })) : [];
  for (const c of list(doc.collections)) {
    if (!isObject(c)) continue;
    const own = isObject(doc.collectionVariables) && isObject(doc.collectionVariables[c._id]) ? doc.collectionVariables[c._id] : {};
    const secret = new Set(list(c.variable).filter((v) => isObject(v) && v.secret === true).map((v) => v.key));
    rows.push(...list(c.variable).filter(isObject), ...Object.entries(own).map(([key, value]) => ({ key, value, secret: secret.has(key) })));
  }
  return rows;
}

module.exports = { publicFlows, publicFlow, namedValues, sharedVariables };
