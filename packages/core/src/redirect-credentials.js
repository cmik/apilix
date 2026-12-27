'use strict';
/**
 * What a followed redirect may carry. Credentials belong to the site the request was written for: when a redirect
 * leads to another site they are left out, as browsers and curl do.
 */
const { isSensitiveHeader } = require('./docs/doc-redact');

// Names that only look like a credential ("key", "code"); without them a repeated POST could be handled twice.
const HARMLESS = /(^|-)(idempotency|correlation|request|dedup|cache|surrogate|partition|routing|sort|country|currency|language|region|zip|postal|error|status)-?(key|code)$/i;

// Describe the body: a secret with a common value ("json") is not a reason to drop them.
const CONTENT = new Set(['content-type', 'content-length', 'content-encoding', 'accept', 'accept-encoding', 'accept-language']);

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
 * removed. `names`: headers known to hold a credential whatever they are called; `secretValues`: values not to send;
 * `keep`: headers (lower case) left as they are.
 */
function dropCredentials(headers, { names = [], secretValues = [], keep = [] } = {}) {
  const known = new Set(names.map((n) => String(n).toLowerCase()));
  const dropped = [];
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (keep.includes(lower)) continue;
    if (lower === 'host') { delete headers[name]; continue; } // it names the previous site
    const value = String(headers[name] ?? '');
    if (known.has(lower) || (isSensitiveHeader(name) && !HARMLESS.test(name)) || (!CONTENT.has(lower) && secretValues.some((s) => value.includes(s)))) {
      delete headers[name];
      dropped.push(name);
    }
  }
  return dropped;
}

/** The user:password written in an address, as Node's `auth` option, or undefined. */
function urlCredentials(address) {
  try {
    const { username, password } = new URL(address);
    // a bare % is sent as it is
    const decode = (text) => { try { return decodeURIComponent(text); } catch (_) { return text; } };
    return username || password ? `${decode(username)}:${decode(password)}` : undefined;
  } catch (_) { return undefined; }
}

/**
 * axios removes Authorization and Cookie on any change of origin, the https upgrade of the same host included.
 * To call in `beforeRedirect` when the redirect stays on the same site: puts back what the previous hop sent
 * (`previous`: its headers; `auth`: the user:password of the address, see urlCredentials).
 */
function restoreCredentials(options, previous, auth) {
  const present = new Set(Object.keys(options.headers).map((n) => n.toLowerCase()));
  for (const [name, value] of Object.entries(previous || {})) {
    const lower = name.toLowerCase();
    if ((lower === 'authorization' || lower === 'cookie') && !present.has(lower)) options.headers[name] = value;
  }
  if (auth && !options.auth) options.auth = auth;
}

module.exports = { isSameSite, dropCredentials, restoreCredentials, urlCredentials };
