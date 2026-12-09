import type { MockRoute, MockCollection } from '../types';

/** Routes as the mock server gets them: those of a disabled or missing collection are switched off. */
export function getEffectiveRoutes(routes: MockRoute[], collections: MockCollection[]): MockRoute[] {
  const colMap = new Map(collections.map(c => [c.id, c]));
  return routes.map(r => {
    if (!r.collectionId) return r;
    const col = colMap.get(r.collectionId);
    if (!col || !col.enabled) return { ...r, enabled: false };
    return r;
  });
}
