'use strict';

/**
 * Secret values the server cannot read on its own.
 *
 * The app encrypts secret variables with the OS keychain (Electron safeStorage); this process cannot decrypt
 * them. `withSecrets` wraps a workspace provider so that every consumer sees either the value the operator
 * put in `--secrets-file`, or no value at all (`undecryptable: true`): the ciphertext is never used.
 *
 * The secrets file protects nothing outside MCP: any process running as the same user can read it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isInside } = require('./workspace');

const MAX_SECRETS_FILE_BYTES = 1024 * 1024;
const MIN_SECRET_LENGTH = 4; // the redactor cannot mask anything shorter
const MAX_SECRET_VALUES = 500;

/** Shape of a safeStorage blob (base64 of "v10"/"v11" + ciphertext); mirrors the client's looksLikeEncryptedBlob. */
const looksEncrypted = (v) => typeof v === 'string' && /^dj(Ew|Ex)[A-Za-z0-9+/]{20,}={0,2}$/.test(v);

const isSecretRow = (row) => !!row && (row.secret === true || row.type === 'secret');
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Read and validate the secrets file. Errors never quote the content of the file.
 * @param {string} file path given on the command line
 * @param {{forbiddenRoots?:string[], platform?:string}} [opts] folders exposed to the agent
 */
function loadSecretsFile(file, { forbiddenRoots = [], platform = process.platform } = {}) {
  const fail = (why) => { throw new Error(`--secrets-file: ${why}`); };
  let lst;
  try { lst = fs.lstatSync(file); } catch { fail('the file does not exist'); }
  if (lst.isSymbolicLink()) fail('symbolic links are refused');
  if (!lst.isFile()) fail('not a regular file');
  if (platform !== 'win32' && (lst.mode & 0o077) !== 0) fail('the file is accessible to other users; run: chmod 600 <file>');
  if (lst.size > MAX_SECRETS_FILE_BYTES) fail('the file is too large');
  const real = fs.realpathSync(file);
  if (forbiddenRoots.some((root) => isInside(root, real))) fail('the file is inside a folder exposed to the agent; move it elsewhere');

  let doc;
  try { doc = JSON.parse(fs.readFileSync(real, 'utf8').replace(/^﻿/, '')); } catch { fail('not valid JSON'); }
  if (!isPlainObject(doc) || doc.version !== 1) fail('expected an object with "version": 1');

  let count = 0;
  const section = (name, requiredKeys) => {
    const list = doc[name] === undefined ? [] : doc[name];
    if (!Array.isArray(list)) fail(`"${name}" must be an array`);
    return list.map((e, i) => {
      const where = `${name}[${i}]`;
      if (!isPlainObject(e) || !isPlainObject(e.values)) fail(`${where} needs a "values" object`);
      for (const k of requiredKeys) if (typeof e[k] !== 'string' || !e[k]) fail(`${where} needs "${k}"`);
      if (e.workspace !== undefined && typeof e.workspace !== 'string') fail(`${where}.workspace must be a string`);
      for (const [k, v] of Object.entries(e.values)) {
        if (typeof v !== 'string' || v.length < MIN_SECRET_LENGTH) fail(`${where}: the value of "${k}" must be a string of at least ${MIN_SECRET_LENGTH} characters`);
        count += 1;
      }
      return { where, workspace: e.workspace, environment: e.environment, values: new Map(Object.entries(e.values)) };
    });
  };
  const environments = section('environments', ['environment']);
  const globals = section('globals', ['workspace']);
  if (count > MAX_SECRET_VALUES) fail(`too many values (max ${MAX_SECRET_VALUES})`);
  return { environments, globals, allValues: [...environments, ...globals].flatMap((e) => [...e.values.values()]) };
}

/** Where an index entry lives, as the `workspace` field of the secrets file may name it. */
const workspaceNames = (entry) => (entry.workspaceId ? [entry.workspaceId, entry.workspaceName] : [entry.root && entry.root.label]);
const inWorkspace = (secret, entry) => secret.workspace === undefined || workspaceNames(entry).includes(secret.workspace);
const matchesEnvironment = (secret, entry) => inWorkspace(secret, entry) && (entry.id === secret.environment || entry.name === secret.environment);

/** Distinct workspaces of an index (app data only: they are the only ones with globals). */
function globalOwners(idx) {
  const byId = new Map();
  for (const c of idx.collections) if (c.scope && !byId.has(c.workspaceId)) byId.set(c.workspaceId, c);
  return [...byId.values()];
}

