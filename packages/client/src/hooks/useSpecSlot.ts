import { useEffect, useState } from 'react';
import { getSpecSlot, onSpecSlotsChanged, type SpecSlot } from '../utils/specMemory';

/** The remembered specification of a collection, kept current when it changes elsewhere on the page. */
export function useSpecSlot(workspaceId: string, collectionId: string): SpecSlot | undefined {
  const [slot, setSlot] = useState(() => getSpecSlot(workspaceId, collectionId));
  useEffect(() => {
    setSlot(getSpecSlot(workspaceId, collectionId));
    return onSpecSlotsChanged(() => setSlot(getSpecSlot(workspaceId, collectionId)));
  }, [workspaceId, collectionId]);
  return slot;
}
