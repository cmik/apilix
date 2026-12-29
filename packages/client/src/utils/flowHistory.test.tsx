// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import type { FlowGraph } from './flowEdit';
import { useFlowHistory } from './flowHistory';

const g = (x: number): FlowGraph => ({ nodes: [{ id: 'a', type: 'delay', x, y: 0, data: {} }], edges: [] });
const move = (x: number) => (old: FlowGraph): FlowGraph => ({ ...old, nodes: old.nodes.map(n => ({ ...n, x })) });
const setup = () => renderHook(() => { const [graph, setGraph] = useState(g(0)); return { graph, setGraph, history: useFlowHistory(graph, setGraph) }; });
type Hook = ReturnType<typeof setup>['result'];
const at = (r: Hook) => r.current.graph.nodes[0].x;

afterEach(() => { vi.useRealTimers(); });

describe('undo and redo', () => {
  it('goes back and forth; a new change forgets what was undone', () => {
    const { result: r } = setup();
    act(() => { r.current.history.change(move(1)); r.current.history.change(move(2)); }); // before the store gave anything back
    expect(at(r)).toBe(2);
    act(() => r.current.history.undo());
    expect(at(r)).toBe(1);
    act(() => r.current.history.redo());
    expect(at(r)).toBe(2);
    act(() => { r.current.history.undo(); r.current.history.undo(); });
    expect([at(r), r.current.history.canUndo, r.current.history.canRedo]).toEqual([0, false, true]);
    act(() => r.current.history.change(move(9)));
    expect(r.current.history.canRedo).toBe(false);
  });

  it('typing in a field is one step, until a pause', () => {
    vi.useFakeTimers();
    const { result: r } = setup();
    for (const x of [1, 2, 3]) act(() => r.current.history.change(move(x), 'field'));
    vi.advanceTimersByTime(2000);
    act(() => r.current.history.change(move(4), 'field'));
    act(() => r.current.history.undo());
    expect(at(r)).toBe(3);
    act(() => r.current.history.undo());
    expect(at(r)).toBe(0);
  });

  it('a change from elsewhere is not undone, nor overwritten', () => {
    const { result: r } = setup();
    act(() => r.current.history.change(move(1)));
    act(() => r.current.setGraph({ nodes: [...g(50).nodes, { id: 'b', type: 'end', x: 0, y: 0, data: {} }], edges: [] }));
    expect(r.current.history.canUndo).toBe(false);
    act(() => r.current.history.change(move(51)));
    expect(r.current.graph.nodes).toHaveLength(2);
    act(() => r.current.history.undo());
    expect(at(r)).toBe(50);
  });

  it('a change that changes nothing is not a step', () => {
    const { result: r } = setup();
    act(() => r.current.history.change(x => x));
    expect(r.current.history.canUndo).toBe(false);
  });
});
