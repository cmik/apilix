'use strict';
/**
 * What a followed redirect may carry. Credentials belong to the site the request was written for: when a redirect
 * leads to another site they are left out, as browsers and curl do.
 */
const { isSensitiveHeader } = require('./docs/doc-redact');

/** True when `to` is the same site as `from`: same origin, or the plain http to https upgrade of the same host. */
function isSameSite(from, to) {
  let a; let b;
  try { a = new URL(from); b = new URL(to); } catch (_) { return false; }
  if (a.hostname !== b.hostname) return false;
  if (a.protocol === b.protocol) return a.port === b.port;
  return a.protocol === 'http:' && b.protocol === 'https:' && !a.port && !b.port;
}

/**
 * Removes from `headers` (in place) what must not follow to another site, and returns the names of the credentials
 * removed. `names`: headers known to hold a credential whatever they are called; `secretValues`: values not to send.
 */
function dropCredentials(headers, { names = [], secretValues = [] } = {}) {
  const known = new Set(names.map((n) => String(n).toLowerCase()));
  const dropped = [];
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'host') { delete headers[name]; continue; } // it names the previous site
    const value = String(headers[name] ?? '');
    if (known.has(lower) || isSensitiveHeader(name) || secretValues.some((s) => value.includes(s))) {
      delete headers[name];
      dropped.push(name);
    }
  }
  return dropped;
}

module.exports = { isSameSite, dropCredentials };
