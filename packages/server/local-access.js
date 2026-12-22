'use strict';

/**
 * Who can reach the local servers. By default only this machine: both loopback addresses, since "localhost" may
 * resolve to either. APILIX_HOST opens the API server to another address, APILIX_ALLOWED_HOSTS lists the extra names
 * it may be called by (a reverse proxy, for instance).
 */

const crypto = require('node:crypto');

const LOOPBACK = ['127.0.0.1', '::1'];
const LOCAL_NAMES = ['localhost', '127.0.0.1', '[::1]'];

const bindAddresses = (host) => (String(host || '').trim() ? [String(host).trim()] : LOOPBACK);

/** Host header without its port: "[::1]:3001" -> "[::1]", "LocalHost.:80" -> "localhost". */
function hostnameOf(header) {
  const value = String(header || '').trim().toLowerCase();
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1);
  return value.split(':')[0].replace(/\.$/, '');
}

/** True for a Host header naming this machine, or one of the extra names. */
function hostCheck(allowedHosts) {
  const names = new Set([...LOCAL_NAMES, ...String(allowedHosts || '').split(',').map(hostnameOf).filter(Boolean)]);
  return (header) => names.has(hostnameOf(header));
}

/**
 * Refuse requests addressed to a name that is not ours: a web page whose domain was repointed to 127.0.0.1 (DNS
 * rebinding) is same-origin for the browser, and only the Host header tells it apart.
 * Not applied when the server was deliberately opened to the network without a list of names.
 */
function hostGuard({ host, allowedHosts } = {}) {
  const extra = String(allowedHosts || '').split(',').map(hostnameOf).filter(Boolean);
  const address = String(host || '').trim();
  const open = address !== '' && address !== 'localhost' && !LOOPBACK.includes(address) && extra.length === 0;
  const known = hostCheck(allowedHosts);
  return (req, res, next) => {
    if (open || known(req.headers.host)) return next();
    return res.status(403).json({ error: 'Forbidden: unknown Host header (see APILIX_ALLOWED_HOSTS)', code: 'FORBIDDEN' });
  };
}

/** Header the client sends the per-launch access token in. */
const TOKEN_HEADER = 'x-apilix-token';
/** Paths that stay open: the start-up probe, and the redirect the browser makes back from an OAuth provider. */
const TOKEN_EXEMPT = new Set(['/api/health', '/oauth/callback']);

const sameSecret = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

/**
 * Require the per-launch token on every request but the few exempt paths. Without a token (none configured) nothing
 * is required: the host and loopback checks still apply. Mounted before every route, so a route added later is
 * covered without having to think about it. Answers the CORS preflight itself (the cors middleware runs first).
 */
function accessToken(token) {
  const expected = String(token || '');
  return (req, res, next) => {
    if (!expected || req.method === 'OPTIONS' || TOKEN_EXEMPT.has(req.path)) return next();
    const given = req.headers[TOKEN_HEADER];
    if (typeof given === 'string' && given && sameSecret(given, expected)) return next();
    return res.status(401).json({ error: 'Unauthorized: missing or wrong access token', code: 'UNAUTHORIZED' });
  };
}

function listenOne(server, port, address) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const done = () => { server.removeListener('error', reject); resolve(server); };
    if (address) server.listen(port, address, done); else server.listen(port, done);
  });
}

/**
 * One server per address, all on the same port. `[undefined]` means every interface. A missing IPv6 loopback is
 * ignored; any other failure (port already taken) closes what was opened and is thrown.
 */
async function listenAll(makeServer, port, addresses) {
  const servers = [];
  let actual = port;
  for (const address of addresses) {
    try {
      servers.push(await listenOne(makeServer(), actual, address));
      actual = servers[0].address().port;
    } catch (err) {
      if (servers.length && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) continue;
      for (const s of servers) s.close();
      throw err;
    }
  }
  return servers;
}

/**
 * A public web page asking for a loopback address first sends a preflight carrying
 * Access-Control-Request-Private-Network: Chrome wants the answer to say yes. Mounted before cors (which ends
 * the preflight itself): the header alone grants nothing, the origin allow-list and the token still decide.
 */
function privateNetworkAccess() {
  return (req, res, next) => {
    if (req.method === 'OPTIONS' && String(req.headers['access-control-request-private-network'] || '').toLowerCase() === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    next();
  };
}

module.exports = { privateNetworkAccess, TOKEN_HEADER, TOKEN_EXEMPT, accessToken, LOOPBACK, bindAddresses, hostnameOf, hostCheck, hostGuard, listenAll };
