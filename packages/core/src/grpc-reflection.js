'use strict';

/**
 * gRPC server reflection client: asks a server for its services and their schema, and returns it as a
 * FileDescriptorSet (base64) that grpc-engine.js can load. Hand-written because the official package only has the
 * server side. Everything the server sends is untrusted: bounded in count and size.
 */

const grpc = require('@grpc/grpc-js');
const protobuf = require('protobufjs');
const { GrpcError, parseTarget, buildMetadata, buildCredentials, loadDescriptor, listServices, exampleMessage, statusName, DEFAULT_TIMEOUT_MS, MAX_DESCRIPTOR_BYTES } = require('./grpc-engine');

const MAX_SERVICES = 50;
const MAX_FILES = 200;
const MAX_REQUESTS = 400;
const MAX_TIMEOUT_MS = 120000;

const REFLECTION_PROTO = `
syntax = "proto3";
package refl;
message ServerReflectionRequest {
  string host = 1;
  oneof message_request {
    string file_by_filename = 3;
    string file_containing_symbol = 4;
    string list_services = 7;
  }
}
message ServerReflectionResponse {
  string valid_host = 1;
  ServerReflectionRequest original_request = 2;
  oneof message_response {
    FileDescriptorResponse file_descriptor_response = 4;
    ListServiceResponse list_services_response = 6;
    ErrorResponse error_response = 7;
  }
}
message FileDescriptorResponse { repeated bytes file_descriptor_proto = 1; }
message ListServiceResponse { repeated ServiceResponse service = 1; }
message ServiceResponse { string name = 1; }
message ErrorResponse { int32 error_code = 1; string error_message = 2; }
`;

const root = protobuf.parse(REFLECTION_PROTO, { keepCase: true }).root;
const RequestType = root.lookupType('refl.ServerReflectionRequest');
const ResponseType = root.lookupType('refl.ServerReflectionResponse');
const serialize = (obj) => Buffer.from(RequestType.encode(RequestType.fromObject(obj)).finish());
const deserialize = (buf) => ResponseType.toObject(ResponseType.decode(buf), { defaults: false, bytes: Buffer, longs: String });

const PATHS = ['/grpc.reflection.v1.ServerReflection/ServerReflectionInfo', '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo'];

/** One reflection conversation: `ask(request)` resolves to the next response (the server answers in order). */
function openSession(client, path, metadata, deadline) {
  const call = client.makeBidiStreamRequest(path, serialize, deserialize, metadata, { deadline });
  const waiting = [];
  let ended = null;
  const fail = (err) => { ended = err; while (waiting.length) waiting.shift().reject(err); };
  call.on('data', (res) => { const w = waiting.shift(); if (w) w.resolve(res); });
  call.on('error', () => { /* 'status' carries the outcome */ });
  call.on('status', (st) => fail(Object.assign(new Error(st.details || statusName(st.code)), { grpcCode: st.code })));
  return {
    ask(request) {
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => { waiting.push({ resolve, reject }); call.write(request); });
    },
    close() { try { call.end(); call.cancel(); } catch (_) { /* already closed */ } },
  };
}

function varint(n) {
  const out = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}

/** The names of the files a FileDescriptorProto depends on, and its own name (field 1 name, field 3 dependency). */
function fileNames(buf) {
  const reader = protobuf.Reader.create(buf);
  let name = '';
  const deps = [];
  try {
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (wire === 2) {
        const bytes = reader.bytes();
        if (field === 1) name = Buffer.from(bytes).toString('utf8');
        else if (field === 3) deps.push(Buffer.from(bytes).toString('utf8'));
      } else reader.skipType(wire);
    }
  } catch (_) { /* a damaged file: the loader will say so */ }
  return { name, deps };
}

/**
 * Ask a server for its schema. `options`: { target, tls?, metadata?, timeoutMs?, signal?, service? (only this one) }.
 * Resolves to { descriptor (base64 FileDescriptorSet), services: [full names] }. Throws GrpcError.
 */
