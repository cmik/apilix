'use strict';

/**
 * gRPC client for a request: unary and server-streaming calls against a `.proto` given as text (no file is read:
 * a `.proto` is untrusted input). `@grpc/grpc-js` for the transport, protobufjs for the schema and the JSON <-> message
 * conversion. The result is plain data; request-engine.js maps it to the shape of every other request result.
 *
 * Limits: proto text 1 MB in all (imports included), 50 imports, 1000 streamed messages, 10 MB of response.
 * Client streaming and bidirectional streaming are not supported.
 */

const crypto = require('node:crypto');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const protobuf = require('protobufjs');
const { trustedCAs } = require('./tls-utils');
require('protobufjs/ext/descriptor'); // Root.fromDescriptor, for the schema a server gives by reflection

const MAX_PROTO_CHARS = 1_000_000;
const MAX_DESCRIPTOR_BYTES = 4 * 1024 * 1024;
const MAX_IMPORTS = 50;
const MAX_STREAM_MESSAGES = 1000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA = 100;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 600000;
const CACHE_SIZE = 20;

class GrpcError extends Error {
  constructor(message) { super(message); this.name = 'GrpcError'; }
}

const STATUS_NAMES = ['OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED'];
// the usual gRPC -> HTTP mapping (as grpc-gateway does it), so status checks, schema links and error rates keep working
const HTTP_STATUS = [200, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401];

function statusName(code) { return STATUS_NAMES[code] || `CODE_${code}`; }
function httpStatusFor(code) { return HTTP_STATUS[code] || 500; }

// ─── The .proto ─────────────────────────────────────────────────────────────────

const bundleCache = new Map();

/**
 * Parse a `.proto` given as text. `imports` maps an import path to its text; the well-known types
 * (google/protobuf/*.proto) are built in. Returns `{ root, definition }`. Throws GrpcError.
 */
function loadProto(source, imports = {}) {
  if (typeof source !== 'string' || source.trim() === '') throw new GrpcError('The .proto definition is empty');
  if (imports === null || typeof imports !== 'object' || Array.isArray(imports)) throw new GrpcError('"imports" must be an object of path -> text');
  const names = Object.keys(imports);
  if (names.length > MAX_IMPORTS) throw new GrpcError(`At most ${MAX_IMPORTS} imported .proto files`);
  let total = source.length;
  for (const n of names) {
    if (typeof imports[n] !== 'string') throw new GrpcError(`Imported .proto "${n}" must be text`);
    total += imports[n].length;
  }
  if (total > MAX_PROTO_CHARS) throw new GrpcError(`The .proto files are too large (more than ${MAX_PROTO_CHARS} characters in all)`);

  const key = crypto.createHash('sha256').update(JSON.stringify([source, names.sort().map(n => [n, imports[n]])])).digest('hex');
  const hit = bundleCache.get(key);
  if (hit) { bundleCache.delete(key); bundleCache.set(key, hit); return hit; }

  const root = new protobuf.Root();
  const seen = new Set();
  const queue = [{ name: '(main)', text: source }];
  try {
    while (queue.length) {
      const { name, text } = queue.shift();
      const parsed = protobuf.parse(text, root, { keepCase: true, alternateCommentMode: false });
      for (const imp of [...(parsed.imports || []), ...(parsed.weakImports || [])]) {
        if (seen.has(imp)) continue;
        seen.add(imp);
        if (seen.size > MAX_IMPORTS) throw new GrpcError(`More than ${MAX_IMPORTS} imports`);
        if (Object.prototype.hasOwnProperty.call(imports, imp)) queue.push({ name: imp, text: imports[imp] });
        else if (Object.prototype.hasOwnProperty.call(protobuf.common, imp) && typeof protobuf.common[imp] === 'object') root.addJSON(protobuf.common[imp].nested || {});
        else throw new GrpcError(`"${name}" imports "${imp}", which was not provided`);
      }
    }
    root.resolveAll();
  } catch (e) {
    if (e instanceof GrpcError) throw e;
    if (e instanceof RangeError) throw new GrpcError('The .proto is nested too deeply');
    throw new GrpcError(`Invalid .proto: ${String(e && e.message || e).slice(0, 300)}`);
  }
  let definition;
  try {
    definition = protoLoader.fromJSON(root.toJSON(), { keepCase: true, longs: String, enums: String, bytes: String, defaults: true, oneofs: true });
  } catch (e) {
    throw new GrpcError(`Invalid .proto: ${String(e && e.message || e).slice(0, 300)}`);
  }
  const bundle = { root, definition };
  bundleCache.set(key, bundle);
  if (bundleCache.size > CACHE_SIZE) bundleCache.delete(bundleCache.keys().next().value);
  return bundle;
}

