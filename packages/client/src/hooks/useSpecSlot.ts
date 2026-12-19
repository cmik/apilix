import { useEffect, useState } from 'react';
import { getSpecSlot, onSpecSlotsChanged, type SpecSlot } from '../utils/specMemory';

/** The remembered specification of a collection, kept current when it changes elsewhere on the page. */
const same = (a?: SpecSlot, b?: SpecSlot) =>
  a === b || (!!a && !!b && a.current.savedAt === b.current.savedAt && a.pending?.savedAt === b.pending?.savedAt && a.previous?.savedAt === b.previous?.savedAt && a.base?.savedAt === b.base?.savedAt && JSON.stringify(a.source) === JSON.stringify(b.source));

export function useSpecSlot(workspaceId: string, collectionId: string): SpecSlot | undefined {
  const [slot, setSlot] = useState(() => getSpecSlot(workspaceId, collectionId));
  useEffect(() => {
    // Keep the same object when this collection's entry did not change: the tree re-renders for nothing otherwise.
    const refresh = () => setSlot(prev => { const next = getSpecSlot(workspaceId, collectionId); return same(prev, next) ? prev : next; });
    refresh();
    return onSpecSlotsChanged(refresh);
  }, [workspaceId, collectionId]);
  return slot;
}
