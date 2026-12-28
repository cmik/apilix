'use strict';

/**
 * How a server is reached: directly or through a proxy, and with which TLS options. Every connection is decided for the
 * address it goes to, a proxy included: axios would use the same options for a proxy and for the server behind it.
 */
const http = require('http');
const net = require('net');
const { HttpsProxyAgent } = require('https-proxy-agent'); // the version axios uses: it then leaves the agent as it is
const { hostOf } = require('./domain-allowlist');
const { makeHttpsAgent } = require('./tls-utils');
const { shouldVerify, certificateError } = require('./tls-trust');

const bare = (host) => String(host).replace(/^\[|\]$/g, '');
/** The name a certificate must hold, '' for an IP address (Node then compares the address). */
const tlsName = (host) => (net.isIP(bare(host)) ? '' : bare(host));

/**
 * The agent for an https URL. When the certificate is checked, it is checked for the host of the URL: Node would take the
 * name of a custom Host header. Without a check that header still names the site, which helps to test an ingress.
 */
function httpsAgentFor(url, cfg, extra = {}) {
  const verify = shouldVerify(url, cfg);
  return makeHttpsAgent(verify, verify ? { ...extra, servername: tlsName(new URL(url).hostname) } : extra);
}

/** { protocol, host, port, auth? } of a proxy address, or undefined when it is not one. */
function parseProxy(text) {
  try {
    const u = new URL(text);
    return {
      protocol: u.protocol.replace(':', ''),
      host: u.hostname,
      port: parseInt(u.port, 10) || (u.protocol === 'https:' ? 443 : 80),
      ...(u.username ? { auth: { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } } : {}),
    };
  } catch { return undefined; }
}

/** An https proxy as a URL, '' for another one. */
const secureProxyUrl = (proxy) => (proxy && proxy.protocol === 'https' ? `https://${proxy.host}:${proxy.port}/` : '');

/** The agent of the connection to an https proxy itself. */
const proxyAgent = (proxy, cfg, extraFor) => {
  const url = secureProxyUrl(proxy);
  return makeHttpsAgent(shouldVerify(url, cfg), { ...extraFor(url), servername: tlsName(proxy.host) });
};

/** The agent for an https URL behind a proxy. A failure of the connection to the proxy is marked, so that the right one is named. */
function tunnelAgent(proxy, url, cfg, extraFor) {
  const proxyUrl = secureProxyUrl(proxy);
  const agent = new HttpsProxyAgent({
    ...(proxyUrl ? { ...proxyAgent(proxy, cfg, extraFor).options, ALPNProtocols: ['http/1.1'] } : {}),
    protocol: `${proxy.protocol}:`,
    hostname: bare(proxy.host),
    port: proxy.port,
    auth: proxy.auth ? `${proxy.auth.username}:${proxy.auth.password}` : undefined,
  });
  const { options: target } = httpsAgentFor(url, cfg, extraFor(url));
  const connect = agent.callback;
  agent.callback = async function tunnel(req, opts) {
    try {
      return await connect.call(this, req, { ...target, ...opts, ...('servername' in target ? { servername: target.servername } : {}) });
    } catch (err) {
      if (proxyUrl) err.tlsUrl = proxyUrl;
      throw err;
    }
  };
  return agent;
}

/** The agent for an http URL behind a proxy: the proxy gets the whole address, and its password. */
function forwardAgent(proxy, cfg, extraFor) {
  const secure = secureProxyUrl(proxy);
  const agent = secure ? proxyAgent(proxy, cfg, extraFor) : new http.Agent();
  agent.protocol = 'http:'; // of the requests it accepts
  const { addRequest } = agent;
  agent.addRequest = function forward(req, options) {
    const port = Number(options.port) || 80;
    const host = String(options.hostname || options.host);
    req.path = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}${port === 80 ? '' : `:${port}`}${req.path}`;
    if (proxy.auth) req.setHeader('Proxy-Authorization', `Basic ${Buffer.from(`${proxy.auth.username}:${proxy.auth.password}`).toString('base64')}`);
    return addRequest.call(this, req, { ...options, host: bare(proxy.host), hostname: bare(proxy.host), port: proxy.port, path: null });
  };
  return agent;
}

const env = (name) => process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || '';
const isLoopback = (host) => host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));

/** Does NO_PROXY hold this server? `*`, host, .domain or *.domain, each with an optional port. */
function bypassesProxy(host, port) {
  for (const raw of env('no_proxy').toLowerCase().split(/[\s,]+/)) {
    if (!raw) continue;
    if (raw === '*') return true;
    const m = net.isIPv6(raw) ? [raw, raw, undefined] : /^(.*?)(?::(\d+))?$/.exec(raw);
    if (m[2] && m[2] !== port) continue;
    const entry = bare(m[1]).replace(/^\*(?=\.)/, '');
    if (entry.startsWith('.') ? host.endsWith(entry) : (host === entry || (isLoopback(host) && isLoopback(entry)))) return true;
  }
  return false;
}

/** The proxy the environment (HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY) sets for a URL, or undefined. */
function envProxyFor(url) {
  const target = hostOf(url);
  if (!target) return undefined;
  const scheme = /^https:/i.test(url) ? 'https' : 'http';
  const address = env(`${scheme}_proxy`) || env('all_proxy');
  if (!address || bypassesProxy(bare(target.host), target.effectivePort)) return undefined;
  const proxy = parseProxy(address.includes('://') ? address : `${scheme}://${address}`);
  if (proxy && !['http', 'https'].includes(proxy.protocol)) throw new Error(`The proxy set in the environment is not supported (${proxy.protocol}): use an http or https one`);
  return proxy;
}

/**
 * Connections of a client that follows redirects itself (scripts, token calls), one decision per address.
 * `first(url)` goes in the axios options, `onRedirect(options)` at the end of beforeRedirect, and `error(err, sink)`
 * names the server or the proxy whose certificate was refused.
 */
function redirectingConnections(cfg = {}) {
  const extraFor = () => (cfg.customCAs ? { ca: cfg.customCAs } : {});
  let tlsUrl = '';
  const agents = (url) => {
    const proxy = envProxyFor(url);
    if (!/^https:/i.test(url)) {
      tlsUrl = secureProxyUrl(proxy);
      return proxy ? { http: forwardAgent(proxy, cfg, extraFor) } : {};
    }
    tlsUrl = url;
    return { https: proxy ? tunnelAgent(proxy, url, cfg, extraFor) : httpsAgentFor(url, cfg, extraFor()) };
  };
  return {
    first(url) {
      const a = agents(url);
      // `proxy: false`: the environment is read here, not by axios
      return { proxy: false, httpAgent: a.http, httpsAgent: a.https };
    },
    onRedirect(options) { options.agents = { http: http.globalAgent, ...agents(options.href) }; },
    error: (err, sink) => certificateError(err, tlsUrl, sink),
  };
}

module.exports = { httpsAgentFor, parseProxy, secureProxyUrl, proxyAgent, tunnelAgent, envProxyFor, redirectingConnections };