/**
 * The schema as a FileDescriptorSet (base64), what server reflection gives. Untrusted like a .proto: bounded, parsed in memory.
 * Returns the same `{ root, definition }` as loadProto. Throws GrpcError.
 */
function loadDescriptor(base64) {
  if (typeof base64 !== 'string' || base64 === '') throw new GrpcError('The schema is empty');
  if (base64.length > Math.ceil(MAX_DESCRIPTOR_BYTES * 4 / 3) + 4) throw new GrpcError('The schema is too large');
  const key = 'd:' + crypto.createHash('sha256').update(base64).digest('hex');
  const hit = bundleCache.get(key);
  if (hit) { bundleCache.delete(key); bundleCache.set(key, hit); return hit; }
  let root;
  try {
    root = protobuf.Root.fromDescriptor(Buffer.from(base64, 'base64'));
    root.resolveAll();
  } catch (e) {
    if (e instanceof RangeError) throw new GrpcError('The schema is nested too deeply');
    throw new GrpcError(`Invalid schema: ${String(e && e.message || e).slice(0, 300)}`);
  }
  let definition;
  try {
    definition = protoLoader.fromJSON(root.toJSON(), { keepCase: true, longs: String, enums: String, bytes: String, defaults: true, oneofs: true });
  } catch (e) {
    throw new GrpcError(`Invalid schema: ${String(e && e.message || e).slice(0, 300)}`);
  }
  const bundle = { root, definition };
  bundleCache.set(key, bundle);
  if (bundleCache.size > CACHE_SIZE) bundleCache.delete(bundleCache.keys().next().value);
  return bundle;
}

/** The bundle of a request's `proto`: its text (with imports), or, when there is no text, the schema got by reflection. */
function loadProtoConfig(proto) {
  if (proto && typeof proto.descriptor === 'string' && proto.descriptor !== '' && !(typeof proto.source === 'string' && proto.source.trim() !== '')) {
    return loadDescriptor(proto.descriptor);
  }
  return loadProto(proto && proto.source, proto && proto.imports);
}

/** [{ name, methods: [{ name, requestType, responseType, clientStreaming, serverStreaming }] }], services of the file and its imports. */
function listServices(bundle) {
  const out = [];
  const walk = (ns) => {
    for (const nested of ns.nestedArray || []) {
      if (nested instanceof protobuf.Service) {
        out.push({
          name: nested.fullName.replace(/^\./, ''),
          methods: nested.methodsArray.map(m => ({
            name: m.name,
            requestType: (m.resolvedRequestType ? m.resolvedRequestType.fullName : m.requestType).replace(/^\./, ''),
            responseType: (m.resolvedResponseType ? m.resolvedResponseType.fullName : m.responseType).replace(/^\./, ''),
            clientStreaming: !!m.requestStream,
            serverStreaming: !!m.responseStream,
          })),
        });
      } else if (nested.nestedArray) walk(nested);
    }
  };
  walk(bundle.root);
  return out;
}

const WELL_KNOWN_EXAMPLE = { // JSON mapping
  'google.protobuf.Timestamp': '1970-01-01T00:00:00Z',
  'google.protobuf.Duration': '0s',
  'google.protobuf.Empty': {},
  'google.protobuf.Struct': {},
  'google.protobuf.Value': null,
  'google.protobuf.ListValue': [],
  'google.protobuf.Any': {},
  'google.protobuf.FieldMask': '',
  'google.protobuf.StringValue': '', 'google.protobuf.BytesValue': '', 'google.protobuf.BoolValue': false,
  'google.protobuf.Int32Value': 0, 'google.protobuf.UInt32Value': 0, 'google.protobuf.Int64Value': '0', 'google.protobuf.UInt64Value': '0',
  'google.protobuf.FloatValue': 0, 'google.protobuf.DoubleValue': 0,
};

function scalarExample(type) {
  switch (type) {
    case 'string': return '';
    case 'bool': return false;
    case 'bytes': return '';
    case 'int64': case 'uint64': case 'sint64': case 'fixed64': case 'sfixed64': return '0';
    default: return 0;
  }
}

