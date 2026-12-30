'use strict';

/**
 * A flow as a file of its own: the flow, the flows it runs and, unless told otherwise, the requests they send with what
 * those inherit (authentication, scripts and variables of their collection and folders).
 *
 * Pure and browser-safe. The file has the shape of a workspace (`flows`, `collections`, `environments`), so that what reads
 * one reads the other. Secret variables are always emptied, their values masked wherever they are repeated; what looks like
 * a credential is masked too unless `includeCredentials`. A file that is read is untrusted: it is rebuilt from known pieces.
 */

const { MAX_FLOWS, readFlows, sendsRequest, subFlows } = require('./flow-model');
const { encodedForms } = require('./script-secrets');
const redact = require('./docs/doc-redact');
const { isCredential, redactSentence } = require('./docs/flow-text');

const { REDACTED } = redact;
const FLOW_FILE_VERSION = 1;
const MAX_REQUESTS = 2000;
const MAX_FOLDERS = 40;
const MAX_DEPTH = 150;
/** Above, a text is only searched for URLs and for the names of a JSON: the time to read it stays bounded. */
const MAX_SENTENCE = 25000;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const str = (v) => (typeof v === 'string' ? v : '');

// ─── Credentials ─────────────────────────────────────────────────────────────

/** Ids and choices: never changed, or the pieces would not fit together any more. */
const STRUCTURE = new Set(['id', '_id', 'type', 'from', 'to', 'out', 'collectionId', 'requestId', 'flowId', 'environmentId', 'connectionId', 'schemaId', 'on', 'op', 'mode', 'pick', 'match', 'onFailure', 'status', 'listen', 'method', 'requestType', 'operation', 'databaseType', 'dialect', 'resultView', 'language', 'schema', 'grantType', 'presetProvider', 'itemVar', 'indexVar', 'descriptor', 'updatedAt', 'exportedAt']);
const CODE = new Set(['exec', 'script', 'apilixPendingScript', 'apilixPendingImport']);
/** Under `auth`, all is taken for a credential but these. */
const PLAIN_AUTH = new Set(['key', 'in', 'username', 'clientId', 'scopes', 'authSource', 'headerPrefix', 'addTokenTo', 'algorithm', 'signatureMethod', 'version', 'realm', 'region', 'service', 'domain', 'workstation']);
/** Of an OAuth session, not of a configuration. */
const SESSION = new Set(['accessToken', 'refreshToken', 'expiresAt', 'tokensAt', 'refreshTokenTypedAt', 'state', 'codeChallenge', 'codeVerifier']);
const HEADERS = new Set(['header', 'metadata', 'customHeaders']);

function maskText(values) {
  const forms = new Set();
  for (const v of values) if (typeof v === 'string' && v.length >= 4) for (const form of encodedForms(v)) forms.add(form);
  const sorted = [...forms].sort((a, b) => b.length - a.length);
  return (text) => sorted.reduce((t, form) => (t.includes(form) ? t.split(form).join(REDACTED) : t), text);
}

/** A copy of `v` with every text through `fn(text, key)`. Too deep, it is left out. */
function mapTexts(v, fn, key = '', depth = 0) {
  if (typeof v === 'string') return STRUCTURE.has(key) ? v : fn(v, key);
  if (!v || typeof v !== 'object') return v;
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(v)) return v.map((x) => mapTexts(x, fn, key, depth + 1));
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== '__proto__').map(([k, x]) => [k, mapTexts(x, fn, k, depth + 1)]));
}

