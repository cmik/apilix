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
const { internals } = require('./ops');
const { findNode } = require('./model');
const { publicFlow, maskFlow, cleanMessage } = require('./flow-ops');

const { begin, fail, isPlain, cleanName, newId, PLACEHOLDER } = internals;
const { checkFlow, readFlows, findFlow, subFlows, flowContent, outputsOf, nodeLabel } = model;

const TRUNCATED = '...[truncated ';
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
function restore(given, shown, real, where) {
  const refuse = () => fail(`${where}: a value shown as "${PLACEHOLDER}" (or cut) can only be sent back unchanged, with its name and what goes with it. Use a {{variable}} for a new value`);
  const out = {};
  const plain = (o) => Object.fromEntries(Object.entries(isPlain(o) ? o : {}).filter(([, v]) => !Array.isArray(v)));
  const own = plain(given);
  const kept = hidden(own);
  if (kept && !same(own, plain(shown))) refuse();
  Object.assign(out, kept ? plain(real) : own);
  for (const [key, rows] of Object.entries(given)) {
    if (!Array.isArray(rows)) continue;
    const before = list(isPlain(shown) ? shown[key] : undefined);
    const used = new Set();
    out[key] = rows.map((row) => {
      const i = before.findIndex((x, at) => !used.has(at) && same(x, row));
      if (i >= 0) { used.add(i); return structuredClone(real[key][i]); }
      if (hidden(row)) refuse();
      return row;
    });
  }
  return out;
}