// protobufjs takes the well-known types as plain messages ({seconds,nanos}, {value}); the protobuf JSON mapping writes them as
// "2020-01-01T00:00:00Z", "1.5s", or the bare value. Requests are converted in, responses back out, so users see the JSON mapping.
const WRAPPERS = new Set(['StringValue', 'BytesValue', 'BoolValue', 'Int32Value', 'UInt32Value', 'Int64Value', 'UInt64Value', 'FloatValue', 'DoubleValue']);

function wellKnownName(type) {
  const full = type.fullName.replace(/^\./, '');
  return full.startsWith('google.protobuf.') ? full.slice('google.protobuf.'.length) : null;
}

function toTimestamp(text) {
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return text;
  const frac = /\.(\d{1,9})/.exec(text);
  return { seconds: String(Math.floor(ms / 1000)), nanos: frac ? Number(frac[1].padEnd(9, '0')) : 0 };
}
function fromTimestamp(v) {
  if (!v || typeof v !== 'object') return v;
  const ms = Number(v.seconds) * 1000 + Math.floor((v.nanos || 0) / 1e6);
  if (!Number.isFinite(ms)) return v;
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}
function toDuration(text) {
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,9}))?s$/.exec(String(text));
  if (!m) return text;
  const sign = m[1] ? -1 : 1;
  return { seconds: String(sign * Number(m[2])), nanos: sign * Number((m[3] || '').padEnd(9, '0') || 0) };
}
function fromDuration(v) {
  if (!v || typeof v !== 'object') return v;
  const nanos = Number(v.nanos) || 0;
  const frac = nanos === 0 ? '' : `.${String(Math.abs(nanos)).padStart(9, '0').replace(/0+$/, '')}`;
  return `${v.seconds}${frac}s`;
}

/** Walk a value against its message type. dir 'in' (JSON mapping -> protobufjs) or 'out' (the other way). Bounded depth. */
function convertWellKnown(root, type, value, dir, depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object' && !(dir === 'in')) return value;
  const wk = wellKnownName(type);
  if (wk === 'Timestamp') return dir === 'in' ? (typeof value === 'string' ? toTimestamp(value) : value) : fromTimestamp(value);
  if (wk === 'Duration') return dir === 'in' ? (typeof value === 'string' ? toDuration(value) : value) : fromDuration(value);
  if (wk && WRAPPERS.has(wk)) return dir === 'in' ? (value !== null && typeof value === 'object' ? value : { value }) : (value && typeof value === 'object' && 'value' in value ? value.value : value);
  if (wk) return value; // Struct, Value, Any, Empty...: left as they are
  if (Array.isArray(value) || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__') continue;
    const field = type.fields[key];
    let v = value[key];
    if (field) {
      field.resolve();
      const sub = field.resolvedType instanceof protobuf.Type ? field.resolvedType : null;
      if (sub) {
        if (field.map && v && typeof v === 'object') { const m = {}; for (const k of Object.keys(v)) m[k] = convertWellKnown(root, sub, v[k], dir, depth + 1); v = m; }
        else if (field.repeated && Array.isArray(v)) v = v.map(x => convertWellKnown(root, sub, x, dir, depth + 1));
        else v = convertWellKnown(root, sub, v, dir, depth + 1);
      }
    }
    out[key] = v;
  }
  return out;
}

/** What an editor needs from a schema: the services and a starter message per request type. */
function describeBundle(bundle) {
  const services = listServices(bundle);
  const examples = {};
  for (const svc of services) {
    for (const m of svc.methods) {
      if (Object.prototype.hasOwnProperty.call(examples, m.requestType)) continue;
      try { examples[m.requestType] = exampleMessage(bundle, m.requestType); } catch (_) { examples[m.requestType] = {}; }
    }
  }
  return { services, examples };
}

