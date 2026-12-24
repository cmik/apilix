import { useEffect } from 'react';
import { useApp } from '../store';
import { collectionDomains, mergeDomains } from '../utils/domains';

/**
 * Once per workspace: the collections that exist when the domain check arrives keep working, with the domains written
 * in them allowed. Collections added afterwards start with an empty list.
 */
export default function DomainSeeder() {
  const { state, dispatch } = useApp();
  const { storageReady, settingsLoaded, activeWorkspaceId, settings } = state;
  useEffect(() => {
    if (!storageReady || !settingsLoaded || !activeWorkspaceId) return;
    if (settings.domainSeededWorkspaces?.includes(activeWorkspaceId)) return;
    const allowedDomains = { ...settings.allowedDomains };
    for (const c of state.collections) {
      allowedDomains[c._id] = mergeDomains(allowedDomains[c._id] ?? [],
        collectionDomains(c, state.environments, state.globalVariables, state.collectionVariables[c._id]));
    }
    dispatch({ type: 'UPDATE_SETTINGS', payload: { allowedDomains, domainSeededWorkspaces: [...(settings.domainSeededWorkspaces ?? []), activeWorkspaceId] } });
  }, [storageReady, settingsLoaded, activeWorkspaceId, settings, state.collections, state.environments, state.globalVariables, state.collectionVariables, dispatch]);
  return null;
}