/** What a file must not hold of a request, a collection or a flow. `found`: the credentials it masked, to look for elsewhere. */
function cleaner(includeCredentials) {
  const found = new Set();
  const hide = (value) => {
    const v = String(value);
    if (v === '' || redact.isVarRefOnly(v)) return value;
    const own = v.replace(/^(?:bearer|basic|token|digest)[ \t]{1,20}/i, '');
    // a plain word is found everywhere
    if (own.length >= 6 && own.length <= 5000 && /[^A-Za-z _-]/.test(own) && !own.includes('{{') && own !== REDACTED) found.add(own);
    return REDACTED;
  };
  const loose = (text) => redact.redactUrlsInText(redact.redactBodyText(text), false, true);
  function plain(text, key) {
    if (includeCredentials || STRUCTURE.has(key)) return text;
    if (CODE.has(key)) return redact.redactUrlsInCode(text);
    if (/(?:url|uri|proxy)$/i.test(key)) return redact.redactUrl(text);
    if (text.length > MAX_SENTENCE || key === 'raw') return loose(text);
    return redactSentence(text);
  }
  /** The names a value goes by: a row, a check of a response or of a variable. */
  const namesOf = (o) => [o.key, o.name, str(o.path).split(/[.[\]]/).filter(Boolean).pop(), o.header].filter((n) => typeof n === 'string' && n);

  function walk(v, key, kind, depth, under = []) {
    if (depth > MAX_DEPTH) return undefined;
    if (typeof v === 'string') return kind === 'auth' && !includeCredentials && !PLAIN_AUTH.has(key) && !STRUCTURE.has(key) ? (/Url$/.test(key) ? redact.redactUrl(v) : hide(v)) : credentialName(key, v) ? hide(v) : plain(v, key);
    if (!v || typeof v !== 'object') return v;
    // the text of a .proto: `string api_key = 1`
    if (key === 'proto') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, key, kind, depth + 1, under)).filter((x) => x !== undefined);
    const at = HEADERS.has(key) ? 'header' : key === 'auth' ? 'auth' : key === 'query' || key === 'authorizationParams' ? 'query' : key === 'variable' || key === 'urlencoded' || key === 'formdata' ? 'row' : kind;
    const names = [...namesOf(v), ...under];
    const secret = v.secret === true || (v.type === 'secret' && v.secret !== false);
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === '__proto__' || (at === 'auth' && SESSION.has(k))) continue;
      if (k === 'value' && names.length > 0 && x !== null && typeof x !== 'object') out[k] = secret ? '' : includeCredentials || !isHidden(names, x, v.type === 'header' ? 'header' : at) ? walk(x, 'text', 'row', depth + 1) : hide(x);
      else if (k === 'value' && secret) out[k] = '';
      else if (k === 'key' || (k === 'name' && 'value' in v)) out[k] = x;
      // what the cases of a Switch block are compared with
      else if (k === 'cases') out[k] = walk(x, k, at, depth + 1, [...namesOf(v), ...(str(v.value).match(/[^{}]{1,200}(?=\}\})/g) ?? [])]);
      else if (k === 'raw' && key === 'url') out[k] = walk(x, 'url', at, depth + 1);
      else out[k] = walk(x, k, at === 'header' || at === 'query' || at === 'row' ? 'row' : at, depth + 1);
    }
    return out;
  }
  function isHidden(names, value, kind) {
    if (kind === 'auth') return !PLAIN_AUTH.has(names[0]);
    if (kind === 'header') return names.some((n) => redact.isSensitiveHeader(n));
    if (kind === 'query') return names.some((n) => redact.isSensitiveKey(n));
    return names.some((n) => isCredential(n, String(value)));
  }
  /** `passphrase`, `clientKey`: a field that says it is a credential. */
  const credentialName = (key, value) => !includeCredentials && !STRUCTURE.has(key) && !PLAIN_AUTH.has(key) && !/^(?:code|path|pre|post)|(?:url|uri)$/i.test(key) && isCredential(key, value);
  return { clean: (v, key = '') => walk(v, key, '', 0), found };
}

// ─── Writing ─────────────────────────────────────────────────────────────────

