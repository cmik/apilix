'use strict';
/**
 * Which values of the saved files are credentials, besides the variables marked secret: they are encrypted with the
 * key of the computer when written. Shared by the app window (utils/storageDriver.ts) and the Electron main process
 * (electron/stored-secrets.js), so that both agree. No I/O and no encryption here.
 */

/** Shape of a value encrypted by Electron safeStorage: base64 of "v10" or "v11" and the ciphertext. */
const looksEncrypted = (value) => typeof value === 'string' && /^dj(Ew|Ex)[A-Za-z0-9+/]{20,}={0,2}$/.test(value);

const VARIABLE_ONLY = /^\{\{[^{}]{1,200}\}\}$/;
const isText = (value) => typeof value === 'string' && value !== '';
/** A {{variable}} alone is a name, not a credential: it stays readable. */
const isCredential = (value) => isText(value) && !VARIABLE_ONLY.test(value);

const SECRET_NAME = /token|secret|passw|passphrase|pwd|credential|signature|authmechanismproperties|api_?key|access_?key|^(key|sig|auth)$/i;

/**
 * True when an address carries a password or a token: `user:password@`, `token@`, or a query like `?token=`.
 * Without a scheme (Redis accepts `:password@host`), only `user:password@` counts: `git@host` is not a credential.
 */
function holdsCredentials(address) {
  if (!isText(address)) return false;
  if (looksEncrypted(address)) return true;
  const scheme = address.indexOf('://');
  const rest = scheme < 0 ? address : address.slice(scheme + 3);
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    const user = rest.slice(0, at);
    const colon = user.indexOf(':');
    if (colon < 0 ? scheme >= 0 && isCredential(user) : isCredential(user.slice(colon + 1))) return true;
  }
  const query = rest.indexOf('?');
  return query >= 0 && rest.slice(query + 1).split('&').some((pair) => {
    const eq = pair.indexOf('=');
    return eq > 0 && SECRET_NAME.test(pair.slice(0, eq)) && isCredential(pair.slice(eq + 1));
  });
}

/** A place that holds a value to protect, in the object given: `set` writes there, `name` is its field. */
const slot = (owner, key, name = key) => ({ name, value: owner[key], set: (value) => { owner[key] = value; } });
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const rows = (list) => (Array.isArray(list) ? list.filter(isObject) : []);

/** Credentials of the saved database connections. `only`: which values of these fields to take instead. */
function databaseSlots(databases, only) {
  const out = [];
  const add = (owner, key, wanted, name = key) => { if (isText(owner[key]) && (only || wanted)(owner[key])) out.push(slot(owner, key, name)); };
  for (const db of rows(databases)) {
    for (const key of ['password', 'secretAccessKey', 'sessionToken']) add(db, key, isCredential);
    add(db, 'connectionUri', holdsCredentials);
    if (isObject(db.auth)) for (const key of ['password', 'oidcAccessToken']) add(db.auth, key, isCredential, `auth.${key}`);
  }
  return out;
}

/** Why this saved connection cannot be used here, or null: its credentials are still encrypted, and must not be sent. */
function unreadableDatabase(config) {
  if (!databaseSlots([config]).some((s) => looksEncrypted(s.value))) return null;
  return `The credentials of the database connection "${config.name || config._id || config.type}" were encrypted by the desktop app and cannot be read here. Enter them again, or use a {{variable}}.`;
}

/** Credentials of the settings of a sync provider. */
function syncConfigSlots(config) {
  if (!isObject(config)) return [];
  return Object.keys(config)
    .filter((key) => (SECRET_NAME.test(key) ? isText(config[key]) : holdsCredentials(config[key])))
    .map((key) => slot(config, key));
}

/** The same for a whole entry of sync-config.json: its passphrase is in plain text when it was saved without a keychain. */
function syncEntrySlots(entry) {
  if (!isObject(entry)) return [];
  return [...syncConfigSlots(entry.config), ...(isText(entry.encryptedRemotePassphrase) ? [slot(entry, 'encryptedRemotePassphrase')] : [])];
}

/** Variables marked secret, and database credentials, of a workspace. */
function workspaceSlots(data) {
  if (!isObject(data)) return [];
  const out = [];
  for (const env of rows(data.environments)) for (const row of rows(env.values)) if (row.secret === true && isText(row.value)) out.push(slot(row, 'value'));
  if (isObject(data.globalVariables) && isObject(data.globalVariableMeta)) {
    for (const key of Object.keys(data.globalVariables)) {
      const meta = Object.hasOwn(data.globalVariableMeta, key) ? data.globalVariableMeta[key] : null;
      if (meta && meta.secret === true && isText(data.globalVariables[key])) out.push(slot(data.globalVariables, key));
    }
  }
  return [...out, ...databaseSlots(data.databases)];
}

module.exports = { looksEncrypted, holdsCredentials, databaseSlots, unreadableDatabase, syncConfigSlots, syncEntrySlots, workspaceSlots };