/** A JSON message to start from for a message type (full name), made from the schema. Depth and size are bounded. */
function exampleMessage(bundle, typeName, depth = 0) {
  const type = bundle.root.lookupType(typeName.startsWith('.') ? typeName : `.${typeName}`);
  const full = type.fullName.replace(/^\./, '');
  if (Object.prototype.hasOwnProperty.call(WELL_KNOWN_EXAMPLE, full)) return WELL_KNOWN_EXAMPLE[full];
  if (depth > 4) return {};
  const out = {};
  const inOneof = new Set();
  for (const field of type.fieldsArray) {
    field.resolve();
    if (field.partOf) { if (inOneof.has(field.partOf.name)) continue; inOneof.add(field.partOf.name); }
    let value;
    if (field.resolvedType instanceof protobuf.Enum) value = Object.keys(field.resolvedType.values)[0];
    else if (field.resolvedType instanceof protobuf.Type) value = exampleMessage(bundle, field.resolvedType.fullName, depth + 1);
    else value = scalarExample(field.type);
    if (field.map) out[field.name] = {};
    else if (field.repeated) out[field.name] = [value];
    else out[field.name] = value;
  }
  return out;
}

/** Field names of `obj` that the message type does not know (typos that protobuf would silently drop). Bounded. */
function unknownFields(bundle, typeName, obj, path = '', depth = 0, found = []) {
  if (found.length >= 20 || depth > 10 || obj === null || typeof obj !== 'object' || Array.isArray(obj)) return found;
  let type;
  try { type = bundle.root.lookupType(typeName.startsWith('.') ? typeName : `.${typeName}`); } catch (_) { return found; }
  if (Object.prototype.hasOwnProperty.call(WELL_KNOWN_EXAMPLE, type.fullName.replace(/^\./, ''))) return found;
  for (const key of Object.keys(obj)) {
    const field = type.fields[key];
    if (!field) { found.push(`${path}${key}`); continue; }
    field.resolve();
    if (field.resolvedType instanceof protobuf.Type && !field.map) {
      const values = field.repeated && Array.isArray(obj[key]) ? obj[key] : [obj[key]];
      values.slice(0, 5).forEach((v, i) => unknownFields(bundle, field.resolvedType.fullName, v, `${path}${key}${field.repeated ? `[${i}]` : ''}.`, depth + 1, found));
    }
  }
  return found;
}

// ─── The call ───────────────────────────────────────────────────────────────────

/** "host:port" from a target typed by a user. Throws GrpcError. `secure` is true for grpcs:// and https://. */
function parseTarget(text) {
  let t = String(text || '').trim();
  let secure = null;
  const m = t.indexOf('://');
  if (m > 0) {
    const scheme = t.slice(0, m).toLowerCase();
    if (scheme === 'grpcs' || scheme === 'https') secure = true;
    else if (scheme === 'grpc' || scheme === 'http') secure = false;
    else throw new GrpcError(`Unsupported scheme "${scheme}": use host:port, grpc:// or grpcs://`);
    t = t.slice(m + 3);
  }
  if (t.endsWith('/')) t = t.slice(0, -1);
  if (t === '' || t.includes('/') || t.includes('\\') || t.includes('@') || t.includes(' ') || t.includes('?') || t.includes('#')) throw new GrpcError('The target must look like host:port');
  let host = t;
  let port = '';
  if (t.startsWith('[')) {
    const close = t.indexOf(']');
    if (close < 0) throw new GrpcError('The target must look like host:port');
    host = t.slice(0, close + 1);
    port = t.slice(close + 1).replace(/^:/, '');
  } else {
    const colon = t.lastIndexOf(':');
    if (colon >= 0) { host = t.slice(0, colon); port = t.slice(colon + 1); }
  }
  if (host === '' || host === '[]') throw new GrpcError('The target needs a host');
  if (/^unix/i.test(host)) throw new GrpcError('Unix sockets are not supported');
  if (port !== '' && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) throw new GrpcError('The port must be a number from 1 to 65535');
  return { host, port: port === '' ? null : Number(port), secure };
}

/** The server of a target as an https URL (certificates and their exceptions are looked up by host and port), or ''. */
function targetUrl(text) {
  try {
    const { host, port } = parseTarget(text);
    return new URL(`https://${host}${port ? `:${port}` : ''}/`).href;
  } catch { return ''; }
}

const FORBIDDEN_METADATA = new Set(['host', 'content-length', 'content-type', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'user-agent', 'accept-encoding', 'content-encoding']);

