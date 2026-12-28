'use strict';

const fs = require('fs');
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');

// Cached merged CA array: Node's built-in Mozilla bundle + OS certificate store.
// Using null as sentinel so an empty result is also cached correctly.
let _systemCAs = null;

/**
 * Return a deduplicated array of PEM CA certificates combining:
 *   1. Node's built-in Mozilla CA bundle (tls.rootCertificates)
 *   2. The certificates added to the system store (macOS Keychain, Linux files, Windows), when Node can read it (22.15)
 *   3. On Windows: the Windows certificate store (via win-ca)
 *
 * Using this list as the `ca` option in an https.Agent ensures that certificates
 * issued by enterprise / corporate CAs that are trusted by the OS but absent from
 * Mozilla's bundle are still accepted when SSL verification is enabled.
 *
 * Result is memoised for the lifetime of the process.
 */
function getSystemCAs() {
  if (_systemCAs !== null) return _systemCAs;

  // Start with Node's built-in bundle so no existing trust is removed.
  const cas = new Set(tls.rootCertificates);

  try {
    if (typeof tls.getCACertificates === 'function') for (const cert of tls.getCACertificates('system')) cas.add(cert);
  } catch (_) {
    // the store cannot be read: Node's bundle only
  }

  if (process.platform === 'win32') {
    try {
      const winca = require('win-ca');
      const winCerts = winca.all(winca.der2.pem);
      if (Array.isArray(winCerts)) {
        for (const cert of winCerts) cas.add(cert);
      }
    } catch (_) {
      // win-ca not available — fall back to Node's built-in bundle only.
    }
  }

  _systemCAs = Array.from(cas);
  return _systemCAs;
}

// Reading the whole CA list takes a few milliseconds: done once per set of certificates, not per connection.
const secureContexts = new Map();
const MAX_CONTEXTS = 20;

/** undefined when the certificates are not usable: the connection then reports why. */
function secureContextFor(opts) {
  const key = crypto.createHash('sha256').update(JSON.stringify([opts.ca, opts.cert, opts.key, opts.passphrase])).digest('hex');
  let context = secureContexts.get(key);
  if (!context) {
    try { context = tls.createSecureContext({ ca: opts.ca, cert: opts.cert, key: opts.key, passphrase: opts.passphrase }); } catch (_) { return undefined; }
    if (secureContexts.size >= MAX_CONTEXTS) secureContexts.delete(secureContexts.keys().next().value);
    secureContexts.set(key, context);
  }
  return context;
}

/**
 * Create an https.Agent with the given options.
 *
 * When rejectUnauthorized is true the agent is configured with the merged
 * system CA list so that OS-trusted CAs (e.g. corporate root CAs) are
 * honoured in addition to Mozilla's bundle.
 *
 * When rejectUnauthorized is false the agent disables SSL verification
 * entirely (no CA list needed).
 *
 * @param {boolean} rejectUnauthorized
 * @param {object}  [extraOptions]  Any additional https.Agent options.
 */
function makeHttpsAgent(rejectUnauthorized, extraOptions = {}) {
  const opts = { ...extraOptions, rejectUnauthorized };
  if (rejectUnauthorized) {
    opts.ca = trustedCAs(opts.ca);
    opts.secureContext = secureContextFor(opts);
  }
  return new https.Agent(opts);
}

/** The system trust (getSystemCAs), NODE_EXTRA_CA_CERTS and `extra` (PEM text or list of them). */
function trustedCAs(extra) {
  const env = extraCaFromEnv();
  return [...getSystemCAs(), ...(env ? [env] : []), ...(Array.isArray(extra) ? extra : extra ? [extra] : [])];
}

// CA certificates from the app settings (Settings -> Requests), shared by the database connections.
let appCAs = '';
function setAppCAs(pem) {
  appCAs = typeof pem === 'string' ? pem : '';
}
function getAppCAs() {
  return appCAs;
}

/** Certificates from the file named by NODE_EXTRA_CA_CERTS: an explicit `ca` replaces what Node adds from it. */
function extraCaFromEnv() {
  const file = process.env.NODE_EXTRA_CA_CERTS;
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

/**
 * The `ca` option of a TLS client: the system trust (Node's bundle plus, on Windows, the
 * certificate store), NODE_EXTRA_CA_CERTS, the app's custom CAs and `extra`.
 * Empty when there is nothing to add (other systems, no custom CA): Node's defaults apply.
 * @param {string[]} [extra] PEM texts
 */
function caOption(extra = []) {
  const custom = [...extra, ...(appCAs ? [appCAs] : [])].filter(Boolean);
  if (!custom.length && process.platform !== 'win32') return {};
  const env = extraCaFromEnv();
  return { ca: [...getSystemCAs(), ...(env ? [env] : []), ...custom] };
}

const MAX_CA_FILE_BYTES = 1024 * 1024;

/**
 * A CA file named by a connection (sslCAPath). It must be a regular file of a sane size that holds a PEM certificate:
 * the path comes from a stored connection, and anything else (a key, a log, a device) is not read into a TLS option.
 */
function readCaFile(file) {
  const fail = () => new Error(`Cannot read the CA file "${String(file).slice(0, 300)}"`);
  if (typeof file !== 'string' || !file || file.includes('\0')) throw fail();
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_CA_FILE_BYTES) throw fail();
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw fail();
  }
  if (!/-----BEGIN (TRUSTED |X509 )?CERTIFICATE-----/.test(text)) throw new Error(`The CA file "${String(file).slice(0, 300)}" does not hold a PEM certificate`);
  return text;
}

/**
 * TLS options (node:tls) for a stored SQL/Redis connection, or undefined when TLS is off.
 * Verification stays on unless the connection says otherwise; the trust list is completed with
 * the connection's CA file (sslCAPath), its PEM (sslCert: used as a CA, not as a client certificate)
 * and the app's CAs.
 * @param {{ ssl?: boolean, sslRejectUnauthorized?: boolean, sslCAPath?: string, sslCert?: string }} cfg
 * @param {boolean} [force] use TLS even when cfg.ssl is not set (e.g. a rediss:// URI)
 */
function dbTlsOptions(cfg, force = false) {
  if (!cfg || (cfg.ssl !== true && !force)) return undefined;
  const rejectUnauthorized = cfg.sslRejectUnauthorized !== false;
  const opts = { rejectUnauthorized };
  if (rejectUnauthorized) {
    const extra = [];
    if (typeof cfg.sslCAPath === 'string' && cfg.sslCAPath.trim()) extra.push(readCaFile(cfg.sslCAPath.trim()));
    if (typeof cfg.sslCert === 'string' && cfg.sslCert.trim()) extra.push(cfg.sslCert);
    Object.assign(opts, caOption(extra));
  }
  return opts;
}

const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;

/**
 * Without TLS, a MySQL 8 server may have to send the key that protects the password. On a network, someone in the
 * middle could send their own key and read the password: accepted only on this computer, or when the connection says so.
 * @param {{ host?: string, allowPublicKeyRetrieval?: boolean }} cfg
 */
function mysqlKeyOptions(cfg) {
  const host = String((cfg && cfg.host) || 'localhost').trim();
  return { allowPublicKeyRetrieval: (cfg && cfg.allowPublicKeyRetrieval === true) || LOOPBACK_HOST.test(host) };
}

module.exports = { getSystemCAs, trustedCAs, makeHttpsAgent, setAppCAs, getAppCAs, caOption, dbTlsOptions, mysqlKeyOptions };
