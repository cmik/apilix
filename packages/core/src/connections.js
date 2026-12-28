'use strict';

/**
 * How a server is reached: directly or through a proxy, and with which TLS options. Every connection is decided for the
 * address it goes to, a proxy included: axios would use the same options for a proxy and for the server behind it.
 */
const http = require('http');
const net = require('net');
const tls = require('tls');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { hostOf } = require('./domain-allowlist');
const { makeHttpsAgent } = require('./tls-utils');
const { checksCertificate, certificateError } = require('./tls-trust');

const bare = (host) => String(host).replace(/^\[|\]$/g, '');
const inUrl = (host) => (net.isIPv6(host) ? `[${host}]` : host);
/** The name a certificate must hold, '' for an IP address (Node then compares the address). */
const tlsName = (host) => (net.isIP(bare(host)) ? '' : bare(host));

/**
 * The agent for an https URL. When the certificate is checked, it is checked for the host of the URL: Node would take the
 * name of a custom Host header. Without a check that header still names the site, which helps to test an ingress.
 */
function httpsAgentFor(url, cfg, extra = {}) {
  const verify = checksCertificate(url, cfg);
  return makeHttpsAgent(verify, verify ? { ...extra, servername: tlsName(new URL(url).hostname) } : extra);
}

const decode = (text) => { try { return decodeURIComponent(text); } catch { return text; } }; // a bare % in a password

/** { protocol, host, port, auth? } of a proxy address (http when it names no scheme), undefined when it is not one. */
function parseProxy(text) {
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`This proxy is not supported (${u.protocol}//): use an http or https one`);
  return {
    protocol: u.protocol.replace(':', ''),
    host: u.hostname,
    port: parseInt(u.port, 10) || (u.protocol === 'https:' ? 443 : 80),
    ...(u.username ? { auth: { username: decode(u.username), password: decode(u.password) } } : {}),
  };
}

/** An https proxy as a URL, '' for another one. */
const secureProxyUrl = (proxy) => (proxy && proxy.protocol === 'https' ? `https://${proxy.host}:${proxy.port}/` : '');

/** The agent of the connection to an https proxy itself. */
const proxyAgent = (proxy, cfg, extraFor) => {
  const url = secureProxyUrl(proxy);
  return makeHttpsAgent(checksCertificate(url, cfg), { ...extraFor(url), servername: tlsName(proxy.host) });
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
  const { hostname } = new URL(url);
  const connect = agent.callback;
  agent.callback = async function tunnel(req, opts) {
    let socket;
    try {
      socket = await connect.call(this, req, { ...opts, host: inUrl(opts.host), secureEndpoint: false }); // the tunnel only
    } catch (err) {
      if (proxyUrl) err.tlsUrl = proxyUrl;
      throw err;
    }
    if (!socket.writable) return socket; // the proxy refused: this socket replays its answer
    // TLS with the server: no server name for an IP address, which the library sends and Node 26 refuses
    const servername = tlsName('servername' in target ? hostname : opts.servername || hostname);
    return tls.connect({ ...target, servername: servername || undefined, host: bare(hostname), socket });
  };
  return agent;
}

/** The agent for an http URL behind a proxy: the proxy gets the whole address, and its password. */
function forwardAgent(proxy, cfg, extraFor) {
  const secure = secureProxyUrl(proxy);
  const agent = secure ? proxyAgent(proxy, cfg, extraFor) : new http.Agent();
  // of the requests it accepts
  agent.protocol = 'http:';
  agent.defaultPort = 80;
  const { addRequest } = agent;
  agent.addRequest = function forward(req, options) {
    const port = Number(options.port) || 80;
    const host = String(options.hostname || options.host);
    const written = Boolean(req._header); // with an Expect header Node has written the head already: write it again
    if (written) { req._header = null; req._headerSent = false; req.outputData = []; req.outputSize = 0; }
    req.path = `http://${inUrl(host)}${port === 80 ? '' : `:${port}`}${req.path}`;
    if (proxy.auth) req.setHeader('Proxy-Authorization', `Basic ${Buffer.from(`${proxy.auth.username}:${proxy.auth.password}`).toString('base64')}`);
    if (written) req._implicitHeader();
    return addRequest.call(this, req, { ...options, host: bare(proxy.host), hostname: bare(proxy.host), port: proxy.port, path: null });
  };
  return agent;
}

const env = (name) => process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || '';
const isLoopback = (host) => ['localhost', '0.0.0.0', '::1', '::'].includes(host) || (net.isIPv4(host) && host.startsWith('127.'));
/** An address as a URL writes it: 127.1, 0x7f.0.0.1 and 0:0::1 have one spelling there. */
const canonical = (host) => { try { return bare(new URL(`http://${net.isIPv6(host) ? `[${host}]` : host}/`).hostname); } catch { return host; } };

function inRange(host, range) {
  const [address, bits] = range.split('/');
  const type = net.isIPv6(bare(address)) ? 'ipv6' : 'ipv4';
  if (net.isIP(host) !== (type === 'ipv6' ? 6 : 4)) return false;
  try {
    const list = new net.BlockList();
    list.addSubnet(bare(address), Number(bits), type);
    return list.check(host, type);
  } catch { return false; } // not a range
}

/** Does NO_PROXY hold this server? `*`, host, .domain, *.domain or *text, each with an optional port, or a range of addresses. */
function bypassesProxy(host, port) {
  for (const raw of env('no_proxy').toLowerCase().split(/[\s,]+/)) {
    if (!raw) continue;
    if (raw === '*') return true;
    if (raw.includes('/')) { if (inRange(host, raw)) return true; continue; }
    const m = net.isIPv6(raw) ? [raw, raw, undefined] : /^(.*?)(?::(\d+))?$/.exec(raw);
    if (m[2] && m[2] !== port) continue;
    const entry = m[1].startsWith('*') ? m[1].slice(1) : m[1];
    if (entry.startsWith('.') || m[1].startsWith('*')) { if (host.endsWith(entry)) return true; continue; }
    const name = canonical(bare(entry));
    if (host === name || (isLoopback(host) && isLoopback(name))) return true;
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
  if (!proxy) throw new Error('The proxy set in the environment (HTTP_PROXY, HTTPS_PROXY or ALL_PROXY) is not a valid address');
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
