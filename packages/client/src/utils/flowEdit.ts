// Changes of a flow made in the editor, as pure functions. They work on the flow as it is stored: what this version does
// not know is left alone (see `checkFlow` in @apilix/core/flow-model for what keeps a flow from running).
import { DEFAULT_LOOP, FLOW_VERSION, MAX_EDGES, MAX_NAME, MAX_NODES, outputsOf } from '@apilix/core/flow-model';
import type { ApilixFlow, FlowEdge, FlowNode, FlowNodeType } from '../types';

/** Set by the collection tree on a dragged request: `{ collectionId, requestId }`. */
export const REQUEST_DRAG_TYPE = 'application/x-apilix-request';
/** Set by the block bar on a dragged block: its kind. */
export const BLOCK_DRAG_TYPE = 'application/x-apilix-block';

export const COLUMN = 260;
export const ROW = 120;

export interface Point { x: number; y: number }
/** What the editor changes: undo and redo go from one to another. */
export type FlowGraph = Pick<ApilixFlow, 'nodes' | 'edges'>;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function newId(): string {
  return `b${crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), '')}`;
}

const DEFAULTS: Record<FlowNodeType, () => Record<string, unknown>> = {
  start: () => ({ inputs: [], environmentId: '' }),
  request: () => ({ collectionId: '', requestId: '', name: '', retries: 0, retryDelay: 1000 }),
  condition: () => ({ match: 'all', rules: [{ on: 'response', from: '', assertion: { type: 'status', op: 'class', value: '2xx' } }] }),
  loop: () => ({ mode: 'list', from: '', path: '', max: DEFAULT_LOOP, together: 1, itemVar: 'item', indexVar: 'index' }),
  parallel: () => ({ branches: 2, onFailure: 'stop' }),
  flow: () => ({ flowId: '', name: '', inputs: [] }),
  script: () => ({ collectionId: '', script: '' }),
  variable: () => ({ name: '', mode: 'response', from: '', pick: 'json', path: '' }),
  delay: () => ({ ms: 1000 }),
  end: () => ({ status: 'success', message: '', values: [] }),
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

/** The blocks that can be drawn: an imported flow may hold entries without an id, or the same one twice. */
export function drawable(nodes: readonly unknown[]): FlowNode[] {
  const seen = new Set<string>();
  const out: FlowNode[] = [];
  for (const raw of nodes) {
    if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) continue;
    seen.add(raw.id);
    const n = raw as unknown as FlowNode;
    out.push(isObject(n.data) && Number.isFinite(n.x) && Number.isFinite(n.y) ? n : { ...n, x: Number.isFinite(n.x) ? n.x : 0, y: Number.isFinite(n.y) ? n.y : 0, data: isObject(n.data) ? n.data : {} });
  }
  return out;
}

/** The links that can be drawn: both blocks are there. */
export function drawableEdges(edges: readonly unknown[], nodes: readonly FlowNode[]): FlowEdge[] {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const seen = new Set<string>();
  const out: FlowEdge[] = [];
  for (const raw of edges) {
    if (!isObject(raw) || typeof raw.from !== 'string' || typeof raw.to !== 'string' || typeof raw.out !== 'string') continue;
    const from = byId.get(raw.from);
    if (!from || !byId.has(raw.to) || !outputsOf(from).includes(raw.out)) continue;
    const id = typeof raw.id === 'string' && raw.id && !seen.has(raw.id) ? raw.id : `${raw.out} ${raw.from} ${out.length}`;
    seen.add(id);
    out.push({ id, from: raw.from, out: raw.out, to: raw.to });
  }
  return out;
}

const nodeOf = (g: FlowGraph, id: string) => g.nodes.find(n => isObject(n) && n.id === id);

export function canConnect(g: FlowGraph, from: string, out: string, to: string): boolean {
  const a = nodeOf(g, from);
  const b = nodeOf(g, to);
  return !!a && !!b && from !== to && b.type !== 'start' && outputsOf(a).includes(out);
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
    if (at !== id && nodeOf(g, at)?.type === 'request') return at;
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
  if (g.nodes.length >= MAX_NODES || (node.type === 'start' && g.nodes.some(n => n.type === 'start'))) return g;
  const next = { ...g, nodes: [...g.nodes, node] };
  return after ? connect(next, after.id, after.out, node.id) : next;
}