/**
 * Startup check. An entry that matches several environments is an error (the operator must say which one);
 * entries that match nothing are reported as warnings. Names only, never values.
 */
function checkSecrets(secrets, idx) {
  const warnings = [];
  const check = (entry, matches, secretKeys, label) => {
    if (matches.length > 1) throw new Error(`--secrets-file: ${entry.where} matches ${matches.length} ${label}s; add or fix its "workspace" (or use the ${label} id)`);
    if (matches.length === 0) { warnings.push(`${entry.where} matches no ${label}`); return; }
    for (const key of entry.values.keys()) if (!secretKeys(matches[0]).has(key)) warnings.push(`${entry.where}: "${key}" is not a secret variable of that ${label}; ignored`);
  };
  const keysOf = (rows) => new Set((rows || []).filter(isSecretRow).map((r) => r.key));
  for (const e of secrets.environments) check(e, idx.environments.filter((x) => matchesEnvironment(e, x)), (x) => keysOf(x.value.values), 'environment');
  const owners = globalOwners(idx);
  for (const g of secrets.globals) check(g, owners.filter((x) => inWorkspace(g, x)), (x) => keysOf(x.scope.globalRows), 'workspace');
  return warnings;
}

/** Secret rows get the operator's value, or are marked undecryptable when they hold ciphertext. */
function applyToRows(rows, supplied) {
  let changed = false;
  const out = rows.map((row) => {
    if (!row || typeof row.key !== 'string') return row;
    if (isSecretRow(row) && supplied.has(row.key)) { changed = true; return { ...row, value: supplied.get(row.key) }; }
    if (isSecretRow(row) && looksEncrypted(row.value)) { changed = true; return { ...row, value: '', undecryptable: true }; }
    return row;
  });
  return changed ? out : rows;
}

/**
 * Wrap a workspace provider (createWorkspaces or createAppDataWorkspaces). Transformed entries are cached on
 * the parsed objects, so unchanged files keep the same identity between calls.
 */
function withSecrets(provider, secrets = null) {
  const cache = new WeakMap(); // parsed value or scope -> Map(signature -> transformed)

  function cached(key, matched, build) {
    let bySig = cache.get(key);
    if (!bySig) { bySig = new Map(); cache.set(key, bySig); }
    const sig = matched.map((m) => m.where).join(',');
    if (!bySig.has(sig)) bySig.set(sig, build(new Map(matched.flatMap((m) => [...m.values]))));
    return bySig.get(sig);
  }

  // an entry applies only while it designates exactly one target (one added later must not receive the value)
  const applicable = (list, entry, all, matches) => list.filter((s) => matches(s, entry) && all.filter((x) => matches(s, x)).length === 1);

  function environment(entry, idx) {
    if (!Array.isArray(entry.value.values)) return entry;
    const matched = secrets && idx ? applicable(secrets.environments, entry, idx.environments, matchesEnvironment) : [];
    const value = cached(entry.value, matched, (supplied) => {
      const values = applyToRows(entry.value.values, supplied);
      return values === entry.value.values ? entry.value : { ...entry.value, values };
    });
    return value === entry.value ? entry : { ...entry, value };
  }

  function collection(entry, idx) {
    if (!entry.scope) return entry;
    const matched = secrets && idx ? applicable(secrets.globals, entry, globalOwners(idx), inWorkspace) : [];
    const scope = cached(entry.scope, matched, (supplied) => {
      const globalRows = applyToRows(entry.scope.globalRows, supplied);
      return globalRows === entry.scope.globalRows ? entry.scope : { ...entry.scope, globalRows };
    });
    return scope === entry.scope ? entry : { ...entry, scope };
  }

  const index = async () => {
    const idx = await provider.index();
    return { ...idx, collections: idx.collections.map((c) => collection(c, idx)), environments: idx.environments.map((e) => environment(e, idx)) };
  };

  return {
    ...provider,
    index,
    async loadCollection(id, o) {
      const entry = await provider.loadCollection(id, o);
      return collection(entry, secrets && secrets.globals.length ? await provider.index() : null);
    },
    async loadEnvironment(id, o) {
      const entry = await provider.loadEnvironment(id, o);
      if (!secrets) return environment(entry, null);
      // matching needs the names of the index entry (a loaded file entry carries none)
      const idx = await provider.index();
      const known = idx.environments.find((e) => e.id === entry.id);
      return environment(known ? { ...known, value: entry.value } : entry, known ? idx : null);
    },
  };
}

module.exports = { loadSecretsFile, checkSecrets, withSecrets, looksEncrypted };
