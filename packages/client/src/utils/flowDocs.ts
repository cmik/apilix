import type { ApilixFlow } from '../types';
import { drawable } from './flowEdit';

export { firstWords } from '@apilix/core/flow-model';

/** What the outputs of a flow are, by name: the first description among its End blocks. */
export function outputDescriptions(flow: ApilixFlow | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of flow ? drawable(flow.nodes) : []) {
    if (n.type !== 'end' || !Array.isArray(n.data.values)) continue;
    for (const v of n.data.values as Array<{ name?: unknown; description?: unknown } | null>) if (typeof v?.name === 'string' && typeof v.description === 'string' && v.description.trim() && !out.has(v.name.trim())) out.set(v.name.trim(), v.description);
  }
  return out;
}