async function reflect(options) {
  const { host, port, secure: schemeSecure } = parseTarget(options.target);
  const mode = options.tls && options.tls.mode;
  const secure = mode === 'tls' || mode === 'mtls' ? true : (mode === 'none' ? false : schemeSecure === true);
  const address = `${host}:${port === null ? (secure ? 443 : 80) : port}`;
  const metadata = buildMetadata(options.metadata);
  const { creds, options: credOptions } = buildCredentials(secure, options.tls, host);
  const timeoutMs = Math.max(1, Math.min(MAX_TIMEOUT_MS, Number(options.timeoutMs) > 0 ? Math.round(Number(options.timeoutMs)) : DEFAULT_TIMEOUT_MS));
  const client = new grpc.Client(address, creds, { 'grpc.max_receive_message_length': 16 * 1024 * 1024, 'grpc.primary_user_agent': 'apilix', 'grpc.enable_retries': 0, 'grpc.enable_http_proxy': 0, ...credOptions });
  const abort = () => client.close();
  if (options.signal) { if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true }); }
  const deadline = Date.now() + timeoutMs;
  try {
    let lastError = null;
    for (const path of PATHS) {
      const session = openSession(client, path, metadata, deadline);
      try {
        return await collect(session, options.service);
      } catch (e) {
        lastError = e;
        if (e instanceof GrpcError) throw e;
        if (e && e.grpcCode === grpc.status.UNIMPLEMENTED) continue; // try the older version of the protocol
        break;
      } finally { session.close(); }
    }
    const code = lastError && lastError.grpcCode;
    if (code === grpc.status.UNIMPLEMENTED) throw new GrpcError('The server does not offer reflection (enable it on the server, or import the .proto)');
    if (code === grpc.status.UNAVAILABLE) throw new GrpcError(`Could not reach ${address}: ${lastError.message}`);
    if (code === grpc.status.DEADLINE_EXCEEDED) throw new GrpcError('The server did not answer in time');
    throw new GrpcError(`Reflection failed: ${String((lastError && lastError.message) || lastError).slice(0, 200)}`);
  } finally {
    client.close();
  }
}

async function collect(session, onlyService) {
  let requests = 0;
  const ask = async (req) => {
    if (++requests > MAX_REQUESTS) throw new GrpcError('Too many reflection requests');
    const res = await session.ask(req);
    if (res.error_response) throw new GrpcError(`The server refused: ${String(res.error_response.error_message || 'error').slice(0, 200)}`);
    return res;
  };

  const listed = await ask({ list_services: '*' });
  const all = ((listed.list_services_response && listed.list_services_response.service) || []).map(s => s.name).filter(n => typeof n === 'string');
  const services = all.filter(n => !n.startsWith('grpc.reflection.') && !n.startsWith('grpc.health.') && (!onlyService || n === onlyService)).slice(0, MAX_SERVICES);
  if (services.length === 0) throw new GrpcError(onlyService ? `The server has no service ${onlyService}` : 'The server lists no service');

  const files = new Map(); // name -> bytes
  let totalBytes = 0;
  const add = (list) => {
    for (const raw of list || []) {
      const buf = Buffer.from(raw);
      const { name } = fileNames(buf);
      if (!name || files.has(name)) continue;
      totalBytes += buf.length;
      if (files.size >= MAX_FILES || totalBytes > MAX_DESCRIPTOR_BYTES) throw new GrpcError('The server schema is too large');
      files.set(name, buf);
    }
  };

  for (const svc of services) {
    const res = await ask({ file_containing_symbol: svc });
    add(res.file_descriptor_response && res.file_descriptor_response.file_descriptor_proto);
  }
  // dependencies the server did not send along
  for (let guard = 0; guard < MAX_FILES; guard++) {
    const missing = [];
    for (const buf of files.values()) for (const dep of fileNames(buf).deps) if (!files.has(dep) && !missing.includes(dep)) missing.push(dep);
    if (missing.length === 0) break;
    const res = await ask({ file_by_filename: missing[0] });
    const before = files.size;
    add(res.file_descriptor_response && res.file_descriptor_response.file_descriptor_proto);
    if (files.size === before) files.set(missing[0], Buffer.alloc(0)); // do not ask again for the same name
  }
  const parts = [];
  for (const buf of files.values()) if (buf.length) parts.push(Buffer.concat([Buffer.from([0x0a]), varint(buf.length), buf]));
  const descriptor = Buffer.concat(parts).toString('base64');
  loadDescriptor(descriptor); // fails here, with a clear message, if the schema is unusable
  return { descriptor, services };
}

/** Services, methods and starter messages of a base64 FileDescriptorSet, in the shape of the .proto describe. */
function describeDescriptor(descriptor) {
  const bundle = loadDescriptor(descriptor);
  const services = listServices(bundle);
  const examples = {};
  for (const svc of services) for (const m of svc.methods) {
    if (Object.prototype.hasOwnProperty.call(examples, m.requestType)) continue;
    try { examples[m.requestType] = exampleMessage(bundle, m.requestType); } catch (_) { examples[m.requestType] = {}; }
  }
  return { services, examples };
}

module.exports = { reflect, describeDescriptor, MAX_SERVICES };
