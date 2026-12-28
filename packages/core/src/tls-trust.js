'use strict';

/**
 * Whether the certificate of a server is checked. One rule for requests, redirects, scripts, token calls and gRPC:
 * checked, unless the settings turn it off or the server is one the user chose to trust anyway (`tlsExceptions`:
 * host:port, host for every port, or *.domain).
 */
const { hostOf, isDomainAllowed } = require('./domain-allowlist');
const { makeHttpsAgent } = require('./tls-utils');

/** @param {string} url @param {{ sslVerification?: boolean, tlsExceptions?: string[] }} [cfg] */
function shouldVerify(url, cfg = {}) {
  if (cfg.sslVerification === false) return false;
  return !(Array.isArray(cfg.tlsExceptions) && cfg.tlsExceptions.length > 0 && isDomainAllowed(url, cfg.tlsExceptions));
}

/** `verify` out of a setting that may be absent: the more precise one wins, the exceptions apply to both. */
function withOverride(cfg, override) {
  return typeof override === 'boolean' ? { ...cfg, sslVerification: override } : cfg;
}

// X509 verification codes of Node (tls.connect) and its host name check
const CERT_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE', 'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED', 'ERROR_IN_CERT_NOT_BEFORE_FIELD', 'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'CERT_CHAIN_TOO_LONG', 'CERT_REVOKED', 'INVALID_CA', 'PATH_LENGTH_EXCEEDED', 'INVALID_PURPOSE', 'CERT_UNTRUSTED', 'CERT_REJECTED',
  'HOSTNAME_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const GRPC_TLS_PREFIX = 'No connection established. Last error: ';
const CERT_TEXTS = [
  'self-signed certificate', 'self signed certificate', 'unable to verify the first certificate', 'unable to get local issuer certificate',
  'unable to get issuer certificate', 'certificate has expired', 'certificate is not yet valid', 'certificate not trusted', "certificate's altnames",
];

/** The reason as it is shown: Node may add advice about its own command line, which does not apply here. */
const reasonText = (message) => String(message).split('; if the root CA')[0].slice(0, 300);

/** Why the certificate was refused, or null when `err` is another error. */
function certificateProblem(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth += 1) {
    if (CERT_CODES.has(e.code)) return reasonText(e.message || e.code);
  }
  // gRPC only keeps the text of the TLS error
  const text = String((err && err.message) || '');
  const at = text.indexOf(GRPC_TLS_PREFIX);
  if (at < 0) return null;
  const detail = text.slice(at + GRPC_TLS_PREFIX.length).split('. Resolution note')[0];
  if (!CERT_TEXTS.some((t) => detail.includes(t))) return null;
  const colon = detail.indexOf(': ');
  return reasonText(colon < 0 ? detail : detail.slice(colon + 2));
}

/** The address of the connection that failed, when the agent knows better than the URL of the request (a proxy). */
function tlsUrlOf(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth += 1) if (e.tlsUrl) return e.tlsUrl;
  return '';
}

/** With an https proxy in the environment, axios does not say which of the two certificates was refused. */
const secureEnvProxy = () => ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'].some((name) => /^https:/i.test(process.env[name] || ''));

/**
 * The error to report when `err` is a refused certificate, else `err` itself. The server is recorded in `sink`
 * (Map: host:port -> reason) so that the app can offer to trust it.
 */
function certificateError(err, url, sink) {
  if (!err || err.untrustedHost) return err;
  const reason = certificateProblem(err);
  const target = reason && hostOf(tlsUrlOf(err) || url);
  if (!target) return err;
  const name = `${target.host}:${target.effectivePort}`;
  if (sink) sink.set(name, reason);
  const out = new Error(`The certificate of ${name} is not trusted: ${reason}`, { cause: err });
  out.code = err.code;
  out.untrustedHost = name;
  return out;
}

/**
 * Agents for a client that follows redirects itself: each server gets its own decision.
 * `first(url)` gives the agent of the first request, `onRedirect(options)` goes in axios' beforeRedirect and
 * `error(err, url, sink)` is certificateError for these calls, which may go through a proxy of the environment.
 */
function redirectingAgents(cfg = {}) {
  const extra = cfg.customCAs ? { ca: cfg.customCAs } : {};
  let agent;
  let verified;
  const use = (url) => { verified = shouldVerify(url, cfg); agent = makeHttpsAgent(verified, extra); return agent; };
  return {
    first: use,
    error(err, url, sink) {
      const reason = secureEnvProxy() ? certificateProblem(err) : null;
      return reason ? new Error(`A certificate is not trusted, of ${hostOf(url)?.host} or of the proxy set in the environment: ${reason}`, { cause: err }) : certificateError(err, url, sink);
    },
    onRedirect(options) {
      const verify = shouldVerify(options.href, cfg);
      if (verify === verified || !options.agents) return;
      // a proxy of the environment: axios installed its own agent, made from the options of the first server
      if (options.agents.https !== agent) {
        throw new Error(`Redirected, through a proxy, ${verify ? 'from a server whose certificate is not checked to one that is checked' : 'to a server you trust from one that is checked'}: call the final address directly (${options.href.split('?')[0].slice(0, 300)})`);
      }
      options.agents = { ...options.agents, https: use(options.href) };
    },
  };
}

const untrustedList = (sink) => [...sink].map(([host, reason]) => ({ host, reason }));

module.exports = { shouldVerify, withOverride, certificateProblem, certificateError, redirectingAgents, untrustedList };
