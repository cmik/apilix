import type { AppCollection, CollectionItem } from '../types';

export interface PickedRequest { collectionId: string; requestId: string; name: string; method: string; /** Collection and folders. */ where: string }

/** Every request of the collections, in the order of the tree. */
export function listRequests(collections: readonly AppCollection[]): PickedRequest[] {
  const out: PickedRequest[] = [];
  const walk = (items: readonly CollectionItem[], collectionId: string, where: string) => {
    for (const item of items) {
      if (Array.isArray(item.item)) walk(item.item, collectionId, `${where} / ${item.name}`);
      else if (item.request && item.id) out.push({ collectionId, requestId: item.id, name: item.name, method: item.request.method || 'GET', where });
    }
  };
  for (const c of collections) walk(c.item, c._id, c.info.name);
  return out;
}
