'use strict';

/**
 * Documentation of a flow: its diagram, its steps in sentences, what it needs and gives back, and the requests, flows and
 * environment it uses. HTML (self-contained, no script) or Markdown (Mermaid diagram).
 *
 * Pure and browser-safe. The flow and the collections come from files: every text is untrusted, escaped by the renderers.
 * Values flagged secret (`options.secretValues`) are always masked; literal credentials are redacted unless `includeCredentials`.
 */

const { caseLabel, checkFlow, isEntry, outputsOf, nodeLabel, sendsRequest, readFlows, firstWords, TYPE_LABEL } = require('../flow-model');
const { COLUMN, ROW, arrange } = require('../flow-layout');
const { describeAssertion } = require('../assertions');
const { encodedForms } = require('../script-secrets');
const redact = require('./doc-redact');
const { esc, renderMarkdownSafe, themeCss, BASE_CSS } = require('./doc-html');
const { inline: escaped, span, table: grid } = require('./doc-markdown');
const { maskAnswer } = require('../flow-ai');
const { isCredential, redactSentence, flowProse, closed } = require('./flow-text');

const FORMATS = ['html', 'markdown'];
const MASK = '••••••';
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const seconds = (ms) => `${ms / 1000} s`;

/** What joins the blocks: compared, never shown. */
const STRUCTURE = new Set(['id', 'type', 'from', 'to', 'out', 'collectionId', 'requestId', 'flowId', 'environmentId', 'on', 'op', 'mode', 'pick', 'match', 'onFailure', 'status']);

/** Hides the secret values, as they are written and as they stand in a JSON text, a URL or a form. */
function masker(values) {
  const forms = new Set();
  for (const v of values || []) {
    if (typeof v !== 'string' || v.length < 4) continue;
    for (const form of encodedForms(v)) forms.add(form);
  }
  const sorted = [...forms].sort((a, b) => b.length - a.length);
  return (text) => sorted.reduce((t, form) => (t.includes(form) ? t.split(form).join(MASK) : t), text);
}

/** The values the flow itself gives to a name that says it is a credential: hidden wherever it repeats them, but for plain words. */
function ownSecrets(flow) {
  const found = [];
  for (const n of isObject(flow) ? list(flow.nodes) : []) {
    const d = isObject(n) && isObject(n.data) ? n.data : {};
    for (const v of [...list(d.inputs), ...list(d.values), ...(n.type === 'variable' && d.mode !== 'response' ? [d] : [])]) {
      if (isObject(v) && typeof v.name === 'string' && typeof v.value === 'string' && v.value.length >= 6 && v.value.length <= 5000 && /[^A-Za-z _-]/.test(v.value) && !v.value.includes('{{') && isCredential(v.name, v.value)) found.push(v.value);
    }
  }
  return found;
}

/** What the user writes, which is cut when it is too long. */
const WRITTEN = new Set(['description', 'note', 'message', 'label', 'name', 'path', 'value', 'text']);
/** More than what is kept of any of them: the time to read a text stays bounded. */
const MAX_WRITTEN = 25000;

/** `mask` for every text, `clean` for those that are cut. */
function maskDeep(v, mask, clean, depth = 0) {
  if (typeof v === 'string') return mask(v);
  if (depth > 20 || !v || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, mask, clean, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, STRUCTURE.has(k) && typeof x === 'string' ? x : k === 'saved' && v.output === 'json' && typeof x === 'string' ? maskAnswer(v.fields, x, mask) : WRITTEN.has(k) && typeof x === 'string' ? clean(x) : maskDeep(x, mask, clean, depth + 1)]));
}

