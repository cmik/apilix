// Which flows send a request: to find them from the collection tree, and to say it before the request is deleted.
import type { ApilixFlow, AppCollection, CollectionItem, FlowNode } from '../types';
import { sendsRequest } from '@apilix/core/flow-model';
import { drawable } from './flowEdit';

export interface RequestRef { collectionId: string; requestId: string; name: string }

const requestBlocks = (flow: ApilixFlow): FlowNode[] => drawable(flow.nodes).filter(sendsRequest);

/** These flows, and those that run them, directly or not. */
export function withCallers(flows: readonly ApilixFlow[], some: readonly ApilixFlow[]): ApilixFlow[] {
  const found = new Set(some.map(f => f.id));
  const callers = new Map<string, string[]>();
  for (const f of flows) for (const n of drawable(f.nodes)) if (n.type === 'flow' && typeof n.data.flowId === 'string') callers.set(n.data.flowId, [...(callers.get(n.data.flowId) ?? []), f.id]);
  for (const id of found) for (const caller of callers.get(id) ?? []) found.add(caller); // a Set is walked while it grows
  return flows.filter(f => found.has(f.id));
}

/** The flows that send a request, by themselves or by a flow they run. */
export function flowsUsing(flows: readonly ApilixFlow[], ref: Pick<RequestRef, 'collectionId' | 'requestId'>): ApilixFlow[] {
  return withCallers(flows, flows.filter(f => requestBlocks(f).some(n => n.data.collectionId === ref.collectionId && n.data.requestId === ref.requestId)));
}

/** The flows with these words in their name, or in the name of a request they send. `nameOf` gives the name it has now. */
export function searchFlows(flows: readonly ApilixFlow[], query: string, nameOf: (collectionId: string, requestId: string) => string | undefined): ApilixFlow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...flows];
  const words = q.split(/\s+/);
  return flows.filter(f => { const text = [f.name, ...requestBlocks(f).map(n => nameOf(String(n.data.collectionId), String(n.data.requestId)) ?? String(n.data.name ?? ''))].join(' ').toLowerCase(); return words.every(w => text.includes(w)); });
}

/** The flows that lose a request, or the collection of a script, when these items go (requests, folders with what they hold, or whole collections). */
export function flowsLosing(flows: readonly ApilixFlow[], collections: readonly AppCollection[], gone: ReadonlySet<string>): ApilixFlow[] {
  if (flows.length === 0 || gone.size === 0) return [];
  const lost = new Set<string>();
  const walk = (items: readonly CollectionItem[], collectionId: string, all: boolean) => {
    for (const item of items) {
      const here = all || (!!item.id && gone.has(item.id));
      if (Array.isArray(item.item)) walk(item.item, collectionId, here);
      else if (here && item.id) lost.add(`${collectionId} ${item.id}`);
    }
  };
  for (const c of collections) walk(c.item, c._id, gone.has(c._id));
  return withCallers(flows, flows.filter(f => requestBlocks(f).some(n => lost.has(`${n.data.collectionId} ${n.data.requestId}`)) || drawable(f.nodes).some(n => n.type === 'script' && gone.has(String(n.data.collectionId)))));
}

// The request whose flows the page shows, in the workspace it was asked in: asked from the collection tree, on whatever page the user is.
export interface AskedRequest extends RequestRef { workspaceId: string }
let asked: AskedRequest | null = null;
const listeners = new Set<() => void>();
export function showFlowsUsing(ref: AskedRequest | null): void { asked = ref; for (const l of listeners) l(); }
export const getAskedRequest = (): AskedRequest | null => asked;
export function subscribeAskedRequest(l: () => void): () => void { listeners.add(l); return () => { listeners.delete(l); }; }
