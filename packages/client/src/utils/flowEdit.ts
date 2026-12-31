// Changes of a flow made in the editor, as pure functions. They work on the flow as it is stored: what this version does
// not know is left alone (see `checkFlow` in @apilix/core/flow-model for what keeps a flow from running).
import { DEFAULT_LOOP, FLOW_VERSION, isEntry, MAX_EDGES, MAX_NAME, MAX_NODES, MAX_NOTE, outputsOf, sendsRequest } from '@apilix/core/flow-model';
import { drawable, drawableEdges, type FlowGraph, type Point } from '@apilix/core/flow-layout';
import type { ApilixFlow, FlowNode, FlowNodeType } from '../types';

/** Set by the collection tree on a dragged request: `{ collectionId, requestId }`. */
export const REQUEST_DRAG_TYPE = 'application/x-apilix-request';
/** Set by the block bar on a dragged block: its kind. */
export const BLOCK_DRAG_TYPE = 'application/x-apilix-block';

export { COLUMN, ROW, arrange, drawable, drawableEdges, moveBlocks, placeAfter } from '@apilix/core/flow-layout';
export type { FlowGraph, Point } from '@apilix/core/flow-layout';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function newId(): string {
  return `b${crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), '')}`;
}

const DEFAULTS: Record<FlowNodeType, () => Record<string, unknown>> = {
  start: () => ({ inputs: [], environmentId: '' }),
  request: () => ({ collectionId: '', requestId: '', name: '', retries: 0, retryDelay: 1000 }),
  wait: () => ({ collectionId: '', requestId: '', name: '', match: 'all', rules: [{ on: 'response', from: '', assertion: { type: 'status', op: 'class', value: '2xx' } }], interval: 2000, timeout: 60000 }),
  condition: () => ({ match: 'all', rules: [{ on: 'response', from: '', assertion: { type: 'status', op: 'class', value: '2xx' } }] }),
  switch: () => ({ mode: 'value', value: '', cases: [{ id: 'c1', op: 'equals', value: '' }] }),
  loop: () => ({ mode: 'list', from: '', path: '', max: DEFAULT_LOOP, together: 1, itemVar: 'item', indexVar: 'index' }),
  parallel: () => ({ branches: 2, onFailure: 'stop' }),
  flow: () => ({ flowId: '', name: '', inputs: [] }),
  script: () => ({ collectionId: '', script: '' }),
  ai: () => ({ mode: 'live', system: '', prompt: '', attach: false, output: 'text', name: 'answer', maxTokens: 1024, timeout: 60000, saved: '' }),
  variable: () => ({ name: '', mode: 'response', from: '', pick: 'json', path: '' }),
  delay: () => ({ ms: 1000 }),
  end: () => ({ status: 'success', message: '', values: [] }),
  cleanup: () => ({}),
};

export function newNode(type: FlowNodeType, at: Point, data: Record<string, unknown> = {}): FlowNode {
  return { id: newId(), type, x: Math.round(at.x), y: Math.round(at.y), data: { ...DEFAULTS[type](), ...data } };
}

export function newFlow(name: string): ApilixFlow {
  return { id: newId(), name: name.slice(0, MAX_NAME), version: FLOW_VERSION, nodes: [newNode('start', { x: 0, y: 0 })], edges: [], updatedAt: new Date().toISOString() };
}

/** A name that no flow has yet: "Checkout", "Checkout 2"... */
export function freeName(wanted: string, flows: readonly ApilixFlow[]): string {
  const base = wanted.trim() || 'New flow';
  const used = new Set(flows.map(f => f.name));
  let name = base.slice(0, MAX_NAME);
  for (let i = 2; used.has(name); i++) name = `${base.slice(0, MAX_NAME - 6)} ${i}`;
  return name;
}

export function duplicateFlow(flow: ApilixFlow, flows: readonly ApilixFlow[]): ApilixFlow {
  return { ...structuredClone(flow), id: newId(), name: freeName(`${flow.name} copy`, flows), updatedAt: new Date().toISOString() };
}

/** Without the entries of a broken import that are not even objects: the functions below count on it. The same flow when there are none. */
export function wellFormed<G extends FlowGraph>(g: G): G {
  return g.nodes.every(isObject) && g.edges.every(isObject) ? g : { ...g, nodes: g.nodes.filter(isObject), edges: g.edges.filter(isObject) };
}

const nodeOf = (g: FlowGraph, id: string) => g.nodes.find(n => isObject(n) && n.id === id);

export function canConnect(g: FlowGraph, from: string, out: string, to: string): boolean {
  const a = nodeOf(g, from);
  const b = nodeOf(g, to);
  return !!a && !!b && from !== to && !isEntry(b) && outputsOf(a).includes(out);
}

/** Link an output to a block. An output has one link: the new one takes the place of the old. */
export function connect<G extends FlowGraph>(g: G, from: string, out: string, to: string): G {
  if (!canConnect(g, from, out, to)) return g;
  const kept = g.edges.filter(e => !(e.from === from && e.out === out));
  if (kept.length >= MAX_EDGES) return g;
  return { ...g, edges: [...kept, { id: newId(), from, out, to }] };
}

