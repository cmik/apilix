import { useCallback, useEffect, useRef } from 'react';
import { useApp } from '../store';
import { registerOAuthHolder, saveRenewedTokens } from '../utils/oauthRenewals';
import { oauthConfigsOf, renewCollections, renewConfig, takeLatestTokens } from '../utils/oauthTokens';
import * as StorageDriver from '../utils/storageDriver';
import type { AppCollection, OAuth2Config } from '../types';

/** Saves in the collections the OAuth tokens renewed while requests were sent. Always mounted, renders nothing. */
export default function OAuthTokenSaver() {
  const { state, dispatch } = useApp();
  const latest = useRef(state);
  latest.current = state;
  // The workspaces left since the start: a run or a schedule may have renewed a token just before, or still go on.
  const left = useRef(new Map<string, OAuth2Config[]>());
  const shown = useRef(state);

  /** Change the collections of a workspace that is not open, in its file; one change after the other. */
  const lastChange = useRef<Promise<unknown>>(Promise.resolve());
  const changeClosed = useCallback((id: string, change: (collections: AppCollection[]) => AppCollection[]): Promise<void> => {
    const run = lastChange.current.then(() => changeFile(id, change));
    lastChange.current = run.catch(() => {});
    return run;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  async function changeFile(id: string, change: (collections: AppCollection[]) => AppCollection[]) {
    const isClosed = () => latest.current.activeWorkspaceId !== id && latest.current.workspaces.some(w => w.id === id);
    const data = isClosed() ? await StorageDriver.readWorkspace(id) : null;
    if (!data) return;
    const collections = change(data.collections);
    if (collections !== data.collections && isClosed()) await StorageDriver.writeWorkspace(id, { ...data, collections });
  }

  useEffect(() => {
    const before = shown.current;
    shown.current = state;
    if (before.activeWorkspaceId === state.activeWorkspaceId) return;
    left.current.delete(state.activeWorkspaceId);
    if (before.storageReady && before.activeWorkspaceId) {
      left.current.set(before.activeWorkspaceId, oauthConfigsOf(before.collections));
      // a token saved in the store just before it was left may not be in its file yet
      changeClosed(before.activeWorkspaceId, c => takeLatestTokens(c, before.collections)).catch(() => {}).finally(() => { void saveRenewedTokens(); });
    }
  }, [state, changeClosed]);

  useEffect(() => {
    return registerOAuthHolder({
      configs: () => {
        const { storageReady, collections, tabs, requestHistory } = latest.current;
        if (!storageReady) return [];
        return [...oauthConfigsOf(collections, [...tabs.map(t => t.item), ...requestHistory.map(h => h.requestSnapshot)]), ...[...left.current.values()].flat()];
      },
      apply: (renewals) => {
        dispatch({ type: 'SAVE_RENEWED_TOKENS', payload: renewals });
        for (const [id, configs] of left.current) {
          const next = configs.map(c => renewConfig(c, renewals));
          if (next.every((c, i) => c === configs[i])) continue;
          changeClosed(id, c => renewCollections(c, renewals)).then(() => left.current.has(id) && left.current.set(id, next), () => { /* asked again at the next look */ });
        }
      },
    });
  }, [dispatch, changeClosed]);

  return null;
}
