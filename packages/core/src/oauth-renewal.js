'use strict';

/**
 * The tokens renewed with a refresh token, kept in memory for as long as the process runs.
 *
 * Many providers accept each refresh token once and hand over a new one. A request only holds the settings it was
 * given: without this memory the next request would send the used token again and be refused. A set of settings
 * leads here to the latest tokens that came out of it, however many renewals ago it was written. Requests that need
 * the same token at the same time share one renewal.
 */

const crypto = require('crypto');
const { refreshOAuth2Token } = require('./oauth');
const { resolveVariables } = require('./variable-resolver');

const MARGIN_MS = 60000; // a token that expires sooner is renewed
const MAX_KEYS = 2000;

/** key → { accessToken, refreshToken, expiresAt, pending }. Several keys can lead to the same entry. */
const entries = new Map();

const isValid = (token, expiresAt) => !!token && !(expiresAt && expiresAt <= Date.now() + MARGIN_MS);

function keyOf(kind, config, refreshToken, resolve = (text) => text) {
  const text = (value) => (typeof value === 'string' ? resolve(value) : '');
  const headers = (Array.isArray(config.customHeaders) ? config.customHeaders : []).map((h) => [text(h && h.key), text(h && h.value)]);
  return crypto.createHash('sha256')
    .update(JSON.stringify([kind, text(config.tokenUrl), text(config.clientId), text(config.clientSecret), headers, refreshToken]))
    .digest('base64');
}

/** Store under a key, as the most recent one: the oldest go first when there are too many. */
function remember(key, entry) {
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > MAX_KEYS) entries.delete(entries.keys().next().value);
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
  const refreshToken = resolve(config.refreshToken);
  const key = keyOf('sent', config, refreshToken, resolve);
  const entry = entries.get(key) || { accessToken: '', refreshToken, expiresAt: 0, pending: null };
  remember(key, entry);
  if (isLiteral(config.refreshToken)) remember(keyOf('written', config, config.refreshToken), entry);

  while (entry.pending) {
    if (options.checkUrl) options.checkUrl(resolve(config.tokenUrl)); // what this caller may call, not the first one
    try {
      return await entry.pending;
    } catch (error) {
      if (!error.callerOnly) throw error; // refused because of the settings of the first caller: try with ours
    }
  }
  if (!force && isValid(entry.accessToken, entry.expiresAt)) return tokensOf(entry);

  entry.pending = renew(entry, config, vars, resolve, options);
  return entry.pending;
}

const tokensOf = ({ accessToken, refreshToken, expiresAt }) => ({ accessToken, refreshToken, expiresAt });

async function renew(entry, config, vars, resolve, options) {
  await null; // `pending` is set before anything can fail
  let refused = false;
  const checkUrl = options.checkUrl && ((url) => {
    try { options.checkUrl(url); } catch (error) { refused = true; throw error; }
  });
  try {
    const tokens = await refreshOAuth2Token({ ...config, refreshToken: entry.refreshToken }, vars, { ...options, checkUrl });
    Object.assign(entry, tokensOf(tokens));
    remember(keyOf('sent', config, tokens.refreshToken, resolve), entry);
    // the app writes the new token in the settings, and may come back with it
    if (isLiteral(config.refreshToken)) remember(keyOf('written', config, tokens.refreshToken), entry);
    return tokensOf(entry);
  } catch (error) {
    if (refused || error.untrustedHost) error.callerOnly = true;
    throw error;
  } finally {
    entry.pending = null;
  }
}

/**
 * The latest tokens that came out of these settings, or null when they are up to date or unknown here. Only for a
 * refresh token written in the settings: one held by a variable must not be copied out of it.
 */
function latestOAuth2Tokens(config) {
  if (!config || typeof config !== 'object' || !isLiteral(config.refreshToken)) return null;
  const entry = entries.get(keyOf('written', config, config.refreshToken));
  if (!entry || !entry.accessToken) return null;
  if (entry.refreshToken === config.refreshToken && entry.accessToken === config.accessToken) return null;
  // signed in again since, with a provider that keeps the same refresh token
  if (entry.refreshToken === config.refreshToken && config.expiresAt >= entry.expiresAt) return null;
  return tokensOf(entry);
}

module.exports = { renewOAuth2Token, latestOAuth2Tokens };
