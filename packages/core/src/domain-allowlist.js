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
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    let host = u.hostname.toLowerCase();
    while (host.endsWith('.')) host = host.slice(0, -1);
    return host ? { host, port: u.port } : null;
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
  const parsed = hostOf(text);
  if (!parsed) return null;
  return wildcard ? `*.${parsed.host}` : label(parsed);
}

function isDomainAllowed(url, patterns) {
  const target = hostOf(url);
  if (!target) return false;
  for (const raw of patterns.slice(0, MAX_PATTERNS)) {
    const pattern = normalizePattern(raw);
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      if (target.host.endsWith(pattern.slice(1))) return true;
      continue;
    }
    const wanted = hostOf(pattern);
    if (wanted && wanted.host === target.host && (!wanted.port || wanted.port === target.port)) return true;
  }
  return false;
}

class DomainBlockedError extends Error {
  constructor(name) {
    super(name
      ? `Blocked: ${name} is not in the allowed domains of this collection (collection settings; CLI: --allow-domain ${name})`
      : 'Blocked: the domain of this URL cannot be read, so it cannot be checked against the allowed domains');
    this.name = 'DomainBlockedError';
    this.blockedHost = name;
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
