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

/** The ways a value can appear in what was sent: as written, URL or form encoded, inside a JSON string. */
function encodedForms(value) {
  const forms = [value, JSON.stringify(value).slice(1, -1), new URLSearchParams([['', value]]).toString().slice(1)];
  try { forms.push(encodeURIComponent(value), encodeURI(value)); } catch (_) { /* lone surrogate: the other forms are enough */ }
  return forms;
}

/** The values of the hidden variables in every scope, longest first, in each of these forms. */
function secretValues(hidden, scopes) {
  const values = new Set();
  for (const scope of scopes) {
    if (!scope) continue;
    for (const key of hidden) {
      for (const name of Object.keys(scope)) {
        if (name.trim() !== key) continue;
        const value = String(scope[name] ?? '');
        if (value.length < MIN_MASKED_LENGTH) continue;
        for (const form of encodedForms(value)) values.add(form);
      }
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

const maskText = (text, values) => (typeof text === 'string' ? values.reduce((out, v) => out.split(v).join(MASK), text) : text);

/** Request headers as a script may see them. An Authorization header can carry a secret in another form (Basic). */
function maskHeaders(headers, values, hideAuth = values.length > 0) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    out[name] = hideAuth && AUTH_HEADERS.has(name.toLowerCase()) ? MASK : maskText(value, values);
  }
  return out;
}

/** A copy with every text in it masked; numbers and the rest are left as they are. */
function maskDeep(value, values, depth = 0) {
  if (typeof value === 'string') return maskText(value, values);
  if (!value || typeof value !== 'object' || depth >= MAX_CHILD_DEPTH) return value;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, values, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, values, depth + 1)]));
}

const omit = (object, isHidden) => {
  if (!object || typeof object !== 'object') return object;
  return Object.fromEntries(Object.entries(object).filter(([key]) => !isHidden(key.trim())));
};

/** The result of a request launched by a script, without the secrets it was run with. */
function sanitizeChildResult(result, isHidden, values, depth = 0) {
  if (!result || typeof result !== 'object') return result;
  const out = { ...result };
  for (const scope of ['updatedEnvironment', 'updatedCollectionVariables', 'updatedGlobals']) {
    if (out[scope]) out[scope] = omit(out[scope], isHidden);
  }
  if (out.requestHeaders) out.requestHeaders = maskHeaders(out.requestHeaders, values, true);
  out.requestBody = maskText(out.requestBody, values);
  out.resolvedUrl = maskText(out.resolvedUrl, values);
  // a redirect repeats the URL and headers that were sent; a transport error can quote them
  if (out.redirectChain) out.redirectChain = maskDeep(out.redirectChain, values);
  // an assertion resolves {{name}} and quotes the value in its message
  if (out.testResults) out.testResults = maskDeep(out.testResults, values);
  if (out.error) {
    out.error = maskText(out.error, values);
    out.body = maskText(out.body, values);
  }
  for (const list of ['childRequests', 'preChildRequests', 'testChildRequests']) {
    if (Array.isArray(out[list])) {
      out[list] = depth >= MAX_CHILD_DEPTH ? [] : out[list].map((c) => ({ ...c, result: sanitizeChildResult(c.result, isHidden, values, depth + 1) }));
    }
  }
  return out;
}

module.exports = { MASK, encodedForms, nameSet, secretValues, maskText, maskHeaders, omit, sanitizeChildResult };
