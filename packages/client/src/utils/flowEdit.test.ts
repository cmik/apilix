import { describe, it, expect } from 'vitest';
import { checkFlow, MAX_NODES } from '@apilix/core/flow-model';
import type { FlowNode } from '../types';
import { addBlock, arrange, canConnect, connect, copyBlocks, drawable, drawableEdges, duplicateFlow, freeName, freeOutput, moveBlocks, newFlow, newNode, pasteBlocks, patchData, placeAfter, removeFrom, requestBefore, setLabel, wellFormed, type FlowGraph } from './flowEdit';

const n = (id: string, type: FlowNode['type'], data: Record<string, unknown> = {}, x = 0, y = 0): FlowNode => ({ id, type, x, y, data });
const graph = (): FlowGraph => ({
  nodes: [n('s', 'start'), n('a', 'request', { collectionId: 'c', requestId: 'r', name: 'A' }), n('l', 'loop', { from: 'a', path: 'items' }), n('b', 'request', { collectionId: 'c', requestId: 'r', name: 'B' }), n('q', 'condition', { rules: [{ on: 'response', from: 'b', assertion: { type: 'status', op: 'equals', value: '200' } }] })],
  edges: [{ id: '1', from: 's', out: 'next', to: 'a' }, { id: '2', from: 'a', out: 'success', to: 'l' }, { id: '3', from: 'l', out: 'each', to: 'b' }, { id: '4', from: 'b', out: 'success', to: 'q' }],
});
const links = (g: FlowGraph) => g.edges.map(e => `${e.from}.${e.out}>${e.to}`).sort();

