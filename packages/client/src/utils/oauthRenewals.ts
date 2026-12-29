import { fetchRenewedTokens, onRequestsSent } from '../api';
import { isWebOnly } from '../light/mode';
import type { AppCollection, CollectionAuth, CollectionItem, OAuth2Config } from '../types';

/**
 * Saving the OAuth tokens the server renews while it sends requests. A provider may accept each refresh token once:
 * the new one has to replace it in the settings, or the next start of the app would send a used one.
 */
export interface OAuthRenewal {
  /** The settings the tokens came out of, as they were when the server was asked. */
  from: OAuth2Config;
  tokens: { accessToken: string; refreshToken: string; expiresAt: number };
}

/** The server renews a token that expires within this time. */
const MARGIN_MS = 60_000;
/** Requests are also sent with nobody asking (schedules): look now and then. */
const POLL_MS = 60_000;
/** How many settings the server takes at once. */
const BATCH = 500;

const isTemplate = (value: string | undefined) => !!value && value.includes('{{');

const keyOf = (c: OAuth2Config) => JSON.stringify([c.tokenUrl, c.clientId, c.clientSecret, c.customHeaders ?? [], c.refreshToken]);

/** Settings whose token a request may have renewed. A token held by a variable is never copied out of it. */
export function mayBeRenewed(config: OAuth2Config | undefined, now = Date.now()): config is OAuth2Config {
  if (!config?.refreshToken || isTemplate(config.refreshToken) || isTemplate(config.accessToken)) return false;
  return !config.accessToken || (!!config.expiresAt && config.expiresAt <= now + MARGIN_MS);
}

/** The settings with their new tokens, or the same object when none is for them. */
export function renewConfig(config: OAuth2Config, renewals: OAuthRenewal[]): OAuth2Config {
  // changed since the server was asked (the user signed in again, or refreshed it): what is there is newer
  if (!mayBeRenewed(config)) return config;
  const key = keyOf(config);
  const found = renewals.find(r => keyOf(r.from) === key);
  return found ? { ...config, ...found.tokens } : config;
}

function renewAuth<T extends CollectionAuth | undefined>(auth: T, renewals: OAuthRenewal[]): T {
  if (!auth?.oauth2) return auth;
  const oauth2 = renewConfig(auth.oauth2, renewals);
  return oauth2 === auth.oauth2 ? auth : { ...auth, oauth2 };
}

export function renewItem(item: CollectionItem, renewals: OAuthRenewal[]): CollectionItem {
  const auth = renewAuth(item.auth, renewals);
  const requestAuth = renewAuth(item.request?.auth, renewals);
  const children = item.item && renewItems(item.item, renewals);
  if (auth === item.auth && requestAuth === item.request?.auth && children === item.item) return item;
  return {
    ...item,
    ...(auth !== item.auth && { auth }),
    ...(item.request && requestAuth !== item.request.auth && { request: { ...item.request, auth: requestAuth } }),
    ...(children !== item.item && { item: children }),
  };
}

function renewItems(items: CollectionItem[], renewals: OAuthRenewal[]): CollectionItem[] {
  const next = items.map(i => renewItem(i, renewals));
  return next.some((n, i) => n !== items[i]) ? next : items;
}

export function renewCollections(collections: AppCollection[], renewals: OAuthRenewal[]): AppCollection[] {
  const next = collections.map(c => {
    const auth = renewAuth(c.auth, renewals);
    const item = renewItems(c.item, renewals);
    return auth === c.auth && item === c.item ? c : { ...c, item, ...(auth !== c.auth && { auth }) };
  });
  return next.some((n, i) => n !== collections[i]) ? next : collections;
}

/** Every OAuth setting of the collections, their folders and their requests. */
export function oauthConfigsOf(collections: AppCollection[], tabs: { item: CollectionItem }[] = []): OAuth2Config[] {
  const found: OAuth2Config[] = [];
  const add = (auth: CollectionAuth | undefined) => { if (auth?.oauth2) found.push(auth.oauth2); };
  const walk = (item: CollectionItem) => { add(item.auth); add(item.request?.auth); item.item?.forEach(walk); };
  for (const c of collections) { add(c.auth); c.item.forEach(walk); }
  tabs.forEach(t => walk(t.item));
  return found;
}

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
