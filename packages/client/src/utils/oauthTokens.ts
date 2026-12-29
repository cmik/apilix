import { deepEqual } from './merge/workspaceDiffer';
import type { AppCollection, CollectionAuth, CollectionItem, OAuth2Config } from '../types';

/** The OAuth tokens the server renews while it sends requests: where they go in the collections. */
export interface OAuthRenewal {
  /** The settings the tokens came out of, as they were when the server was asked. */
  from: OAuth2Config;
  tokens: { accessToken: string; refreshToken: string; expiresAt: number; tokensAt: number };
}

/** The server renews a token that expires within this time. */
const MARGIN_MS = 60_000;

/** Held by a variable: never copied out of it. */
export const isTemplate = (value: string | undefined) => !!value && value.includes('{{');

/** What makes two settings the same but for their tokens; requests can share a refresh token and ask for other scopes. */
const clientOf = (c: OAuth2Config) => JSON.stringify([c.tokenUrl, c.clientId, c.clientSecret, c.customHeaders ?? []]);
const scopesOf = (c: OAuth2Config) => JSON.stringify((c.scopes ?? []).filter(Boolean));
export const keyOf = (c: OAuth2Config) => JSON.stringify([clientOf(c), scopesOf(c), c.refreshToken]);

/** Settings whose token a request may have renewed. */
export function mayBeRenewed(config: OAuth2Config | undefined, now = Date.now()): config is OAuth2Config {
  if (!config?.refreshToken || isTemplate(config.refreshToken) || isTemplate(config.accessToken)) return false;
  return !config.accessToken || (!!config.expiresAt && config.expiresAt <= now + MARGIN_MS);
}

/**
 * The settings with their new tokens, or the same object when none is for them. The refresh token was used: it is
 * replaced in all the settings that hold it. The access token only where it is older and for the same scopes.
 */
export function renewConfig(config: OAuth2Config, renewals: OAuthRenewal[]): OAuth2Config {
  if (!config.refreshToken || isTemplate(config.refreshToken)) return config;
  const client = clientOf(config);
  const related = renewals.filter(r => r.from.refreshToken === config.refreshToken && clientOf(r.from) === client);
  if (!related.length) return config;
  const same = related.find(r => scopesOf(r.from) === scopesOf(config))?.tokens;
  const next = { ...config, refreshToken: (same ?? related[0].tokens).refreshToken };
  if (same?.accessToken && !isTemplate(config.accessToken) && (!config.accessToken || (!!config.expiresAt && config.expiresAt < same.expiresAt))) {
    next.accessToken = same.accessToken;
    next.expiresAt = same.expiresAt;
  }
  if (next.refreshToken === config.refreshToken && next.accessToken === config.accessToken) return config;
  return { ...next, tokensAt: related[0].tokens.tokensAt };
}

// ─── Every OAuth setting of a collection ──────────────────────────────────────

type Change = (config: OAuth2Config, path: string) => OAuth2Config;

function changeAuth<T extends CollectionAuth | undefined>(auth: T, path: string, change: Change): T {
  if (!auth?.oauth2) return auth;
  const oauth2 = change(auth.oauth2, path);
  return oauth2 === auth.oauth2 ? auth : { ...auth, oauth2 };
}

function changeItem(item: CollectionItem, path: string, change: Change): CollectionItem {
  const here = `${path}/${item.id ?? ''}`;
  const auth = changeAuth(item.auth, here, change);
  const requestAuth = changeAuth(item.request?.auth, `${here}#`, change);
  const children = item.item && changeItems(item.item, path, change); // a request keeps its path when it is moved
  if (auth === item.auth && requestAuth === item.request?.auth && children === item.item) return item;
  return {
    ...item,
    ...(auth !== item.auth && { auth }),
    ...(item.request && requestAuth !== item.request.auth && { request: { ...item.request, auth: requestAuth } }),
    ...(children !== item.item && { item: children }),
  };
}

function changeItems(items: CollectionItem[], path: string, change: Change): CollectionItem[] {
  const next = items.map(i => changeItem(i, path, change));
  return next.some((n, i) => n !== items[i]) ? next : items;
}

function changeCollections(collections: AppCollection[], change: Change): AppCollection[] {
  const next = collections.map(c => {
    const auth = changeAuth(c.auth, c._id, change);
    const item = changeItems(c.item, c._id, change);
    return auth === c.auth && item === c.item ? c : { ...c, item, ...(auth !== c.auth && { auth }) };
  });
  return next.some((n, i) => n !== collections[i]) ? next : collections;
}

export const renewItem = (item: CollectionItem, renewals: OAuthRenewal[]) => changeItem(item, '', c => renewConfig(c, renewals));
export const renewCollections = (collections: AppCollection[], renewals: OAuthRenewal[]) => changeCollections(collections, c => renewConfig(c, renewals));

/**
 * Two versions of the same collections, for a sync: where only the tokens of an OAuth setting differ and one side
 * got them later, both get the later ones. Using a workspace renews its tokens: that is not an edit, nor a conflict,
 * and a token already used must not come back.
 */
export function withLatestTokens(a: AppCollection[], b: AppCollection[]): [AppCollection[], AppCollection[]] {
  const collect = (collections: AppCollection[]) => {
    const found = new Map<string, OAuth2Config>();
    changeCollections(collections, (c, path) => { found.set(path, c); return c; });
    return found;
  };
  const withTokensOf = (others: Map<string, OAuth2Config>): Change => (config, path) => {
    const other = others.get(path);
    if (!other?.tokensAt || other.tokensAt <= (config.tokensAt ?? 0) || !sameButTokens(config, other)) return config;
    const { accessToken, refreshToken, expiresAt, tokensAt } = other;
    return { ...config, accessToken, refreshToken, expiresAt, tokensAt };
  };
  const [inA, inB] = [collect(a), collect(b)];
  return [changeCollections(a, withTokensOf(inB)), changeCollections(b, withTokensOf(inA))];
}

/** A refresh token typed by hand on one side only makes them differ (`refreshTokenTypedAt`): the user decides. */
function sameButTokens(a: OAuth2Config, b: OAuth2Config): boolean {
  const rest = (c: OAuth2Config) => ({ ...c, accessToken: undefined, refreshToken: undefined, expiresAt: undefined, tokensAt: undefined, codeVerifier: undefined });
  return deepEqual(rest(a), rest(b)) && isTemplate(a.refreshToken) === isTemplate(b.refreshToken) && !isTemplate(a.accessToken) && !isTemplate(b.accessToken);
}

/** Every OAuth setting of the collections, their folders and their requests. */
export function oauthConfigsOf(collections: AppCollection[], items: CollectionItem[] = []): OAuth2Config[] {
  const found: OAuth2Config[] = [];
  const add = (auth: CollectionAuth | undefined) => { if (auth?.oauth2) found.push(auth.oauth2); };
  const walk = (item: CollectionItem) => { add(item.auth); add(item.request?.auth); item.item?.forEach(walk); };
  for (const c of collections) { add(c.auth); c.item.forEach(walk); }
  items.forEach(walk);
  return found;
}