describe('flow editing', () => {
  it('a new flow can be read back, and every new block has only the problems of an empty form', () => {
    const flow = newFlow('Checkout');
    expect(checkFlow(flow).issues.filter(i => i.level === 'error')).toEqual([]);
    for (const type of ['condition', 'delay', 'end'] as const) {
      const g = addBlock(flow, newNode(type, { x: 1, y: 1 }), { id: flow.nodes[0].id, out: 'next' });
      expect(checkFlow(g).issues).toEqual([]);
    }
  });

  it('a case of a switch keeps its link when it is moved, and takes it away with it', () => {
    const cases = [{ id: 'c1', op: 'equals', value: 'a' }, { id: 'c2', op: 'equals', value: 'b' }];
    let g: FlowGraph = { nodes: [n('s', 'start'), n('w', 'switch', { value: 'x', cases }), n('y', 'end'), n('z', 'end')], edges: [] };
    g = connect(connect(connect(g, 'w', 'c1', 'y'), 'w', 'c2', 'z'), 'w', 'other', 'y');
    expect(links(patchData(g, 'w', { cases: [cases[1], cases[0]] }))).toEqual(['w.c1>y', 'w.c2>z', 'w.other>y']);
    expect(links(patchData(g, 'w', { cases: [cases[1]] }))).toEqual(['w.c2>z', 'w.other>y']);
    expect(connect(g, 'w', 'c3', 'z')).toBe(g);
  });

  it('a flow has one Cleanup block: it can be removed, not copied, and nothing leads to it', () => {
    const g = addBlock(graph(), { ...newNode('cleanup', { x: 0, y: 0 }), id: 'k' }, { id: 'q', out: 'true' });
    expect(links(g)).toEqual(links(graph()));
    expect(addBlock(g, newNode('cleanup', { x: 0, y: 0 }))).toBe(g);
    expect(links(connect(g, 'k', 'next', 'b'))).toContain('k.next>b');
    expect(copyBlocks(g, new Set(['k', 'a'])).nodes.map(x => x.id)).toEqual(['a']);
    expect(removeFrom(g, new Set(['k', 's'])).nodes.map(x => x.id)).toEqual(['s', 'a', 'l', 'b', 'q']);
  });

  it('an output has one link; nothing goes to the start, to itself or from an output that is not there', () => {
    let g = graph();
    g = connect(g, 'a', 'success', 'b');
    expect(links(g)).toContain('a.success>b');
    expect(links(g)).not.toContain('a.success>l');
    for (const [from, out, to] of [['a', 'success', 's'], ['a', 'failure', 'a'], ['a', 'next', 'b'], ['x', 'next', 'a']]) {
      expect(canConnect(g, from, out, to)).toBe(false);
      expect(connect(g, from, out, to)).toBe(g);
    }
    expect(freeOutput(graph(), 'a')).toBe('failure');
    expect(freeOutput(graph(), 's')).toBeNull();
  });

  it('removing a block takes its links away; the start stays; a link alone can go', () => {
    const g = removeFrom(graph(), new Set(['s', 'l']));
    expect(g.nodes.map(x => x.id)).toEqual(['s', 'a', 'b', 'q']);
    expect(links(g)).toEqual(['b.success>q', 's.next>a']);
    expect(links(removeFrom(graph(), new Set(), new Set(['4'])))).toHaveLength(3);
    const same = graph();
    expect(removeFrom(same, new Set(['s']))).toBe(same);
  });

  it('a pasted copy reads the copied blocks, or those of the flow it lands in', () => {
    const g = graph();
    const { graph: out, ids } = pasteBlocks(g, copyBlocks(g, new Set(['s', 'b', 'q', 'l'])), { x: 10, y: 20 });
    expect(ids).toHaveLength(3); // not the start
    const made = out.nodes.filter(x => ids.includes(x.id));
    const [l, b, q] = made;
    expect(q.data.rules[0].from).toBe(b.id);
    expect(l.data.from).toBe('a');
    expect(links(out)).toContain(`${l.id}.each>${b.id}`);
    expect(b).toMatchObject({ x: 10, y: 20 });
    // in another flow the block it read is not there
    const other = pasteBlocks(newFlow('x'), copyBlocks(g, new Set(['l'])), { x: 0, y: 0 });
    expect(other.graph.nodes[1].data.from).toBe('');
    // the copy does not share its data with the original
    expect(q.data.rules).not.toBe(g.nodes[4].data.rules);
  });

  it('a flow does not grow over its limit', () => {
    const full: FlowGraph = { nodes: Array.from({ length: MAX_NODES }, (_, i) => n(`d${i}`, 'delay')), edges: [] };
    expect(addBlock(full, n('new', 'delay'))).toBe(full);
    expect(pasteBlocks(full, { nodes: [n('z', 'delay')], edges: [] }, { x: 0, y: 0 }).ids).toEqual([]);
    expect(arrange(full).nodes).toHaveLength(MAX_NODES);
  });

  it('arrange puts the blocks in columns, a way back does not push them to the right', () => {
    const g = arrange(connect(graph(), 'b', 'failure', 'l'));
    const x = Object.fromEntries(g.nodes.map(b => [b.id, b.x]));
    expect(x.s).toBeLessThan(x.a);
    expect(x.a).toBeLessThan(x.l);
    expect(x.l).toBeLessThan(x.b);
    expect(x.b).toBeLessThan(x.q);
    const places = g.nodes.map(b => `${b.x} ${b.y}`);
    expect(new Set(places).size).toBe(places.length);
    expect(arrange(g).nodes).toEqual(g.nodes);
  });

  it('a Parallel block takes the rows its outputs need', () => {
    const height = (b: { type: string; data: Record<string, unknown> }) => 50 + 32 * (b.type === 'parallel' ? 2 + Number(b.data.branches) : 2);
    const apart = (nodes: FlowGraph['nodes']) => nodes.every(a => nodes.every(b => a === b || Math.abs(a.x - b.x) >= 208 || a.y + height(a) <= b.y || b.y + height(b) <= a.y));
    for (const branches of [2, 4, 8]) {
      let g: FlowGraph = { nodes: [n('s', 'start'), n('c', 'condition'), { ...n('p', 'parallel'), data: { branches } }, n('r', 'request'), { ...n('loose', 'parallel'), data: { branches } }, n('loose2', 'delay')], edges: [] };
      for (const [from, out, to] of [['s', 'next', 'c'], ['c', 'true', 'p'], ['c', 'false', 'r']]) g = connect(g, from, out, to);
      g = arrange(g);
      expect(apart(g.nodes)).toBe(true);
      // added one by one too: after the condition, and under everything
      for (const id of ['c', null, 'c', null]) {
        const added = newNode('parallel', { x: 0, y: 0 }, { branches });
        g = { ...g, nodes: [...g.nodes, { ...added, ...placeAfter(g, id, added) }] };
      }
      expect(apart(g.nodes)).toBe(true);
    }
  });

  it('an imported flow with broken entries can be drawn', () => {
    const nodes = drawable([null, 3, { id: 'a', type: 'delay' }, { id: 'a', type: 'end' }, { type: 'end' }, { id: 'z', type: 'later', x: 'no', y: 4, data: [] }]);
    expect(nodes).toEqual([{ id: 'a', type: 'delay', x: 0, y: 0, data: {} }, { id: 'z', type: 'later', x: 0, y: 4, data: {} }]);
    expect(drawableEdges([null, { from: 'a', out: 'next', to: 'z' }, { id: 'e', from: 'z', out: 'next', to: 'a' }, { from: 'a', out: 'next', to: 'gone' }], nodes)).toHaveLength(1);
    const usable = wellFormed({ nodes: [null, { id: 'a', type: 'delay' }] as never, edges: [null] as never });
    expect(arrange(usable)).toEqual({ nodes: [{ id: 'a', type: 'delay', x: 0, y: 0 }], edges: [] });
    expect(wellFormed(usable)).toBe(usable);
  });

  it('small changes', () => {
    const g = graph();
    expect(patchData(g, 'a', { retries: 2 }).nodes[1].data).toMatchObject({ requestId: 'r', retries: 2 });
    expect(setLabel(setLabel(g, 'a', 'Sign in'), 'a', '').nodes[1]).toEqual(g.nodes[1]);
    expect(moveBlocks(g, new Map([['a', { x: 0.2, y: 0 }]]))).toBe(g);
    expect(moveBlocks(g, new Map([['a', { x: 7.6, y: 0 }]])).nodes[1].x).toBe(8);
    expect(requestBefore(g, 'q')).toBe('b');
    expect(requestBefore(g, 'l')).toBe('a');
    expect(requestBefore(g, 'a')).toBeNull();
    const at = placeAfter(g, 'a');
    expect(g.nodes.some(b => b.x === at.x && b.y === at.y)).toBe(false);
  });

  it('the branches of a Parallel block: links go with a removed branch, the next free output is used', () => {
    let g: FlowGraph = newFlow('P');
    const p = newNode('parallel', { x: 0, y: 0 }, { branches: 3 });
    g = addBlock(g, p, { id: g.nodes[0].id, out: 'next' });
    for (let i = 0; i < 3; i++) g = addBlock(g, newNode('delay', { x: 0, y: 0 }), { id: p.id, out: freeOutput(g, p.id)! });
    expect(g.edges.slice(1).map(e => e.out)).toEqual(['b1', 'b2', 'b3']);
    expect(canConnect(g, p.id, 'b4', g.nodes[2].id)).toBe(false);
    const less = patchData(g, p.id, { branches: 2 });
    expect(less.edges.map(e => e.out)).toEqual(['next', 'b1', 'b2']);
    expect(patchData(g, p.id, { onFailure: 'wait' }).edges).toBe(g.edges);
    expect(freeOutput(less, p.id)).toBe('done');
  });

  it('names', () => {
    const flow = { ...newFlow('A'), description: 'kept' };
    const copy = duplicateFlow(flow, [flow]);
    expect(copy).toMatchObject({ name: 'A copy', description: 'kept' });
    expect(copy.id).not.toBe(flow.id);
    expect(freeName('A', [flow, { ...flow, name: 'A 2' }])).toBe('A 3');
  });
});
