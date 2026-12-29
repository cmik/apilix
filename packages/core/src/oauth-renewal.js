'use strict';

/**
 * The tokens renewed with a refresh token, kept in memory for as long as the process runs.
 *
 * Many providers accept each refresh token once and hand over a new one. A request only holds the settings it was
 * given: without this memory the next request would send the used token again and be refused. A set of settings
 * leads here to the latest tokens that came out of it, however many renewals ago it was written. Requests that need
 * the same token at the same time share one renewal.
 */

const { refreshOAuth2Token } = require('./oauth');
const { resolveVariables } = require('./variable-resolver');

const MARGIN_MS = 60000; // a token that expires sooner is renewed
const UNKNOWN_LIFETIME_MS = 60000; // how long a token is used again when the provider does not say how long it lasts
const MAX_KEYS = 2000;
const MAX_SCOPES = 50; // lists of scopes for one refresh token

/**
 * key → { refreshToken, access, pending }. Several keys can lead to the same entry. `access` holds the last access
 * token for each list of scopes: requests can share a refresh token and ask for different ones. Nothing of this is
 * written or logged: keys hold the settings as they are, like the entries hold the tokens.
 */
const entries = new Map();

const isValid = (token) => !!token && !(token.expiresAt && token.expiresAt <= Date.now() + MARGIN_MS);

function keyOf(kind, config, refreshToken, resolve = (text) => text) {
  const text = (value) => (typeof value === 'string' ? resolve(value) : '');
  const headers = (Array.isArray(config.customHeaders) ? config.customHeaders : []).map((h) => [text(h && h.key), text(h && h.value)]);
  return JSON.stringify([kind, text(config.tokenUrl), text(config.clientId), text(config.clientSecret), headers, refreshToken]);
}

const scopesOf = (config, resolve = (text) => text) =>
  JSON.stringify((Array.isArray(config.scopes) ? config.scopes : []).map((s) => (typeof s === 'string' ? resolve(s) : '')).filter(Boolean));

/** Store under a key, as the most recent one: the oldest go first when there are too many. */
function remember(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}

/** The token was written as such in the settings, not taken from a variable. */
const isLiteral = (value) => typeof value === 'string' && value !== '' && !value.includes('{{');

/**
 * An access token for settings that have a refresh token: the one already renewed when it still holds, else a new one.
 * @param {object} config - OAuth 2.0 settings, with their variables
 * @param {object} vars
 * @param {{ force?: boolean, checkUrl?: Function, tls?: object, untrustedSink?: Map }} options - `force`: renew even
 *   if the last token still holds; the others are those of refreshOAuth2Token
 * @returns {Promise<{accessToken: string, refreshToken: string, expiresAt: number}>}
 */
async function renewOAuth2Token(config, vars = {}, { force = false, ...options } = {}) {
  const resolve = (text) => resolveVariables(text, vars);
  // Whoever renewed the token, these settings may only use it if they may call its address.
  if (options.checkUrl) options.checkUrl(resolve(config.tokenUrl));
  const refreshToken = resolve(config.refreshToken);
  const scopes = scopesOf(config, resolve);
  const key = keyOf('sent', config, refreshToken, resolve);
  const entry = entries.get(key) || { refreshToken, access: new Map(), pending: null };
  remember(entries, key, entry, MAX_KEYS);

  while (entry.pending) {
    const { promise, scopes: asked } = entry.pending;
    if (asked !== scopes) { await promise.catch(() => {}); continue; } // one at a time: the refresh token changes
    try {
      return handOver(entry, config, await promise);
    } catch (error) {
      if (!error.callerOnly) throw error; // refused because of the settings of the first caller: try with ours
    }
  }
  const last = entry.access.get(scopes);
  if (!force && isValid(last)) return handOver(entry, config, last);

  const promise = renew(entry, config, vars, resolve, options, scopes);
  entry.pending = { promise, scopes };
  return handOver(entry, config, await promise);
}

/** The tokens for these settings, which now lead to them as they are written: see latestOAuth2Tokens. */
function handOver(entry, config, { accessToken, expiresAt }) {
  if (isLiteral(config.refreshToken)) {
    remember(entry.access, `written ${scopesOf(config)}`, { accessToken, expiresAt }, MAX_SCOPES);
    // the app writes the new refresh token in the settings, and may come back with it
    for (const token of [config.refreshToken, entry.refreshToken]) remember(entries, keyOf('written', config, token), entry, MAX_KEYS);
  }
  return { accessToken, refreshToken: entry.refreshToken, expiresAt };
}

async function renew(entry, config, vars, resolve, options, scopes) {
  await null; // `pending` is set before anything can fail
  let refused = false;
  const checkUrl = options.checkUrl && ((url) => {
    try { options.checkUrl(url); } catch (error) { refused = true; throw error; }
  });
  try {
    const tokens = await refreshOAuth2Token({ ...config, refreshToken: entry.refreshToken }, vars, { ...options, checkUrl });
    const { accessToken, refreshToken } = tokens;
    const expiresAt = tokens.lifetimeUnknown ? Date.now() + MARGIN_MS + UNKNOWN_LIFETIME_MS : tokens.expiresAt;
    entry.refreshToken = refreshToken;
    entry.tokensAt = Date.now();
    remember(entry.access, scopes, { accessToken, expiresAt }, MAX_SCOPES);
    remember(entries, keyOf('sent', config, refreshToken, resolve), entry, MAX_KEYS);
    return { accessToken, expiresAt };
  } catch (error) {
    if (refused || error.untrustedHost) error.callerOnly = true;
    throw error;
  } finally {
    entry.pending = null;
  }
}

/**
 * The latest tokens that came out of these settings, or null when they are up to date or unknown here. Only for a
 * refresh token written in the settings: one held by a variable must not be copied out of it. `accessToken` is empty
 * when only settings with other scopes were renewed: the refresh token has changed all the same.
 */
function latestOAuth2Tokens(config) {
  if (!config || typeof config !== 'object' || !isLiteral(config.refreshToken)) return null;
  const entry = entries.get(keyOf('written', config, config.refreshToken));
  if (!entry) return null;
  const { accessToken, expiresAt } = entry.access.get(`written ${scopesOf(config)}`) || { accessToken: '', expiresAt: 0 };
  // the same refresh token: only an access token that lasts longer counts (the user may have signed in again since)
  if (entry.refreshToken === config.refreshToken && (!accessToken || (config.accessToken && !(config.expiresAt < expiresAt)))) return null;
  return { accessToken, refreshToken: entry.refreshToken, expiresAt, tokensAt: entry.tokensAt };
}

module.exports = { renewOAuth2Token, latestOAuth2Tokens };