/** The request whose response a block reads when it reads "the last one sent": the nearest one before it. */
export function requestBefore(g: FlowGraph, id: string): string | null {
  const seen = new Set([id]);
  for (const at of seen) {
    if (at !== id && sendsRequest(nodeOf(g, at))) return at;
    for (const e of g.edges) if (e.to === at) seen.add(e.from); // a Set is walked while it grows: nearest first
  }
  return null;
}

/** The first output of a block that goes nowhere. */
export function freeOutput(g: FlowGraph, id: string): string | null {
  const node = nodeOf(g, id);
  return node ? outputsOf(node).find(out => !g.edges.some(e => e.from === id && e.out === out)) ?? null : null;
}

export function addBlock<G extends FlowGraph>(g: G, node: FlowNode, after?: { id: string; out: string } | null): G {
  if (g.nodes.length >= MAX_NODES || (isEntry(node) && g.nodes.some(n => n.type === node.type))) return g;
  const next = { ...g, nodes: [...g.nodes, node] };
  return after ? connect(next, after.id, after.out, node.id) : next;
}

/** The links of the outputs a block no longer has (a branch or a case that was removed) go away. */
export function patchData<G extends FlowGraph>(g: G, id: string, patch: Record<string, unknown>): G {
  const nodes = g.nodes.map(n => (n.id === id ? { ...n, data: { ...(isObject(n.data) ? n.data : {}), ...patch } } : n));
  if (!('branches' in patch) && !('cases' in patch)) return { ...g, nodes };
  const outs = outputsOf(nodes.find(n => n.id === id));
  return { ...g, nodes, edges: g.edges.filter(e => e.from !== id || outs.includes(e.out)) };
}

export function setLabel<G extends FlowGraph>(g: G, id: string, label: string): G {
  return { ...g, nodes: g.nodes.map(n => {
    if (n.id !== id) return n;
    const { label: _old, ...rest } = n;
    return label ? { ...rest, label: label.slice(0, MAX_NAME) } : rest;
  }) };
}

export function setNote<G extends FlowGraph>(g: G, id: string, note: string): G {
  return { ...g, nodes: g.nodes.map(n => {
    if (n.id !== id) return n;
    const { note: _old, ...rest } = n;
    return note ? { ...rest, note: note.slice(0, MAX_NOTE) } : rest;
  }) };
}

/** Remove blocks with their links, and links. The Start block stays. */
export function removeFrom<G extends FlowGraph>(g: G, nodeIds: ReadonlySet<string>, edgeIds: ReadonlySet<string> = new Set()): G {
  const gone = new Set([...nodeIds].filter(id => nodeOf(g, id)?.type !== 'start'));
  const nodes = g.nodes.filter(n => !gone.has(n.id));
  // ids of links as they are drawn: an entry without one gets its own there
  const drawn = drawableEdges(g.edges, drawable(g.nodes)).filter(e => edgeIds.has(e.id));
  const edges = g.edges.filter(e => !gone.has(e.from) && !gone.has(e.to) && !drawn.some(d => d.from === e.from && d.out === e.out && d.to === e.to));
  return nodes.length === g.nodes.length && edges.length === g.edges.length ? g : { ...g, nodes, edges };
}

/** Copies of blocks and of the links between them (never the Start block, nor the Cleanup block: a flow has one). */
export function copyBlocks(g: FlowGraph, ids: ReadonlySet<string>): FlowGraph {
  const nodes = drawable(g.nodes).filter(n => ids.has(n.id) && !isEntry(n));
  const kept = new Set(nodes.map(n => n.id));
  return structuredClone({ nodes, edges: drawableEdges(g.edges, drawable(g.nodes)).filter(e => kept.has(e.from) && kept.has(e.to)) });
}

/** Paste copied blocks with new ids. What they read ("the response of...") follows the copy, or stays when the block is in this flow. */
export function pasteBlocks<G extends FlowGraph>(g: G, clip: FlowGraph, shift: Point): { graph: G; ids: string[] } {
  if (clip.nodes.length === 0 || g.nodes.length + clip.nodes.length > MAX_NODES || g.edges.length + clip.edges.length > MAX_EDGES) return { graph: g, ids: [] };
  const ids = new Map(clip.nodes.map(n => [n.id, newId()]));
  const here = new Set(g.nodes.map(n => n.id));
  const source = (from: unknown) => (typeof from === 'string' && from ? ids.get(from) ?? (here.has(from) ? from : '') : from);
  const nodes = clip.nodes.map(n => {
    const data: Record<string, unknown> = structuredClone(n.data);
    if ('from' in data) data.from = source(data.from);
    if (Array.isArray(data.rules)) data.rules = data.rules.map(r => (isObject(r) && 'from' in r ? { ...r, from: source(r.from) } : r));
    return { ...n, id: ids.get(n.id)!, x: Math.round(n.x + shift.x), y: Math.round(n.y + shift.y), data };
  });
  const edges = clip.edges.map(e => ({ id: newId(), from: ids.get(e.from)!, out: e.out, to: ids.get(e.to)! }));
  return { graph: { ...g, nodes: [...g.nodes, ...nodes], edges: [...g.edges, ...edges] }, ids: nodes.map(n => n.id) };
}
