import { subFlows } from '@apilix/core/flow-model';
import type { ApilixFlow } from '../types';
import { drawable } from './flowEdit';
import { LS_FLOW_BREAKPOINTS as storeKey } from './storageDriver';

// Where the runs of the flows pause. Kept on this device: they are not part of the flow, so not exported nor synced.

/** Blocks of one flow; false: the breakpoint is kept but does nothing. */
export type FlowBreakpoints = Readonly<Record<string, boolean>>;
type Stored = Record<string, FlowBreakpoints>;

const NONE: FlowBreakpoints = {};
const listeners = new Set<() => void>();
let cache: { workspaceId: string; all: Stored } | null = null;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function read(workspaceId: string): Stored {
  if (cache?.workspaceId === workspaceId) return cache.all;
  let all: Stored = {};
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storeKey(workspaceId)) ?? '{}');
    if (isObject(stored)) all = Object.fromEntries(Object.entries(stored).filter(([, of]) => isObject(of)).map(([id, of]) => [id, Object.fromEntries(Object.entries(of as object).filter(([, on]) => typeof on === 'boolean'))]));
  } catch { /* not readable: none */ }
  cache = { workspaceId, all };
  return all;
}

function write(workspaceId: string, all: Stored) {
  cache = { workspaceId, all };
  try {
    if (Object.keys(all).length > 0) localStorage.setItem(storeKey(workspaceId), JSON.stringify(all)); else localStorage.removeItem(storeKey(workspaceId));
  } catch { /* full or refused: they last until the page is closed */ }
  for (const l of [...listeners]) l();
}

export function subscribeBreakpoints(cb: () => void): () => void { listeners.add(cb); return () => { listeners.delete(cb); }; }

export function getBreakpoints(workspaceId: string, flowId: string): FlowBreakpoints {
  const all = read(workspaceId);
  return Object.prototype.hasOwnProperty.call(all, flowId) ? all[flowId] : NONE;
}

/** true: pause there, false: keep it without pausing, null: take it away. */
export function setBreakpoint(workspaceId: string, flowId: string, nodeId: string, on: boolean | null): void {
  const { [flowId]: _was, ...others } = read(workspaceId);
  const { [nodeId]: _old, ...kept } = getBreakpoints(workspaceId, flowId);
  const own = on === null ? kept : { ...kept, [nodeId]: on };
  write(workspaceId, Object.keys(own).length > 0 ? { ...others, [flowId]: own } : others);
}

export function forgetBreakpoints(workspaceId: string, flowId: string): void {
  const { [flowId]: was, ...others } = read(workspaceId);
  if (was) write(workspaceId, others);
}

/** What a run of this flow is given: the blocks it pauses before, in the flow and in those it runs. */
export function breakpointsOf(workspaceId: string, flow: ApilixFlow, flows: readonly ApilixFlow[]): Record<string, string[]> {
  return Object.fromEntries([flow, ...subFlows(flow, flows).flows].flatMap(f => {
    const own = getBreakpoints(workspaceId, f.id);
    const ids = drawable(f.nodes).map(n => n.id).filter(id => Object.prototype.hasOwnProperty.call(own, id) && own[id]);
    return ids.length > 0 ? [[f.id, ids]] : [];
  }));
}

/** For tests. */
export function resetBreakpoints(): void { cache = null; }
