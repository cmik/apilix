import { useEffect, useRef } from 'react';
import { useApp } from '../store';
import { registerOAuthHolder } from '../utils/oauthRenewals';
import { oauthConfigsOf } from '../utils/oauthTokens';

/** Saves in the collections the OAuth tokens renewed while requests were sent. Always mounted, renders nothing. */
export default function OAuthTokenSaver() {
  const { state, dispatch } = useApp();
  const latest = useRef(state);
  latest.current = state;

  useEffect(() => registerOAuthHolder({
    configs: () => {
      const { storageReady, collections, tabs, requestHistory } = latest.current;
      return storageReady ? oauthConfigsOf(collections, [...tabs.map(t => t.item), ...requestHistory.map(h => h.requestSnapshot)]) : [];
    },
    apply: (renewals) => dispatch({ type: 'SAVE_RENEWED_TOKENS', payload: renewals }),
  }), [dispatch]);

  return null;
}
