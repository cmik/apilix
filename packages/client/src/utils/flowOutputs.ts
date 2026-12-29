import type { ApilixFlow } from '../types';
import { drawable } from './flowEdit';

/** The names of the values the End blocks of a flow give back. */
export function flowOutputs(flow: ApilixFlow | undefined): string[] {
  const names = new Set<string>();
  for (const n of flow ? drawable(flow.nodes) : []) {
    if (n.type !== 'end' || !Array.isArray(n.data.values)) continue;
    for (const v of n.data.values as Array<{ name?: unknown } | null>) if (typeof v?.name === 'string' && v.name.trim()) names.add(v.name.trim());
  }
  return [...names];
}