const ITEM_FIELDS = ['id', 'name', 'description', 'auth', 'event', 'apilixPendingEvent', 'variable', 'apilix'];
const pickFields = (o, fields) => Object.fromEntries(fields.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

/** Only what is sent is kept of an address: the other parts repeat it. */
function urlOf(url) {
  return isObject(url) && typeof url.raw === 'string' && url.raw ? pickFields(url, ['raw', 'query', 'variable']) : url;
}

/** The collection with these requests only, in their folders. The saved examples are left out: they are responses. */
function prune(collection, wanted) {
  const walk = (items) => list(items).flatMap((item) => {
    if (Array.isArray(item.item)) {
      const inside = walk(item.item);
      return inside.length > 0 ? [{ ...pickFields(item, ITEM_FIELDS), item: inside }] : [];
    }
    return wanted.has(item.id) ? [{ ...pickFields(item, ITEM_FIELDS), request: isObject(item.request) ? { ...item.request, url: urlOf(item.request.url) } : item.request }] : [];
  });
  const info = isObject(collection.info) ? collection.info : {};
  return {
    _id: collection._id,
    info: { ...pickFields(info, ['name', 'description']), schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    ...pickFields(collection, ['auth', 'event', 'apilixPendingEvent', 'variable']),
    item: walk(collection.item),
  };
}

const codeOf = (events) => list(events).map((e) => { const exec = isObject(e.script) ? e.script.exec : ''; return Array.isArray(exec) ? exec.join('\n') : str(exec); });

/** Every request of a collection, in order, with the codes that run with it. */
function requestsOf(collection) {
  const out = [];
  const walk = (items, codes) => {
    for (const item of list(items)) {
      const own = [...codes, ...codeOf(item.event), ...codeOf(item.apilixPendingEvent)];
      if (Array.isArray(item.item)) walk(item.item, own);
      else out.push({ id: item.id, name: str(item.name), item, codes: own });
    }
  };
  walk(collection.item, [...codeOf(collection.event), ...codeOf(collection.apilixPendingEvent)]);
  return out;
}

/** Adds the requests that the scripts run by their name: `apx.executeRequest('Sign in')`. True when a script does not say which. */
function addLaunched(requests, wanted, codes) {
  let unknown = false;
  const read = new Set();
  let next = [...codes, ...requests.filter((r) => wanted.has(r.id)).flatMap((r) => r.codes)];
  while (next.length > 0) {
    const found = [];
    for (const code of next) {
      if (read.has(code) || !code.includes('executeRequest')) continue;
      read.add(code);
      if (/executeRequest\s{0,20}\(\s{0,20}[^'"`\s]/.test(code)) unknown = true;
      for (const r of requests) {
        if (!r.name || wanted.has(r.id) || !["'", '"', '`'].some((q) => code.includes(q + r.name + q))) continue;
        wanted.add(r.id);
        found.push(...r.codes);
      }
    }
    next = found;
  }
  return unknown;
}

function connectionsOf(request) {
  const r = isObject(request) ? request : {};
  return [isObject(r.mongodb) && isObject(r.mongodb.connection) ? r.mongodb.connection.connectionId : '', isObject(r.sql) ? r.sql.connectionId : '', isObject(r.database) ? r.database.connectionId : ''].filter((x) => typeof x === 'string' && x);
}

const countMasked = (file) => { let n = 0; mapTexts(file, (t) => { n += t.split(REDACTED).length - 1; return t; }); return n; };

/**
 * @param {object} flow
 * @param {{ flows?: object[], collections?: object[], environments?: object[], databases?: object[] }} workspace
 * @param {object} [options] `includeRequests` (true by default), `includeCredentials` (false), `secretValues`: the values flagged
 *   secret in the workspace, `schemasOf(collections)`: the response schemas they use
 * @returns {{ file: object, warnings: string[], masked: number, requests: number }}
 */
function buildFlowPackage(flow, workspace, options = {}) {
  const warnings = [];
  const { flows: called, problems } = subFlows(flow, workspace.flows);
  for (const p of problems) if (p.message.includes('no longer exists')) warnings.push(p.message);
  const flows = [flow, ...called];
  const nodes = flows.flatMap((f) => list(f.nodes));
  const data = (n) => (isObject(n.data) ? n.data : {});

  const wanted = new Map(); // collection id -> request ids
  for (const n of nodes) {
    const { collectionId, requestId } = data(n);
    if ((!sendsRequest(n) && n.type !== 'script') || typeof collectionId !== 'string' || !collectionId) continue;
    if (!wanted.has(collectionId)) wanted.set(collectionId, new Set());
    if (sendsRequest(n) && typeof requestId === 'string') wanted.get(collectionId).add(requestId);
  }
  const collections = [];
  const links = [];
  for (const c of list(workspace.collections)) {
    if (!wanted.has(c._id)) continue;
    const ids = wanted.get(c._id);
    wanted.delete(c._id);
    const all = requestsOf(c);
    const lost = [...ids].filter((x) => !all.some((r) => r.id === x)).length;
    if (lost > 0) warnings.push(`${lost} request${lost === 1 ? '' : 's'} of "${str(isObject(c.info) && c.info.name)}" no longer exist${lost === 1 ? 's' : ''}: the block has to be given another one`);
    links.push({ _id: c._id, name: str(isObject(c.info) && c.info.name), requests: all.filter((r) => ids.has(r.id)).map((r) => ({ id: r.id, name: r.name, method: str(isObject(r.item.request) && r.item.request.method) })) });
    if (addLaunched(all, ids, nodes.filter((n) => n.type === 'script' && data(n).collectionId === c._id).map((n) => str(data(n).script)))) warnings.push(`A script of "${str(isObject(c.info) && c.info.name)}" chooses the request it runs with apx.executeRequest(): only the requests it names are in the file`);
    collections.push(prune(c, ids));
  }
  if (wanted.size > 0) warnings.push(`${wanted.size} collection${wanted.size === 1 ? '' : 's'} used by the flow no longer exist${wanted.size === 1 ? 's' : ''}`);

  const withRequests = options.includeRequests !== false;
  const environmentIds = new Set(nodes.filter((n) => n.type === 'start').map((n) => data(n).environmentId));
  const used = withRequests ? collections : [];
  const connections = new Set(used.flatMap(requestsOf).flatMap((r) => connectionsOf(r.item.request)));
  const databases = list(workspace.databases).filter((d) => connections.has(d._id)).map((d) => pickFields(d, ['_id', 'name', 'type']));
  const schemas = withRequests && options.schemasOf ? options.schemasOf(used) : [];
  const content = {
    name: flow.name,
    flows,
    collections: used,
    ...(withRequests ? {} : { links }),
    environments: list(workspace.environments).filter((e) => environmentIds.has(e._id)).map((e) => ({ _id: e._id, name: e.name, values: [] })),
    ...(databases.length > 0 ? { databases } : {}),
  };
  // the secret values first: once a text is cut around a credential, they would not be recognised
  const { clean, found } = cleaner(options.includeCredentials === true);
  const known = maskText(options.secretValues ?? []);
  const cleaned = clean(mapTexts(content, known));
  const again = maskText(found);
  const file = {
    apilixFlowExport: FLOW_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    flow: flow.id,
    ...mapTexts(cleaned, again),
    ...(schemas.length > 0 ? { responseSchemas: mapTexts(schemas, (t) => again(known(t))) } : {}),
  };
  return { file, warnings, masked: countMasked(file), requests: used.reduce((n, c) => n + requestsOf(c).length, 0) };
}

// ─── Reading ─────────────────────────────────────────────────────────────────

const isFlowPackage = (v) => isObject(v) && v.apilixFlowExport !== undefined;

const rows = (v) => list(v).filter((r) => typeof r.key === 'string').map((r) => (r.value === undefined || typeof r.value === 'string' ? r : { ...r, value: ['number', 'boolean'].includes(typeof r.value) ? String(r.value) : '' }));
const readEvents = (v) => list(v).filter((e) => (e.listen === 'prerequest' || e.listen === 'test') && isObject(e.script)).map((e) => {
  const { exec } = e.script;
  return { listen: e.listen, script: { type: 'text/javascript', exec: Array.isArray(exec) ? exec.filter((l) => typeof l === 'string') : str(exec) } };
});
function readAuth(auth) {
  if (!isObject(auth) || typeof auth.type !== 'string') return undefined;
  return Object.fromEntries(Object.entries(auth).filter(([k, v]) => k === 'type' || isObject(v) || Array.isArray(v)).map(([k, v]) => [k, Array.isArray(v) ? rows(v) : v]));
}
/** What a request, a folder and a collection have in common. */
function readCommon(o) {
  const auth = readAuth(o.auth);
  return {
    ...(typeof o.description === 'string' ? { description: o.description } : {}),
    ...(auth ? { auth } : {}),
    ...(Array.isArray(o.event) || Array.isArray(o.apilixPendingEvent) ? { event: readEvents([...list(o.apilixPendingEvent), ...list(o.event)]) } : {}),
    ...(Array.isArray(o.variable) ? { variable: rows(o.variable) } : {}),
    ...(isObject(o.apilix) ? { apilix: { ...(Array.isArray(o.apilix.tags) ? { tags: o.apilix.tags.filter((t) => typeof t === 'string') } : {}), ...(Array.isArray(o.apilix.assertions) ? { assertions: list(o.apilix.assertions) } : {}) } } : {}),
  };
}
function readRequest(r) {
  const url = typeof r.url === 'string' ? r.url : isObject(r.url) ? { ...r.url, raw: str(r.url.raw), ...(r.url.query !== undefined ? { query: rows(r.url.query) } : {}), ...(r.url.variable !== undefined ? { variable: rows(r.url.variable) } : {}) } : '';
  const { auth: _auth, url: _url, header, body, description, apilix, method, ...rest } = r;
  void [_auth, _url];
  const auth = readAuth(r.auth);
  const out = { method: str(method) || 'GET', url, header: rows(header) };
  for (const [k, v] of Object.entries(rest)) if (['mongodb', 'grpc', 'sql', 'database', 'requestSettings'].includes(k) ? isObject(v) : k === 'requestType' && typeof v === 'string') out[k] = v;
  if (auth) out.auth = auth;
  if (typeof description === 'string') out.description = description;
  if (isObject(body)) out.body = { ...body, ...(body.raw !== undefined ? { raw: str(body.raw) } : {}), ...(body.urlencoded !== undefined ? { urlencoded: rows(body.urlencoded) } : {}), ...(body.formdata !== undefined ? { formdata: rows(body.formdata) } : {}), ...(body.graphql !== undefined ? { graphql: { query: str(isObject(body.graphql) && body.graphql.query), variables: str(isObject(body.graphql) && body.graphql.variables) } } : {}) };
  if (isObject(apilix) && Array.isArray(apilix.schemaLinks)) out.apilix = { schemaLinks: list(apilix.schemaLinks).filter((l) => typeof l.schemaId === 'string' && typeof l.match === 'string') };
  return out;
}

/**
 * The content of a file, rebuilt.
 * @param {unknown} raw  the parsed JSON
 * @returns {{ flow: object, flows: object[], collections: object[], links: object[], environments: object[], databases: object[], responseSchemas: unknown[], masked: number }}
 * @throws {Error} with a message for the user
 */
function readFlowPackage(raw) {
  if (!isFlowPackage(raw)) throw new Error('This is not a flow file: export the flow from Apilix (Flows, "Export")');
  if (raw.apilixFlowExport !== FLOW_FILE_VERSION) throw new Error('This file was made with a newer version of Apilix');
  const file = mapTexts(raw, (t) => t);
  const flows = readFlows(file.flows);
  if (flows.length === 0) throw new Error('There is no flow in this file');
  if (flows.length > MAX_FLOWS) throw new Error(`A file holds ${MAX_FLOWS} flows at most`);
  const flow = flows.find((f) => f.id === file.flow) || flows[0];

  let count = 0;
  const readItems = (items, depth) => list(items).flatMap((item) => {
    const id = str(item.id);
    const base = { ...(id ? { id } : {}), name: str(item.name) || 'Untitled', ...readCommon(item) };
    if (Array.isArray(item.item)) {
      if (depth >= MAX_FOLDERS) throw new Error(`This file has folders on more than ${MAX_FOLDERS} levels`);
      return [{ ...base, item: readItems(item.item, depth + 1) }];
    }
    if (!isObject(item.request)) return [];
    if (++count > MAX_REQUESTS) throw new Error(`A file holds ${MAX_REQUESTS} requests at most`);
    return [{ ...base, request: readRequest(item.request) }];
  });
  const ids = new Set();
  const once = (v) => list(v).filter((x) => typeof x._id === 'string' && x._id && !ids.has(x._id) && ids.add(x._id));
  const collections = once(file.collections).map((c) => {
    const info = isObject(c.info) ? c.info : {};
    return { _id: c._id, info: { name: str(info.name) || 'Imported requests', ...(typeof info.description === 'string' ? { description: info.description } : {}), schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, ...readCommon(c), item: readItems(c.item, 0) };
  });
  const links = once(file.links).map((l) => ({ _id: l._id, name: str(l.name), requests: list(l.requests).filter((r) => typeof r.id === 'string' && r.id).map((r) => ({ id: r.id, name: str(r.name), method: str(r.method) })) }));
  const named = (v) => list(v).filter((x) => typeof x._id === 'string' && x._id && typeof x.name === 'string');
  return {
    flow, flows, collections, links,
    environments: named(file.environments).map((e) => ({ _id: e._id, name: e.name })),
    databases: named(file.databases).map((d) => ({ _id: d._id, name: d.name, type: str(d.type) })),
    responseSchemas: Array.isArray(file.responseSchemas) ? file.responseSchemas : [],
    masked: countMasked({ flows, collections }),
  };
}

module.exports = { FLOW_FILE_VERSION, buildFlowPackage, isFlowPackage, readFlowPackage, requestsOf, connectionsOf };
