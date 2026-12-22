#!/usr/bin/env node
'use strict';

/**
 * Starts the Apilix server as the local agent of the web version: the sites you name are the only origins allowed
 * (list the local ones too if you also use them), and the access token is always on. Prints the address and the token to give to the site.
 *
 *   npm run agent -- https://apilix.example.com [--port 3001] [--token <value>]
 */

const crypto = require('node:crypto');

function parse(argv) {
  const out = { origins: [], port: undefined, token: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '--token') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = v;
      i++;
    } else out.origins.push(a);
  }
  return out;
}

/** Plain origins only: a scheme and a host, no path, never "*" or "null". Returns the origin or null. */
function cleanOrigin(value) {
  try {
    const u = new URL(String(value).trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
    return u.origin;
  } catch { return null; }
}

function configure(argv, env) {
  const { origins, port, token: tokenArg } = parse(argv);
  const token = tokenArg ?? env.APILIX_AGENT_TOKEN; // an environment variable keeps it out of the process list
  if (!origins.length) throw new Error('Give the address of the web version, e.g.: npm run agent -- https://apilix.example.com');
  const clean = origins.map(cleanOrigin);
  const bad = origins.filter((_, i) => !clean[i]);
  if (bad.length) throw new Error(`Not an origin (expected scheme://host[:port], nothing else): ${bad.join(', ')}`);
  if (token !== undefined && String(token).length < 16) throw new Error('--token (or APILIX_AGENT_TOKEN) must be at least 16 characters');
  const finalToken = token || crypto.randomBytes(32).toString('hex');
  const finalPort = port || env.PORT || '3001';
  if (!/^\d{1,5}$/.test(String(finalPort)) || +finalPort < 1 || +finalPort > 65535) throw new Error('--port must be a number from 1 to 65535');
  // localhost origins keep working (the local web app): an explicit list replaces that default, so list them too
  return { origins: [...new Set(clean)], token: finalToken, port: String(finalPort) };
}

module.exports = { parse, cleanOrigin, configure };

if (require.main === module) {
  let cfg;
  try { cfg = configure(process.argv.slice(2), process.env); } catch (e) { console.error(e.message); process.exit(2); }
  process.env.ALLOWED_ORIGINS = cfg.origins.join(',');
  process.env.APILIX_ACCESS_TOKEN = cfg.token;
  process.env.PORT = cfg.port;
  console.log('\nApilix local agent');
  console.log(`  address : http://127.0.0.1:${cfg.port}`);
  console.log(`  token   : ${cfg.token}`);
  console.log(`  allowed : ${cfg.origins.join(', ')}`);
  console.log('Enter the address and the token in Settings > Local agent of the web version.\n');
  require('./index.js');
}
