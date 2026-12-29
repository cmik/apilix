import { useCallback, useRef, useState } from 'react';
import { wellFormed, type FlowGraph } from './flowEdit';

const MAX_UNDO = 100;
/** Changes of the same field closer than this are undone together. */
const SAME_EDIT_MS = 1000;

export interface FlowHistory {
  canUndo: boolean;
  canRedo: boolean;
  /** Change the flow. `key` names what is edited (a text field): a burst of changes of the same key is one step. */
  change: (make: (g: FlowGraph) => FlowGraph, key?: string) => void;
  undo: () => void;
  redo: () => void;
}

/**
 * Undo and redo over a flow that lives in the store. Only the blocks and links are concerned, not its name. When someone
 * else changes the flow (a sync, an agent), the steps are forgotten: undoing would take that change back without a word.
 */
export function useFlowHistory(graph: FlowGraph, write: (g: FlowGraph) => void): FlowHistory {
  const past = useRef<FlowGraph[]>([]);
  const future = useRef<FlowGraph[]>([]);
  const last = useRef<{ key?: string; at: number }>({ at: 0 });
  const [, render] = useState(0);
  /** The flow as this editor knows it: several changes can come before the store gives it back. */
  const now = useRef<FlowGraph>(graph);
  /** Every version written here and not yet seen in the store. */
  const pending = useRef<FlowGraph[]>([]);
  const same = (a: FlowGraph, b: FlowGraph) => a.nodes === b.nodes && a.edges === b.edges;

  const shown = useRef<FlowGraph>(graph);
  if (!same(graph, shown.current)) {
    shown.current = graph;
    const seen = pending.current.findIndex(p => same(p, graph));
    if (seen >= 0) pending.current = pending.current.slice(seen + 1);
    else {
      now.current = graph;
      past.current = [];
      future.current = [];
      pending.current = [];
    }
  }

  const put = useCallback((g: FlowGraph) => {
    const clean = { nodes: g.nodes, edges: g.edges };
    now.current = clean;
    pending.current.push(clean);
    write(clean);
    render(n => n + 1);
  }, [write]);

  const change = useCallback((make: (g: FlowGraph) => FlowGraph, key?: string) => {
    const before = now.current;
    const usable = wellFormed(before);
    const after = make(usable);
    if (same(after, usable)) return;
    const at = Date.now();
    if (!(key && last.current.key === key && at - last.current.at < SAME_EDIT_MS && past.current.length > 0)) {
      past.current = [...past.current.slice(1 - MAX_UNDO), before];
    }
    last.current = { key, at };
    future.current = [];
    put(after);
  }, [put]);

  const undo = useCallback(() => {
    const to = past.current.pop();
    if (!to) return;
    future.current.push(now.current);
    last.current = { at: 0 };
    put(to);
  }, [put]);

  const redo = useCallback(() => {
    const to = future.current.pop();
    if (!to) return;
    past.current.push(now.current);
    last.current = { at: 0 };
    put(to);
  }, [put]);

  return { canUndo: past.current.length > 0, canRedo: future.current.length > 0, change, undo, redo };
}
