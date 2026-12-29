'use strict';

/** Where the blocks of a flow stand: for the editor of the app, and for flows written by an agent. Works on a flow as it is stored. */

const { outputsOf } = require('./flow-model');

const COLUMN = 260;
const ROW = 120;
/** Height of a block without its outputs, and of one output: as on a phone, where they are the tallest. A flow arranged on a computer is opened there too. */
const HEAD = 50;
const OUTPUT = 32;
/** How many rows a block takes: a Parallel block with its branches is taller than one. */
const rowsOf = (node) => Math.max(1, Math.ceil((HEAD + OUTPUT * outputsOf(node).length) / ROW));
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The blocks that can be drawn: an imported flow may hold entries without an id, or the same one twice. */
function drawable(nodes) {
  const seen = new Set();
  const out = [];
  for (const raw of nodes) {
    if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) continue;
    seen.add(raw.id);
    const n = raw;
    out.push(isObject(n.data) && Number.isFinite(n.x) && Number.isFinite(n.y) ? n : { ...n, x: Number.isFinite(n.x) ? n.x : 0, y: Number.isFinite(n.y) ? n.y : 0, data: isObject(n.data) ? n.data : {} });
  }
  return out;
}

/** The links that can be drawn: both blocks are there. */
function drawableEdges(edges, nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const out = [];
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

const nodeOf = (g, id) => g.nodes.find((n) => isObject(n) && n.id === id);

/** A free place for a new block next to another one (to its right), or under everything when there is none to follow. */
function placeAfter(g, id, added) {
  const at = id ? nodeOf(g, id) : undefined;
  const nodes = drawable(g.nodes);
  const start = at ? { x: at.x + COLUMN, y: at.y } : { x: 0, y: nodes.reduce((y, n) => Math.max(y, n.y + rowsOf(n) * ROW), 0) };
  const rows = rowsOf(added);
  const covers = (n) => Math.abs(n.x - start.x) < COLUMN * 0.8 && n.y - start.y < (rows - 0.2) * ROW && start.y - n.y < (rowsOf(n) - 0.2) * ROW;
  while (nodes.some(covers)) start.y += ROW;
  return start;
}

function moveBlocks(g, to) {
  let moved = false;
  const nodes = g.nodes.map((n) => {
    const p = to.get(n.id);
    if (!p || (Math.round(p.x) === n.x && Math.round(p.y) === n.y)) return n;
    moved = true;
    return { ...n, x: Math.round(p.x), y: Math.round(p.y) };
  });
  return moved ? { ...g, nodes } : g;
}

/** Put the blocks in columns, from the start to the right; what is not linked goes under. */
function arrange(g) {
  const nodes = drawable(g.nodes);
  const edges = drawableEdges(g.edges, nodes);
  const next = new Map();
  for (const n of nodes) {
    const outs = outputsOf(n);
    next.set(n.id, edges.filter((e) => e.from === n.id).sort((a, b) => outs.indexOf(a.out) - outs.indexOf(b.out)).map((e) => e.to));
  }
  // a link that goes back (a loop) does not push its target to the right: found by a walk without recursion
  const order = [];
  const state = new Map();
  const back = new Set();
  const roots = [...nodes.filter((n) => n.type === 'start'), ...nodes.filter((n) => n.type !== 'start' && !edges.some((e) => e.to === n.id)), ...nodes];
  for (const root of roots) {
    if (state.has(root.id)) continue;
    const stack = [{ id: root.id, i: 0 }];
    state.set(root.id, 'open');
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const to = next.get(top.id)[top.i++];
      if (to === undefined) { state.set(top.id, 'done'); order.push(top.id); stack.pop(); } else if (state.get(to) === 'open') back.add(`${top.id} ${to}`);
      else if (!state.has(to)) { state.set(to, 'open'); stack.push({ id: to, i: 0 }); }
    }
  }
  order.reverse();
  const column = new Map(order.map((id) => [id, 0]));
  for (const id of order) for (const to of next.get(id)) if (!back.has(`${id} ${to}`)) column.set(to, Math.max(column.get(to), column.get(id) + 1));
  // what the start reaches comes first in its columns; the rest starts under it
  const linked = new Set(nodes.filter((n) => n.type === 'start').map((n) => n.id));
  for (const id of linked) for (const to of next.get(id)) linked.add(to);
  const rows = new Map();
  const at = new Map();
  // in the order of a walk from the start, so that a branch keeps its side
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const walk = new Set(roots.map((n) => n.id).slice(0, 1));
  for (const id of walk) for (const to of next.get(id)) walk.add(to);
  const place = (id, from) => {
    const c = column.get(id);
    const row = Math.max(rows.get(c) ?? 0, from);
    rows.set(c, row + rowsOf(byId.get(id)));
    at.set(id, { x: c * COLUMN, y: row * ROW });
  };
  for (const id of walk) if (linked.has(id)) place(id, 0);
  const under = Math.max(0, ...rows.values());
  for (const id of order) if (!at.has(id)) place(id, linked.size > 0 ? under : 0);
  return moveBlocks(g, at);
}

module.exports = { COLUMN, ROW, drawable, drawableEdges, placeAfter, moveBlocks, arrange };