/** collection id -> request id -> { name, method, url, collection } of the requests that are wanted. */
function findRequests(collections, wanted) {
  const found = new Map();
  for (const c of list(collections)) {
    const stack = [...list(c.item)];
    while (stack.length > 0) {
      const item = stack.pop();
      if (Array.isArray(item.item)) { for (const x of list(item.item)) stack.push(x); continue; }
      const key = JSON.stringify([c._id, item.id]);
      if (!wanted.has(key) || found.has(key)) continue;
      const r = isObject(item.request) ? item.request : {};
      const url = typeof r.url === 'string' ? r.url : isObject(r.url) && typeof r.url.raw === 'string' ? r.url.raw : '';
      const kind = typeof r.requestType === 'string' && r.requestType !== 'http' ? r.requestType : r.method;
      found.set(key, { name: String(item.name || ''), method: String(kind || 'GET').toUpperCase().slice(0, 20), url, collection: String((isObject(c.info) && c.info.name) || '') });
    }
  }
  return found;
}

/** The blocks in the order they are read: from the start, a branch to its end before the next one, then the cleanup. */
function walk(flow) {
  const start = flow.nodes.find((n) => n.type === 'start');
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const next = new Map(flow.nodes.map((n) => [n.id, new Map()]));
  for (const e of flow.edges) next.get(e.from).set(e.out, e.to);
  const order = new Set();
  const cleanup = flow.nodes.find((n) => n.type === 'cleanup');
  const stack = [cleanup, start].filter(Boolean).map((n) => n.id);
  while (stack.length > 0) {
    const at = stack.pop();
    if (order.has(at)) continue;
    order.add(at);
    const outs = next.get(at);
    stack.push(...outputsOf(byId.get(at)).filter((out) => outs.has(out)).map((out) => outs.get(out)).reverse());
  }
  return { order: [...order].map((id) => byId.get(id)), next };
}

/** What stands on an output. The name of a case is a text of the user: to be escaped. */
const outputLabel = (node, out) => ({ next: '', each: 'each item', done: 'when done' }[out] ?? (node.type === 'switch' && out !== 'other' ? caseLabel(node.data.cases.find((c) => c.id === out)) : out.replace(/^b(\d)$/, 'branch $1')));

/**
 * What the renderers show. A sentence is a list of texts, `{ code }` and `{ step }` (a block, by its id).
 * @throws {Error} when the flow cannot be read by this version
 */