/** A literal password or token is typed by the user in the app, never by an agent. `before`: what was there already. */
function noCredential(data, before, where) {
  const rows = [...['inputs', 'values'].flatMap((k) => list(data[k]).filter((r) => !list(before && before[k]).some((b) => same(b, r)))), ...(data.mode === 'value' && !same(data, before) ? [data] : [])];
  for (const { name, value } of rows) {
    if (typeof value !== 'string' || !value) continue;
    if (coreRedact.redactByName(String(name), value, false) !== value || coreRedact.redactUrlsInText(value, false) !== value) {
      fail(`${where}: "${String(name).slice(0, 80)}" would hold a literal credential. Use a {{variable}}: the user types its value in the app`);
    }
  }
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
  switch (block.type) {
    case 'request': {
      if (unchanged('collection', 'request')) return { collectionId: before.collectionId, requestId: before.requestId, name: before.name };
      const ref = block.collection === undefined ? shown && shown.collection : text('collection');
      if (!ref || !text('request')) fail(`${where}: a request block needs "collection" and "request"`);
      const collection = collectionOf(doc, file, ref, where);
      let hit;
      try { hit = findNode(collection, block.request, { type: 'request' }); } catch (e) { fail(`${where}: ${e.message}`); }
      if (typeof hit.node.id !== 'string' || !hit.node.id) fail(`${where}: this request has no id yet; the user must open the workspace in the app once`);
      return { collectionId: collection._id, requestId: hit.node.id, name: String(hit.node.name || '').slice(0, 200) };
    }
    case 'script':
      if (unchanged('collection')) return { collectionId: before.collectionId || '' };
      return { collectionId: text('collection') ? collectionOf(doc, file, block.collection, where)._id : '' };
    case 'flow': {
      if (unchanged('flow')) return { flowId: before.flowId, name: before.name };
      if (!text('flow')) fail(`${where}: a flow block needs "flow" (id or name)`);
      const { flow, error } = findFlow(doc.flows, block.flow);
      if (!flow) fail(`${where}: ${error}`);
      return { flowId: flow.id, name: flow.name.slice(0, 200) };
    }
    case 'start': {
      if (unchanged('environment')) return { environmentId: before.environmentId || '' };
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
  request: ['collection', 'request'], script: ['collection'], flow: ['flow'], start: ['environment'],
};
const ID_SETTINGS = new Set(['collectionId', 'requestId', 'flowId', 'environmentId', ...PENDING]);

/** A block of the flow, from what the agent wrote. `merge`: what is not given stays. */
function buildBlock(doc, file, block, old, shown, merge, ignored) {
  const where = `block "${block.id}"`;
  const type = block.type === undefined && old ? old.type : block.type;
  if (!model.NODE_TYPES.includes(type)) fail(`${where}: "type" must be one of ${model.NODE_TYPES.join(', ')}`);
  if (old && old.type !== type) fail(`${where} is a ${old.type} block: remove it and add another one to change its kind`);
  for (const key of ['collection', 'request', 'flow', 'environment']) if (block[key] !== undefined && !list(KEYS[type]).includes(key)) fail(`${where}: "${key}" does not go with a ${type} block`);
  const given = block.settings === undefined ? {} : block.settings;
  if (!isPlain(given)) fail(`${where}: "settings" must be an object`);
  const wrong = Object.keys(given).find((k) => ID_SETTINGS.has(k));
  if (wrong) fail(`${where}: "${wrong}" is not written in "settings"; use ${list(KEYS[type]).map((k) => `"${k}"`).join(' and ') || 'nothing'} on the block`);
  const { data: cleaned, errors: knownErrors } = old ? cleanBlock(old) : { errors: [] };
  const settings = restore(merge && old ? { ...shown.settings, ...given } : given, old ? shown.settings : undefined, cleaned, where);
  const node = { id: block.id, type, x: old ? old.x : 0, y: old ? old.y : 0, data: { ...settings, ...links(doc, file, { ...block, type }, old, shown, where) } };

  const own = old && typeof old.label === 'string' ? old.label : undefined;
  let label = own;
  if (block.label !== undefined && !(old && block.label === shown.label)) {
    if (typeof block.label !== 'string' || hidden(block.label)) fail(`${where}: "label" must be a text, not a masked one`);
    label = block.label.trim().slice(0, model.MAX_NAME);
  }
  if (label && label !== nodeLabel({ type, data: node.data })) node.label = label;

  const { data, errors } = cleanBlock(node);
  if (errors.length > knownErrors.length) fail(`${where}: ${errors.map(cleanMessage).join('; ')}. Nothing was changed`);
  noCredential(data, cleaned, where);
  for (const key of Object.keys(given)) if (!has(data, key)) ignored.push(`${block.id}.${key}`);
  // a script that waits for the user's review keeps waiting: only another script takes its place
  if (type === 'script' && old && isPlain(old.data) && !String(data.script || '').trim()) for (const key of PENDING) if (old.data[key] !== undefined) data[key] = old.data[key];
  if (old && same(data, { ...cleaned, ...Object.fromEntries(PENDING.filter((k) => has(data, k)).map((k) => [k, data[k]])) }) && node.label === own) return old;
  return { ...node, data };
}

/** The settings of one block as the app reads them, and what is wrong in them. */
function cleanBlock(node) {
  const { flow, issues } = checkFlow({ id: 'x', nodes: [{ ...node, id: 'x' }], edges: [] });
  const errors = issues.filter((i) => i.level === 'error' && i.nodeId && !/ reads the response of a block that is not there$/.test(i.message)).map((i) => i.message);
  return { data: flow && flow.nodes[0] ? flow.nodes[0].data : {}, errors };
}

/** The links of a block, from its `outputs`: { success: "id of the next block" }, null for none. */
function linksOf(node, outputs, byId, before, merge) {
  const where = `block "${node.id}"`;
  if (outputs !== undefined && !isPlain(outputs)) fail(`${where}: "outputs" must be an object, such as { "success": "id of the next block" }`);
  const allowed = outputsOf(node);
  const to = new Map(merge ? before.filter((e) => allowed.includes(e.out)).map((e) => [e.out, e.to]) : []);
  for (const [out, next] of Object.entries(outputs || {})) {
    if (!allowed.includes(out)) fail(`${where} has no output "${out.slice(0, 40)}" (it has: ${allowed.join(', ') || 'none'})`);
    if (next === null) { to.delete(out); continue; }
    if (typeof next !== 'string' || !byId.has(next)) fail(`${where}: output "${out}" leads to a block that is not there: ${String(next).slice(0, 80)}`);
    if (byId.get(next).type === 'start') fail(`${where}: nothing can lead to the Start block`);
    to.set(out, next);
  }
  return [...to].filter(([, next]) => byId.has(next)).map(([out, next]) => before.find((e) => e.out === out && e.to === next) || { id: newId(), from: node.id, out, to: next });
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
  const count = (issues) => issues.reduce((m, i) => { const key = i.nodeId || i.message; return m.set(key, (m.get(key) || 0) + 1); }, new Map());
  const before = count(old ? errorsOf(old, workspace) : []);
  const { issues } = checkFlow(next, context(doc));
  const left = new Map(before);
  const added = issues.filter((i) => { if (i.level !== 'error') return false; const key = i.nodeId || i.message; const n = left.get(key) || 0; if (n > 0) left.set(key, n - 1); return n === 0; });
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
    const spot = { ...node, ...placeAfter({ nodes: placed, edges: [] }, link ? link.from : null) };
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
  const shown = maskFlow(publicFlow(workspace, file, flow.id), redactor);
  return { flow, shown, blocks: new Map(shown.blocks.map((b) => [b.id, b])) };
}

function texts(next, args, old, shown, changes) {
  if (args.name !== undefined && !(old && args.name === shown.name)) {
    if (hidden(args.name)) fail('name: a masked text cannot be written');
    const name = cleanName(args.name, 'name').slice(0, model.MAX_NAME);
    if (!old || name !== old.name) changes.push('name');
    next.name = name;
  }
  if (args.description !== undefined && !(old && args.description === (shown.description || ''))) {
    if (hidden(args.description)) fail('description: a masked text cannot be written');
    if (args.description) next.description = String(args.description).slice(0, 5000); else delete next.description;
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
  texts(next, args, old, opened && opened.shown, what);
  const ignored = [];
  if (args.blocks !== undefined) next = graph(workspace, file, next, readBlocks(args.blocks), opened, { merge: false, remove: [], arrangeAll: args.arrange === true }, what, ignored);
  const changes = old ? [`~ flow "${old.name}": ${what.join(', ') || 'no change'}`] : [`+ flow "${next.name}": ${next.nodes.length} blocks${scriptsIn(next)}`];
  return finish(workspace, doc, next, old, changes, ignored);
}

const scriptsIn = (flow) => { const n = flow.nodes.filter((x) => x.type === 'script').length; return n ? ` (${n} script${n === 1 ? '' : 's'})` : ''; };

/** Add, change and remove some blocks. */
function patchFlow(workspace, args, { file, redactor }) {
  const doc = begin(workspace);
  const opened = openFlow(workspace, file, args.flow, redactor);
  const what = [];
  let next = structuredClone(opened.flow);
  texts(next, args, opened.flow, opened.shown, what);
  const ignored = [];
  const remove = list(args.remove);
  if (args.blocks !== undefined || remove.length > 0 || args.arrange === true) {
    next = graph(workspace, file, next, args.blocks === undefined ? [] : readBlocks(args.blocks), opened, { merge: true, remove, arrangeAll: args.arrange === true }, what, ignored);
  }
  return finish(workspace, doc, next, opened.flow, [`~ flow "${opened.flow.name}": ${what.join(', ') || 'no change'}`], ignored);
}

/** The flow with the blocks that were given. `merge`: over those it has; otherwise in their place. */
function graph(workspace, file, flow, given, opened, { merge, remove, arrangeAll }, what, ignored) {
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
    const node = buildBlock(workspace, file, b, old, opened ? opened.blocks.get(b.id) : undefined, merge, ignored);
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

function deleteFlow(workspace, { flow: wanted }) {
  const doc = begin(workspace);
  const { flow, error } = findFlow(doc.flows, wanted);
  if (!flow) fail(`${error}: list_flows gives the ids`);
  doc.flows = doc.flows.filter((f) => !isPlain(f) || f.id !== flow.id);
  return { doc, id: flow.id, changes: [`- flow "${flow.name}"`], sensitive: false, breaks: brokenBy(workspace, doc, flow.id) };
}

module.exports = { upsertFlow, patchFlow, deleteFlow };