/** A free place next to a block (to its right), or under everything when there is none to follow. */
export function placeAfter(g: FlowGraph, id: string | null): Point {
  const at = id ? nodeOf(g, id) : undefined;
  const nodes = drawable(g.nodes);
  const start = at ? { x: at.x + COLUMN, y: at.y } : { x: 0, y: nodes.reduce((y, n) => Math.max(y, n.y + ROW), 0) };
  while (nodes.some(n => Math.abs(n.x - start.x) < COLUMN * 0.8 && Math.abs(n.y - start.y) < ROW * 0.8)) start.y += ROW;
  return start;
}

/** The links of the outputs a block no longer has (a branch that was removed) go away. */
export function patchData<G extends FlowGraph>(g: G, id: string, patch: Record<string, unknown>): G {
  const nodes = g.nodes.map(n => (n.id === id ? { ...n, data: { ...(isObject(n.data) ? n.data : {}), ...patch } } : n));
  if (!('branches' in patch)) return { ...g, nodes };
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

export function moveBlocks<G extends FlowGraph>(g: G, to: ReadonlyMap<string, Point>): G {
  let moved = false;
  const nodes = g.nodes.map(n => {
    const p = to.get(n.id);
    if (!p || (Math.round(p.x) === n.x && Math.round(p.y) === n.y)) return n;
    moved = true;
    return { ...n, x: Math.round(p.x), y: Math.round(p.y) };
  });
  return moved ? { ...g, nodes } : g;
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

/** Copies of blocks and of the links between them (never the Start block). */
export function copyBlocks(g: FlowGraph, ids: ReadonlySet<string>): FlowGraph {
  const nodes = drawable(g.nodes).filter(n => ids.has(n.id) && n.type !== 'start');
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

/** Put the blocks in columns, from the start to the right; what is not linked goes under. */
export function arrange<G extends FlowGraph>(g: G): G {
  const nodes = drawable(g.nodes);
  const edges = drawableEdges(g.edges, nodes);
  const next = new Map<string, string[]>();
  for (const n of nodes) {
    const outs = outputsOf(n);
    next.set(n.id, edges.filter(e => e.from === n.id).sort((a, b) => outs.indexOf(a.out) - outs.indexOf(b.out)).map(e => e.to));
  }
  // a link that goes back (a loop) does not push its target to the right: found by a walk without recursion
  const order: string[] = [];
  const state = new Map<string, 'open' | 'done'>();
  const back = new Set<string>();
  const roots = [...nodes.filter(n => n.type === 'start'), ...nodes.filter(n => n.type !== 'start' && !edges.some(e => e.to === n.id)), ...nodes];
  for (const root of roots) {
    if (state.has(root.id)) continue;
    const stack: Array<{ id: string; i: number }> = [{ id: root.id, i: 0 }];
    state.set(root.id, 'open');
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const to = next.get(top.id)![top.i++];
      if (to === undefined) { state.set(top.id, 'done'); order.push(top.id); stack.pop(); } else if (state.get(to) === 'open') back.add(`${top.id} ${to}`);
      else if (!state.has(to)) { state.set(to, 'open'); stack.push({ id: to, i: 0 }); }
    }
  }
  order.reverse();
  const column = new Map<string, number>(order.map(id => [id, 0]));
  for (const id of order) for (const to of next.get(id)!) if (!back.has(`${id} ${to}`)) column.set(to, Math.max(column.get(to)!, column.get(id)! + 1));
  // what the start reaches comes first in its columns; the rest starts under it
  const linked = new Set<string>(nodes.filter(n => n.type === 'start').map(n => n.id));
  for (const id of linked) for (const to of next.get(id)!) linked.add(to);
  const rows = new Map<number, number>();
  const at = new Map<string, Point>();
  // in the order of a walk from the start, so that a branch keeps its side
  const walk = new Set<string>(roots.map(n => n.id).slice(0, 1));
  for (const id of walk) for (const to of next.get(id)!) walk.add(to);
  const place = (id: string, from: number) => {
    const c = column.get(id)!;
    const row = Math.max(rows.get(c) ?? 0, from);
    rows.set(c, row + 1);
    at.set(id, { x: c * COLUMN, y: row * ROW });
  };
  for (const id of walk) if (linked.has(id)) place(id, 0);
  const under = Math.max(0, ...rows.values());
  for (const id of order) if (!at.has(id)) place(id, linked.size > 0 ? under : 0);
  return moveBlocks(g, at);
}