function buildFlowDoc(raw, context, options) {
  const inc = options.includeCredentials === true;
  const called = new Set(isObject(raw) ? list(raw.nodes).map((n) => (isObject(n.data) ? n.data.flowId : undefined)) : []);
  const mask = masker([...(options.secretValues ?? []), ...(inc ? [] : [raw, ...list(context.flows).filter((f) => called.has(f.id))].flatMap(ownSecrets))]);
  const text = (v) => { const t = mask(String(v ?? '')).slice(0, MAX_WRITTEN); return inc ? t : redactSentence(t); };
  // before anything is cut: the beginning of a secret, or a URL without the end of its password, would not be recognised
  const { flow, issues } = checkFlow(maskDeep(raw, mask, text), { collections: context.collections, environments: context.environments, ...(Array.isArray(context.flows) ? { flows: context.flows } : {}) });
  if (!flow) throw new Error(issues[0].message);

  /** A value under a name that can say it is a credential. */
  const named = (names, v) => text(names.filter(Boolean).reduce((x, name) => (x === '' || inc || !isCredential(name, x) ? x : redact.redactByName(String(name), x, inc)), String(v ?? '')));
  const namesOf = (path) => String(path ?? '').split(/[.[\]'"]+/).filter(Boolean);
  const variable = (name) => ({ code: `{{${text(name)}}}` });

  const { order, next } = walk(flow);
  const number = new Map(order.map((n, i) => [n.id, i + 1]));
  const requests = findRequests(context.collections, new Set(flow.nodes.filter(sendsRequest).map((n) => JSON.stringify([n.data.collectionId, n.data.requestId]))));
  const flows = new Map(readFlows(context.flows).map((f) => [f.id, f]));
  const collectionName = (id) => { const c = list(context.collections).find((x) => x._id === id); return c && isObject(c.info) ? text(c.info.name) : ''; };

  const response = (from) => (!from ? ['the last response'] : flow.nodes.some((n) => n.id === from) ? ['the response of ', { step: from }] : ['the response of a block that is no longer there']);
  const read = (d) => {
    if (d.pick === 'status') return ['the status of ', ...response(d.from)];
    if (d.pick === 'body') return ['the body of ', ...response(d.from)];
    if (d.pick === 'header') return ['the header ', { code: text(d.header) }, ' of ', ...response(d.from)];
    return [...(d.path === '$' ? [] : [{ code: text(d.path) }, ' in ']), ...response(d.from)];
  };
  /** Compared as a whole or in part: a type, a length or a format is no credential, whatever it is the one of. */
  const compared = (op, names, v) => (['equals', 'not-equals', 'contains', 'not-contains', 'starts-with'].includes(op) ? named(names, v) : text(v));
  const rule = (r, own) => {
    if (r.on === 'variable') {
      const told = describeAssertion({ type: 'json', path: '$', op: r.op, value: compared(r.op, [r.name, ...namesOf(r.path)], r.value) });
      return [variable(r.name), ...(r.path ? [' at ', { code: text(r.path) }] : []), told.slice('JSON $'.length)];
    }
    const a = r.assertion;
    const value = typeof a.value === 'string' ? compared(a.op, [a.name, ...namesOf(a.path)], a.value) : a.value;
    return [text(describeAssertion({ ...a, ...(value === undefined ? {} : { value }) })), ...(own ? [] : [', in ', ...response(r.from)])];
  };
  /** What a case compares with, hidden when what is compared goes by the name of a credential. */
  const caseNames = (d) => (d.mode === 'response' ? [d.header, ...namesOf(d.path)] : [...d.value.matchAll(/\{\{([^{}]*)\}\}/g)].flatMap((m) => namesOf(m[1])));
  for (const n of flow.nodes) if (n.type === 'switch') n.data.cases = n.data.cases.map((c) => ({ ...c, ...(c.name ? { name: text(c.name) } : {}), value: compared(c.op, caseNames(n.data), c.value) }));
  const caseOf = (c) => [...(c.name ? [`${c.name}: `] : []), describeAssertion({ type: 'json', path: '$', op: c.op, value: c.value }).slice('JSON $ '.length)];
  const valuesOf = (values) => values.map((v) => ({ name: text(v.name), value: named([v.name], v.value), description: text(v.description) }));

  const sends = (d) => {
    const r = requests.get(JSON.stringify([d.collectionId, d.requestId]));
    if (!r) return ['Sends a request that is not in this workspace.'];
    const url = redact.redactUrl(mask(r.url), inc);
    return ['Sends ', { code: `${text(r.method)}${url ? ` ${url}` : ''}` }, ` ("${text(r.name)}" of the collection "${text(r.collection)}").`];
  };
  const tell = {
    start: (d) => [`The flow starts here${d.inputs.length > 0 ? `, with ${count(d.inputs.length, 'input')}` : ''}.`],
    wait: (d) => [...sends(d), ` It is sent every ${seconds(d.interval)}, for ${seconds(d.timeout)} at most, until ${d.rules.length === 1 ? 'this is' : d.match === 'any' ? 'one of these is' : 'all of these are'} true:`],
    request: (d) => [...sends(d),
      ...(d.retries > 0 ? [` When it fails, it is sent again up to ${count(d.retries, 'time')}, ${seconds(d.retryDelay)} apart.`] : [])],
    condition: (d) => [d.rules.length === 1 ? 'Checks that this is true:' : `Checks that ${d.match === 'any' ? 'one' : 'all'} of these ${d.match === 'any' ? 'is' : 'are'} true:`],
    switch: (d) => ['Takes the way of the first case that is true for ', ...(d.mode === 'response' ? read(d) : [{ code: text(d.value) }]), ', or “other”:'],
    loop: (d) => [
      ...(d.mode === 'count' ? ['Repeats the steps of its first link ', { code: text(d.count) }, ' times'] : ['Repeats the steps of its first link for each item of ', ...(d.mode === 'variable' ? [variable(d.variable)] : read({ ...d, pick: 'json' }))]),
      `, ${d.max} turns at most${d.together > 1 ? `, ${d.together} at the same time` : ''}. The item is in `, variable(d.itemVar), ' and its position in ', variable(d.indexVar), '.'],
    parallel: (d) => [`Runs ${d.branches} branches at the same time, then goes on when all are done. When a branch fails, ${d.onFailure === 'wait' ? 'the others go on to their end' : 'the others stop'}.`],
    flow: (d) => { const f = flows.get(d.flowId); return [`Runs the flow "${text(f ? f.name : d.name)}"${d.inputs.length > 0 ? ' with these values:' : '.'}`]; },
    script: (d) => { const where = collectionName(d.collectionId); return [`Runs a script${d.script.trim() ? ` of ${count(d.script.trim().split('\n').length, 'line')}` : ''}${where ? `, with the variables of the collection "${where}"` : ''}.`]; },
    ai: (d) => [d.mode === 'saved' ? 'Uses a saved answer of the AI' : `Sends a message to the AI${d.attach ? ', with ' : ''}`, ...(d.mode !== 'saved' && d.attach ? read(d) : []), d.mode === 'saved' ? ', kept in ' : ', and keeps its answer in ', variable(d.name), ...(d.output === 'json' ? [', with these fields: ', ...d.fields.flatMap((f, i) => [...(i > 0 ? [', '] : []), { code: text(f.name) }])] : []), '.'],
    variable: (d) => (d.mode === 'response' ? ['Sets ', variable(d.name), ' to ', ...read(d), '.'] : ['Sets ', variable(d.name), ' to ', ...(d.value === '' ? ['an empty text'] : [{ code: named([d.name], d.value) }]), '.']),
    delay: (d) => [`Waits ${seconds(d.ms)}.`],
    end: (d) => [`Ends the flow as a ${d.status}${d.message ? `: ${text(d.message)}` : '.'}`],
    cleanup: () => ['What comes next runs when the flow is over, whether it succeeded, failed or was stopped. A step that fails here does not keep the next ones from running.'],
  };

  const label = (n) => text(nodeLabel(n));
  // in a branch of a Parallel block, a failure that is not linked ends the branch: the Parallel block says what comes next
  const inBranch = new Set();
  const inCleanup = new Set();
  const entered = new Set();
  // as the runner goes: a link to a block it is in ends the turn or the branch
  const enter = flow.nodes.filter(isEntry).sort((a, b) => Number(a.type === 'cleanup') - Number(b.type === 'cleanup')).map((n) => ({ id: n.id, around: [], branch: false, last: n.type === 'cleanup' }));
  while (enter.length > 0) {
    const { id, around, branch, last } = enter.shift();
    if (!next.has(id) || entered.has(id) || around.includes(id)) continue;
    entered.add(id);
    if (branch) inBranch.add(id);
    if (last) inCleanup.add(id);
    for (const [out, to] of next.get(id)) {
      const inside = out === 'each' || /^b\d$/.test(out);
      enter.push({ id: to, around: inside ? [...around, id] : around, branch: branch || /^b\d$/.test(out), last });
    }
  }
  const steps = order.map((n) => {
    const links = outputsOf(n).filter((out) => next.get(n.id).has(out)).map((out) => ({ label: outputLabel(n, out), to: next.get(n.id).get(out) }));
    const failsAlone = outputsOf(n).filter((out) => (out === 'failure' || out === 'timeout') && !next.get(n.id).has(out)).map((out) => `${out} → ${inCleanup.has(n.id) ? 'the cleanup goes on' : inBranch.has(n.id) ? 'the branch fails' : 'the flow fails'}`);
    return {
      id: n.id, number: number.get(n.id), label: label(n), type: n.type, kind: TYPE_LABEL[n.type], ...(n.note ? { note: text(n.note) } : {}),
      sentence: tell[n.type](n.data), rules: n.type === 'switch' ? n.data.cases.map(caseOf) : (n.data.rules || []).map((r) => rule(r, n.type === 'wait')),
      values: n.type === 'flow' ? valuesOf(n.data.inputs) : n.type === 'end' ? valuesOf(n.data.values) : [], links, failsAlone,
    };
  });
  const usedBy = (test) => order.filter(test).map((n) => n.id);
  const seen = new Set();
  const used = { requests: [], flows: [] };
  for (const n of order) {
    const key = sendsRequest(n) ? JSON.stringify([n.data.collectionId, n.data.requestId]) : n.type === 'flow' ? n.data.flowId : null;
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    if (sendsRequest(n) && requests.has(key)) {
      const r = requests.get(key);
      used.requests.push({ name: text(r.name), method: text(r.method), url: redact.redactUrl(mask(r.url), inc), collection: text(r.collection), steps: usedBy((x) => sendsRequest(x) && JSON.stringify([x.data.collectionId, x.data.requestId]) === key) });
    }
    if (n.type === 'flow' && flows.has(key)) used.flows.push({ name: text(flows.get(key).name), about: firstWords(text(flows.get(key).description)), steps: usedBy((x) => x.type === 'flow' && x.data.flowId === key) });
  }
  const start = order.find((n) => n.type === 'start');
  const environment = start && start.data.environmentId ? list(context.environments).find((e) => e._id === start.data.environmentId) : undefined;
  return {
    title: text(flow.name), description: text(flow.description), steps, number,
    labels: new Map(flow.nodes.map((n) => [n.id, label(n)])),
    inputs: start ? valuesOf(start.data.inputs) : [],
    outputs: order.filter((n) => n.type === 'end').flatMap((n) => valuesOf(n.data.values).map((v) => ({ ...v, step: n.id }))),
    environment: environment ? text(environment.name) : '',
    apart: flow.nodes.filter((n) => !number.has(n.id)).map(label),
    used, flow, warnings: [...new Set(issues.map((i) => text(i.message)))],
  };
}

// ─── HTML ────────────────────────────────────────────────────────────────────

const COLOR = { start: '#10b981', request: '#f97316', wait: '#eab308', condition: '#0ea5e9', switch: '#84cc16', loop: '#a855f7', parallel: '#14b8a6', flow: '#6366f1', script: '#ec4899', ai: '#d946ef', variable: '#f59e0b', delay: '#64748b', end: '#ef4444', cleanup: '#06b6d4' };
const WIDTH = 208;
const HEAD = 42;
const LINE = 18;
const FLOW_CSS = `
main{max-width:1280px}
figure.flow{margin:16px 0;padding:12px;border:1px solid var(--border);border-radius:6px;background:var(--panel);overflow:auto}
figure.flow svg{display:block;font:12px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.b{fill:var(--elev);stroke:var(--border)}.t{fill:var(--text);font-weight:600}.k,.o{fill:var(--muted);font-size:10px}.l{fill:none;stroke:var(--muted);stroke-width:1.5}.off{opacity:.45}
.note{border-left:3px solid var(--accent);padding:2px 10px;margin:8px 0;white-space:pre-wrap}
section.req ul{margin:4px 0;padding-left:20px}
@media print{nav.side,.toggle{display:none}figure.flow svg{min-width:0!important}section.req{break-inside:avoid}}
`;
const short = (s, max) => ([...s].length > max ? `${[...s].slice(0, max - 1).join('')}…` : s);

/** The flow as it was laid out; put in order when its blocks are scattered too far to be read. */
function diagram(doc) {
  let { nodes, edges } = doc.flow;
  const box = (all) => ({ x: Math.min(...all.map((n) => n.x)), y: Math.min(...all.map((n) => n.y)), right: Math.max(...all.map((n) => n.x + WIDTH)), bottom: Math.max(...all.map((n) => n.y + HEAD + LINE * outputsOf(n).length)) });
  let b = box(nodes);
  const side = nodes.length + 3;
  if (b.right - b.x > side * COLUMN * 1.5 || b.bottom - b.y > side * ROW * 3) { ({ nodes, edges } = arrange(doc.flow)); b = box(nodes); }
  const at = new Map(nodes.map((n) => [n.id, { x: n.x - b.x + 30, y: n.y - b.y + 20, n }]));
  const links = edges.map((e) => {
    const from = at.get(e.from);
    const to = at.get(e.to);
    const [x1, y1, x2, y2] = [from.x + WIDTH, from.y + HEAD + LINE * outputsOf(from.n).indexOf(e.out) + 4, to.x - 5, to.y + 20];
    const bend = Math.max(40, Math.abs(x2 - x1) / 2);
    return `<path class="l" marker-end="url(#arrow)" d="M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}"/>`;
  });
  const blocks = [...at.values()].map(({ x, y, n }) => {
    const step = doc.number.get(n.id);
    const label = doc.labels.get(n.id);
    const outs = outputsOf(n);
    const drawn = `<title>${esc(label)}</title><rect class="b" x="${x}" y="${y}" width="${WIDTH}" height="${HEAD + LINE * outs.length}" rx="8"/><rect x="${x}" y="${y + 8}" width="4" height="22" rx="2" fill="${COLOR[n.type]}"/>`
      + `<text class="t" x="${x + 14}" y="${y + 18}">${step ? `${step}. ` : ''}${esc(short(label, 24))}</text><text class="k" x="${x + 14}" y="${y + 32}">${label === TYPE_LABEL[n.type] ? '' : TYPE_LABEL[n.type]}</text>`
      + outs.map((out, i) => `<text class="o" text-anchor="end" x="${x + WIDTH - 10}" y="${y + HEAD + LINE * i + 7}">${esc(short(outputLabel(n, out), 30))}</text><circle cx="${x + WIDTH}" cy="${y + HEAD + LINE * i + 4}" r="3.5" fill="${COLOR[n.type]}"/>`).join('');
    return step ? `<a href="#s${step}">${drawn}</a>` : `<g class="off">${drawn}</g>`;
  });
  const width = b.right - b.x + 60;
  const height = b.bottom - b.y + 40;
  return `<figure class="flow" aria-label="Diagram of the flow"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" style="width:100%;max-width:${width}px;min-width:${Math.round(width * 0.6)}px"><defs><marker id="arrow" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8z" fill="#94a3b8"/></marker></defs>${links.join('')}${blocks.join('')}</svg></figure>`;
}

function renderFlowHtml(doc, options) {
  const images = options.renderImages !== false;
  const theme = ['dark', 'light', 'auto'].includes(options.theme) ? options.theme : 'dark';
  const step = (id) => (doc.number.has(id) ? `<a href="#s${doc.number.get(id)}">${doc.number.get(id)}. ${esc(doc.labels.get(id))}</a>` : esc(doc.labels.get(id)));
  const say = (parts) => parts.map((p) => (typeof p === 'string' ? esc(p) : p.code !== undefined ? `<code>${esc(p.code)}</code>` : step(p.step))).join('');
  const steps = (ids) => ids.map(step).join('<br>');
  const grid = (heads, rows) => `<table><tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`;
  const values = (rows, what) => { const told = rows.some((v) => v.description); return grid(['Name', what, ...(told ? ['Description'] : [])], rows.map((v) => [`<code>${esc(v.name)}</code>`, esc(v.value), ...(told ? [esc(v.description)] : [])])); };
  const part = (id, title, body) => (body ? { id, title, html: `<h2 class="folder-h" id="${id}">${title}</h2>${body}` } : null);

  const parts = [
    part('inputs', 'Inputs', doc.inputs.length > 0 && values(doc.inputs, 'Default value')),
    part('outputs', 'Outputs', doc.outputs.length > 0 && grid(['Name', 'Value', 'Description', 'Given by'], doc.outputs.map((v) => [`<code>${esc(v.name)}</code>`, esc(v.value), esc(v.description), step(v.step)]))),
    part('steps', 'Steps', doc.steps.map((s) => `<section class="req" id="s${s.number}"><h3>${s.number}. ${esc(s.label)}${s.label === s.kind ? '' : ` <span class="muted">${s.kind}</span>`}</h3>${s.note ? `<div class="note">${esc(s.note)}</div>` : ''}<p>${say(s.sentence)}</p>`
      + (s.rules.length > 0 ? `<ul>${s.rules.map((r) => `<li>${say(r)}</li>`).join('')}</ul>` : '') + (s.values.length > 0 ? values(s.values, 'Value') : '')
      + (s.links.length > 0 || s.failsAlone.length > 0 ? `<p class="muted">${[...s.links.map((l) => `${l.label ? esc(l.label) : 'then'} → ${step(l.to)}`), ...s.failsAlone].join('<br>')}</p>` : '') + '</section>').join('\n')),
    part('apart', 'Not linked to the start', doc.apart.length > 0 && `<p>These blocks do not run: ${doc.apart.map(esc).join(', ')}.</p>`),
    part('requests', 'Requests', doc.used.requests.length > 0 && grid(['Request', 'Collection', 'Used by'], doc.used.requests.map((r) => [`${esc(r.name)}<br><code>${esc(`${r.method} ${r.url}`.trim())}</code>`, esc(r.collection), steps(r.steps)]))),
    part('flows', 'Flows', doc.used.flows.length > 0 && grid(['Flow', 'About', 'Used by'], doc.used.flows.map((f) => [esc(f.name), esc(f.about), steps(f.steps)]))),
    part('environment', 'Environment', doc.environment && `<p>${esc(doc.environment)}</p>`),
  ].filter(Boolean);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${images ? 'data: https: http:' : "'none'"}; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Apilix">
<title>${esc(doc.title)}</title>
<style>${BASE_CSS}${FLOW_CSS}${themeCss(theme)}</style>
</head>
<body>
<input type="checkbox" id="tt" aria-label="Toggle light/dark theme">
<div class="app">
<nav class="side"><h1>${esc(doc.title)}</h1><ul>${parts.map((p) => `<li><a href="#${p.id}">${p.title}</a>${p.id === 'steps' ? `<ul>${doc.steps.map((s) => `<li>${step(s.id)}</li>`).join('')}</ul>` : ''}</li>`).join('')}</ul></nav>
<main>
<label for="tt" class="toggle">Light / Dark</label>
<h1>${esc(doc.title)}</h1>
${doc.description ? `<div class="desc">${renderMarkdownSafe(doc.description, images)}</div>` : ''}
${doc.steps.length > 0 ? diagram(doc) : ''}
${parts.map((p) => p.html).join('\n')}
</main>
</div>
</body>
</html>
`;
}

// ─── Markdown ────────────────────────────────────────────────────────────────

/** A text in a Mermaid label: written with codes, so that it cannot end the label, the line or the diagram. */
const mermaidText = (s) => short(s.replace(/\s+/g, ' ').trim(), 60).replace(/["#<>&`\\;{}[\]()|]/g, (c) => `#${c.charCodeAt(0)};`);
const SHAPE = { start: ['([', '])'], end: ['([', '])'], cleanup: ['([', '])'], condition: ['{', '}'], switch: ['{', '}'], loop: ['{{', '}}'], flow: ['[[', ']]'] };

function mermaid(doc) {
  const ids = new Map(doc.flow.nodes.map((n, i) => [n.id, `n${i + 1}`]));
  const lines = doc.flow.nodes.map((n) => {
    const [open, close] = SHAPE[n.type] || ['[', ']'];
    const step = doc.number.get(n.id);
    // "1." would be read as a Markdown list
    return `  ${ids.get(n.id)}${open}"${step ? `${step} · ` : ''}${mermaidText(doc.labels.get(n.id))}"${close}`;
  });
  const byId = new Map(doc.flow.nodes.map((n) => [n.id, n]));
  for (const e of doc.flow.edges) {
    const said = outputLabel(byId.get(e.from), e.out);
    lines.push(`  ${ids.get(e.from)} -->${said ? `|${/^[a-z0-9 ]+$/.test(said) ? said : `"${mermaidText(said)}"`}|` : ''} ${ids.get(e.to)}`);
  }
  return ['```mermaid', 'flowchart LR', ...lines, '```'].join('\n');
}

/** A name or a value: its Markdown is not read, so that it adds no link nor image. */
const literal = (s) => s.replace(/[[*]/g, (c) => `&#${c.charCodeAt(0)};`);
const inline = (s) => literal(escaped(s));
const table = (heads, rows) => grid(heads, rows.map((r) => r.map((c) => literal(String(c ?? '')))));

function renderFlowMarkdown(doc) {
  const step = (id) => `${doc.number.has(id) ? `${doc.number.get(id)}. ` : ''}${doc.labels.get(id)}`;
  const say = (parts) => parts.map((p) => (typeof p === 'string' ? inline(p) : p.code !== undefined ? `\`${span(p.code)}\`` : `**${inline(step(p.step))}**`)).join('');
  const steps = (ids) => ids.map(step).join('\n');
  const values = (rows, what) => (rows.some((v) => v.description) ? table(['Name', what, 'Description'], rows.map((v) => [v.name, v.value, v.description])) : table(['Name', what], rows.map((v) => [v.name, v.value])));
  const out = [`# ${inline(doc.title)}`];
  if (doc.description) out.push(closed(flowProse(doc.description)));
  if (doc.steps.length > 0) out.push(mermaid(doc));
  if (doc.inputs.length > 0) out.push('## Inputs', values(doc.inputs, 'Default value'));
  if (doc.outputs.length > 0) out.push('## Outputs', table(['Name', 'Value', 'Description', 'Given by'], doc.outputs.map((v) => [v.name, v.value, v.description, step(v.step)])));
  if (doc.steps.length > 0) out.push('## Steps');
  for (const s of doc.steps) {
    out.push(`### ${s.number}. ${inline(s.label)}`);
    if (s.note) out.push(flowProse(s.note).split('\n').map((l) => `> ${l}`).join('\n'));
    out.push(say(s.sentence));
    if (s.rules.length > 0) out.push(s.rules.map((r) => `- ${say(r)}`).join('\n'));
    if (s.values.length > 0) out.push(values(s.values, 'Value'));
    const after = [...s.links.map((l) => `- ${l.label ? inline(l.label) : 'then'} → ${inline(step(l.to))}`), ...s.failsAlone.map((x) => `- ${x}`)];
    if (after.length > 0) out.push(...(s.rules.length > 0 ? ['Then:'] : []), after.join('\n')); // or it would go on with the list of the rules
  }
  if (doc.apart.length > 0) out.push('## Not linked to the start', `These blocks do not run: ${doc.apart.map(inline).join(', ')}.`);
  if (doc.used.requests.length > 0) out.push('## Requests', table(['Request', 'Method and URL', 'Collection', 'Used by'], doc.used.requests.map((r) => [r.name, `${r.method} ${r.url}`.trim(), r.collection, steps(r.steps)])));
  if (doc.used.flows.length > 0) out.push('## Flows', table(['Flow', 'About', 'Used by'], doc.used.flows.map((f) => [f.name, f.about, steps(f.steps)])));
  if (doc.environment) out.push('## Environment', inline(doc.environment));
  return `${out.join('\n\n')}\n`;
}

/**
 * Generate the documentation of a flow.
 * @param {object} flow The flow as it is stored.
 * @param {{ collections?: object[], environments?: object[], flows?: object[] }} context The workspace it belongs to.
 * @param {object} [options] `format` ('html' by default, or 'markdown'), `theme`, `renderImages`, `includeCredentials`, `secretValues`.
 * @returns {{ format: string, content: string, mimeType: string, extension: string, warnings: string[], title: string }}
 * @throws {Error} On an unsupported format, or a flow this version cannot read.
 */
function generateFlowDocs(flow, context, options) {
  const opts = Object.assign({ format: 'html' }, options || {});
  if (!FORMATS.includes(opts.format)) throw new Error(`Unsupported format "${opts.format}" for a flow. Use one of: ${FORMATS.join(', ')}`);
  const doc = buildFlowDoc(flow, isObject(context) ? context : {}, opts);
  return opts.format === 'html'
    ? { format: 'html', content: renderFlowHtml(doc, opts), mimeType: 'text/html', extension: 'html', warnings: doc.warnings, title: doc.title }
    : { format: 'markdown', content: renderFlowMarkdown(doc), mimeType: 'text/markdown', extension: 'md', warnings: doc.warnings, title: doc.title };
}

module.exports = { generateFlowDocs };
