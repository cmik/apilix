'use strict';
/**
 * The domains a collection may call. `allowedDomains` absent (null / undefined) means no check; an empty list allows
 * nothing. A pattern is a host ("api.example.com", any port), a host with a port ("localhost:3000") or "*.example.com"
 * (subdomains, not the apex). This is enforced by the engine on HTTP requests; it does not isolate scripts.
 */
const MAX_PATTERNS = 500;
const MAX_LENGTH = 2000;

/** { host, port } of a URL (a missing scheme is read as http), or null when there is none to read. */
function hostOf(url) {
  const text = String(url ?? '').trim();
  if (!text) return null;
  try {
    // the authority only: an undefined {{variable}} in it leaves no domain to read
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    let host = u.hostname.toLowerCase();
    while (host.endsWith('.')) host = host.slice(0, -1);
    if (!host || host.includes('{') || host.includes('%7b')) return null;
    return { host, port: u.port, effectivePort: u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80') };
  } catch (_) {
    return null;
  }
}

/** How a host is named in a list and in messages: with its port only when the URL has an unusual one. */
const label = ({ host, port }) => (port ? `${host}:${port}` : host);

/** A typed entry (a pattern, or a whole URL) as it is stored, or null when it is not a domain. */
function normalizePattern(input) {
  let text = String(input ?? '').trim().toLowerCase();
  if (!text || text.length > MAX_LENGTH) return null;
  const wildcard = text.startsWith('*.');
  if (wildcard) text = text.slice(2);
  if (text.includes('*') || text.includes('{') || /\s/.test(text)) return null;
  // a port that was typed is kept, 80 and 443 included: without one, every port is allowed
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//.exec(text); // at the start only: a query can hold another URL
  const authority = (scheme ? text.slice(scheme[0].length) : text).split(/[/?#]/, 1)[0];
  const parsed = hostOf(`http://${authority}`);
  if (!parsed) return null;
  const colon = authority.lastIndexOf(':');
  const typed = colon > authority.lastIndexOf(']') && colon > authority.lastIndexOf('@') ? authority.slice(colon + 1) : '';
  return `${wildcard ? '*.' : ''}${parsed.host}${typed ? `:${Number(typed)}` : ''}`;
}

/** { host, port } of a normalized pattern without its "*.". */
function splitPattern(pattern) {
  const colon = pattern.lastIndexOf(':');
  return colon > pattern.lastIndexOf(']') ? { host: pattern.slice(0, colon), port: pattern.slice(colon + 1) } : { host: pattern, port: '' };
}

function isDomainAllowed(url, patterns) {
  const target = hostOf(url);
  if (!target) return false;
  for (const raw of patterns.slice(0, MAX_PATTERNS)) {
    const pattern = normalizePattern(raw);
    if (!pattern) continue;
    const wanted = splitPattern(pattern);
    if (wanted.port && wanted.port !== target.effectivePort) continue;
    if (wanted.host.startsWith('*.') ? target.host.endsWith(wanted.host.slice(1)) : target.host === wanted.host) return true;
  }
  return false;
}

class DomainBlockedError extends Error {
  constructor(name) {
    super(name
      ? `Blocked: ${name} is not in the allowed domains of this collection (collection settings; CLI: --allow-domain ${name})`
      : 'Blocked: the domain of this URL cannot be read (an undefined variable?), so it cannot be checked against the allowed domains');
    this.name = 'DomainBlockedError';
    this.blockedHost = name;
    this.domainBlocked = true;
  }
}

/** Throws when `url` may not be called, and records the refused domain in `sink` (a Set). */
function checkDomain(url, allowedDomains, sink) {
  if (!Array.isArray(allowedDomains) || isDomainAllowed(url, allowedDomains)) return;
  const target = hostOf(url);
  const name = target ? label(target) : '';
  if (name && sink) sink.add(name);
  throw new DomainBlockedError(name);
}

module.exports = { hostOf, normalizePattern, isDomainAllowed, checkDomain, DomainBlockedError };
