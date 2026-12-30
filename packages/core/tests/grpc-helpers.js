'use strict';

/** A small gRPC server for tests, built from a .proto text: no external service. */
const grpc = require('@grpc/grpc-js');
const { loadProto } = require('../src/grpc-engine');

const PROTO = `
syntax = "proto3";
package demo;
import "google/protobuf/timestamp.proto";

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc Countdown (CountRequest) returns (stream CountReply);
  rpc Fail (HelloRequest) returns (HelloReply);
  rpc Slow (HelloRequest) returns (HelloReply);
  rpc Echo (EchoRequest) returns (EchoReply);
  rpc Upload (stream HelloRequest) returns (HelloReply);
}

enum Mood { CALM = 0; HAPPY = 1; }
message HelloRequest { string name = 1; Mood mood = 2; google.protobuf.Timestamp at = 3; }
message HelloReply { string message = 1; int64 big = 2; bytes raw = 3; Mood mood = 4; }
message CountRequest { int32 from = 1; }
message CountReply { int32 n = 1; }
message EchoRequest { repeated string tags = 1; map<string, int32> counts = 2; oneof pick { string a = 3; int32 b = 4; } Nested inner = 5; }
message Nested { string label = 1; }
message EchoReply { repeated string tags = 1; map<string, int32> counts = 2; string seen_metadata = 3; string seen_auth = 4; }
`;

async function startServer({ credentials, onCall } = {}) {
  const bundle = loadProto(PROTO);
  const server = new grpc.Server();
  const seen = [];
  const impl = {
    SayHello: (call, cb) => {
      seen.push({ method: 'SayHello', metadata: call.metadata.getMap(), request: call.request });
      call.sendMetadata(new grpc.Metadata());
      const trailer = new grpc.Metadata(); trailer.add('x-trailer', 'yes');
      cb(null, { message: `Hello ${call.request.name}`, big: '9007199254740993', raw: Buffer.from('hi'), mood: call.request.mood }, trailer);
    },
    // a negative number: the stream stays open, after one message below -1
    Countdown: (call) => { if (call.request.from < 0) { call.sendMetadata(new grpc.Metadata()); if (call.request.from < -1) call.write({ n: 1 }); return; } for (let i = call.request.from; i > 0; i--) call.write({ n: i }); call.end(); },
    Fail: (call, cb) => { const md = new grpc.Metadata(); md.add('x-why', 'because'); cb({ code: grpc.status.NOT_FOUND, details: 'no such user', metadata: md }); },
    Slow: (call, cb) => { setTimeout(() => cb(null, { message: 'late' }), 1500); },
    Echo: (call, cb) => cb(null, { tags: call.request.tags, counts: call.request.counts, seen_metadata: call.metadata.get('x-token').join(','), seen_auth: call.metadata.get('authorization').join(',') }),
    Upload: (call, cb) => cb(null, { message: 'x' }),
  };
  const handlers = {};
  for (const [name, def] of Object.entries(bundle.definition['demo.Greeter'])) {
    handlers[name] = { path: def.path, requestStream: def.requestStream, responseStream: def.responseStream, requestSerialize: def.requestSerialize, requestDeserialize: def.requestDeserialize, responseSerialize: def.responseSerialize, responseDeserialize: def.responseDeserialize };
  }
  server.addService(handlers, impl);
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', credentials || grpc.ServerCredentials.createInsecure(), (err, p) => err ? reject(err) : resolve(p)));
  return { port, seen, proto: PROTO, stop: () => new Promise(r => server.tryShutdown(() => r())) , forceStop: () => server.forceShutdown() };
}

module.exports = { startServer, PROTO };

/** The same server with reflection on (the official server-side implementation). */
async function startReflectionServer(version = 'v1', credentials) {
  const grpcLib = require('@grpc/grpc-js');
  const { ReflectionService } = require('@grpc/reflection');
  const { loadProto: load } = require('../src/grpc-engine');
  const bundle = load(PROTO);
  const server = new grpcLib.Server();
  const handlers = {};
  for (const [name, def] of Object.entries(bundle.definition['demo.Greeter'])) handlers[name] = def;
  const impl = {};
  for (const name of Object.keys(handlers)) impl[name] = (call, cb) => cb(null, { message: 'hi' });
  server.addService(handlers, impl);
  new ReflectionService(bundle.definition).addToServer(server);
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', credentials || grpcLib.ServerCredentials.createInsecure(), (err, p) => err ? reject(err) : resolve(p)));
  return { port, forceStop: () => server.forceShutdown() };
}
module.exports.startReflectionServer = startReflectionServer;
