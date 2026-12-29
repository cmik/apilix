import { useEffect, useRef } from 'react';
import { useApp } from '../store';
import { oauthConfigsOf, registerOAuthHolder } from '../utils/oauthRenewals';

/** Saves in the collections the OAuth tokens renewed while requests were sent. Always mounted, renders nothing. */
export default function OAuthTokenSaver() {
  const { state, dispatch } = useApp();
  const latest = useRef(state);
  latest.current = state;

  useEffect(() => registerOAuthHolder({
    configs: () => (latest.current.storageReady ? oauthConfigsOf(latest.current.collections, latest.current.tabs) : []),
    apply: (renewals) => dispatch({ type: 'SAVE_RENEWED_TOKENS', payload: renewals }),
  }), [dispatch]);

  return null;
}