function buildMetadata(pairs) {
  const metadata = new grpc.Metadata();
  const list = Array.isArray(pairs) ? pairs : Object.entries(pairs || {}).map(([key, value]) => ({ key, value }));
  if (list.length > MAX_METADATA) throw new GrpcError(`At most ${MAX_METADATA} metadata entries`);
  for (const entry of list) {
    if (!entry || entry.disabled === true || entry.key === undefined || entry.key === '') continue;
    const key = String(entry.key).trim().toLowerCase();
    if (key.startsWith(':') || key.startsWith('grpc-') || FORBIDDEN_METADATA.has(key)) continue; // reserved: set by the transport / HTTP-2
    try {
      if (key.endsWith('-bin')) metadata.add(key, Buffer.from(String(entry.value ?? ''), 'base64'));
      else metadata.add(key, String(entry.value ?? ''));
    } catch (e) { throw new GrpcError(`Invalid metadata "${key}": ${e.message}`); }
  }
  return metadata;
}

function metadataToObject(md) {
  const out = {};
  if (!md || typeof md.getMap !== 'function') return out;
  for (const [k, v] of Object.entries(md.getMap())) out[k] = Buffer.isBuffer(v) ? v.toString('base64') : String(v);
  return out;
}

function buildCredentials(secure, tls, host) {
  if (!secure) return { creds: grpc.credentials.createInsecure(), options: {} };
  const t = tls || {};
  const verify = t.rejectUnauthorized !== false;
  // the certificates given are added to the usual trust, they do not replace it
  const rootCerts = verify ? Buffer.from(trustedCAs(t.ca).join('\n')) : undefined;
  let keyText = t.key ? String(t.key) : undefined;
  if (keyText && t.passphrase) {
    try { keyText = crypto.createPrivateKey({ key: keyText, passphrase: String(t.passphrase) }).export({ type: 'pkcs8', format: 'pem' }); }
    catch (_) { throw new GrpcError('The client key could not be decrypted with its passphrase'); }
  }
  const key = keyText ? Buffer.from(keyText) : undefined;
  const cert = t.cert ? Buffer.from(String(t.cert)) : undefined;
  if (!!key !== !!cert) throw new GrpcError('A client certificate needs both the certificate and the key');
  const creds = grpc.credentials.createSsl(rootCerts, key, cert, verify ? undefined : { rejectUnauthorized: false, checkServerIdentity: () => undefined });
  const options = t.servername ? { 'grpc.ssl_target_name_override': String(t.servername), 'grpc.default_authority': String(t.servername) } : {};
  return { creds, options };
}

function findMethod(bundle, service, method) {
  const names = Object.keys(bundle.definition).filter(k => bundle.definition[k] && typeof bundle.definition[k] === 'object' && !bundle.definition[k].format && !bundle.definition[k].type);
  const services = names.filter(n => bundle.definition[n][method] && bundle.definition[n][method].path);
  const exact = services.find(n => n === service);
  const short = services.filter(n => n.split('.').pop() === service);
  const pick = exact || (short.length === 1 ? short[0] : null);
  if (!pick) {
    if (short.length > 1) throw new GrpcError(`Service "${service}" is ambiguous: use its full name`);
    throw new GrpcError(`No method ${service}/${method} in the .proto`);
  }
  return { service: pick, def: bundle.definition[pick][method] };
}

/**
 * Run a call. `options`: { target, tls?, proto: { source, imports? }, service, method, message (object), metadata (list or map),
 * timeoutMs?, signal? }. Resolves to
 * { grpcCode, grpcStatus, grpcMessage, headers, trailers, messages, stream, truncated, connected, warnings }.
 * Throws GrpcError for input the call cannot start with.
 */
