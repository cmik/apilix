import { useEffect, useRef } from 'react';
import { useApp } from '../store';
import { useToast } from '../components/Toast';
import { getSpecSlots } from '../utils/specMemory';
import { checkSpecUpdate, describeSummary } from '../utils/specUpdates';

/**
 * Once per workspace opened, looks again at the source of every collection that asked for it ("check when the app
 * starts" in its OpenAPI window), one at a time. Nothing is changed in a collection: a newer version is only kept as
 * pending and announced.
 */
export function useStartupSpecCheck() {
  const { state } = useApp();
  const toast = useToast();
  const doneFor = useRef<string | null>(null);
  const workspaceId = state.activeWorkspaceId ?? '';
  const collections = state.collections;

  useEffect(() => {
    if (!workspaceId || !Array.isArray(collections) || collections.length === 0) return;
    if (doneFor.current === workspaceId) return;
    doneFor.current = workspaceId;
    const slots = getSpecSlots(workspaceId);
    const targets = collections.filter(c => slots[c._id]?.source?.checkOnStart && slots[c._id]?.source?.url);
    if (targets.length === 0) return;
    void (async () => {
      for (const c of targets) {
        const result = await checkSpecUpdate(workspaceId, c._id);
        if (result.status === 'changed' && !result.known) toast.info(`"${c.info.name}": the OpenAPI specification changed (${describeSummary(result.summary)}).`, 8000);
      }
    })();
  }, [workspaceId, collections, toast]);
}
