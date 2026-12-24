'use strict';
/**
 * Variables flagged secret are kept out of what a script can read through `apx` / `pm`. The engine still uses their
 * values to build the request. This limits what a script reads; it is not an isolation boundary.
 * The caller names the variables to hide (`secretKeys`); an empty list hides nothing.
 */
const MASK = '••••••••';
const MIN_MASKED_LENGTH = 4;
const AUTH_HEADERS = new Set(['authorization', 'proxy-authorization']);
const MAX_CHILD_DEPTH = 20;

const nameSet = (names) => new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string').map((n) => n.trim()));

/** The values of the hidden variables in every scope, longest first, as written and URL-encoded. */
function secretValues(hidden, scopes) {
  const values = new Set();
  for (const scope of scopes) {
    if (!scope) continue;
    for (const key of hidden) {
      if (!Object.prototype.hasOwnProperty.call(scope, key)) continue;
      const value = String(scope[key] ?? '');
      if (value.length < MIN_MASKED_LENGTH) continue;
      values.add(value);
      try { values.add(encodeURIComponent(value)); } catch (_) { /* lone surrogate: the plain form is enough */ }
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

const maskText = (text, values) => (typeof text === 'string' ? values.reduce((out, v) => out.split(v).join(MASK), text) : text);

/** Request headers as a script may see them. An Authorization header can carry a secret in another form (Basic). */
function maskHeaders(headers, values) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    out[name] = values.length && AUTH_HEADERS.has(name.toLowerCase()) ? MASK : maskText(value, values);
  }
  return out;
}

const omit = (object, isHidden) => {
  if (!object || typeof object !== 'object') return object;
  return Object.fromEntries(Object.entries(object).filter(([key]) => !isHidden(key)));
};

/** The result of a request launched by a script, without the secrets it was run with. */
function sanitizeChildResult(result, isHidden, values, depth = 0) {
  if (!result || typeof result !== 'object') return result;
  const out = { ...result };
  for (const scope of ['updatedEnvironment', 'updatedCollectionVariables', 'updatedGlobals']) {
    if (out[scope]) out[scope] = omit(out[scope], isHidden);
  }
  if (out.requestHeaders) out.requestHeaders = maskHeaders(out.requestHeaders, values);
  out.requestBody = maskText(out.requestBody, values);
  out.resolvedUrl = maskText(out.resolvedUrl, values);
  for (const list of ['childRequests', 'preChildRequests', 'testChildRequests']) {
    if (Array.isArray(out[list])) {
      out[list] = depth >= MAX_CHILD_DEPTH ? [] : out[list].map((c) => ({ ...c, result: sanitizeChildResult(c.result, isHidden, values, depth + 1) }));
    }
  }
  return out;
}

module.exports = { MASK, nameSet, secretValues, maskText, maskHeaders, omit, sanitizeChildResult };
