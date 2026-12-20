import type { ChildRequestLog } from '../api';

/** Requests launched by a script with apx.executeRequest() can launch others: the tree is read to this depth at most. */
export const MAX_DEPTH = 200;

interface WithChildren {
  preChildRequests?: ChildRequestLog[];
  testChildRequests?: ChildRequestLog[];
}

export interface ChildNode { tag: 'pre' | 'test'; child: ChildRequestLog }

/** The requests a result launched itself (pre-request script first, then test script). */
export function directChildren(result: WithChildren | undefined): ChildNode[] {
  if (!result) return [];
  return [
    ...(result.preChildRequests ?? []).map(child => ({ tag: 'pre' as const, child })),
    ...(result.testChildRequests ?? []).map(child => ({ tag: 'test' as const, child })),
  ];
}

/** Every request launched under a result, at any depth, parents before their own children. */
export function allDescendants(result: WithChildren | undefined, depth = 0): ChildRequestLog[] {
  if (!result || depth > MAX_DEPTH) return [];
  const out: ChildRequestLog[] = [];
  for (const { child } of directChildren(result)) {
    if (!child || !child.result) continue;
    out.push(child, ...allDescendants(child.result as WithChildren, depth + 1));
  }
  return out;
}

export function countDescendants(result: WithChildren | undefined): number {
  return allDescendants(result).length;
}

/**
 * The descendants of a result in the order they ran: for each request, what its pre-request script launched, the request
 * itself, then what its test script launched. `before` goes ahead of the request of `result`, `after` behind it.
 */
export function inRunOrder(result: WithChildren | undefined): { before: ChildRequestLog[]; after: ChildRequestLog[] } {
  const expand = (child: ChildRequestLog, depth: number): ChildRequestLog[] => {
    if (depth > MAX_DEPTH) return [child];
    const inner = inRunOrderAt(child.result as WithChildren, depth + 1);
    return [...inner.before, child, ...inner.after];
  };
  const inRunOrderAt = (r: WithChildren | undefined, depth: number) => ({
    before: (r?.preChildRequests ?? []).flatMap(c => expand(c, depth)),
    after: (r?.testChildRequests ?? []).flatMap(c => expand(c, depth)),
  });
  return inRunOrderAt(result, 0);
}
