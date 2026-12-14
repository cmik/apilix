'use strict';

/**
 * POST /api/grpc/describe — what the gRPC request editor needs from a `.proto`: the services, their methods, and a
 * starter JSON message for each request type. The `.proto` is untrusted text: parsed in memory, with the limits of
 * the engine; nothing is read from disk.
 */

const { loadProto, listServices, exampleMessage, GrpcError } = require('@apilix/core/grpc-engine');

function registerGrpcRoutes(app) {
  app.post('/api/grpc/describe', (req, res) => {
    const proto = req.body && req.body.proto;
    if (!proto || typeof proto !== 'object' || typeof proto.source !== 'string') {
      return res.status(400).json({ error: 'proto.source (the .proto text) is required' });
    }
    try {
      const bundle = loadProto(proto.source, proto.imports || {});
      const services = listServices(bundle);
      const examples = {};
      for (const svc of services) {
        for (const m of svc.methods) {
          if (Object.prototype.hasOwnProperty.call(examples, m.requestType)) continue;
          try { examples[m.requestType] = exampleMessage(bundle, m.requestType); } catch (_) { examples[m.requestType] = {}; }
        }
      }
      return res.json({ services, examples });
    } catch (e) {
      if (e instanceof GrpcError) return res.status(400).json({ error: e.message });
      return res.status(500).json({ error: 'Could not read the .proto' });
    }
  });
}

module.exports = { registerGrpcRoutes };
