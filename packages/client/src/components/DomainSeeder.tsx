import { useEffect } from 'react';
import { useApp } from '../store';
import { collectionDomains, mergeDomains } from '../utils/domains';

/**
 * The collections that exist when the domain check arrives start with the domains written in their URLs and variables
 * (not those only a script calls: these are offered when they are refused). The
 * workspaces of that moment are noted once and each is done when it is first open; a workspace or a collection added
 * afterwards (an import above all) starts with an empty list.
 */
export default function DomainSeeder() {
  const { state, dispatch } = useApp();
  const { storageReady, settingsLoaded, activeWorkspaceId, settings } = state;
  useEffect(() => {
    if (!storageReady || !settingsLoaded || !activeWorkspaceId) return;
    const pending = settings.domainSeedPending ?? state.workspaces.map(w => w.id);
    if (!pending.includes(activeWorkspaceId)) {
      if (!settings.domainSeedPending) dispatch({ type: 'UPDATE_SETTINGS', payload: { domainSeedPending: pending } });
      return;
    }
    const allowedDomains = { ...settings.allowedDomains };
    for (const c of state.collections) {
      allowedDomains[c._id] = mergeDomains(allowedDomains[c._id] ?? [],
        collectionDomains(c, state.environments, state.globalVariables, state.collectionVariables[c._id]));
    }
    dispatch({ type: 'UPDATE_SETTINGS', payload: { allowedDomains, domainSeedPending: pending.filter(id => id !== activeWorkspaceId) } });
  }, [storageReady, settingsLoaded, activeWorkspaceId, settings, state.workspaces, state.collections, state.environments, state.globalVariables, state.collectionVariables, dispatch]);
  return null;
}
