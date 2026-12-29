import { fetchRenewedTokens, onRequestsSent } from '../api';
import { isWebOnly } from '../light/mode';
import { isTemplate, keyOf, mayBeRenewed, type OAuthRenewal } from './oauthTokens';
import type { OAuth2Config } from '../types';

/**
 * Saving the OAuth tokens the server renews while it sends requests. A provider may accept each refresh token once:
 * the new one has to replace it in the settings, or the next start of the app would send a used one.
 */

/** Requests are also sent with nobody asking (schedules): look now and then. */
const POLL_MS = 60_000;
/** How many settings the server takes at once. */
const BATCH = 500;

/** A part of the app that holds OAuth settings: the store, and the editors with what is not saved yet. */
export interface OAuthHolder {
  configs: () => OAuth2Config[];
  apply: (renewals: OAuthRenewal[]) => void;
}

const holders = new Set<OAuthHolder>();
let running: Promise<void> | null = null;
let again = false;

async function collect(): Promise<void> {
  if (isWebOnly()) return; // no server, no OAuth
  const wanted = new Map<string, OAuth2Config>();
  for (const holder of holders) for (const c of holder.configs()) if (mayBeRenewed(c)) wanted.set(keyOf(c), c);
  const configs = [...wanted.values()];
  for (let i = 0; i < configs.length; i += BATCH) {
    const asked = configs.slice(i, i + BATCH);
    const tokens = await fetchRenewedTokens(asked);
    const renewals = asked.flatMap((from, n) => (tokens[n] ? [{ from, tokens: tokens[n]! }] : []));
    // together, so that the editor and the saved request do not differ
    if (renewals.length) for (const holder of holders) holder.apply(renewals);
  }
}

/** Ask the server for the tokens it renewed and hand them to the holders. One question at a time. */
export function saveRenewedTokens(): Promise<void> {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do { again = false; await collect(); } while (again);
    } catch { /* asked again after the next request, or at the next look */ } finally { running = null; }
  })();
  return running;
}

/** The user refreshed the token of these settings: the others that hold the same refresh token need the new one. */
export function announceRenewal(from: OAuth2Config, tokens: OAuthRenewal['tokens']): void {
  if (!from.refreshToken || isTemplate(from.refreshToken)) return;
  for (const holder of holders) holder.apply([{ from, tokens }]);
}

let stopWatching: (() => void) | null = null;

export function registerOAuthHolder(holder: OAuthHolder): () => void {
  holders.add(holder);
  if (!stopWatching) {
    const off = onRequestsSent(() => { void saveRenewedTokens(); });
    const timer = setInterval(() => { void saveRenewedTokens(); }, POLL_MS);
    stopWatching = () => { off(); clearInterval(timer); };
  }
  return () => {
    holders.delete(holder);
    if (holders.size === 0) { stopWatching?.(); stopWatching = null; }
  };
}