async function callGrpc(options) {
  const bundle = loadProtoConfig(options.proto);
  if (!options.service || !options.method) throw new GrpcError('The service and the method are required');
  const { service, def } = findMethod(bundle, String(options.service), String(options.method));
  if (def.requestStream) throw new GrpcError('Client streaming and bidirectional streaming are not supported yet');
  const { host, port, secure: schemeSecure } = parseTarget(options.target);
  const tlsMode = options.tls && options.tls.mode;
  const secure = tlsMode === 'tls' || tlsMode === 'mtls' ? true : (tlsMode === 'none' ? false : (schemeSecure === true));
  const address = `${host}:${port === null ? (secure ? 443 : 80) : port}`;
  const message = options.message === undefined || options.message === null ? {} : options.message;
  if (typeof message !== 'object' || Array.isArray(message)) throw new GrpcError('The message must be a JSON object');
  const warnings = [];
  const requestFull = bundle.root.lookupService(`.${service}`).methods[String(options.method)].resolvedRequestType.fullName.replace(/^\./, '');
  const unknown = unknownFields(bundle, requestFull, message);
  if (unknown.length) warnings.push(`Fields the message type does not have, left out: ${unknown.join(', ')}`);
  let payload;
  const reqType = bundle.root.lookupType(`.${requestFull}`);
  const respType = bundle.root.lookupService(`.${service}`).methods[String(options.method)].resolvedResponseType;
  try { payload = def.requestSerialize(convertWellKnown(bundle.root, reqType, message, 'in')); } catch (e) { throw new GrpcError(`The message does not fit ${requestFull}: ${String(e.message).slice(0, 200)}`); }
  const metadata = buildMetadata(options.metadata);
  const timeoutMs = Math.max(1, Math.min(MAX_TIMEOUT_MS, Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.round(options.timeoutMs) : DEFAULT_TIMEOUT_MS));

  const { creds, options: credOptions } = buildCredentials(secure, options.tls, host);
  const client = new grpc.Client(address, creds, {
    'grpc.max_receive_message_length': MAX_MESSAGE_BYTES,
    'grpc.max_send_message_length': MAX_MESSAGE_BYTES,
    'grpc.primary_user_agent': 'apilix',
    'grpc.enable_retries': 0,
    'grpc.enable_http_proxy': 0, // the app's proxy settings do not apply, and the environment's proxy must not either
    ...credOptions,
  });
  const callOptions = { deadline: Date.now() + timeoutMs };
  const stream = !!def.responseStream;

  const result = { grpcCode: 0, grpcStatus: 'OK', grpcMessage: '', headers: {}, trailers: {}, messages: [], stream, truncated: false, connected: false, warnings };
  try {
    await new Promise((resolve) => {
      let cancelledByUs = false;
      let bytes = 0;
      let done = false;
      const finish = (code, details, trailers) => {
        if (done) return;
        done = true;
        if (cancelledByUs) { result.grpcCode = 0; result.grpcStatus = 'OK'; result.grpcMessage = ''; }
        else { result.grpcCode = code; result.grpcStatus = statusName(code); result.grpcMessage = details || ''; }
        if (trailers) result.trailers = metadataToObject(trailers);
        if (code !== grpc.status.UNAVAILABLE && code !== grpc.status.DEADLINE_EXCEEDED) result.connected = true;
        resolve();
      };
      const call = stream
        ? client.makeServerStreamRequest(def.path, () => payload, def.responseDeserialize, message, metadata, callOptions)
        : client.makeUnaryRequest(def.path, () => payload, def.responseDeserialize, message, metadata, callOptions, (err, value) => {
          if (!err && value !== undefined) result.messages.push(convertWellKnown(bundle.root, respType, value, 'out'));
        });
      call.on('metadata', (md) => { result.headers = metadataToObject(md); result.connected = true; });
      if (stream) {
        call.on('data', (value) => {
          if (cancelledByUs) return;
          result.connected = true;
          const converted = convertWellKnown(bundle.root, respType, value, 'out');
          const size = Buffer.byteLength(JSON.stringify(converted));
          if (bytes + size > MAX_RESPONSE_BYTES) { result.truncated = true; cancelledByUs = true; call.cancel(); return; }
          result.messages.push(converted);
          bytes += size;
          if (result.messages.length >= MAX_STREAM_MESSAGES) {
            result.truncated = true;
            cancelledByUs = true;
            call.cancel();
          }
        });
      }
      call.on('error', () => { /* the status event carries the outcome */ });
      call.on('status', (st) => finish(st.code, st.details, st.metadata));
      if (options.signal) {
        const abort = () => call.cancel();
        if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true });
      }
    });
  } finally {
    client.close();
  }
  if (result.truncated) result.warnings.push(`The stream was cut after ${result.messages.length} message(s) (limit: ${MAX_STREAM_MESSAGES} messages or ${MAX_RESPONSE_BYTES / 1048576} MB)`);
  return result;
}

module.exports = {
  GrpcError, STATUS_NAMES, MAX_PROTO_CHARS, MAX_STREAM_MESSAGES, DEFAULT_TIMEOUT_MS,
  statusName, httpStatusFor, loadProto, loadDescriptor, loadProtoConfig, describeBundle, buildCredentials, metadataToObject, MAX_DESCRIPTOR_BYTES, listServices, exampleMessage, unknownFields, parseTarget, targetUrl, buildMetadata, callGrpc,
};
